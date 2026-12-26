package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/user"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The worker's API: HTTP on a Unix socket that only the backend's user (and
// root) can open.
//
//	POST /rpc/<subject>          a request; the body of the answer is the handler's
//	POST /jobs/<subject>         queues a job; 202 once it is on disk
//	GET  /jobs                   the ids of the jobs queued or running
//	GET  /events[?subject=...]   events, one JSON object per line

const defaultWorkerSocket = "/run/hsi-worker.sock"

// maxRequestBody holds an upload chunk or a large request, not a whole file.
const maxRequestBody = 64 << 20

// workerSocketPath is HSI_WORKER_SOCKET, from worker.env for a command run
// from a shell or the installer.
func workerSocketPath() string {
	if v := os.Getenv("HSI_WORKER_SOCKET"); v != "" {
		return v
	}
	if v := readEnvFile(workerEnvPath())["HSI_WORKER_SOCKET"]; v != "" {
		return v
	}
	return defaultWorkerSocket
}

// socketOwner is the backend's user: HSI_SOCKET_USER, else whoever ran sudo (a
// development checkout), else root.
func socketOwner() (int, error) {
	if name := os.Getenv("HSI_SOCKET_USER"); name != "" {
		u, err := user.Lookup(name)
		if err != nil {
			return 0, err
		}
		return strconv.Atoi(u.Uid)
	}
	if v := os.Getenv("SUDO_UID"); v != "" {
		return strconv.Atoi(v)
	}
	return os.Geteuid(), nil
}

// listenWorkerSocket replaces the socket a stopped worker left. It is created
// closed to everyone but root, then given to uid. Call it before anything
// else runs: the umask belongs to the whole process.
func listenWorkerSocket(path string, uid int) (net.Listener, error) {
	if fi, err := os.Lstat(path); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	mask := syscall.Umask(0o177)
	l, err := net.Listen("unix", path)
	syscall.Umask(mask)
	if err != nil {
		return nil, err
	}
	if err := os.Lchown(path, uid, -1); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func workerAPI(c *busConn, q *jobQueue) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /rpc/{subject}", c.serveRPC)
	mux.HandleFunc("GET /events", c.serveEvents)
	mux.HandleFunc("POST /jobs/{subject}", func(w http.ResponseWriter, r *http.Request) {
		data, err := readRequestBody(w, r)
		if err == nil {
			err = q.add(r.PathValue("subject"), data)
		}
		if err != nil {
			logger.Error("job refused", "subject", r.PathValue("subject"), "error", err.Error())
			apiError(w, http.StatusBadRequest, "The worker could not queue the job: "+err.Error())
			return
		}
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("GET /jobs", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string][]string{"ids": q.ids()})
	})
	return mux
}

func readRequestBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	return io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBody))
}

func apiError(w http.ResponseWriter, status int, message string) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(syncResponse{Ok: false, Error: message})
}

func (c *busConn) serveRPC(w http.ResponseWriter, r *http.Request) {
	subject := r.PathValue("subject")
	queue, ok := c.handlers[subject]
	if !ok {
		apiError(w, http.StatusNotFound, "The worker does not know "+subject)
		return
	}
	data, err := readRequestBody(w, r)
	if err != nil {
		apiError(w, http.StatusBadRequest, err.Error())
		return
	}
	header := http.Header{}
	// Base64: a path in it may hold characters a header cannot.
	if v := r.Header.Get("X-Meta"); v != "" {
		meta, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			apiError(w, http.StatusBadRequest, "bad X-Meta")
			return
		}
		header.Set("X-Meta", string(meta))
	}
	reply := replyPrefix + strconv.FormatUint(c.nextID.Add(1), 10)
	answer := make(chan *busMsg, 1)
	c.replies.Store(reply, answer)
	msg := &busMsg{Subject: subject, Reply: reply, Data: data, Header: header}

	gone := r.Context().Done()
	select {
	case queue <- msg:
	case <-gone:
		c.replies.Delete(reply)
		return
	}
	var res *busMsg
	select {
	case res = <-answer:
	case <-gone:
		// The caller stopped waiting; what it asked for still runs to its end.
		if _, waiting := c.replies.LoadAndDelete(reply); waiting {
			return
		}
		res = <-answer
	}
	defer c.writing.Add(-1)
	for k, v := range res.Header {
		w.Header()[k] = v
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(res.Data)))
	_, _ = w.Write(res.Data)
	_ = http.NewResponseController(w).Flush()
}

func (c *busConn) serveEvents(w http.ResponseWriter, r *http.Request) {
	s := c.hub.subscribe(r.URL.Query().Get("subject"))
	defer c.hub.unsubscribe(s)
	rc := http.NewResponseController(w)
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	if rc.Flush() != nil {
		return
	}
	enc := json.NewEncoder(w)
	for {
		select {
		case e := <-s.ch:
			if enc.Encode(e) != nil || (len(s.ch) == 0 && rc.Flush() != nil) {
				return
			}
		case <-s.gone:
			return
		case <-r.Context().Done():
			return
		}
	}
}

// callWorker asks the running worker, from another process of this binary.
func callWorker(subject string, payload []byte, timeout time.Duration) ([]byte, error) {
	path := workerSocketPath()
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		}}
	client := &http.Client{Transport: transport, Timeout: timeout}
	resp, err := client.Post("http://worker/rpc/"+subject, "application/json", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxRequestBody))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errors.New(strings.TrimSpace(string(b)))
	}
	return b, nil
}

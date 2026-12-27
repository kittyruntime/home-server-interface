package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// startSocket serves c and a queue on a socket of its own, and returns a
// client for it.
func startSocket(t *testing.T, c *busConn) (*http.Client, *jobQueue) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "w.sock")
	t.Setenv("HSI_WORKER_SOCKET", path)
	l, err := listenWorkerSocket(path, os.Geteuid())
	if err != nil {
		t.Fatal(err)
	}
	q := newQueue(t, t.TempDir())
	server := &http.Server{Handler: workerAPI(c, q)}
	go server.Serve(l)
	t.Cleanup(func() { server.Close() })
	return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		}}}, q
}

func TestSocketIsClosedToOthers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "w.sock")
	for range 2 { // the second replaces the socket a stopped worker left
		l, err := listenWorkerSocket(path, os.Geteuid())
		if err != nil {
			t.Fatal(err)
		}
		l.(*net.UnixListener).SetUnlinkOnClose(false)
		fi, err := os.Lstat(path)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("socket mode %v, %v", fi.Mode(), err)
		}
		l.Close()
	}
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := listenWorkerSocket(file, os.Geteuid()); err == nil {
		t.Fatal("a file was replaced by the socket")
	}
}

func TestSocketRequests(t *testing.T) {
	c := newBus()
	c.handle("root.echo", func(nc *busConn, msg *busMsg) {
		h := http.Header{}
		h.Set("X-Version", msg.Header.Get("X-Meta"))
		_ = nc.PublishMsg(&busMsg{Subject: msg.Reply, Data: msg.Data, Header: h})
		_ = nc.Publish(msg.Reply, []byte("a second answer goes nowhere"))
	})
	c.handle("root.panic", func(*busConn, *busMsg) { panic("boom") })
	c.handle("root.health", handleRootHealth)
	client, _ := startSocket(t, c)

	body := strings.Repeat("\x00\xffbinary", 1<<18) // 2 MiB, as an upload chunk
	req, _ := http.NewRequest("POST", "http://worker/rpc/root.echo", strings.NewReader(body))
	req.Header.Set("X-Meta", base64.StdEncoding.EncodeToString([]byte("plain")))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	if string(got) != body || resp.Header.Get("X-Version") != "plain" {
		t.Fatalf("%d bytes back, version %q", len(got), resp.Header.Get("X-Version"))
	}
	if b, err := callWorker("root.panic", nil, time.Second); err != nil || !strings.Contains(string(b), "EINTERNAL") {
		t.Fatalf("a handler that panics: %s, %v", b, err)
	}
	if _, err := callWorker("root.unknown", nil, time.Second); err == nil || !strings.Contains(err.Error(), "does not know") {
		t.Fatalf("unknown subject: %v", err)
	}
	if err := workerHealth(); err != nil {
		t.Fatal(err)
	}
	if err := c.Flush(); err != nil {
		t.Fatal(err)
	}
}

// Handlers count on never running twice at once; a caller that gives up does
// not stop what it asked for, nor block the next one.
func TestSocketSerialPerSubject(t *testing.T) {
	c := newBus()
	var running, most, done atomic.Int32
	c.handle("root.slow", func(nc *busConn, msg *busMsg) {
		most.Store(max(most.Load(), running.Add(1)))
		time.Sleep(20 * time.Millisecond)
		running.Add(-1)
		done.Add(1)
		replyOk(nc, msg.Reply, true)
	})
	c.handle("root.fast", func(nc *busConn, msg *busMsg) { replyOk(nc, msg.Reply, true) })
	startSocket(t, c)
	errs := make(chan error, 6)
	for i := range 6 {
		timeout := 3 * time.Second
		if i == 0 {
			timeout = 5 * time.Millisecond
		}
		go func() { _, err := callWorker("root.slow", nil, timeout); errs <- err }()
	}
	if _, err := callWorker("root.fast", nil, time.Second); err != nil {
		t.Fatalf("another subject waited: %v", err)
	}
	failed := 0
	for range 6 {
		if <-errs != nil {
			failed++
		}
	}
	waitFor(t, "a request was not handled", func() bool { return done.Load() == 6 })
	if failed != 1 || most.Load() != 1 {
		t.Fatalf("%d calls failed, %d ran at once", failed, most.Load())
	}
}

func readEvents(t *testing.T, client *http.Client, query string) func() (busEvent, bool) {
	t.Helper()
	resp, err := client.Get("http://worker/events" + query)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	sc := bufio.NewScanner(resp.Body)
	return func() (e busEvent, ok bool) {
		if !sc.Scan() {
			return e, false
		}
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			t.Fatal(err)
		}
		return e, true
	}
}

func TestSocketEvents(t *testing.T) {
	c := newBus()
	client, _ := startSocket(t, c)
	// Before anyone listens: only the end of the job is worth telling later.
	_ = c.Publish("events.job.a", []byte(`{"jobId":"a","status":"running"}`))
	_ = c.Publish("events.job.a", []byte(`{"jobId":"a","status":"completed"}`))
	next := readEvents(t, client, "")
	if e, ok := next(); !ok || !e.Replay || !strings.Contains(string(e.Data), "completed") {
		t.Fatalf("replayed end: %+v %v", e, ok)
	}
	_ = c.Publish("events.vm.started", []byte(`{"name":"x"}`))
	if e, _ := next(); e.Replay || e.Subject != "events.vm.started" {
		t.Fatalf("live event: %+v", e)
	}
	// Logs go to their own reader, and stop when nobody reads them.
	logs := readEvents(t, client, "?subject=_INBOX.logs.1")
	if err := c.Publish("_INBOX.logs.1", []byte(`{"line":"hi"}`)); err != nil {
		t.Fatal(err)
	}
	if e, _ := logs(); string(e.Data) != `{"line":"hi"}` {
		t.Fatalf("log line: %+v", e)
	}
	if c.Publish("_INBOX.logs.2", []byte(`{}`)) == nil {
		t.Fatal("a stream without a reader took a line")
	}
}

// A backend that does not keep up is cut off, never waited for.
func TestSlowSubscriberIsDropped(t *testing.T) {
	var h eventHub
	s := h.subscribe("")
	for range subscriberBuffer + 1 {
		_ = h.publish("events.vm.started", []byte(`{}`))
	}
	select {
	case <-s.gone:
	default:
		t.Fatal("still subscribed")
	}
}

func TestSocketJobs(t *testing.T) {
	client, q := startSocket(t, newBus())
	resp, err := client.Post("http://worker/jobs/root.fs.copy", "", strings.NewReader(`{"jobId":"j1"}`))
	if err != nil || resp.StatusCode != http.StatusAccepted {
		t.Fatalf("%v %v", resp, err)
	}
	resp, err = client.Get("http://worker/jobs")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	if strings.TrimSpace(string(b)) != `{"ids":["j1"]}` || len(spooled(t, q.dir)) != 1 {
		t.Fatalf("jobs: %s", b)
	}
	resp, _ = client.Post("http://worker/jobs/root.sys.reboot", "", strings.NewReader(`{"jobId":"j2"}`))
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("a request was queued as a job: %d", resp.StatusCode)
	}
}

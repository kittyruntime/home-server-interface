package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	nats "github.com/nats-io/nats.go"
	"golang.org/x/sys/unix"
)

var reLinuxUsername = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// ── Message envelopes ─────────────────────────────────────────────────────────

// taskMsg is the payload published by the backend for async jobs.
type taskMsg struct {
	JobID         string `json:"jobId"`
	LinuxUsername string `json:"linuxUsername"`
	Path          string `json:"path"`
	ParentPath    string `json:"parentPath"`
	Name          string `json:"name"`
	Src           string `json:"src"`
	OnConflict    string `json:"onConflict"` // copy/move: rename | replace | skip
	DstDir        string `json:"dstDir"`
	NewName       string `json:"newName"`
	DestFile      string `json:"destFile"`
	TempFile      string `json:"tempFile"`
	MtimeMs       int64  `json:"mtimeMs"`
	ExpectedSha   string `json:"expectedSha"`
	Mode          string `json:"mode"`
	Owner         string `json:"owner"`
	Group         string `json:"group"`

	// AllowedRoot scopes Path/ParentPath/Src/DestFile/TempFile to a
	// directory (the caller's "Place"). DstAllowedRoot scopes DstDir
	// separately since copy/move can cross two different places. Empty
	// means unrestricted (admin operations).
	AllowedRoot    string   `json:"allowedRoot"`
	DstAllowedRoot string   `json:"dstAllowedRoot"`
	Paths          []string `json:"paths"`
	PlanID         string   `json:"planId"`
	Direction      string   `json:"direction"`
	Source         string   `json:"source"`
	Destination    string   `json:"destination"`
	RemoteHost     string   `json:"remoteHost"`
	RemoteUser     string   `json:"remoteUser"`
	RemotePort     int      `json:"remotePort"`
	SSHKeyPath     string   `json:"sshKeyPath"`
	DeleteExtra    bool     `json:"deleteExtra"`
	Compress       bool     `json:"compress"`
	BandwidthLimit int      `json:"bandwidthLimit"`
	Excludes       []string `json:"excludes"`
}

// syncMsg is the payload for request-reply operations.
type syncMsg struct {
	LinuxUsername string `json:"linuxUsername"`
	Path          string `json:"path"`
	AllowedRoot   string `json:"allowedRoot"`
}

// syncResponse wraps a successful result for request-reply.
type syncResponse struct {
	Ok     bool        `json:"ok"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
	Code   string      `json:"code,omitempty"`
}

// jobEvent is what the worker publishes back to the backend.
type jobEvent struct {
	JobID  string      `json:"jobId"`
	Status string      `json:"status"` // running | progress | completed | failed
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
	// status "progress": bytes done out of the total measured at the start.
	Progress *progressInfo `json:"progress,omitempty"`
}

// ── Helpers ───────────────────────────────────────────────────────────────────

func replyOk(nc *nats.Conn, replySubject string, result interface{}) {
	data, _ := json.Marshal(syncResponse{Ok: true, Result: result})
	_ = nc.Publish(replySubject, data)
}

func replyErr(nc *nats.Conn, replySubject string, e *fsError) {
	logReplyError(replySubject, e)
	data, _ := json.Marshal(syncResponse{Ok: false, Error: e.Message, Code: e.Code})
	_ = nc.Publish(replySubject, data)
}

// jobStarts records when each async job was received, for duration logging.
var jobStarts sync.Map

// publishEvent sends a job event; tests swap it to record what is sent.
var publishEvent = func(nc *nats.Conn, subject string, data []byte) error {
	return nc.Publish(subject, data)
}

// jobStarted logs an async job, remembers its start time and tells the
// backend it is running, so the Activity panel can tell it from a queued one.
func jobStarted(nc *nats.Conn, subject, jobID, linuxUser string) {
	jobStarts.Store(jobID, time.Now())
	logger.Info("job received", "subject", subject, "jobId", jobID, "linuxUser", linuxUser)
	data, _ := json.Marshal(jobEvent{JobID: jobID, Status: "running"})
	if err := publishEvent(nc, fmt.Sprintf("events.job.%s", jobID), data); err != nil {
		log.Printf("publish running event for job %s: %v", jobID, err)
	}
}

func publishJobResult(nc *nats.Conn, jobID, status string, result interface{}, errMsg string) {
	attrs := []any{"jobId", jobID, "status", status}
	if start, ok := jobStarts.LoadAndDelete(jobID); ok {
		attrs = append(attrs, "durationMs", time.Since(start.(time.Time)).Milliseconds())
	}
	if status == "failed" {
		logger.Warn("job failed", append(attrs, "error", errMsg)...)
	} else {
		logger.Info("job finished", attrs...)
	}
	event := jobEvent{JobID: jobID, Status: status, Result: result, Error: errMsg}
	data, _ := json.Marshal(event)
	subject := fmt.Sprintf("events.job.%s", jobID)
	if err := publishEvent(nc, subject, data); err != nil {
		log.Printf("publish event for job %s: %v", jobID, err)
	}
}

// resolveUserCtx resolves a linuxUsername to a userCtx, or returns the zero
// value (uid=0) if the username is empty, meaning the op runs as root.
func resolveUserCtx(username string) (userCtx, error) {
	if username == "" {
		logger.Warn("file operation runs as root: no Linux user was given")
		return userCtx{uid: 0, gid: 0, gids: []int{0}}, nil
	}
	return resolveUser(username)
}

func withUser(username string, fn func() error) error {
	ctx, err := resolveUserCtx(username)
	if err != nil {
		return err
	}
	if ctx.uid == 0 {
		return fn()
	}
	return runAsUser(ctx, fn)
}

// ── JetStream stream setup ────────────────────────────────────────────────────

var taskSubjects = []string{
	// Filesystem operations
	"root.fs.mkdir",
	"root.fs.touch",
	"root.fs.copy",
	"root.fs.move",
	"root.fs.rename",
	"root.fs.delete",
	"root.fs.finalize",
	"root.fs.chmod",
	"root.fs.chown",
	"root.fs.zip",
	"root.fs.unzip",
	// Container (Docker) operations
	"root.container.composeUp",
	"root.container.composeStop",
	"root.container.composeRestart",
	"root.container.composeDown",
}

func ensureStream(js nats.JetStreamContext) error {
	cfg := &nats.StreamConfig{
		Name:      "TASKS",
		Subjects:  taskSubjects,
		Retention: nats.WorkQueuePolicy,
	}
	_, err := js.AddStream(cfg)
	if err != nil && err.Error() != "nats: stream name already in use" {
		// Try updating in case config changed
		if _, uerr := js.UpdateStream(cfg); uerr != nil {
			return fmt.Errorf("ensure stream: %w", err)
		}
	}
	return nil
}

// ensureConsumer deletes the durable pull consumer if its filter subject is
// stale (e.g. "root.fs.*") so that PullSubscribe can recreate it with the
// broader "root.>" filter that covers both FS and Docker subjects.
func ensureConsumer(js nats.JetStreamContext) {
	info, err := js.ConsumerInfo("TASKS", "root-worker")
	if err != nil {
		return // doesn't exist yet: PullSubscribe will create it
	}
	if info.Config.FilterSubject == "root.fs.*" {
		log.Println("Migrating pull consumer filter from root.fs.* to root.>")
		if err := js.DeleteConsumer("TASKS", "root-worker"); err != nil {
			log.Printf("warn: delete old consumer: %v", err)
		}
	}
}

// Async jobs run on serial lanes, so a copy that takes hours does not hold
// back an app start. The lanes live in this process on purpose: the JetStream
// consumer stays "root-worker" on "root.>", because the consumer outlives the
// worker and the previous release, which a rollback starts again, cannot
// subscribe to any other.
//
// Creating a folder or an empty file has its own lane: it only adds a new
// name, so it depends on no long file job queued before it, and it must not
// wait behind one (an upload's finalize hashes the whole file). Renames,
// moves and deletes stay on the file lane, where their order against copies
// and uploads in progress still matters.
const (
	fileLane = iota
	containerLane
	createLane
	jobLaneCount
)

func jobLane(subject string) int {
	switch {
	case strings.HasPrefix(subject, "root.container."):
		return containerLane
	case subject == "root.fs.mkdir" || subject == "root.fs.touch":
		return createLane
	}
	return fileLane
}

// maxJobsInFlight bounds the jobs fetched and not finished: a backlog on one
// lane stops fetching at some point rather than growing without limit.
const maxJobsInFlight = 16

// jobHeartbeat renews a fetched job's ack deadline (JetStream's default 30s,
// which the consumer keeps), so a job that runs or waits for its lane for
// longer is not redelivered.
const jobHeartbeat = 10 * time.Second

// keepInProgress tells JetStream the job is still ours until stop is called.
func keepInProgress(msg *nats.Msg) (stop func()) {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(jobHeartbeat)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				_ = msg.InProgress()
			}
		}
	}()
	return func() { close(done) }
}

// runJobs fetches jobs and hands each to its lane, which handles them one at
// a time in order. It returns once fetch reports the connection closed.
func runJobs(fetch func() ([]*nats.Msg, error), handle func(*nats.Msg)) {
	type job struct {
		msg  *nats.Msg
		stop func()
	}
	slots := make(chan struct{}, maxJobsInFlight)
	var lanes [jobLaneCount]chan job
	for i := range lanes {
		lanes[i] = make(chan job, maxJobsInFlight)
		go func(lane <-chan job) {
			for j := range lane {
				handle(j.msg)
				j.stop()
				<-slots
			}
		}(lanes[i])
	}
	for {
		slots <- struct{}{}
		msgs, err := fetch()
		if err != nil {
			<-slots
			if err == nats.ErrTimeout {
				continue
			}
			if err == nats.ErrConnectionClosed {
				return
			}
			log.Printf("fetch error: %v", err)
			time.Sleep(time.Second)
			continue
		}
		if len(msgs) == 0 {
			<-slots
			continue
		}
		// fetch asks for one job, so one slot covers it.
		for _, msg := range msgs {
			lanes[jobLane(msg.Subject)] <- job{msg, keepInProgress(msg)}
		}
	}
}

// ── Request-reply handlers ────────────────────────────────────────────────────

// maxUploadOffset bounds WriteAt targets to the backend's own upload ceiling
// (MAX_CHUNKS = 131072 chunks of 2 MiB = 256 GiB) so a forged offset cannot
// create a multi-terabyte sparse file that the serial finalize job would
// then hash for hours.
const maxUploadOffset = int64(131072) * 2 * 1024 * 1024

// handleWriteChunk writes a single upload chunk at its byte offset directly
// into <destDir>/.upload-<uploadId>.part as the target user. Metadata arrives
// in the "X-Meta" NATS header; raw binary in msg.Data. Retried chunks rewrite
// the same offset, which is harmless.
func handleWriteChunk(nc *nats.Conn, msg *nats.Msg) {
	type chunkMeta struct {
		UploadID      string `json:"uploadId"`
		Offset        int64  `json:"offset"`
		DestDir       string `json:"destDir"`
		LinuxUsername string `json:"linuxUsername"`
		AllowedRoot   string `json:"allowedRoot"`
	}

	metaJSON := msg.Header.Get("X-Meta")
	if metaJSON == "" {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "missing X-Meta header"})
		return
	}
	var meta chunkMeta
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad X-Meta: " + err.Error()})
		return
	}
	// uploadId becomes part of a filename: never let it carry path segments.
	if meta.UploadID == "" || strings.ContainsAny(meta.UploadID, "/\\") || strings.Contains(meta.UploadID, "..") {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "invalid uploadId"})
		return
	}
	if meta.Offset < 0 {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "negative offset"})
		return
	}
	if meta.Offset > maxUploadOffset {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "offset exceeds maximum upload size"})
		return
	}
	if fsErr := validateScoped(meta.DestDir, meta.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}

	partName := ".upload-" + meta.UploadID + ".part"
	data := msg.Data

	var fsErr *fsError
	if err := withUser(meta.LinuxUsername, func() error {
		dirFD, err := openScopedDirectory(meta.DestDir, meta.AllowedRoot)
		if err != nil {
			return err
		}
		defer unix.Close(dirFD)
		// 0664 so the finalized upload lands group-writable (with umask 0002).
		f, err := openRegularNoFollowAt(dirFD, partName, unix.O_CREAT|unix.O_WRONLY, 0664)
		if err != nil {
			return err
		}
		if _, err := f.WriteAt(data, meta.Offset); err != nil {
			f.Close()
			return err
		}
		// Close errors matter here: on some filesystems ENOSPC only
		// surfaces at close, and an acked chunk must be durably written.
		return f.Close()
	}); err != nil {
		fsErr = toFsErr(err)
	}
	if fsErr == nil {
		uploadStaging.note(meta.DestDir, meta.UploadID)
	}

	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, map[string]bool{"ok": true})
}

func handleList(nc *nats.Conn, msg *nats.Msg) {
	var req syncMsg
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	var entries []listEntry
	var fsErr *fsError
	if err := withUser(req.LinuxUsername, func() error {
		entries, fsErr = doList(req.Path)
		if fsErr != nil {
			return fsErr
		}
		return nil
	}); err != nil {
		if fe, ok := err.(*fsError); ok {
			replyErr(nc, msg.Reply, fe)
		} else {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		}
		return
	}
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, entries)
}

func handleStat(nc *nats.Conn, msg *nats.Msg) {
	var req syncMsg
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	var result *statResult
	var fsErr *fsError
	if err := withUser(req.LinuxUsername, func() error {
		result, fsErr = doStat(req.Path)
		if fsErr != nil {
			return fsErr
		}
		return nil
	}); err != nil {
		if fe, ok := err.(*fsError); ok {
			replyErr(nc, msg.Reply, fe)
		} else {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		}
		return
	}
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, result)
}

type diskUsageReq struct {
	Path        string `json:"path"`
	AllowedRoot string `json:"allowedRoot"`
}

func handleDiskUsage(nc *nats.Conn, msg *nats.Msg) {
	var req diskUsageReq
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	result, fsErr := doDiskUsage(req.Path)
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, result)
}

func handleDisks(nc *nats.Conn, msg *nats.Msg) {
	result, fsErr := doListDisks()
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, result)
}

func handleRead(nc *nats.Conn, msg *nats.Msg) {
	var req syncMsg
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	var data []byte
	var fsErr *fsError
	if err := withUser(req.LinuxUsername, func() error {
		data, fsErr = doRead(req.Path)
		if fsErr != nil {
			return fsErr
		}
		return nil
	}); err != nil {
		if fe, ok := err.(*fsError); ok {
			replyErr(nc, msg.Reply, fe)
		} else {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		}
		return
	}
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	// For binary reads, we reply with raw bytes directly (not JSON-wrapped).
	// The backend handles binary replies specially for the download route.
	_ = nc.Publish(msg.Reply, data)
}

type readChunkReq struct {
	Path          string `json:"path"`
	Offset        int64  `json:"offset"`
	Length        int    `json:"length"`
	LinuxUsername string `json:"linuxUsername"`
	AllowedRoot   string `json:"allowedRoot"`
}

// replyChunkErr replies to a root.fs.read-chunk request with an error,
// marked via the X-Chunk-Error header so the backend can tell it apart
// from a raw-bytes success reply (read-chunk's success body is arbitrary
// file content, unlike replyErr's JSON-bodied callers, so the error can't
// be distinguished by content alone).
func replyChunkErr(nc *nats.Conn, replySubject string, e *fsError) {
	data, _ := json.Marshal(syncResponse{Ok: false, Error: e.Message, Code: e.Code})
	h := nats.Header{}
	h.Set("X-Chunk-Error", "1")
	_ = nc.PublishMsg(&nats.Msg{Subject: replySubject, Data: data, Header: h})
}

func handleReadChunk(nc *nats.Conn, msg *nats.Msg) {
	var req readChunkReq
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyChunkErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyChunkErr(nc, msg.Reply, fsErr)
		return
	}
	var data []byte
	var fsErr *fsError
	if err := withUser(req.LinuxUsername, func() error {
		data, fsErr = doReadChunk(req.Path, req.Offset, req.Length)
		if fsErr != nil {
			return fsErr
		}
		return nil
	}); err != nil {
		if fe, ok := err.(*fsError); ok {
			replyChunkErr(nc, msg.Reply, fe)
		} else {
			replyChunkErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		}
		return
	}
	if fsErr != nil {
		replyChunkErr(nc, msg.Reply, fsErr)
		return
	}
	// Raw bytes, not JSON-wrapped, same convention as handleRead. May be
	// shorter than req.Length (EOF) or empty (offset at/past EOF); neither
	// is an error, the caller's stat-derived end offset is authoritative.
	_ = nc.Publish(msg.Reply, data)
}

// zipBuildSem caps concurrent zip builds so an unauthenticated share-zip route
// can't be used to pin an unbounded number of OS threads / CPU at once.
var zipBuildSem = make(chan struct{}, 2)

// handleZipTemp builds a zip of a shared directory into the temp dir (with a
// hard disk guard) and returns its path + size. The backend streams it out via
// read-chunk and then removes it via rm-temp.
func handleZipTemp(nc *nats.Conn, msg *nats.Msg) {
	select {
	case zipBuildSem <- struct{}{}:
		defer func() { <-zipBuildSem }()
	default:
		replyErr(nc, msg.Reply, &fsError{Code: "BUSY", Message: "too many archives building; try again shortly"})
		return
	}
	var req struct {
		Path          string `json:"path"`
		LinuxUsername string `json:"linuxUsername"`
		AllowedRoot   string `json:"allowedRoot"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	var zipPath string
	var size int64
	var fsErr *fsError
	if err := withUser(req.LinuxUsername, func() error {
		zipPath, size, fsErr = doZipToTemp(req.Path)
		if fsErr != nil {
			return fsErr
		}
		return nil
	}); err != nil {
		if fe, ok := err.(*fsError); ok {
			replyErr(nc, msg.Reply, fe)
		} else {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		}
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"path": zipPath, "size": size})
}

// handleRmTemp removes a share zip built by zip-temp. It refuses any path that
// isn't one of our own archives directly in the temp dir.
func handleRmTemp(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if !isShareTempPath(req.Path) {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "refusing to remove non-temp path"})
		return
	}
	if err := os.Remove(req.Path); err != nil && !os.IsNotExist(err) {
		replyErr(nc, msg.Reply, mapOsErr(err))
		return
	}
	replyOk(nc, msg.Reply, map[string]bool{"ok": true})
}

func handleMkdirp(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Path string `json:"path"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad request: " + err.Error()})
		return
	}
	if req.Path == "" {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "path required"})
		return
	}
	if err := os.MkdirAll(req.Path, 0755); err != nil {
		replyErr(nc, msg.Reply, toFsErr(err))
		return
	}
	replyOk(nc, msg.Reply, map[string]bool{"ok": true})
}

func handleLinuxUserCreate(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Username string `json:"username"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad request"})
		return
	}
	if !reLinuxUsername.MatchString(req.Username) {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "invalid linux username: must match ^[a-z_][a-z0-9_-]{0,31}$"})
		return
	}
	out, err := command("useradd", "-M", "-s", "/sbin/nologin", req.Username).CombinedOutput()
	if err != nil {
		if x, ok := err.(*exec.ExitError); ok && x.ExitCode() == 9 {
			// exit 9 = user already exists, treat as success
			replyOk(nc, msg.Reply, map[string]any{"ok": true, "existed": true})
			return
		}
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: cmdErrMessage(out, err)})
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"ok": true})
}

type linuxUserInfo struct {
	Username    string   `json:"username"`
	LinuxExists bool     `json:"linuxExists"`
	Uid         int      `json:"uid,omitempty"`
	Gid         int      `json:"gid,omitempty"`
	Groups      []string `json:"groups,omitempty"`
	SambaExists bool     `json:"sambaExists"`
}

// handleLinuxUserInfo reports the real OS-level account state for a batch of HSI
// usernames (read-only, no mutation). HSI's own database only ever records that it
// *wants* a Linux/Samba account to exist for a user (see user.service.ts's
// syncSystemPassword); this is the one place that reports what the OS actually
// has, so the identity status view can show a mismatch instead of assuming sync
// always worked.
func handleLinuxUserInfo(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Usernames []string `json:"usernames"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "bad request"})
		return
	}

	sambaSet := make(map[string]bool)
	for _, n := range sambaAccountNames() {
		sambaSet[n] = true
	}

	results := make([]linuxUserInfo, 0, len(req.Usernames))
	for _, username := range req.Usernames {
		r := linuxUserInfo{Username: username, SambaExists: sambaSet[username]}
		if u, err := user.Lookup(username); err == nil {
			r.LinuxExists = true
			if uid, err := strconv.Atoi(u.Uid); err == nil {
				r.Uid = uid
			}
			if gid, err := strconv.Atoi(u.Gid); err == nil {
				r.Gid = gid
			}
			if gids, err := u.GroupIds(); err == nil {
				for _, gidStr := range gids {
					if g, err := user.LookupGroupId(gidStr); err == nil {
						r.Groups = append(r.Groups, g.Name)
					} else {
						r.Groups = append(r.Groups, gidStr)
					}
				}
			}
		}
		results = append(results, r)
	}
	replyOk(nc, msg.Reply, map[string]any{"users": results})
}

type searchMsg struct {
	LinuxUsername string `json:"linuxUsername"`
	Path          string `json:"path"`
	AllowedRoot   string `json:"allowedRoot"`
	Query         string `json:"query"`
	// Limit (1 to 500, 500 when unset) and BudgetMs (the walk stops after it,
	// with what it found) keep a search as you type short.
	Limit    int `json:"limit"`
	BudgetMs int `json:"budgetMs"`
}

type searchResult struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

const maxSearchResults = 500

// searchTree finds the names under root containing query (any case), hidden
// ones left out, until limit results or the deadline.
func searchTree(root, query string, limit int, deadline time.Time) []searchResult {
	if limit <= 0 || limit > maxSearchResults {
		limit = maxSearchResults
	}
	queryLower := strings.ToLower(query)
	results := []searchResult{}
	n := 0
	_ = filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil // skip unreadable entries
		}
		if n++; n%256 == 0 && !deadline.IsZero() && time.Now().After(deadline) {
			return filepath.SkipAll
		}
		name := info.Name()
		// skip hidden files/dirs
		if strings.HasPrefix(name, ".") && p != root {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if p == root {
			return nil // skip root itself
		}
		if strings.Contains(strings.ToLower(name), queryLower) {
			results = append(results, searchResult{Path: p, Name: name, IsDir: info.IsDir(), Size: info.Size()})
			if len(results) >= limit {
				return filepath.SkipAll
			}
		}
		return nil
	})
	return results
}

func handleSearch(nc *nats.Conn, msg *nats.Msg) {
	var req searchMsg
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if req.Query == "" {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "query is required"})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	var deadline time.Time
	if req.BudgetMs > 0 {
		deadline = time.Now().Add(time.Duration(req.BudgetMs) * time.Millisecond)
	}
	// Walked as the user: a folder its Linux account cannot read is skipped,
	// so no name in it shows, even inside a Place it may read.
	var results []searchResult
	if err := withUser(req.LinuxUsername, func() error {
		results = searchTree(req.Path, req.Query, req.Limit, deadline)
		return nil
	}); err != nil {
		replyErr(nc, msg.Reply, mapOsErr(err))
		return
	}
	replyOk(nc, msg.Reply, results)
}

// ── JetStream task handler ────────────────────────────────────────────────────

func handleTask(nc *nats.Conn, msg *nats.Msg) {
	// Route container subjects to the docker handler.
	subj := msg.Subject
	if strings.HasPrefix(subj, "root.container.") {
		handleDockerTask(nc, msg, subj)
		return
	}

	var task taskMsg
	if err := json.Unmarshal(msg.Data, &task); err != nil {
		log.Printf("malformed task: %v", err)
		_ = msg.Term()
		return
	}

	subject := msg.Subject
	// A job cancelled while it waited for its lane never runs (nor shows as
	// running); a running one sees ctx cancelled (copy, move, zip and unzip
	// check it).
	ctx, done, cancelled := jobCancels.begin(task.JobID)
	defer done()
	if cancelled {
		logger.Info("job cancelled before it started", "subject", subject, "jobId", task.JobID)
		_ = msg.Term()
		publishJobResult(nc, task.JobID, "failed", nil, errCancelled.Message)
		return
	}
	jobStarted(nc, subject, task.JobID, task.LinuxUsername)

	var result interface{}
	var fsErr *fsError

	switch subject {
	case "root.fs.mkdir":
		// Also scope the joined target so a Name containing ".." can't be
		// used to escape AllowedRoot via the parent's own valid prefix.
		fsErr = validatePathsScoped(task.AllowedRoot, task.ParentPath, filepath.Join(task.ParentPath, task.Name))
		if fsErr == nil {
			var res *mkdirResult
			err := withUser(task.LinuxUsername, func() error {
				res, fsErr = doMkdir(task.ParentPath, task.Name)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = res
		}

	case "root.fs.touch":
		// Same scoping rationale as root.fs.mkdir above.
		fsErr = validatePathsScoped(task.AllowedRoot, task.ParentPath, filepath.Join(task.ParentPath, task.Name))
		if fsErr == nil {
			var res *touchResult
			err := withUser(task.LinuxUsername, func() error {
				res, fsErr = doTouch(task.ParentPath, task.Name)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = res
		}

	case "root.fs.copy":
		fsErr = validatePathsScoped(task.AllowedRoot, task.Src)
		if fsErr == nil {
			fsErr = validatePathsScoped(task.DstAllowedRoot, task.DstDir)
		}
		if fsErr == nil {
			var res *copyResult
			err := withUser(task.LinuxUsername, func() error {
				// Measured as the user: no size of what they cannot read.
				pctx, stopProgress := trackProgress(ctx, nc, task.JobID, treeSize(ctx, task.Src))
				defer stopProgress()
				res, fsErr = doCopy(pctx, task.Src, task.DstDir, task.OnConflict)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = res
		}

	case "root.fs.move":
		fsErr = validatePathsScoped(task.AllowedRoot, task.Src)
		if fsErr == nil {
			fsErr = validatePathsScoped(task.DstAllowedRoot, task.DstDir)
		}
		if fsErr == nil {
			var res *moveResult
			err := withUser(task.LinuxUsername, func() error {
				res, fsErr = doMove(ctx, task.Src, task.DstDir, task.OnConflict)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = res
		}

	case "root.fs.rename":
		fsErr = validatePathsScoped(task.AllowedRoot, task.Path, filepath.Join(filepath.Dir(task.Path), task.NewName))
		if fsErr == nil {
			var res *renameResult
			err := withUser(task.LinuxUsername, func() error {
				res, fsErr = doRename(task.Path, task.NewName)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = res
		}

	case "root.fs.delete":
		fsErr = validatePathsScoped(task.AllowedRoot, task.Path)
		if fsErr == nil {
			err := withUser(task.LinuxUsername, func() error {
				fsErr = doDelete(task.Path)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = map[string]bool{"ok": true}
		}

	case "root.fs.finalize":
		// tempFile and destFile live in the same destination directory,
		// so they share AllowedRoot.
		fsErr = validatePathsScoped(task.AllowedRoot, task.DestFile, task.TempFile)
		if fsErr == nil {
			err := withUser(task.LinuxUsername, func() error {
				fsErr = doFinalize(task.TempFile, task.DestFile, task.AllowedRoot, task.ExpectedSha, task.MtimeMs)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			if fsErr == nil {
				result = map[string]bool{"ok": true}
			}
		}

	case "root.fs.chmod":
		// chmod runs as root, no impersonation.
		fsErr = validatePaths(task.Path)
		if fsErr == nil {
			fsErr = doChmod(task.Path, task.Mode)
			result = map[string]bool{"ok": true}
		}

	case "root.fs.chown":
		// chown runs as root, no impersonation.
		fsErr = validatePaths(task.Path)
		if fsErr == nil {
			fsErr = doChown(task.Path, task.Owner, task.Group)
			result = map[string]bool{"ok": true}
		}

	case "root.fs.zip":
		allPaths := append(task.Paths, task.DstDir)
		fsErr = validatePathsScoped(task.AllowedRoot, allPaths...)
		if fsErr == nil {
			err := withUser(task.LinuxUsername, func() error {
				pctx, stopProgress := trackProgress(ctx, nc, task.JobID, treeSize(ctx, task.Paths...))
				defer stopProgress()
				fsErr = doZip(pctx, task.Paths, task.DstDir, task.Name)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = map[string]bool{"ok": true}
		}

	case "root.fs.unzip":
		fsErr = validatePathsScoped(task.AllowedRoot, task.Src)
		if fsErr == nil {
			fsErr = validatePathsScoped(task.DstAllowedRoot, task.DstDir)
		}

		if fsErr == nil {
			err := withUser(task.LinuxUsername, func() error {
				pctx, stopProgress := trackProgress(ctx, nc, task.JobID, zipContentSize(task.Src))
				defer stopProgress()
				fsErr = doUnzip(pctx, task.Src, task.DstDir)
				if fsErr != nil {
					return fsErr
				}
				return nil
			})
			if err != nil {
				fsErr = toFsErr(err)
			}
			result = map[string]bool{"ok": true}
		}

	default:
		log.Printf("unknown subject: %s", subject)
		_ = msg.Term()
		return
	}

	if fsErr != nil && fsErr.Code == "EACCES" && strings.HasPrefix(subject, "root.fs.") {
		fsErr.Message += permissionContext(permissionTargetDir(task), task.LinuxUsername)
	}
	if fsErr != nil {
		// A failed job is a completed attempt: never redeliver it. Retrying
		// behind the UI's back would publish several results, and could replay
		// a half-done copy/move or overlap a later manual/scheduled rsync.
		_ = msg.Term()
		publishJobResult(nc, task.JobID, "failed", nil, fsErr.Message)
	} else {
		_ = msg.Ack()
		publishJobResult(nc, task.JobID, "completed", result, "")
	}
}

func validatePaths(paths ...string) *fsError {
	for _, p := range paths {
		if err := validatePath(p); err != nil {
			return &fsError{Code: "ERR", Message: err.Error()}
		}
	}
	return nil
}

func toFsErr(err error) *fsError {
	if fe, ok := err.(*fsError); ok {
		return fe
	}
	return mapOsErr(err)
}

// ── Main ──────────────────────────────────────────────────────────────────────

func main() {
	// Group-writable by default: files created 0664, dirs 0775, so content in a
	// setgid share dir (group hsi-share) is writable by any write-user. Explicit
	// perms elsewhere (0644 config files) are unaffected: a mask only clears bits.
	syscall.Umask(int(workerCreateMask))

	// `hsi-worker maintenance`: scheduled disk checks, run by
	// hsi-maintenance.timer without NATS or the backend.
	if len(os.Args) > 1 && os.Args[1] == "maintenance" {
		os.Exit(runMaintenanceCLI())
	}
	// `hsi-worker backup run|check|restore`: versioned backups (#15), run by
	// the hsi-backup@ units without NATS or the backend.
	if len(os.Args) > 1 && os.Args[1] == "backup" {
		os.Exit(runBackupCLI(os.Args[2:]))
	}
	// `hsi-worker setup-token`: a new first-run setup link (#12).
	if len(os.Args) > 1 && os.Args[1] == "setup-token" {
		os.Exit(runSetupTokenCLI(os.Args[2:]))
	}
	// `hsi-worker tls ...`: managed HTTPS (#12), used by the installer and for recovery.
	if len(os.Args) > 1 && os.Args[1] == "tls" {
		os.Exit(runTLSCLI(os.Args[2:]))
	}
	// `hsi-worker storage diff`: how each volume differs from its description.
	if len(os.Args) > 1 && os.Args[1] == "storage" {
		os.Exit(runStorageCLI(os.Args[2:]))
	}
	// `hsi-worker plan preview <op> <input-json>` and
	// `hsi-worker plan apply <op> <input-json> <fingerprint>`: the same plans
	// as root.plan.*, from a shell (debugging, tests).
	if len(os.Args) > 1 && os.Args[1] == "plan" {
		os.Exit(runPlanCLI(os.Args[2:]))
	}
	// `hsi-worker update ...`: safe updates (#9a), used by the update-apply unit,
	// the installer and the admin (`sudo hsi-worker update rollback`).
	if len(os.Args) > 1 && os.Args[1] == "update" {
		os.Exit(runUpdateCLI(os.Args[2:]))
	}
	// `hsi-worker volumes`: state of every HSI data volume (remounting one
	// that came back), usable without the backend.
	if len(os.Args) > 1 && os.Args[1] == "volumes" {
		vols, err := volumeStatuses()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		b, _ := json.MarshalIndent(vols, "", "  ")
		fmt.Println(string(b))
		os.Exit(0)
	}

	// An update interrupted midway (installer killed, power cut) is rolled back
	// before the worker connects to NATS. The unit Requires the NATS service, so a
	// NATS that no longer starts keeps the worker, and this recovery, from running:
	// `sudo hsi-worker update rollback` is then the way back.
	recoverInterrupted()
	// Encrypted datasets whose key HSI keeps: unlocked and mounted at startup.
	go loadKeptZfsKeys()
	// Encrypted volumes whose key HSI keeps: opened and mounted at startup.
	go openKeptLuks()
	// LVM snapshots a stopped worker left mounted for a browse or a copy.
	cleanupLvmSnapMounts()

	natsURL := getenv("NATS_URL", "nats://127.0.0.1:4222")
	natsUser := getenv("NATS_USER", "worker")
	natsPass := getenv("NATS_PASS", "worker-dev")

	nc, err := nats.Connect(natsURL,
		nats.UserInfo(natsUser, natsPass),
		nats.ReconnectWait(5*time.Second),
		nats.MaxReconnects(-1),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) {
			log.Printf("NATS disconnected: %v", err)
		}),
		nats.ReconnectHandler(func(_ *nats.Conn) {
			log.Println("NATS reconnected")
		}),
	)
	if err != nil {
		log.Fatalf("NATS connect: %v", err)
	}
	defer nc.Drain()
	log.Printf("Connected to NATS at %s", natsURL)

	// Missing volume guard (#3): boot options and immutable mount points.
	prepareVolumes()
	backfillDescriptions(time.Now())
	// Versioned backups (#15): timers matching backup.json, whatever a failure left.
	syncBackupTimers()

	js, err := nc.JetStream()
	if err != nil {
		log.Fatalf("JetStream: %v", err)
	}

	if err := ensureStream(js); err != nil {
		log.Fatalf("Stream setup: %v", err)
	}

	ensureConsumer(js)

	// ── Request-reply subscriptions (sync ops) ─────────────────────────────
	for subj, handler := range map[string]func(*nats.Conn, *nats.Msg){
		"root.health":                    handleRootHealth,
		"root.update.status":             handleUpdateStatus,
		"root.tls.status":                handleTLSStatus,
		"root.widget.command":            handleWidgetCommand,
		"root.tls.issue":                 handleTLSIssue,
		"root.proxy.status":              handleProxyStatus,
		"root.proxy.routes":              handleProxyRoutes,
		"root.backup.status":             handleBackupStatus,
		"root.backup.runs":               handleBackupRuns,
		"root.backup.runNow":             handleBackupRunNow,
		"root.backup.checkNow":           handleBackupCheckNow,
		"root.backup.snapshots":          handleBackupSnapshots,
		"root.backup.ls":                 handleBackupLs,
		"root.backup.password":           handleBackupPassword,
		"root.backup.restoreStatus":      handleBackupRestoreStatus,
		"root.backup.migrate":            handleBackupMigrate,
		"root.backup.migrationDismiss":   handleBackupMigrationDismiss,
		"root.fs.list":                   handleList,
		"root.fs.stat":                   handleStat,
		"root.fs.diskusage":              handleDiskUsage,
		"root.fs.details":                handleDetails,
		"root.fs.thumb":                  handleThumb,
		"root.fs.readable":               handleReadable,
		"root.fs.versions":               handleFsVersions,
		"root.fs.versionsAvailable":      handleFsVersionsAvailable,
		"root.fs.versionLs":              handleFsVersionLs,
		"root.fs.versionRestore":         handleFsVersionRestore,
		"root.fs.trash":                  handleTrash,
		"root.fs.read":                   handleRead,
		"root.sys.disks":                 handleDisks,
		"root.sys.blockdevices":          handleBlockDevices,
		"root.sys.lvm.info":              handleLvmInfo,
		"root.sys.smart":                 handleSmartInfo,
		"root.volume.luks":               handleLuksList,
		"root.volume.quotas":             handleVolumeQuotas,
		"root.zfs.userspace":             handleZfsUserspace,
		"root.fs.quota":                  handleFsQuota,
		"root.sys.diskPower":             handleDiskPower,
		"root.zfs.replication.list":      handleZfsReplicationList,
		"root.zfs.replication.run":       handleZfsReplicationRun,
		"root.sys.tools":                 handleHostTools,
		"root.sys.maintenance.get":       handleMaintenanceGet,
		"root.sys.maintenance.set":       handleMaintenanceSet,
		"root.sys.maintenance.runNow":    handleMaintenanceRunNow,
		"root.sys.expansions":            handleExpansions,
		"root.storage.descriptions":      handleStorageDescriptions,
		"root.setup.verify":              handleSetupVerify,
		"root.setup.consume":             handleSetupConsume,
		"root.system.identity":           handleSystemIdentity,
		"root.net.status":                handleNetworkStatus,
		"root.firewall.status":           handleFirewallStatus,
		"root.firewall.confirm":          handleFirewallDecision(true),
		"root.firewall.rollback":         handleFirewallDecision(false),
		"root.net.confirm":               handleNetworkCheckpoint("CheckpointDestroy"),
		"root.net.rollback":              handleNetworkCheckpoint("CheckpointRollback"),
		"root.config.staging":            handleConfigStaging,
		"root.config.export":             handleConfigExport,
		"root.config.unpack":             handleConfigUnpack,
		"root.config.check":              handleConfigCheck,
		"root.config.apply":              handleConfigApply,
		"root.config.secretsKey":         handleConfigSecretsKey,
		"root.config.secretsRestore":     handleConfigSecretsRestore,
		"root.sys.expansions.retry":      handleExpansionRetry,
		"root.sys.expansions.ack":        handleExpansionAck,
		"root.sys.import.scan":           handleImportScan,
		"root.zfs.list":                  handleZfsList,
		"root.zfs.import.scan":           handleZfsImportScan,
		"root.zfs.snapshots":             handleZfsSnapshots,
		"root.mount.remote.list":         handleRemoteMounts,
		"root.lvm.snapshots":             handleLvmSnapshots,
		"root.lvm.snapshot.ls":           handleLvmSnapshotLs,
		"root.zfs.snapshot.ls":           handleZfsSnapshotLs,
		"root.docker.status":             handleDockerStatus,
		"root.sys.port.check":            handleCheckPort,
		"root.sys.reboot":                handleHostReboot,
		"root.storage.volumes":           handleVolumes,
		"root.removable.list":            handleRemovableList,
		"root.removable.settings":        handleRemovableSettings,
		"root.vm.list":                   handleVMList,
		"root.vm.stats":                  handleVMStats,
		"root.vm.vnc":                    handleVMVNC,
		"root.vm.isos":                   handleVMISOs,
		"root.vm.caps":                   handleVMCaps,
		"root.plan.preview":              handlePlanPreview,
		"root.plan.apply":                handlePlanApply,
		"root.fs.read-chunk":             handleReadChunk,
		"root.fs.write-chunk":            handleWriteChunk,
		"root.fs.zip-temp":               handleZipTemp,
		"root.fs.rm-temp":                handleRmTemp,
		cancelSubject:                    serveCancel,
		"root.container.listAll":         handleDockerListAll,
		"root.container.stats":           handleDockerStats,
		"root.container.logs":            handleDockerLogs,
		"root.container.logs.stop":       handleDockerLogsStop,
		"root.container.composeValidate": handleDockerComposeValidate,
		"root.fs.mkdirp":                 handleMkdirp,
		"root.linux.user.create":         handleLinuxUserCreate,
		"root.linux.user.info":           handleLinuxUserInfo,
		"root.fs.search":                 handleSearch,
		"root.sharing.checkPrereqs":      handleSharingCheckPrereqs,
		"root.sharing.sync":              handleSharingSync,
		"root.sharing.placeAccess":       handleSharingPlaceAccess,
		"root.sharing.preparePlace":      handleSharingPreparePlace,
		"root.sharing.diag":              handleSharingDiag,
		"root.sharing.setPassword":       handleSharingSetPassword,
		"root.sharing.status":            handleSharingStatus,
		"root.sharing.events":            handleSharingEvents,
		"root.sharing.service":           handleSharingService,
		"root.sharing.serviceAction":     handleSharingServiceAction,
		"root.sharing.disconnect":        handleSharingDisconnect,
		"root.sharing.discovery":         handleSharingDiscovery,
		"root.sharing.nfs":               handleSharingNfs,
		"root.sharing.sftp":              handleSharingSftp,
		"root.process.list":              handleProcessList,
		"root.process.kill":              handleProcessKill,
	} {
		h, s := handler, subj // capture
		if _, err := nc.Subscribe(subj, func(msg *nats.Msg) { serveSync(nc, s, h, msg) }); err != nil {
			log.Fatalf("subscribe %s: %v", subj, err)
		}
	}

	// Periodically clear orphaned share archives (safety net for a build whose
	// caller timed out or disconnected before rm-temp ran).
	startStagingSweep()
	refreshProxyOnStart()
	startProxyCertWatch()
	go func() {
		sweepShareTemps(2 * time.Hour)
		t := time.NewTicker(30 * time.Minute)
		defer t.Stop()
		for range t.C {
			sweepShareTemps(2 * time.Hour)
		}
	}()

	// USB drives: announced when plugged in, mounted on their own when the
	// admin asked for it, released when pulled without eject.
	removablePublish = func(subject string, payload any) {
		if b, err := json.Marshal(payload); err == nil {
			_ = nc.Publish(subject, b)
		}
	}
	go watchRemovable(3 * time.Second)

	// Virtual machines: started, stopped and crashed, as libvirt says.
	vmPublish = removablePublish
	go watchVMs(5 * time.Second)

	// HSI's firewall lets the apps of this server in, whatever their network.
	go watchFirewallApps(2 * time.Second)

	// Expansions waiting for a reshape to end (#7).
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for now := range t.C {
			storageTick(now)
		}
	}()

	// ── JetStream pull consumer (async jobs) ──────────────────────────────
	sub, err := js.PullSubscribe("root.>", "root-worker",
		nats.BindStream("TASKS"),
		nats.MaxDeliver(3),
		nats.AckExplicit(),
	)
	if err != nil {
		log.Fatalf("pull subscribe: %v", err)
	}

	go runJobs(func() ([]*nats.Msg, error) {
		return sub.Fetch(1, nats.MaxWait(5*time.Second))
	}, func(msg *nats.Msg) { handleTask(nc, msg) })

	log.Println("worker ready")

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Println("Shutting down")
}

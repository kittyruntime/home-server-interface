package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
)

// Jobs the backend hands over (copies, app starts, ...). Each is a file in
// jobsDir until it ends, so a worker that stops midway runs it again at its
// next start, in the same order.

func jobsDir() string { return envOr("HSI_JOBS_DIR", "/var/lib/hsi/jobs") }

// maxJobRuns is how many times a job starts before it is given up: one that
// takes the worker down with it must not do so forever.
const maxJobRuns = 3

// The ids of jobs that ended, kept to recognise one sent twice.
const rememberedJobs = 1000

var reJobID = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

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

// Async jobs run on serial lanes, so a copy that takes hours does not hold
// back an app start.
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

type queuedJob struct {
	ID      string          `json:"id"`
	Subject string          `json:"subject"`
	Runs    int             `json:"runs"`
	Data    json.RawMessage `json:"data"`
	file    string
}

type jobQueue struct {
	dir   string
	mu    sync.Mutex
	wake  *sync.Cond
	seq   uint64
	lanes [jobLaneCount][]*queuedJob
	held  map[string]bool // queued or running
	ended []string
}

// openJobQueue loads the jobs a previous worker left in dir.
func openJobQueue(dir string) (*jobQueue, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir) // sorted by name: the order they came in
	if err != nil {
		return nil, err
	}
	q := &jobQueue{dir: dir, held: map[string]bool{}}
	q.wake = sync.NewCond(&q.mu)
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		if strings.HasSuffix(e.Name(), ".tmp") {
			_ = os.Remove(path) // never accepted
			continue
		}
		j := &queuedJob{file: path}
		b, err := os.ReadFile(path)
		if err == nil {
			err = json.Unmarshal(b, j)
		}
		var seq uint64
		if err == nil {
			_, err = fmt.Sscanf(e.Name(), "%d-", &seq)
		}
		if err == nil {
			err = checkJob(j.Subject, j.ID)
		}
		if err != nil {
			logger.Error("job dropped: its file cannot be read", "file", path, "error", err.Error())
			_ = os.Remove(path)
			continue
		}
		q.seq = max(q.seq, seq)
		q.push(j)
	}
	return q, nil
}

func checkJob(subject, id string) error {
	if !slices.Contains(taskSubjects, subject) {
		return fmt.Errorf("unknown job %q", subject)
	}
	if !reJobID.MatchString(id) {
		return errors.New("invalid job id")
	}
	return nil
}

func (q *jobQueue) push(j *queuedJob) {
	lane := jobLane(j.Subject)
	q.lanes[lane] = append(q.lanes[lane], j)
	q.held[j.ID] = true
	q.wake.Broadcast()
}

// add accepts a job once it is on disk. The same id sent again, by a backend
// that did not hear the answer, is accepted and not run twice.
func (q *jobQueue) add(subject string, data []byte) error {
	var head struct {
		JobID string `json:"jobId"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		return err
	}
	if err := checkJob(subject, head.JobID); err != nil {
		return err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.held[head.JobID] || slices.Contains(q.ended, head.JobID) {
		return nil
	}
	q.seq++
	j := &queuedJob{ID: head.JobID, Subject: subject, Data: data,
		file: filepath.Join(q.dir, fmt.Sprintf("%020d-%s.json", q.seq, head.JobID))}
	if err := j.save(); err != nil {
		return err
	}
	q.push(j)
	return nil
}

func (j *queuedJob) save() error {
	b, err := json.Marshal(j)
	if err != nil {
		return err
	}
	tmp := j.file + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	err = errors.Join(err, f.Sync(), f.Close())
	if err == nil {
		err = os.Rename(tmp, j.file)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return syncJobsDir(filepath.Dir(j.file))
}

func syncJobsDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func (j *queuedJob) remove() {
	if err := os.Remove(j.file); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			logger.Error("could not remove a job from the queue", "jobId", j.ID, "error", err.Error())
		}
		return
	}
	// On disk now: a power cut must not bring back a job that ran.
	_ = syncJobsDir(filepath.Dir(j.file))
}

// ids lists the jobs queued or running: the backend gives up the others.
func (q *jobQueue) ids() []string {
	q.mu.Lock()
	defer q.mu.Unlock()
	ids := make([]string, 0, len(q.held))
	for id := range q.held {
		ids = append(ids, id)
	}
	return ids
}

// run starts the lanes; each hands its jobs to handle one at a time, in order.
// giveUp ends a job that was already started maxJobRuns times.
func (q *jobQueue) run(handle func(*busMsg), giveUp func(jobID string)) {
	for lane := range q.lanes {
		go func() {
			for {
				q.runOne(q.next(lane), handle, giveUp)
			}
		}()
	}
}

func (q *jobQueue) next(lane int) *queuedJob {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.lanes[lane]) == 0 {
		q.wake.Wait()
	}
	j := q.lanes[lane][0]
	q.lanes[lane] = q.lanes[lane][1:]
	return j
}

func (q *jobQueue) runOne(j *queuedJob, handle func(*busMsg), giveUp func(jobID string)) {
	if j.Runs >= maxJobRuns {
		j.remove()
		giveUp(j.ID)
	} else {
		j.Runs++
		if err := j.save(); err != nil {
			logger.Warn("could not count the start of a job", "jobId", j.ID, "error", err.Error())
		}
		handle(&busMsg{Subject: j.Subject, Data: j.Data, settle: j.remove})
		j.remove()
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	delete(q.held, j.ID)
	q.ended = append(q.ended, j.ID)
	if len(q.ended) > rememberedJobs {
		q.ended = append([]string(nil), q.ended[len(q.ended)-rememberedJobs:]...)
	}
}

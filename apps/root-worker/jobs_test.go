package main

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestJobLane(t *testing.T) {
	for subject, want := range map[string]int{
		"root.fs.copy":               fileLane,
		"root.fs.finalize":           fileLane,
		"root.fs.rename":             fileLane,
		"root.fs.mkdir":              createLane,
		"root.fs.touch":              createLane,
		"root.container.composeUp":   containerLane,
		"root.container.composeDown": containerLane,
	} {
		if got := jobLane(subject); got != want {
			t.Errorf("%s: lane %d, want %d", subject, got, want)
		}
	}
}

func newQueue(t *testing.T, dir string) *jobQueue {
	t.Helper()
	q, err := openJobQueue(dir)
	if err != nil {
		t.Fatal(err)
	}
	return q
}

// addJob queues subject under an id of its own.
func addJob(t *testing.T, q *jobQueue, subject, id string) {
	t.Helper()
	if err := q.add(subject, []byte(fmt.Sprintf(`{"jobId":%q}`, id))); err != nil {
		t.Fatal(err)
	}
}

func noGiveUp(t *testing.T) func(string) {
	return func(id string) { t.Errorf("job %s given up", id) }
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal(what)
		}
	}
}

// ran records what a queue hands over.
type ran struct {
	mu   sync.Mutex
	subs []string
}

func (r *ran) add(s string) { r.mu.Lock(); r.subs = append(r.subs, s); r.mu.Unlock() }
func (r *ran) list() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.subs)
}

// A file job that never ends holds back later file jobs, not container jobs
// nor new folders, and each lane keeps its order. On the NAS a mkdir took 28s
// behind a 240s finalize.
func TestJobLanes(t *testing.T) {
	q := newQueue(t, t.TempDir())
	for i, s := range []string{"root.fs.finalize", "root.fs.delete", "root.container.composeUp", "root.container.composeStop", "root.fs.mkdir", "root.fs.touch"} {
		addJob(t, q, s, fmt.Sprint("job-", i))
	}
	block := make(chan struct{})
	var files, containers, creates ran
	q.run(func(m *busMsg) {
		if m.Subject == "root.fs.finalize" {
			<-block
		}
		[]*ran{&files, &containers, &creates}[jobLane(m.Subject)].add(m.Subject)
	}, noGiveUp(t))
	waitFor(t, "a running file job held back the other lanes", func() bool {
		return slices.Equal(containers.list(), []string{"root.container.composeUp", "root.container.composeStop"}) &&
			slices.Equal(creates.list(), []string{"root.fs.mkdir", "root.fs.touch"})
	})
	if got := files.list(); len(got) != 0 {
		t.Fatalf("the file lane went past its running job: %v", got)
	}
	close(block)
	waitFor(t, "the file lane did not finish in order", func() bool {
		return slices.Equal(files.list(), []string{"root.fs.finalize", "root.fs.delete"})
	})
	waitFor(t, "ended jobs are still held", func() bool { return len(q.ids()) == 0 })
}

func spooled(t *testing.T, dir string) []string {
	t.Helper()
	m, err := filepath.Glob(filepath.Join(dir, "*"))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// Jobs not finished when the worker stops run at its next start, in order.
func TestJobsSurviveARestart(t *testing.T) {
	dir := t.TempDir()
	q := newQueue(t, dir)
	want := []string{}
	for i := range 12 { // past 9: the order must not be that of the text
		id := fmt.Sprint("job-", i)
		addJob(t, q, "root.fs.copy", id)
		want = append(want, fmt.Sprintf(`{"jobId":%q}`, id))
	}
	// The first starts, and the worker dies with it.
	q.runOneUntilCrash(t)

	again := newQueue(t, dir)
	if len(again.ids()) != 12 {
		t.Fatalf("%d jobs left after the restart, want 12", len(again.ids()))
	}
	var got ran
	again.run(func(m *busMsg) { got.add(string(m.Data)); _ = m.Ack() }, noGiveUp(t))
	waitFor(t, "the jobs did not run again in order", func() bool { return slices.Equal(got.list(), want) })
	waitFor(t, "ended jobs are still on disk", func() bool { return len(spooled(t, dir)) == 0 })
	// The next job comes after those already seen.
	addJob(t, newQueue(t, dir), "root.fs.copy", "later")
}

// runOneUntilCrash starts the first file job and never sees it end.
func (q *jobQueue) runOneUntilCrash(t *testing.T) {
	t.Helper()
	started := make(chan struct{})
	go q.runOne(q.next(fileLane), func(*busMsg) { close(started); select {} }, noGiveUp(t))
	<-started
}

// A job that takes the worker down each time is given up, not run forever.
func TestJobGivenUpAfterThreeCrashes(t *testing.T) {
	dir := t.TempDir()
	addJob(t, newQueue(t, dir), "root.fs.copy", "poison")
	for range maxJobRuns {
		newQueue(t, dir).runOneUntilCrash(t)
	}
	var gaveUp ran
	newQueue(t, dir).run(func(*busMsg) { t.Error("the job ran a fourth time") }, gaveUp.add)
	waitFor(t, "the job was not given up", func() bool { return slices.Equal(gaveUp.list(), []string{"poison"}) })
	if left := spooled(t, dir); len(left) != 0 {
		t.Fatalf("still on disk: %v", left)
	}
}

// A backend that did not hear the answer sends the job again: it runs once.
func TestJobSentTwiceRunsOnce(t *testing.T) {
	q := newQueue(t, t.TempDir())
	addJob(t, q, "root.fs.delete", "same")
	addJob(t, q, "root.fs.delete", "same")
	var got ran
	q.run(func(m *busMsg) { got.add(m.Subject) }, noGiveUp(t))
	waitFor(t, "the job did not end", func() bool { return len(q.ids()) == 0 })
	addJob(t, q, "root.fs.delete", "same")
	time.Sleep(50 * time.Millisecond)
	if n := len(got.list()); n != 1 {
		t.Fatalf("ran %d times", n)
	}
}

func TestJobQueueRefusesAndCleans(t *testing.T) {
	dir := t.TempDir()
	q := newQueue(t, dir)
	for name, job := range map[string][2]string{
		"a request, not a job": {"root.sys.reboot", `{"jobId":"a"}`},
		"no id":                {"root.fs.copy", `{}`},
		"an id with a path":    {"root.fs.copy", `{"jobId":"../../etc/x"}`},
		"not JSON":             {"root.fs.copy", `nope`},
	} {
		if q.add(job[0], []byte(job[1])) == nil {
			t.Errorf("%s was queued", name)
		}
	}
	for name, body := range map[string]string{
		"00000000000000000001-cut.json":   `{"id":"cut","subj`,
		"00000000000000000002-x.json.tmp": `{}`,
		"00000000000000000003-bad.json":   `{"id":"bad","subject":"root.sys.reboot","data":{}}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(newQueue(t, dir).ids()); n != 0 || len(spooled(t, dir)) != 0 {
		t.Fatalf("%d broken jobs kept, files %v", n, spooled(t, dir))
	}
}

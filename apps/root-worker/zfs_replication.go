package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
)

// ── ZFS replication ──────────────────────────────────────────────────────────
// A rule copies a dataset to another dataset, on a pool of this server (a USB
// disk...) or on another ZFS server over SSH. Each run takes a snapshot
// hsi-repl-<rule>-<date> and sends it: in full the first time, then as an
// increment from the last snapshot both sides share (zfs send -i, received
// with -u so the copy is never mounted, -F so it follows the source). An
// encrypted dataset is sent raw (-w): the copy stays encrypted with the
// source's key. When the target shares no snapshot with the source, HSI stops
// rather than overwrite it. The target keeps the latest <keep> copies; the
// source keeps its latest copy, the base of the next increment.
//
// Rules: /etc/hsi/zfs-replication.json. Results: /var/lib/hsi/zfs-replication-state.json.

func zfsReplicationRulesPath() string {
	return envOr("HSI_ZFS_REPLICATION", "/etc/hsi/zfs-replication.json")
}
func zfsReplicationStatePath() string {
	return envOr("HSI_ZFS_REPLICATION_STATE", "/var/lib/hsi/zfs-replication-state.json")
}

type replTarget struct {
	Kind    string `json:"kind"` // local, ssh
	Dataset string `json:"dataset"`
	Host    string `json:"host,omitempty"`
	Port    int    `json:"port,omitempty"`
	User    string `json:"user,omitempty"`
	KeyPath string `json:"keyPath,omitempty"`
}

type replRule struct {
	ID        string     `json:"id"`
	Source    string     `json:"source"`
	Recursive bool       `json:"recursive"`
	Every     string     `json:"every"` // hourly, daily, weekly
	Keep      int        `json:"keep"`
	Enabled   bool       `json:"enabled"`
	Target    replTarget `json:"target"`
}

type replState struct {
	LastRun      string `json:"lastRun,omitempty"`
	LastSuccess  string `json:"lastSuccess,omitempty"`
	Status       string `json:"status,omitempty"` // running, ok, error
	Message      string `json:"message,omitempty"`
	LastSnapshot string `json:"lastSnapshot,omitempty"`
}

var replEvery = map[string]bool{"hourly": true, "daily": true, "weekly": true}

var reReplID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// replPrefix: the short-name prefix of a rule's snapshots.
func replPrefix(id string) string { return "hsi-repl-" + id[:8] + "-" }

func validDatasetName(name string) bool {
	if _, _, _, ok := splitDataset(name); ok {
		return true
	}
	return reZpoolName.MatchString(name)
}

// validateReplRule checks a rule's form; the datasets themselves are checked
// against the pools when it is saved.
func validateReplRule(r replRule) error {
	switch {
	case !reReplID.MatchString(r.ID):
		return errors.New("invalid rule id")
	case !validDatasetName(r.Source):
		return errors.New("invalid source dataset")
	case !replEvery[r.Every]:
		return errors.New("invalid period")
	case r.Keep < 1 || r.Keep > 1000:
		return errors.New("keep between 1 and 1000 copies")
	case !validDatasetName(r.Target.Dataset) || !strings.Contains(r.Target.Dataset, "/"):
		return errors.New("the target is a dataset inside a pool (pool/name)")
	}
	switch r.Target.Kind {
	case "local":
		if r.Target.Dataset == r.Source || strings.HasPrefix(r.Target.Dataset+"/", r.Source+"/") || strings.HasPrefix(r.Source+"/", r.Target.Dataset+"/") {
			return errors.New("the target cannot be the source, inside it, or hold it")
		}
	case "ssh":
		if !backupHost.MatchString(r.Target.Host) || !backupUser.MatchString(r.Target.User) || !inRange(r.Target.Port, 1, 65535) {
			return errors.New("invalid SSH server")
		}
		if err := validSSHKeyPath(r.Target.KeyPath); err != nil {
			return err
		}
	default:
		return errors.New("invalid target kind")
	}
	return nil
}

func loadReplRules() []replRule {
	var rules []replRule
	if b, err := os.ReadFile(zfsReplicationRulesPath()); err == nil {
		_ = json.Unmarshal(b, &rules)
	}
	return rules
}

var replStateMu sync.Mutex

func loadReplState() map[string]replState {
	st := map[string]replState{}
	if b, err := os.ReadFile(zfsReplicationStatePath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	return st
}

func setReplState(id string, f func(*replState)) {
	replStateMu.Lock()
	defer replStateMu.Unlock()
	st := loadReplState()
	s := st[id]
	f(&s)
	st[id] = s
	if b, err := json.MarshalIndent(st, "", "  "); err == nil {
		_ = os.MkdirAll(filepath.Dir(zfsReplicationStatePath()), 0o755)
		_ = writeFileAtomic(zfsReplicationStatePath(), append(b, '\n'), 0o644)
	}
}

// sshArgv: ssh to the target server, the remote command last.
func sshArgv(t replTarget, remote string) []string {
	return []string{"ssh", "-i", t.KeyPath, "-p", strconv.Itoa(t.Port),
		"-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
		"--", t.User + "@" + t.Host, remote}
}

// targetArgv: a zfs command on the target, here or over SSH. The dataset
// names are checked (no character a shell reads), so the remote command line
// is plain words.
func targetArgv(t replTarget, args ...string) []string {
	if t.Kind == "local" {
		return append([]string{"zfs"}, args...)
	}
	return sshArgv(t, "zfs "+strings.Join(args, " "))
}

// sendArgv: the send of cur, from base when there is one (an increment).
func sendArgv(source, base, cur string, recursive, raw bool) []string {
	args := []string{"zfs", "send"}
	if recursive {
		args = append(args, "-R")
	}
	if raw {
		args = append(args, "-w")
	}
	if base != "" {
		args = append(args, "-i", "@"+base)
	}
	return append(args, source+"@"+cur)
}

// receiveArgv: the receive on the target, never mounted; -F on an increment,
// so changes made on the copy since the last run are dropped.
func receiveArgv(t replTarget, incremental bool) []string {
	args := []string{"receive", "-u"}
	if incremental {
		args = append(args, "-F")
	}
	return targetArgv(t, append(args, t.Dataset)...)
}

// latestCommon: the newest of the source's copies (oldest first) that the
// target also holds.
func latestCommon(source, target []string) string {
	on := map[string]bool{}
	for _, s := range target {
		on[s] = true
	}
	for i := len(source) - 1; i >= 0; i-- {
		if on[source[i]] {
			return source[i]
		}
	}
	return ""
}

// pruned: the oldest of names (oldest first) beyond keep.
func pruned(names []string, keep int) []string {
	if len(names) <= keep {
		return nil
	}
	return names[:len(names)-keep]
}

// replSnapshots: the rule's snapshots of a dataset, oldest first, by short name.
func replSnapshots(listing, dataset, prefix string) []string {
	var out []string
	for _, line := range strings.Split(listing, "\n") {
		name := strings.TrimSpace(line)
		ds, short, ok := strings.Cut(name, "@")
		if ok && ds == dataset && strings.HasPrefix(short, prefix) {
			out = append(out, short)
		}
	}
	return out
}

// Seams for tests.
var (
	replOutput = func(argv []string) (string, error) {
		out, err := runArgv(argv)
		if err != nil {
			return "", errors.New(cmdErrMessage(out, err))
		}
		return string(out), nil
	}
	replPipe = runPipe
	replNow  = time.Now
)

// runPipe runs send | receive and reports the first failure with its output.
func runPipe(send, recv []string) error {
	s := exec.Command(send[0], send[1:]...)
	r := exec.Command(recv[0], recv[1:]...)
	pipe, err := s.StdoutPipe()
	if err != nil {
		return err
	}
	r.Stdin = pipe
	var serr, rerr bytes.Buffer
	s.Stderr, r.Stderr, r.Stdout = &serr, &rerr, &rerr
	if err := r.Start(); err != nil {
		return err
	}
	if err := s.Start(); err != nil {
		_ = r.Process.Kill()
		return err
	}
	sendErr := s.Wait()
	recvErr := r.Wait()
	if sendErr != nil {
		return fmt.Errorf("zfs send: %s", strings.TrimSpace(serr.String()+" "+sendErr.Error()))
	}
	if recvErr != nil {
		return fmt.Errorf("zfs receive: %s", strings.TrimSpace(rerr.String()+" "+recvErr.Error()))
	}
	return nil
}

// replicate runs one rule now, whether due or not.
func replicate(r replRule) (string, error) {
	prefix := replPrefix(r.ID)
	enc, err := replOutput([]string{"zfs", "get", "-H", "-o", "value", "encryption", r.Source})
	if err != nil {
		return "", fmt.Errorf("the source %s: %w", r.Source, err)
	}
	raw := strings.TrimSpace(enc) != "off" && strings.TrimSpace(enc) != "-"
	srcList, err := replOutput([]string{"zfs", "list", "-H", "-t", "snapshot", "-o", "name", "-s", "createtxg", "-d", "1", r.Source})
	if err != nil {
		return "", err
	}
	source := replSnapshots(srcList, r.Source, prefix)
	// The target's copies; none when the dataset does not exist yet.
	var target []string
	exists := true
	if _, err := replOutput(targetArgv(r.Target, "list", "-H", "-o", "name", r.Target.Dataset)); err != nil {
		if !strings.Contains(err.Error(), "does not exist") {
			return "", fmt.Errorf("the target: %w", err)
		}
		exists = false
	} else {
		tl, err := replOutput(targetArgv(r.Target, "list", "-H", "-t", "snapshot", "-o", "name", "-s", "createtxg", "-d", "1", r.Target.Dataset))
		if err != nil {
			return "", fmt.Errorf("the target: %w", err)
		}
		target = replSnapshots(tl, r.Target.Dataset, prefix)
	}
	base := ""
	if exists {
		base = latestCommon(source, target)
		if base == "" {
			return "", fmt.Errorf("%s already exists and shares no copy with %s: HSI does not overwrite it. Rename or delete it to start over", r.Target.Dataset, r.Source)
		}
	}
	// Two runs in the same second get -2, -3...: copies are ordered by
	// createtxg, never by name.
	cur := prefix + replNow().UTC().Format("20060102-150405")
	for i, stem := 2, cur; slices.Contains(source, cur); i++ {
		cur = fmt.Sprintf("%s-%d", stem, i)
	}
	snap := []string{"zfs", "snapshot"}
	if r.Recursive {
		snap = append(snap, "-r")
	}
	if _, err := replOutput(append(snap, r.Source+"@"+cur)); err != nil {
		return "", err
	}
	if err := replPipe(sendArgv(r.Source, base, cur, r.Recursive, raw), receiveArgv(r.Target, base != "")); err != nil {
		// The snapshot of a failed send is not a base: the next run starts from the last good one.
		destroy := []string{"zfs", "destroy"}
		if r.Recursive {
			destroy = append(destroy, "-r")
		}
		_, _ = replOutput(append(destroy, r.Source+"@"+cur))
		return "", err
	}
	// The source keeps its latest copy; the target its latest <keep>.
	for _, old := range pruned(append(source, cur), 1) {
		destroy := []string{"zfs", "destroy"}
		if r.Recursive {
			destroy = append(destroy, "-r")
		}
		if _, err := replOutput(append(destroy, r.Source+"@"+old)); err != nil {
			logger.Warn("replication: could not delete an old source copy", "snapshot", r.Source+"@"+old, "error", err.Error())
		}
	}
	for _, old := range pruned(append(target, cur), r.Keep) {
		args := []string{"destroy"}
		if r.Recursive {
			args = append(args, "-r")
		}
		if _, err := replOutput(targetArgv(r.Target, append(args, r.Target.Dataset+"@"+old)...)); err != nil {
			logger.Warn("replication: could not delete an old copy on the target", "snapshot", r.Target.Dataset+"@"+old, "error", err.Error())
		}
	}
	return cur, nil
}

// replLock keeps one run of a rule at a time, across the worker and the
// hourly timer: a lock file per rule.
func replLock(id string) (func(), bool) {
	dir := envOr("HSI_ZFS_REPLICATION_LOCKS", "/run/hsi/replication")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, false
	}
	f, err := os.OpenFile(filepath.Join(dir, id+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, false
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, false
	}
	return func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN); f.Close() }, true
}

// runReplRule runs a rule under its lock and records the outcome.
func runReplRule(r replRule) (string, error) {
	unlock, ok := replLock(r.ID)
	if !ok {
		return "", errReplBusy
	}
	defer unlock()
	now := replNow().UTC().Format(time.RFC3339)
	setReplState(r.ID, func(s *replState) { s.Status, s.LastRun, s.Message = "running", now, "" })
	snap, err := replicate(r)
	setReplState(r.ID, func(s *replState) {
		if err != nil {
			s.Status, s.Message = "error", err.Error()
			return
		}
		s.Status, s.Message, s.LastSnapshot, s.LastSuccess = "ok", "", snap, replNow().UTC().Format(time.RFC3339)
	})
	return snap, err
}

var errReplBusy = errors.New("this replication is already running")

// runReplicationRules: the due rules, from the hourly timer.
func runReplicationRules() []taskResult {
	rules := loadReplRules()
	if len(rules) == 0 || !zfsAvailable() {
		return nil
	}
	st := loadReplState()
	now := replNow()
	var out []taskResult
	for _, r := range rules {
		if !r.Enabled || validateReplRule(r) != nil {
			continue
		}
		if last, err := time.Parse(time.RFC3339, st[r.ID].LastSuccess); err == nil && !snapDue(r.Every, last, now) {
			continue
		}
		snap, err := runReplRule(r)
		switch {
		case errors.Is(err, errReplBusy):
			out = append(out, taskResult{Device: r.Source, Status: "skipped", Message: err.Error()})
		case err != nil:
			out = append(out, taskResult{Device: r.Source, Status: "error", Message: err.Error()})
		default:
			out = append(out, taskResult{Device: r.Source + "@" + snap, Status: "started"})
		}
	}
	return out
}

// ── Plans and NATS ───────────────────────────────────────────────────────────

func replRulesStep(next []replRule, summary string) planStep {
	before, _ := os.ReadFile(zfsReplicationRulesPath())
	if next == nil {
		next = []replRule{}
	}
	sort.SliceStable(next, func(i, j int) bool { return next[i].Source < next[j].Source })
	b, _ := json.MarshalIndent(next, "", "  ")
	data := append(b, '\n')
	return planStep{Kind: "update", Target: zfsReplicationRulesPath(), Summary: summary,
		Diff: unifiedDiff(zfsReplicationRulesPath(), string(before), string(data)),
		run: func() (string, error) {
			if err := os.MkdirAll(filepath.Dir(zfsReplicationRulesPath()), 0o755); err != nil {
				return "", err
			}
			return "", writeFileAtomic(zfsReplicationRulesPath(), data, 0o644)
		}}
}

func planZfsReplicationSave(raw json.RawMessage) (*opPlan, *fsError) {
	var r replRule
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, badRequest(err)
	}
	if r.Target.Kind == "ssh" && r.Target.Port == 0 {
		r.Target.Port = 22
	}
	if err := validateReplRule(r); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	if !zfsAvailable() {
		return nil, &fsError{Code: "ERR", Message: "ZFS is not available on this server"}
	}
	ds := zfsSnapshot().Datasets
	if findDataset(ds, r.Source) == nil {
		return nil, &fsError{Code: "ENOENT", Message: r.Source + " does not exist"}
	}
	switch r.Target.Kind {
	case "local":
		pool := strings.SplitN(r.Target.Dataset, "/", 2)[0]
		if findDataset(ds, pool) == nil {
			return nil, &fsError{Code: "ENOENT", Message: "the pool " + pool + " does not exist"}
		}
	case "ssh":
		if _, err := os.Stat(r.Target.KeyPath); err != nil {
			return nil, &fsError{Code: "ERR", Message: "the SSH key " + r.Target.KeyPath + " does not exist"}
		}
		// Reached now, before anything is saved: the key, the known host and zfs there.
		if _, err := replOutput(sshArgv(r.Target, "zfs version")); err != nil {
			return nil, &fsError{Code: "EUNREACHABLE", Message: "the server does not answer with zfs over SSH: " + err.Error()}
		}
	}
	rules := loadReplRules()
	next := []replRule{}
	replaced := false
	for _, x := range rules {
		if x.ID == r.ID {
			next, replaced = append(next, r), true
			continue
		}
		if x.Target.Kind == r.Target.Kind && x.Target.Host == r.Target.Host && x.Target.Dataset == r.Target.Dataset {
			return nil, &fsError{Code: "ERR", Message: "another rule already copies to " + r.Target.Dataset}
		}
		next = append(next, x)
	}
	if !replaced {
		next = append(next, r)
	}
	summary := "Save the replication of " + r.Source + " to " + r.Target.Dataset
	if r.Target.Kind == "ssh" {
		summary += " on " + r.Target.Host
	}
	return &opPlan{Op: "zfs.replication.save", Steps: []planStep{replRulesStep(next, summary)}, Observed: map[string]string{}}, nil
}

func planZfsReplicationRemove(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	rules := loadReplRules()
	next := []replRule{}
	var gone *replRule
	for i := range rules {
		if rules[i].ID == req.ID {
			gone = &rules[i]
			continue
		}
		next = append(next, rules[i])
	}
	if gone == nil {
		return nil, &fsError{Code: "ENOENT", Message: "no such replication"}
	}
	return &opPlan{Op: "zfs.replication.remove", Steps: []planStep{replRulesStep(next,
		"Stop replicating "+gone.Source+". The copies made on "+gone.Target.Dataset+" are kept")}, Observed: map[string]string{}}, nil
}

func handleZfsReplicationList(nc *nats.Conn, msg *nats.Msg) {
	rules := loadReplRules()
	if rules == nil {
		rules = []replRule{}
	}
	replyOk(nc, msg.Reply, map[string]any{"rules": rules, "state": loadReplState()})
}

// handleZfsReplicationRun starts a rule now and answers at once; the outcome
// lands in the state the list reads.
func handleZfsReplicationRun(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	for _, r := range loadReplRules() {
		if r.ID != req.ID {
			continue
		}
		if err := validateReplRule(r); err != nil {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
			return
		}
		unlock, ok := replLock(r.ID)
		if !ok {
			replyErr(nc, msg.Reply, &fsError{Code: "EBUSY", Message: errReplBusy.Error()})
			return
		}
		unlock()
		// Running from the answer on, so a reader never sees the last run's outcome as this one's.
		setReplState(r.ID, func(s *replState) { s.Status, s.Message = "running", "" })
		go func(r replRule) {
			if _, err := runReplRule(r); err != nil && !errors.Is(err, errReplBusy) {
				logger.Warn("replication failed", "source", r.Source, "error", err.Error())
			}
		}(r)
		replyOk(nc, msg.Reply, map[string]any{"started": true})
		return
	}
	replyErr(nc, msg.Reply, &fsError{Code: "ENOENT", Message: "no such replication"})
}

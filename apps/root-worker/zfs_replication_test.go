package main

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

const replID = "0a1b2c3d-0000-4000-8000-000000000001"

func replTestRule() replRule {
	return replRule{ID: replID, Source: "tank/media", Every: "daily", Keep: 3, Enabled: true,
		Target: replTarget{Kind: "local", Dataset: "backup/media"}}
}

func TestValidateReplRule(t *testing.T) {
	if err := validateReplRule(replTestRule()); err != nil {
		t.Fatal(err)
	}
	ssh := replTestRule()
	ssh.Target = replTarget{Kind: "ssh", Dataset: "pool/hsi/media", Host: "nas2.lan", Port: 22, User: "root", KeyPath: "/root/.ssh/hsi_repl"}
	if err := validateReplRule(ssh); err != nil {
		t.Fatal(err)
	}
	for name, f := range map[string]func(*replRule){
		"id":            func(r *replRule) { r.ID = "x" },
		"source":        func(r *replRule) { r.Source = "tank/../x" },
		"every":         func(r *replRule) { r.Every = "monthly" },
		"keep":          func(r *replRule) { r.Keep = 0 },
		"pool target":   func(r *replRule) { r.Target.Dataset = "backup" },
		"same":          func(r *replRule) { r.Target.Dataset = "tank/media" },
		"inside":        func(r *replRule) { r.Target.Dataset = "tank/media/copy" },
		"holds":         func(r *replRule) { r.Target.Dataset = "tank" + "/x"; r.Source = "tank/x/media" },
		"kind":          func(r *replRule) { r.Target.Kind = "ftp" },
		"shell in name": func(r *replRule) { r.Target.Dataset = "backup/a;rm" },
		"ssh host": func(r *replRule) {
			r.Target = replTarget{Kind: "ssh", Dataset: "p/x", Host: "-oProxy", Port: 22, User: "root", KeyPath: "/k"}
		},
		"ssh key": func(r *replRule) {
			r.Target = replTarget{Kind: "ssh", Dataset: "p/x", Host: "h", Port: 22, User: "root", KeyPath: "rel/key"}
		},
	} {
		r := replTestRule()
		f(&r)
		if validateReplRule(r) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestReplCommands(t *testing.T) {
	if got := sendArgv("tank/media", "", "s2", false, false); !reflect.DeepEqual(got, []string{"zfs", "send", "tank/media@s2"}) {
		t.Errorf("full send = %v", got)
	}
	if got := sendArgv("tank/media", "s1", "s2", true, true); !reflect.DeepEqual(got, []string{"zfs", "send", "-R", "-w", "-i", "@s1", "tank/media@s2"}) {
		t.Errorf("incremental raw send = %v", got)
	}
	local := replTarget{Kind: "local", Dataset: "backup/media"}
	if got := receiveArgv(local, true); !reflect.DeepEqual(got, []string{"zfs", "receive", "-u", "-F", "backup/media"}) {
		t.Errorf("local receive = %v", got)
	}
	ssh := replTarget{Kind: "ssh", Dataset: "pool/media", Host: "nas2", Port: 2222, User: "root", KeyPath: "/root/.ssh/k"}
	got := receiveArgv(ssh, false)
	if got[0] != "ssh" || got[len(got)-1] != "zfs receive -u pool/media" || got[len(got)-2] != "root@nas2" || !strings.Contains(strings.Join(got, " "), "-p 2222") {
		t.Errorf("ssh receive = %v", got)
	}
}

func TestReplSnapshotsAndBase(t *testing.T) {
	listing := "tank/media@hsi-daily-20261130-0000\ntank/media@hsi-repl-0a1b2c3d-20261129-010000\ntank/media@hsi-repl-0a1b2c3d-20261130-010000\ntank/media@hsi-repl-ffffffff-20261130-010000\n"
	src := replSnapshots(listing, "tank/media", replPrefix(replID))
	if !reflect.DeepEqual(src, []string{"hsi-repl-0a1b2c3d-20261129-010000", "hsi-repl-0a1b2c3d-20261130-010000"}) {
		t.Fatalf("source copies = %v", src)
	}
	if got := latestCommon(src, []string{"hsi-repl-0a1b2c3d-20261129-010000"}); got != src[0] {
		t.Errorf("base = %q", got)
	}
	if latestCommon(src, []string{"other"}) != "" {
		t.Error("a base was found with nothing in common")
	}
	if got := pruned([]string{"a", "b", "c", "d"}, 3); !reflect.DeepEqual(got, []string{"a"}) {
		t.Errorf("pruned = %v", got)
	}
	if pruned([]string{"a"}, 3) != nil {
		t.Error("pruned below keep")
	}
}

// fakeZfs answers the commands a replication runs, from a small model of two pools.
type fakeZfs struct {
	snaps   map[string][]string // dataset -> short names, oldest first
	exists  map[string]bool
	ran     [][]string
	sendErr error
}

func (f *fakeZfs) output(argv []string) (string, error) {
	f.ran = append(f.ran, argv)
	if argv[0] == "ssh" {
		argv = append([]string{}, strings.Fields(argv[len(argv)-1])...)
	}
	switch {
	case argv[1] == "get":
		return "off\n", nil
	case argv[1] == "list" && contains(argv, "snapshot"):
		ds := argv[len(argv)-1]
		var b strings.Builder
		for _, s := range f.snaps[ds] {
			b.WriteString(ds + "@" + s + "\n")
		}
		return b.String(), nil
	case argv[1] == "list":
		ds := argv[len(argv)-1]
		if !f.exists[ds] {
			return "", errors.New("cannot open '" + ds + "': dataset does not exist")
		}
		return ds + "\n", nil
	case argv[1] == "snapshot":
		ds, s, _ := strings.Cut(argv[len(argv)-1], "@")
		if contains(f.snaps[ds], s) {
			return "", errors.New("cannot create snapshot '" + ds + "@" + s + "': dataset already exists")
		}
		f.snaps[ds] = append(f.snaps[ds], s)
	case argv[1] == "destroy":
		ds, s, _ := strings.Cut(argv[len(argv)-1], "@")
		var keep []string
		for _, x := range f.snaps[ds] {
			if x != s {
				keep = append(keep, x)
			}
		}
		f.snaps[ds] = keep
	}
	return "", nil
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (f *fakeZfs) pipe(send, recv []string) error {
	f.ran = append(f.ran, send, recv)
	if f.sendErr != nil {
		return f.sendErr
	}
	target := recv[len(recv)-1]
	f.exists[target] = true
	cur := strings.SplitN(send[len(send)-1], "@", 2)[1]
	f.snaps[target] = append(f.snaps[target], cur)
	return nil
}

func withFakeZfs(t *testing.T, f *fakeZfs) {
	prevO, prevP, prevN := replOutput, replPipe, replNow
	replOutput, replPipe = f.output, f.pipe
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	replNow = func() time.Time { at = at.Add(time.Hour); return at }
	t.Cleanup(func() { replOutput, replPipe, replNow = prevO, prevP, prevN })
}

func TestReplicateFullThenIncremental(t *testing.T) {
	f := &fakeZfs{snaps: map[string][]string{}, exists: map[string]bool{"tank/media": true}}
	withFakeZfs(t, f)
	r := replTestRule()
	first, err := replicate(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.snaps["backup/media"]) != 1 || f.snaps["backup/media"][0] != first {
		t.Fatalf("target after the first run: %v", f.snaps["backup/media"])
	}
	f.ran = nil
	second, err := replicate(r)
	if err != nil {
		t.Fatal(err)
	}
	var send []string
	for _, a := range f.ran {
		if len(a) > 1 && a[1] == "send" {
			send = a
		}
	}
	if !contains(send, "@"+first) {
		t.Fatalf("the second run is not an increment from %s: %v", first, send)
	}
	// The source keeps its latest copy only.
	if !reflect.DeepEqual(f.snaps["tank/media"], []string{second}) {
		t.Fatalf("source copies: %v", f.snaps["tank/media"])
	}
	for i := 0; i < 4; i++ {
		if _, err := replicate(r); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.snaps["backup/media"]) != 3 {
		t.Fatalf("the target keeps %d copies, want 3", len(f.snaps["backup/media"]))
	}
}

// Two runs in the same second (Run now twice, a run right after the timer's)
// never take the same snapshot name.
func TestReplicateTwiceInTheSameSecond(t *testing.T) {
	f := &fakeZfs{snaps: map[string][]string{}, exists: map[string]bool{"tank/media": true}}
	withFakeZfs(t, f)
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	replNow = func() time.Time { return at }
	r := replTestRule()
	first, err := replicate(r)
	if err != nil {
		t.Fatal(err)
	}
	second, err := replicate(r)
	if err != nil {
		t.Fatal(err)
	}
	if first == second || len(f.snaps["backup/media"]) != 2 {
		t.Fatalf("first %s, second %s, target %v", first, second, f.snaps["backup/media"])
	}
}

func TestReplicateRefusesAForeignTarget(t *testing.T) {
	f := &fakeZfs{snaps: map[string][]string{"backup/media": {"someone-else"}}, exists: map[string]bool{"tank/media": true, "backup/media": true}}
	withFakeZfs(t, f)
	if _, err := replicate(replTestRule()); err == nil || !strings.Contains(err.Error(), "does not overwrite") {
		t.Fatalf("err = %v", err)
	}
	for _, a := range f.ran {
		if a[1] == "snapshot" || a[1] == "send" {
			t.Fatalf("ran %v before refusing", a)
		}
	}
}

func TestReplicateDropsTheSnapshotOfAFailedSend(t *testing.T) {
	f := &fakeZfs{snaps: map[string][]string{}, exists: map[string]bool{"tank/media": true}, sendErr: errors.New("zfs receive: out of space")}
	withFakeZfs(t, f)
	if _, err := replicate(replTestRule()); err == nil {
		t.Fatal("no error")
	}
	if len(f.snaps["tank/media"]) != 0 {
		t.Fatalf("the failed copy stayed: %v", f.snaps["tank/media"])
	}
}

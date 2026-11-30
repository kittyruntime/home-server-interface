package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const lvsJSON = `{"report":[{"lv":[
 {"lv_name":"data","vg_name":"vg0","origin":"","lv_size":"10737418240","data_percent":"","lv_time":"2026-11-01 10:00:00 +0000","lv_attr":"owi-aos---"},
 {"lv_name":"data-hsi-daily-20261126-0300","vg_name":"vg0","origin":"data","lv_size":"1073741824","data_percent":"12.50","lv_time":"2026-11-26 03:00:00 +0000","lv_attr":"swi-a-s---"},
 {"lv_name":"data-hsi-daily-20261127-0300","vg_name":"vg0","origin":"data","lv_size":"1073741824","data_percent":"100.00","lv_time":"2026-11-27 03:00:00 +0000","lv_attr":"SwI-a-s---"},
 {"lv_name":"mine","vg_name":"vg0","origin":"data","lv_size":"1073741824","data_percent":"1.00","lv_time":"2026-11-25 09:00:00 +0000","lv_attr":"swi-a-s---"},
 {"lv_name":"root","vg_name":"ubuntu-vg","origin":"","lv_size":"20000000000","data_percent":"","lv_time":"2026-01-01 00:00:00 +0000","lv_attr":"-wi-ao----"}
]}]}`

func TestParseLvmSnapshots(t *testing.T) {
	s := parseLvmSnapshots([]byte(lvsJSON))
	// Oldest first; the origin and a plain volume are not snapshots.
	if len(s) != 3 || s[0].Short != "mine" || s[1].Name != "vg0/data-hsi-daily-20261126-0300" || s[1].Origin != "vg0/data" || s[1].UsedPct != 12.5 || s[1].Invalid {
		t.Fatalf("%+v", s)
	}
	if !s[2].Invalid {
		t.Errorf("a full snapshot (attr S) is invalid: %+v", s[2])
	}
	if s[1].Created != time.Date(2026, 11, 26, 3, 0, 0, 0, time.UTC).Unix() {
		t.Errorf("created %d", s[1].Created)
	}
}

// lvmHost: vg0/data mounted on /srv/data, 4 GiB free in vg0, ext4, the
// snapshots above; mounts of snapshots go to a fixture folder.
func lvmHost(t *testing.T) (snapDir, live string, ran *[]string) {
	t.Helper()
	prevO, prevR, prevN, prevM, prevU, prevI, prevC := hostOutput, runArgv, zfsNow, lvmSnapMount, lvmSnapUmount, lvmOriginInfo, copyArgv
	t.Cleanup(func() {
		hostOutput, runArgv, zfsNow, lvmSnapMount, lvmSnapUmount, lvmOriginInfo, copyArgv = prevO, prevR, prevN, prevM, prevU, prevI, prevC
	})
	hostOutput = func(name string, args ...string) ([]byte, error) {
		j := strings.Join(args, " ")
		switch {
		case name == "lvs":
			return []byte(lvsJSON), nil
		case name == "vgs" && strings.Contains(j, "vg_free"):
			return []byte(`{"report":[{"vg":[{"vg_name":"vg0","vg_free":"4294967296","vg_extent_size":"4194304"}]}]}`), nil
		}
		return nil, nil
	}
	var r []string
	runArgv = func(argv []string) ([]byte, error) { r = append(r, strings.Join(argv, " ")); return nil, nil }
	zfsNow = func() time.Time { return time.Date(2026, 11, 28, 10, 5, 7, 0, time.Local) }
	live = t.TempDir()
	prevRoots := dataMountRoots
	t.Cleanup(func() { dataMountRoots = prevRoots })
	dataMountRoots = append([]string{filepath.Dir(live) + "/"}, prevRoots...)
	snapDir = t.TempDir()
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(snapDir, "docs"), 0o755))
	must(os.WriteFile(filepath.Join(snapDir, "docs", "a.txt"), []byte("old"), 0o644))
	must(os.Symlink("/etc", filepath.Join(snapDir, "out")))
	must(os.MkdirAll(filepath.Join(live, "docs"), 0o755))
	lvmOriginInfo = func(vg, lv string) (string, string) {
		if vg+"/"+lv == "vg0/data" {
			return live, "ext4"
		}
		if vg+"/"+lv == "ubuntu-vg/root" {
			return "/", "ext4"
		}
		return "", ""
	}
	var mounts atomic.Int32
	lvmSnapMount = func(vg, snap, fstype string) (string, error) { mounts.Add(1); return snapDir, nil }
	lvmSnapUmount = func(dir string) error { mounts.Add(-1); return nil }
	t.Cleanup(func() {
		if mounts.Load() != 0 {
			t.Errorf("a snapshot stayed mounted (%d)", mounts.Load())
		}
	})
	return snapDir, live, &r
}

func TestPlanLvmSnapshotCreate(t *testing.T) {
	_, _, ran := lvmHost(t)
	p, fe := planLvmSnapshotCreate([]byte(`{"lv":"vg0/data","sizePct":10}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	zfsNow = func() time.Time { return time.Date(2026, 11, 28, 10, 5, 9, 0, time.Local) }
	p2, _ := planLvmSnapshotCreate([]byte(`{"lv":"vg0/data","sizePct":10}`))
	if p.fingerprint(nil) != p2.fingerprint(nil) {
		t.Error("the plan changes with the clock")
	}
	if _, err := p.Steps[0].run(); err != nil {
		t.Fatal(err)
	}
	// 10 % of 10 GiB, rounded up to whole 4 MiB extents.
	if strings.Join(*ran, ";") != "lvcreate -s -L 1073741824b -n data-hsi-manual-20261128-100509 vg0/data" {
		t.Errorf("ran %v", *ran)
	}
	for in, why := range map[string]string{
		`{"lv":"vg0/data","sizePct":50}`:       "more than the VG has free",
		`{"lv":"ubuntu-vg/root","sizePct":10}`: "a system volume",
		`{"lv":"vg0/nope","sizePct":10}`:       "a missing volume",
		`{"lv":"vg0/data","sizePct":0}`:        "no size",
		`{"lv":"vg0/../x","sizePct":10}`:       "an invalid name",
		`{"lv":"vg0/mine","sizePct":10}`:       "a snapshot of a snapshot",
	} {
		if _, fe := planLvmSnapshotCreate([]byte(in)); fe == nil {
			t.Errorf("accepted %s (%s)", in, why)
		}
	}
}

func TestPlanLvmSnapshotDestroyAndRollback(t *testing.T) {
	_, live, _ := lvmHost(t)
	p, fe := planLvmSnapshotDestroy([]byte(`{"snapshot":"vg0/mine"}`))
	if fe != nil || commands(p) != "lvremove -y vg0/mine" || !p.Steps[0].Destructive {
		t.Errorf("%v %v", p, fe)
	}
	if _, fe := planLvmSnapshotDestroy([]byte(`{"snapshot":"vg0/data"}`)); fe == nil {
		t.Error("the origin was deleted as a snapshot")
	}
	p, fe = planLvmSnapshotRollback([]byte(`{"snapshot":"vg0/mine"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if got := commands(p); got != "umount "+live+";lvconvert --merge vg0/mine;mount "+live {
		t.Errorf("commands: %s", got)
	}
	if !p.Steps[1].Destructive || p.Steps[2].OnFailure != "warn" {
		t.Errorf("%+v", p.Steps)
	}
	if _, fe := planLvmSnapshotRollback([]byte(`{"snapshot":"vg0/data-hsi-daily-20261127-0300"}`)); fe == nil || !strings.Contains(fe.Message, "full") {
		t.Errorf("rolling back to an invalid (full) snapshot was accepted: %v", fe)
	}
}

func TestLvmSnapshotBrowseAndRestore(t *testing.T) {
	_, live, _ := lvmHost(t)
	e, _, fe := lvmSnapshotLs("vg0/mine", "")
	if fe != nil || len(e) != 2 || e[0].Name != "docs" || e[1].Kind != "link" {
		t.Fatalf("%+v %v", e, fe)
	}
	if _, _, fe := lvmSnapshotLs("vg0/mine", "out"); fe == nil {
		t.Error("a link out of the snapshot was followed")
	}
	p, fe := planLvmSnapshotRestore([]byte(`{"snapshot":"vg0/mine","path":"docs/a.txt"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if _, err := p.Steps[0].run(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 100 && restoreBusy.Load(); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if b, err := os.ReadFile(filepath.Join(live, "docs", "a (restored 2026-11-28 10-05).txt")); err != nil || string(b) != "old" {
		t.Errorf("not restored: %v", err)
	}
}

func TestPlanLvmSnapshotRules(t *testing.T) {
	lvmHost(t)
	prev := lvmSnapshotRulesPath
	t.Cleanup(func() { lvmSnapshotRulesPath = prev })
	lvmSnapshotRulesPath = filepath.Join(t.TempDir(), "lvm-snapshots.json")
	p, fe := planLvmSnapshotRules([]byte(`{"rules":[{"lv":"vg0/data","every":"daily","keep":7,"sizePct":10}]}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if _, err := p.Steps[0].run(); err != nil {
		t.Fatal(err)
	}
	if got := loadLvmSnapRules(); len(got) != 1 || got[0].SizePct != 10 {
		t.Errorf("%+v", got)
	}
	for _, bad := range []string{
		`[{"lv":"vg0/nope","every":"daily","keep":7,"sizePct":10}]`,
		`[{"lv":"vg0/data","every":"yearly","keep":7,"sizePct":10}]`,
		`[{"lv":"vg0/data","every":"daily","keep":0,"sizePct":10}]`,
		`[{"lv":"vg0/data","every":"daily","keep":7,"sizePct":0}]`,
	} {
		if _, fe := planLvmSnapshotRules([]byte(`{"rules":` + bad + `}`)); fe == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestRunLvmSnapshotRules(t *testing.T) {
	_, _, ran := lvmHost(t)
	prev := lvmSnapshotRulesPath
	t.Cleanup(func() { lvmSnapshotRulesPath = prev })
	lvmSnapshotRulesPath = filepath.Join(t.TempDir(), "r.json")
	b, _ := json.Marshal([]lvmSnapRule{{LV: "vg0/data", Every: "daily", Keep: 2, SizePct: 10}})
	if err := os.WriteFile(lvmSnapshotRulesPath, b, 0o644); err != nil {
		t.Fatal(err)
	}
	zfsNow = func() time.Time { return time.Date(2026, 11, 28, 3, 0, 0, 0, time.UTC) }
	t.Logf("results %+v", runLvmSnapshotRules())
	want := "lvcreate -s -L 1073741824b -n data-hsi-daily-" + zfsNow().Format("20060102-1504") + " vg0/data;lvremove -y vg0/data-hsi-daily-20261126-0300"
	if strings.Join(*ran, ";") != want {
		t.Errorf("ran\n%s\nwant\n%s", strings.Join(*ran, ";"), want)
	}
}

func TestMarkLvmRoles(t *testing.T) {
	devs := []BlockDev{{Name: "sdb", Type: "disk", Children: []BlockDev{
		{Name: "vg--x-data-real", Type: "lvm", Children: []BlockDev{{Name: "vg--x-data", Type: "lvm"}, {Name: "vg--x-data--hsi--manual--1", Type: "lvm"}}},
		{Name: "vg--x-data--hsi--manual--1-cow", Type: "lvm", Children: []BlockDev{{Name: "vg--x-data--hsi--manual--1", Type: "lvm"}}},
		{Name: "vg--x-foo--real", Type: "lvm"},
	}}}
	markLvmRoles(devs, map[string]bool{"vg--x-data--hsi--manual--1": true})
	c := devs[0].Children
	if c[0].LvmRole != "internal" || c[0].Children[0].LvmRole != "" || c[0].Children[1].LvmRole != "snapshot" || c[1].LvmRole != "internal" || c[2].LvmRole != "" {
		t.Errorf("%+v", c)
	}
	if got := lvmDmName("vg-x", "data-hsi-manual-1"); got != "vg--x-data--hsi--manual--1" {
		t.Error(got)
	}
}

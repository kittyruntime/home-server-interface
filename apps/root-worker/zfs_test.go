package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func zfsFixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "zfs", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func leaves(v zfsVdev) []zfsVdev {
	if len(v.Children) == 0 {
		return []zfsVdev{v}
	}
	var out []zfsVdev
	for _, c := range v.Children {
		out = append(out, leaves(c)...)
	}
	return out
}

func TestParseZpoolList(t *testing.T) {
	pools := parseZpoolList(zfsFixture(t, "list-2.2.txt"))
	if len(pools) != 2 {
		t.Fatalf("pools = %d, want 2", len(pools))
	}
	p := pools[0]
	if p.Name != "tank" || p.GUID != "1234567890" || p.Size != 8001563222016 || p.Frag != 3 || p.State != "ONLINE" {
		t.Errorf("tank = %+v", p)
	}
	if pools[1].Frag != 0 {
		t.Errorf("a '-' fragmentation reads 0, got %d", pools[1].Frag)
	}
}

func TestParseZpoolStatusMirror(t *testing.T) {
	st := parseZpoolStatus(zfsFixture(t, "status-mirror-2.2.txt"))
	tank, ok := st["tank"]
	if !ok || len(tank.Vdevs) != 1 {
		t.Fatalf("tank = %+v", st)
	}
	m := tank.Vdevs[0]
	if m.Type != "mirror" || m.Name != "mirror-0" || len(m.Children) != 2 {
		t.Fatalf("mirror = %+v", m)
	}
	if l := m.Children[0]; l.Type != "disk" || l.Path != "/dev/disk/by-id/ata-WDC_1-part1" || l.Read+l.Write+l.Checksum != 0 {
		t.Errorf("leaf = %+v", l)
	}
	want := zfsScan{Kind: "scrub", State: "finished", End: "Sun Nov 22 00:24:01 2026"}
	if tank.Scan.Kind != want.Kind || tank.Scan.State != want.State || tank.Scan.End != want.End || tank.Scan.Repaired != 0 || tank.Scan.Errors != 0 {
		t.Errorf("scan = %+v", tank.Scan)
	}
}

func TestParseZpoolStatusDegradedResilver(t *testing.T) {
	tank := parseZpoolStatus(zfsFixture(t, "status-degraded-resilver-2.3.txt"))["tank"]
	ls := leaves(tank.Vdevs[0])
	var unavail, cksum bool
	for _, l := range ls {
		if l.State == "UNAVAIL" && l.Path == "/dev/sdd1" {
			unavail = true
		}
		if l.Path == "/dev/sdc1" && l.Checksum == 12 {
			cksum = true
		}
	}
	if !unavail || !cksum || len(ls) != 4 {
		t.Errorf("leaves = %+v", ls)
	}
	if tank.Vdevs[0].Type != "raidz1" || tank.Vdevs[0].Children[2].Type != "replacing" {
		t.Errorf("types = %s, %s", tank.Vdevs[0].Type, tank.Vdevs[0].Children[2].Type)
	}
	s := tank.Scan
	if s.Kind != "resilver" || s.State != "running" || s.Percent == nil || *s.Percent != 42.5 {
		t.Errorf("scan = %+v", s)
	}
}

func TestParseZpoolStatusMulti(t *testing.T) {
	st := parseZpoolStatus(zfsFixture(t, "status-raidz2-multi.txt"))
	big := st["big"]
	var types []string
	for _, v := range big.Vdevs {
		types = append(types, v.Type)
	}
	if strings.Join(types, ",") != "raidz2,raidz2,log,cache" {
		t.Errorf("top-level types = %v", types)
	}
	if got := big.Vdevs[1].Children[3].Read; got != 1200 {
		t.Errorf("1.2K read errors = %d", got)
	}
	if big.Scan.Errors != 3 || big.Scan.Repaired != 1572864 {
		t.Errorf("scan = %+v", big.Scan)
	}
	solo := st["solo"]
	if len(solo.Vdevs) != 1 || solo.Vdevs[0].Type != "disk" || solo.Scan.Kind != "none" {
		t.Errorf("solo = %+v", solo)
	}
}

func TestParseZfsList(t *testing.T) {
	ds := parseZfsList(zfsFixture(t, "zfs-list.txt"))
	if len(ds) != 4 {
		t.Fatalf("datasets = %d", len(ds))
	}
	m := ds[1]
	if m.Name != "tank/media" || m.Pool != "tank" || m.Used != 2200000000000 || m.Quota != 0 || m.MountPoint != "/tank/media" || !m.Mounted || m.Ratio != 1.31 || m.Compression != "lz4" {
		t.Errorf("tank/media = %+v", m)
	}
	if ds[2].MountPoint != "none" || ds[2].Mounted || ds[2].Quota != 500000000000 || ds[2].Ratio != 1 {
		t.Errorf("tank/vm = %+v", ds[2])
	}
	if ds[3].Quota != 0 {
		t.Errorf("a '-' quota reads 0")
	}
	if ds[0].CanMount != "off" || ds[1].CanMount != "on" || ds[3].CanMount != "noauto" {
		t.Errorf("canmount = %q %q %q", ds[0].CanMount, ds[1].CanMount, ds[3].CanMount)
	}
}

func TestParseZfsListSpaceBreakdown(t *testing.T) {
	line := "tank/media\t1342177280000\t500\t0\t/tank/media\tyes\tlz4\t1.00x\ton\toff\t-\t-\tnone\t858993459200\t322122547200\t107374182400\t53687091200\n"
	ds := parseZfsList(line)
	if len(ds) != 1 {
		t.Fatalf("datasets = %d", len(ds))
	}
	sp := ds[0].Space
	if sp == nil || sp.Dataset != 858993459200 || sp.Snapshots != 322122547200 || sp.Children != 107374182400 || sp.RefReservation != 53687091200 {
		t.Errorf("space = %+v", sp)
	}
	if ds[0].Encrypted {
		t.Errorf("encryption off reads unencrypted")
	}
	if old := parseZfsList(zfsFixture(t, "zfs-list.txt")); old[1].Space != nil {
		t.Errorf("a list without the usedby columns has no breakdown")
	}
}

func TestZfsDatasetIsVolume(t *testing.T) {
	for mp, want := range map[string]bool{"/tank/media": true, "none": false, "legacy": false, "-": false, "": false} {
		if got := zfsDatasetIsVolume(zfsDataset{MountPoint: mp, CanMount: "on"}); got != want {
			t.Errorf("%q: %v, want %v", mp, got, want)
		}
	}
	for _, cm := range []string{"off", "noauto"} {
		if zfsDatasetIsVolume(zfsDataset{MountPoint: "/tank", CanMount: cm}) {
			t.Errorf("canmount=%s is not a volume (a container dataset)", cm)
		}
	}
}

func TestParseZpoolImport(t *testing.T) {
	ps := parseZpoolImport(zfsFixture(t, "import-scan.txt"))
	if len(ps) != 3 {
		t.Fatalf("importable = %d", len(ps))
	}
	if ps[0].OtherHost || !ps[2].OtherHost {
		t.Errorf("a pool last used by another system is flagged: %+v", ps[2])
	}
	b := ps[0]
	if b.Name != "backup" || b.GUID != "987654321" || b.State != "ONLINE" || len(b.Vdevs) != 1 || len(b.Vdevs[0].Children) != 2 {
		t.Errorf("backup = %+v", b)
	}
	if ps[1].State != "UNAVAIL" || !strings.Contains(ps[1].Status, "missing from the system") {
		t.Errorf("old = %+v", ps[1])
	}
}

func TestParseZfsVersion(t *testing.T) {
	if v := parseZfsVersion(zfsFixture(t, "version-2.2.txt")); v != "2.2.2" {
		t.Errorf("2.2: %q", v)
	}
	if v := parseZfsVersion(zfsFixture(t, "version-2.3.txt")); v != "2.3.1" {
		t.Errorf("2.3: %q", v)
	}
}

func TestWholeDiskOf(t *testing.T) {
	links := map[string]string{"/dev/disk/by-id/ata-WDC_1-part1": "/dev/sdb1", "/dev/disk/by-id/ata-WDC_2": "/dev/sdc"}
	resolve := func(p string) (string, error) {
		if r, ok := links[p]; ok {
			return r, nil
		}
		return p, nil
	}
	parents := map[string]string{"sdb1": "sdb", "sdc1": "sdc", "nvme0n1p2": "nvme0n1"}
	parentOf := func(n string) string { return parents[n] }
	for in, want := range map[string]string{
		"/dev/disk/by-id/ata-WDC_1-part1": "sdb",
		"/dev/sdc1":                       "sdc",
		"/dev/nvme0n1p2":                  "nvme0n1",
		"/dev/disk/by-id/ata-WDC_2":       "sdc",
	} {
		if got := wholeDiskOf(in, resolve, parentOf); got != want {
			t.Errorf("%s: %q, want %q", in, got, want)
		}
	}
}

func TestZfsSnapshotUnavailable(t *testing.T) {
	prevA, prevO := zfsAvailable, hostOutput
	t.Cleanup(func() { zfsAvailable, hostOutput = prevA, prevO })
	zfsAvailable = func() bool { return false }
	hostOutput = func(name string, args ...string) ([]byte, error) {
		t.Fatalf("no command may run without ZFS, ran %s", name)
		return nil, nil
	}
	if info := zfsSnapshot(); info.Available || len(info.Pools) != 0 {
		t.Errorf("info = %+v", info)
	}
}

func TestZfsSnapshotFillsDisks(t *testing.T) {
	prevA, prevO, prevR, prevP, prevU := zfsAvailable, hostOutput, zfsResolve, zfsParentOf, zfsUnitStates
	t.Cleanup(func() {
		zfsAvailable, hostOutput, zfsResolve, zfsParentOf, zfsUnitStates = prevA, prevO, prevR, prevP, prevU
	})
	zfsUnitStates = func() string { return "enabled\ndisabled\n" }
	zfsAvailable = func() bool { return true }
	out := map[string]string{
		"zfs version":  "version-2.2.txt",
		"zpool list":   "list-2.2.txt",
		"zpool status": "status-mirror-2.2.txt",
		"zfs list":     "zfs-list.txt",
	}
	hostOutput = func(name string, args ...string) ([]byte, error) {
		return []byte(zfsFixture(t, out[name+" "+args[0]])), nil
	}
	zfsResolve = func(p string) (string, error) {
		return map[string]string{"/dev/disk/by-id/ata-WDC_1-part1": "/dev/sdb1", "/dev/disk/by-id/ata-WDC_2-part1": "/dev/sdc1"}[p], nil
	}
	zfsParentOf = func(n string) string { return strings.TrimSuffix(n, "1") }
	info := zfsSnapshot()
	if !info.Available || !info.Complete || info.Version != "2.2.2" || len(info.Pools) != 2 || len(info.Datasets) != 4 {
		t.Fatalf("info = %+v", info)
	}
	ls := leaves(info.Pools[0].Vdevs[0])
	if ls[0].Disk != "sdb" || ls[1].Disk != "sdc" {
		t.Errorf("disks = %q %q", ls[0].Disk, ls[1].Disk)
	}
	if !info.BootUnits.ImportCache || info.BootUnits.Mount {
		t.Errorf("boot units = %+v", info.BootUnits)
	}
	if info.Pools[0].Scan.Kind != "scrub" {
		t.Errorf("status not attached: %+v", info.Pools[0].Scan)
	}
}

func mountsOf(m map[string][2]string) func(string) (string, bool, bool) {
	return func(mp string) (string, bool, bool) {
		e, ok := m[mp]
		return e[0], e[1] == "ro", ok
	}
}

var tankWatched = []watchedPool{{Name: "tank", GUID: "123", Datasets: []watchedDataset{{Name: "tank/media", MountPoint: "/tank/media"}, {Name: "tank/docs", MountPoint: "/tank/docs"}}}}

func TestZfsGuardIgnoresUnwatched(t *testing.T) {
	pools := []zfsPool{{Name: "other", GUID: "9"}}
	if got := zfsGuardStates(nil, pools, nil, mountsOf(nil)); len(got) != 0 {
		t.Errorf("an unwatched pool is not guarded: %+v", got)
	}
}

func TestZfsGuardMissingPool(t *testing.T) {
	got := zfsGuardStates(tankWatched, nil, nil, mountsOf(nil))
	if len(got) != 2 || got[0].State != "missing" || got[1].State != "missing" || got[0].UUID != "zfs:123:tank/media" || got[0].MountPoint != "/tank/media" {
		t.Errorf("states = %+v", got)
	}
}

func TestZfsGuardWrongAndReadonly(t *testing.T) {
	pools := []zfsPool{{Name: "tank", GUID: "123"}}
	got := zfsGuardStates(tankWatched, pools, nil, mountsOf(map[string][2]string{
		"/tank/media": {"/dev/sdz1", "rw"},
		"/tank/docs":  {"tank/docs", "ro"},
	}))
	if got[0].State != "wrong" || got[1].State != "readonly" {
		t.Errorf("states = %+v", got)
	}
	got = zfsGuardStates(tankWatched, pools, nil, mountsOf(map[string][2]string{"/tank/media": {"tank/media", "rw"}}))
	if got[0].State != "ok" || got[1].State != "missing" {
		t.Errorf("states = %+v", got)
	}
}

func withPoolsFile(t *testing.T, content string) {
	t.Helper()
	prev := zfsPoolsPath
	zfsPoolsPath = filepath.Join(t.TempDir(), "zfs-pools.json")
	t.Cleanup(func() { zfsPoolsPath = prev })
	if content != "" {
		if err := os.WriteFile(zfsPoolsPath, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPlanZfsImportSteps(t *testing.T) {
	withPoolsFile(t, "")
	p, fe := planZfsImport([]byte(`{"guid":"987654321","name":"backup"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if len(p.Steps) != 3 || strings.Join(p.Steps[0].Command, " ") != "zpool import -N -o cachefile=none -d /dev/disk/by-id 987654321 backup" {
		t.Fatalf("the pool is imported without mounting anything first: %+v", p.Steps)
	}
	if !p.Steps[1].Deferred || !strings.Contains(p.Steps[1].Summary, "system folder") {
		t.Errorf("second step checks the mount points before mounting: %+v", p.Steps[1])
	}
	if !p.Steps[2].Deferred || p.Steps[2].Target != zfsPoolsPath {
		t.Errorf("third step = %+v", p.Steps[2])
	}
}

func TestPlanZfsWatchDiff(t *testing.T) {
	withPoolsFile(t, "")
	prevO, prevA, prevU := hostOutput, zfsAvailable, zfsUnitStates
	t.Cleanup(func() { hostOutput, zfsAvailable, zfsUnitStates = prevO, prevA, prevU })
	zfsAvailable = func() bool { return true }
	zfsUnitStates = func() string { return "" }
	hostOutput = func(name string, args ...string) ([]byte, error) {
		switch name + " " + args[0] {
		case "zpool list":
			return []byte(zfsFixture(t, "list-2.2.txt")), nil
		case "zfs list":
			return []byte(zfsFixture(t, "zfs-list.txt")), nil
		}
		return nil, nil
	}
	p, fe := planZfsWatch([]byte(`{"name":"tank"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	d := p.Steps[0].Diff
	if !strings.Contains(d, `"name": "tank"`) || !strings.Contains(d, `"guid": "1234567890"`) || !strings.Contains(d, `"mountPoint": "/tank/media"`) || strings.Contains(d, "tank/vm") || strings.Contains(d, `"mountPoint": "/tank"`+"\n") {
		t.Errorf("diff = %s", d)
	}
	if _, err := p.Steps[0].run(); err != nil {
		t.Fatal(err)
	}
	if w := loadWatchedPools(); len(w) != 1 || w[0].GUID != "1234567890" || len(w[0].Datasets) != 1 {
		t.Errorf("watched = %+v", w)
	}
	u, fe := planZfsUnwatch([]byte(`{"name":"tank"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if _, err := u.Steps[0].run(); err != nil {
		t.Fatal(err)
	}
	if w := loadWatchedPools(); len(w) != 0 {
		t.Errorf("after unwatch: %+v", w)
	}
}

func TestPlanZfsImportRejectsBadInput(t *testing.T) {
	for _, in := range []string{`{"guid":"12a","name":"x"}`, `{"guid":"1","name":"../x"}`, `{"guid":"1","name":""}`} {
		if _, fe := planZfsImport([]byte(in)); fe == nil {
			t.Errorf("%s accepted", in)
		}
	}
	if _, fe := planZfsWatch([]byte(`{"name":"nope"}`)); fe == nil {
		t.Errorf("watching a pool that is not imported is refused")
	}
}

func TestMountPointAllowed(t *testing.T) {
	mounts := map[string]string{"/": "/dev/vda1", "/boot": "/dev/vda2", "/srv/data": "/dev/mapper/data-lv", "/opt/hsi/data": "/dev/vdb1", "/srv/tank": "tank"}
	resolve := func(p string) (string, error) {
		if p == "/srv/link" {
			return "/etc", nil
		}
		return p, nil
	}
	for mp, ok := range map[string]bool{
		"/srv/pool2": true, "/srv/tank/media": true, "/mnt/backup": true, "/media/usb": true, "/tank": true, "/tank/media": true,
		"/srv/data/inner": false, // inside another volume (I1)
		"/":               false, "/etc": false, "/usr/local": false, "/opt": false, "/opt/containers": false, "/var/lib/docker": false,
		"/srv":                  false, // the root of the allowed folders itself
		"/srv/data":             false, // on top of a mounted volume
		"/mnt":                  false,
		"/srv/link":             false, // a link to /etc
		"/other":                false, // a top-level folder that is not the pool's name
		"/srv/../etc":           false,
		"/srv/tank/l/../cron.d": false, // not clean: the kernel would follow l (C1)
		"/srv//x":               false,
		"/srv/x/":               false,
		"/srv/a\tb":             false, // a control character
	} {
		if got := mountPointAllowed(mp, "tank", mounts, resolve); got != ok {
			t.Errorf("%q: allowed %v, want %v", mp, got, ok)
		}
	}
	// A pool named after a system folder gets no folder of its own.
	for _, pool := range []string{"etc", "usr", "srv", "mnt", "media", "opt", "var", "home", "boot"} {
		// (/srv/x stays a data folder whatever the pool is called.)
		inner := pool != "srv" && pool != "mnt" && pool != "media" && mountPointAllowed("/"+pool+"/x", pool, mounts, resolve)
		if mountPointAllowed("/"+pool, pool, mounts, resolve) || inner {
			t.Errorf("pool %q may mount on /%s", pool, pool)
		}
	}
}

// importHost fakes what checkAndMountImported sees and runs: zfs list output,
// the mount table, and the commands, where zfs mount adds a mount.
func importHost(t *testing.T, list string, mountErr bool) *[]string {
	t.Helper()
	prevO, prevR, prevM, prevS := hostOutput, runArgv, zfsMountTable, zfsPathSafe
	t.Cleanup(func() { hostOutput, runArgv, zfsMountTable, zfsPathSafe = prevO, prevR, prevM, prevS })
	table := map[string]string{"/": "/dev/vda1"}
	mps := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(list), "\n") {
		if f := strings.Split(line, "\t"); len(f) == 3 {
			mps[f[0]] = f[1]
		}
	}
	var ran []string
	runArgv = func(argv []string) ([]byte, error) {
		ran = append(ran, strings.Join(argv, " "))
		if len(argv) == 3 && argv[0] == "zfs" && argv[1] == "mount" && !mountErr {
			table[mps[argv[2]]] = argv[2]
		}
		return nil, nil
	}
	hostOutput = func(name string, args ...string) ([]byte, error) {
		if list == "FAIL" {
			return nil, os.ErrNotExist
		}
		return []byte(list), nil
	}
	zfsMountTable = func() map[string]string {
		out := map[string]string{}
		for k, v := range table {
			out[k] = v
		}
		return out
	}
	zfsPathSafe = func(string) bool { return true }
	return &ran
}

const setOff = "zfs set setuid=off devices=off sharenfs=off sharesmb=off "

func TestZfsImportRefusesSystemMountPoints(t *testing.T) {
	ran := importHost(t, "backup\t/backup\ton\nbackup/evil\t/etc\ton\nbackup/off\t/usr\toff\nbackup/vm\tnone\ton\n", false)
	err := checkAndMountImported("backup")
	if err == nil || !strings.Contains(err.Error(), "backup/evil") || strings.Contains(err.Error(), "backup/off") {
		t.Fatalf("err = %v", err)
	}
	if strings.Join(*ran, ";") != "zpool export backup" {
		t.Errorf("an unsafe pool is exported again and nothing is mounted: %v", *ran)
	}
}

func TestZfsImportChecksNoautoDatasets(t *testing.T) {
	ran := importHost(t, "backup\t/backup\ton\nbackup/later\t/etc/cron.d\tnoauto\n", false)
	if err := checkAndMountImported("backup"); err == nil || !strings.Contains(err.Error(), "backup/later") {
		t.Fatalf("a dataset mounted later by hand is checked too: %v", err)
	}
	if strings.Join(*ran, ";") != "zpool export backup" {
		t.Errorf("ran %v", *ran)
	}
}

func TestZfsImportFailsClosedOnOddLines(t *testing.T) {
	for _, list := range []string{
		"backup\t/backup\ton\nbackup/a\t/srv/a\t/../../etc\ton\n", // a tab inside a mount point
		"backup\t/backup\ton\nbackup/a\t/srv/a\tmaybe\n",
		"FAIL",
	} {
		ran := importHost(t, list, false)
		if err := checkAndMountImported("backup"); err == nil {
			t.Errorf("%q: imported", list)
		}
		if len(*ran) == 0 || (*ran)[len(*ran)-1] != "zpool export backup" {
			t.Errorf("%q: not exported again: %v", list, *ran)
		}
	}
}

func TestZfsImportMountsSafely(t *testing.T) {
	ran := importHost(t, "backup\t/backup\ton\nbackup/media\t/backup/media\ton\nbackup/vm\tnone\ton\nbackup/later\t/srv/later\tnoauto\n", false)
	if err := checkAndMountImported("backup"); err != nil {
		t.Fatal(err)
	}
	// backup/later (noauto) gets the same hardening: it can be mounted by hand later.
	want := setOff + "backup;" + setOff + "backup/later;" + setOff + "backup;zfs mount backup;" + setOff + "backup/media;zfs mount backup/media;zpool set cachefile= backup"
	if strings.Join(*ran, ";") != want {
		t.Errorf("ran:\n%s\nwant:\n%s", strings.Join(*ran, ";"), want)
	}
}

func TestZfsImportUndoesAMountThatLandedElsewhere(t *testing.T) {
	ran := importHost(t, "backup\t/backup\ton\n", true)
	if err := checkAndMountImported("backup"); err == nil {
		t.Fatal("a mount missing from the mount table is an error")
	}
	if (*ran)[len(*ran)-1] != "zpool export backup" {
		t.Errorf("ran %v", *ran)
	}
}

func TestZfsImportStopsInTheLoop(t *testing.T) {
	ran := importHost(t, "backup\t/backup\ton\nbackup/media\t/backup/media\ton\n", false)
	zfsPathSafe = func(p string) bool { return p != "/backup/media" }
	if err := checkAndMountImported("backup"); err == nil || !strings.Contains(err.Error(), "backup/media") {
		t.Fatalf("err = %v", err)
	}
	if (*ran)[len(*ran)-1] != "zpool export backup" {
		t.Errorf("a failure in the loop exports the pool again: %v", *ran)
	}
}

func TestPathSafe(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "real", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "real"), filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "open"), 0o777); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(filepath.Join(dir, "open"), 0o777)
	// Tests do not run as root: the owner check reads every folder as root's
	// except one marked as a user's.
	owner := func(p string, fi os.FileInfo) uint32 {
		if strings.HasSuffix(p, "/user") {
			return 1000
		}
		return 0
	}
	if err := os.MkdirAll(filepath.Join(dir, "user"), 0o755); err != nil {
		t.Fatal(err)
	}
	for p, ok := range map[string]bool{
		filepath.Join(dir, "real", "sub", "new"): true,
		filepath.Join(dir, "link", "sub"):        false, // through a link
		filepath.Join(dir, "link"):               false,
		filepath.Join(dir, "open", "x"):          false, // a folder others can write in
		filepath.Join(dir, "user", "x"):          false, // a folder a user owns
	} {
		if got := pathSafeFrom(dir, p, owner); got != ok {
			t.Errorf("%s: safe %v, want %v", p, got, ok)
		}
	}
}

func TestZfsGuardSettles(t *testing.T) {
	g := newZfsGuard()
	st := func(state string) []volumeStatus {
		return []volumeStatus{{MountPoint: "/srv/tank/media", UUID: "zfs:1:tank/media", State: state}}
	}
	if got := g.settle(st("missing")); got[0].State != "ok" {
		t.Errorf("a first missing reading waits for the next check: %s", got[0].State)
	}
	if got := g.settle(st("missing")); got[0].State != "missing" {
		t.Errorf("a second one holds: %s", got[0].State)
	}
	if got := g.settle(st("ok")); got[0].State != "ok" {
		t.Errorf("back: %s", got[0].State)
	}
	if got := g.settle(st("missing")); got[0].State != "ok" {
		t.Errorf("the count starts again after an ok reading: %s", got[0].State)
	}
	if got := g.settle(st("wrong")); got[0].State != "wrong" {
		t.Errorf("wrong is not delayed: %s", got[0].State)
	}
}

func TestZfsGuardKeepsStatesWhenZpoolFails(t *testing.T) {
	g := newZfsGuard()
	watched := tankWatched
	g.settle([]volumeStatus{{MountPoint: "/tank/media", UUID: "zfs:123:tank/media", State: "readonly"}})
	got := g.unknown(watched)
	if len(got) != 2 || got[0].State != "readonly" || got[1].State != "ok" {
		t.Errorf("a failed zpool keeps the last states (ok when never seen): %+v", got)
	}
}

func TestPlanZfsImportForce(t *testing.T) {
	withPoolsFile(t, "")
	p, fe := planZfsImport([]byte(`{"guid":"222","name":"away","force":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if strings.Join(p.Steps[0].Command, " ") != "zpool import -N -o cachefile=none -f -d /dev/disk/by-id 222 away" {
		t.Errorf("forced import: %v", p.Steps[0].Command)
	}
}

func TestParseBootUnits(t *testing.T) {
	if c, m := parseBootUnits("enabled\nenabled\n"); !c || !m {
		t.Errorf("both enabled: %v %v", c, m)
	}
	if c, m := parseBootUnits("disabled\nenabled\n"); c || !m {
		t.Errorf("import-cache disabled: %v %v", c, m)
	}
	if c, m := parseBootUnits(""); c || m {
		t.Errorf("no answer reads disabled: %v %v", c, m)
	}
}

func TestZfsSnapshotIncompleteOnErrors(t *testing.T) {
	prevA, prevO, prevU := zfsAvailable, hostOutput, zfsUnitStates
	t.Cleanup(func() { zfsAvailable, hostOutput, zfsUnitStates = prevA, prevO, prevU })
	zfsAvailable = func() bool { return true }
	zfsUnitStates = func() string { return "" }
	hostOutput = func(name string, args ...string) ([]byte, error) {
		if name+" "+args[0] == "zpool list" {
			return nil, os.ErrDeadlineExceeded
		}
		return nil, nil
	}
	if info := zfsSnapshot(); info.Complete {
		t.Errorf("a failed zpool list is not a complete reading: %+v", info)
	}
}

func TestParseConfigTreeWasPathAndDraid(t *testing.T) {
	st := parseZpoolStatus("  pool: tank\n state: DEGRADED\n  scan: none requested\nconfig:\n\n\tNAME STATE READ WRITE CKSUM\n\ttank DEGRADED 0 0 0\n\t  draid2:4d:1c:6c-0 DEGRADED 0 0 0\n\t    /dev/sdb1 ONLINE 0 0 0\n\t    1234512345 UNAVAIL 0 0 0  was /dev/sdc1\n")
	top := st["tank"].Vdevs[0]
	if top.Type != "draid2" {
		t.Errorf("a dRAID vdev carries its parity: %q", top.Type)
	}
	if l := top.Children[1]; l.Path != "/dev/sdc1" || l.State != "UNAVAIL" {
		t.Errorf("a missing leaf printed as a guid keeps the path it was: %+v", l)
	}
}

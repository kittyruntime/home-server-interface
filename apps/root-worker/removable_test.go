package main

import (
	"path/filepath"
	"strings"
	"testing"
)

const usbLsblk = `{"blockdevices":[
 {"name":"vda","size":21474836480,"type":"disk","fstype":null,"mountpoint":null,"model":null,"serial":null,"label":null,"uuid":null,"rm":false,"tran":null,
  "children":[{"name":"vda1","size":21474836480,"type":"part","fstype":"ext4","mountpoint":"/","model":null,"serial":null,"label":null,"uuid":"r","rm":false,"tran":null}]},
 {"name":"sdb","size":16008609792,"type":"disk","fstype":null,"mountpoint":null,"model":"DataTraveler 3.0","serial":"ABC","label":null,"uuid":null,"rm":true,"tran":"usb",
  "children":[{"name":"sdb1","size":16007561216,"type":"part","fstype":"vfat","mountpoint":null,"model":null,"serial":null,"label":"KINGSTON","uuid":"1234-ABCD","rm":true,"tran":null}]},
 {"name":"sdc","size":500107862016,"type":"disk","fstype":"exfat","mountpoint":"/media/hsi/sdc","model":"Portable","serial":"X1","label":null,"uuid":"AA-BB","rm":"0","tran":"usb"},
 {"name":"sdd","size":64023257088,"type":"disk","fstype":null,"mountpoint":null,"model":"Boot","serial":"B","label":null,"uuid":null,"rm":"1","tran":"usb",
  "children":[{"name":"sdd1","size":64022208512,"type":"part","fstype":"ext4","mountpoint":"/","model":null,"serial":null,"label":null,"uuid":"s","rm":"1","tran":null}]},
 {"name":"sde","size":4000787030016,"type":"disk","fstype":null,"mountpoint":null,"model":"WD","serial":"W","label":null,"uuid":null,"rm":false,"tran":"sata"}
]}`

func TestParseUsbDrivesKeepsUsbAndSkipsSystem(t *testing.T) {
	drives := parseUsbDrives([]byte(usbLsblk), map[string]bool{"sdd": true, "sdd1": true})
	if len(drives) != 2 {
		t.Fatalf("want sdb and sdc, got %+v", drives)
	}
	b := drives[0]
	if b.Name != "sdb" || b.Model != "DataTraveler 3.0" || len(b.Parts) != 1 {
		t.Fatalf("sdb: %+v", b)
	}
	if p := b.Parts[0]; p.Name != "sdb1" || p.FsType != "vfat" || p.Label != "KINGSTON" || p.Path != "/dev/sdb1" || p.MountPoint != "" {
		t.Fatalf("sdb1: %+v", p)
	}
	c := drives[1]
	// A filesystem directly on the disk is its own single part.
	if c.Name != "sdc" || len(c.Parts) != 1 || c.Parts[0].Name != "sdc" || c.Parts[0].MountPoint != "/media/hsi/sdc" {
		t.Fatalf("sdc: %+v", c)
	}
}

func TestParseUsbDrivesBadJSON(t *testing.T) {
	if d := parseUsbDrives([]byte("nope"), nil); len(d) != 0 {
		t.Fatalf("got %+v", d)
	}
}

func TestUsbMountNameSanitizesAndSuffixes(t *testing.T) {
	none := func(string) bool { return false }
	cases := []struct{ label, dev, want string }{
		{"KINGSTON", "sdb1", "KINGSTON"},
		{"My Photos/2024", "sdb1", "My_Photos_2024"},
		{"Cl\u00e9", "sdb1", "Cl_"},
		{"", "sdb1", "sdb1"},
		{"..", "sdb1", "sdb1"},
		{"___", "sdb1", "sdb1"},
	}
	for _, c := range cases {
		if got := usbMountName(c.label, c.dev, none); got != c.want {
			t.Errorf("usbMountName(%q) = %q, want %q", c.label, got, c.want)
		}
	}
	taken := map[string]bool{"KINGSTON": true, "KINGSTON-2": true}
	if got := usbMountName("KINGSTON", "sdc1", func(n string) bool { return taken[n] }); got != "KINGSTON-3" {
		t.Fatalf("got %q", got)
	}
}

func TestUsbMountOptionsPerFs(t *testing.T) {
	cases := []struct {
		fs       string
		ntfs3    bool
		wantType string
		wantOpts string
	}{
		{"vfat", false, "vfat", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"exfat", false, "exfat", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ntfs", true, "ntfs3", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ntfs", false, "ntfs-3g", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ext4", false, "ext4", "nosuid,nodev"},
		{"xfs", false, "xfs", "nosuid,nodev"},
	}
	for _, c := range cases {
		typ, opts := usbMountOptions(c.fs, 1500, c.ntfs3)
		if typ != c.wantType || opts != c.wantOpts {
			t.Errorf("%s: got %s %q", c.fs, typ, opts)
		}
	}
}

func TestRemovableSettingsRoundTripAndDefault(t *testing.T) {
	old := removableSettingsPath
	defer func() { removableSettingsPath = old }()
	removableSettingsPath = filepath.Join(t.TempDir(), "hsi", "removable.json")
	if s := loadRemovableSettings(); s.Automount {
		t.Fatal("automount must default to off")
	}
	if err := saveRemovableSettings(removableSettings{Automount: true}); err != nil {
		t.Fatal(err)
	}
	if s := loadRemovableSettings(); !s.Automount {
		t.Fatal("automount not kept")
	}
}

// usbHost swaps the host reads the USB plans and the watcher use.
type usbHost struct {
	lsblk   string
	mounts  string
	exists  map[string]bool
	ran     [][]string
	events  []string
	removed []string
}

func withUsbHost(t *testing.T, h *usbHost) {
	t.Helper()
	oldL, oldM, oldE, oldR, oldS, oldMem, oldP, oldN, oldG, oldRm, oldW := hostUsbLsblk, hostProcMounts, hostExists, runArgv, hostSystemDevs, hostMemberOf, removablePublish, hostHasNtfs3, hostLookupGroup, hostRemoveDir, hostWriteSys
	t.Cleanup(func() {
		hostUsbLsblk, hostProcMounts, hostExists, runArgv, hostSystemDevs, hostMemberOf, removablePublish, hostHasNtfs3, hostLookupGroup, hostRemoveDir, hostWriteSys = oldL, oldM, oldE, oldR, oldS, oldMem, oldP, oldN, oldG, oldRm, oldW
	})
	hostUsbLsblk = func() ([]byte, error) { return []byte(h.lsblk), nil }
	hostProcMounts = func() string { return h.mounts }
	hostExists = func(p string) bool { return h.exists[p] }
	runArgv = func(argv []string) ([]byte, error) { h.ran = append(h.ran, argv); return nil, nil }
	hostSystemDevs = func() map[string]bool { return map[string]bool{"sdd": true, "sdd1": true} }
	hostMemberOf = func(string) (bool, string) { return false, "" }
	removablePublish = func(subject string, _ any) { h.events = append(h.events, subject) }
	hostHasNtfs3 = func() bool { return true }
	hostLookupGroup = func(string) (int, bool) { return 1500, true }
	hostRemoveDir = func(p string) error { h.removed = append(h.removed, p); return nil }
	hostWriteSys = func(p, v string) error { h.ran = append(h.ran, []string{"write", p, v}); return nil }
	oldMk, oldDirs := hostMkdirAll, hostUsbDirs
	t.Cleanup(func() { hostMkdirAll, hostUsbDirs = oldMk, oldDirs })
	hostMkdirAll = func(string) error { return nil }
	hostUsbDirs = func() []string { return nil }
}

func stepCommands(p *opPlan) []string {
	out := []string{}
	for _, s := range p.Steps {
		out = append(out, strings.Join(s.Command, " "))
	}
	return out
}

func TestPlanRemovableMountVfat(t *testing.T) {
	withUsbHost(t, &usbHost{lsblk: usbLsblk, exists: map[string]bool{"/media/hsi/KINGSTON": true}})
	p, fe := planRemovableMount([]byte(`{"device":"sdb1"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	cmds := stepCommands(p)
	want := "mount -t vfat -o nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113 /dev/sdb1 /media/hsi/KINGSTON-2"
	if len(p.Steps) != 2 || p.Steps[0].Target != "/media/hsi/KINGSTON-2" || cmds[1] != want {
		t.Fatalf("steps: %q", cmds)
	}
	if p.Reply["mountpoint"] != "/media/hsi/KINGSTON-2" {
		t.Fatalf("reply: %v", p.Reply)
	}
	for _, s := range p.Steps {
		if strings.Contains(s.Target, "fstab") || strings.Contains(strings.Join(s.Command, " "), "chattr") {
			t.Fatalf("a USB drive never touches fstab or chattr: %+v", s)
		}
	}
}

func TestPlanRemovableMountRefusals(t *testing.T) {
	withUsbHost(t, &usbHost{lsblk: usbLsblk})
	for dev, code := range map[string]string{"sde": "ERR", "sdd1": "ERR", "vda1": "ERR", "sdc": "EBUSY", "../x": "ERR"} {
		if _, fe := planRemovableMount([]byte(`{"device":"` + dev + `"}`)); fe == nil || fe.Code != code {
			t.Errorf("%s: got %+v, want %s", dev, fe, code)
		}
	}
}

func TestPlanRemovableEject(t *testing.T) {
	h := &usbHost{lsblk: usbLsblk, mounts: "/dev/sdb1 /media/hsi/KINGSTON vfat rw 0 0\n"}
	withUsbHost(t, h)
	h.lsblk = strings.Replace(usbLsblk, `"label":"KINGSTON","uuid":"1234-ABCD","rm":true,"tran":null}`, `"label":"KINGSTON","uuid":"1234-ABCD","rm":true,"tran":null,"mountpoint":"/media/hsi/KINGSTON"}`, 1)
	h.lsblk = strings.Replace(h.lsblk, `"fstype":"vfat","mountpoint":null`, `"fstype":"vfat","mountpoint":"/media/hsi/KINGSTON"`, 1)
	p, fe := planRemovableEject([]byte(`{"disk":"sdb"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("eject failed")
	}
	got := []string{}
	for _, a := range h.ran {
		got = append(got, strings.Join(a, " "))
	}
	want := []string{"sync", "umount /media/hsi/KINGSTON", "write /sys/block/sdb/device/delete 1"}
	if strings.Join(got, "|") != strings.Join(want, "|") || len(h.removed) != 1 || h.removed[0] != "/media/hsi/KINGSTON" {
		t.Fatalf("ran %q removed %q", got, h.removed)
	}
}

func TestPlanRemovableEjectRefusesAVolumeMountedElsewhere(t *testing.T) {
	h := &usbHost{}
	withUsbHost(t, h)
	h.lsblk = strings.Replace(usbLsblk, `"fstype":"vfat","mountpoint":null`, `"fstype":"vfat","mountpoint":"/srv/usb"`, 1)
	if _, fe := planRemovableEject([]byte(`{"disk":"sdb"}`)); fe == nil || fe.Code != "EBUSY" {
		t.Fatalf("got %+v", fe)
	}
	if _, fe := planRemovableEject([]byte(`{"disk":"sde"}`)); fe == nil {
		t.Fatal("a SATA disk is not ejected")
	}
}

func TestRemovableTickAnnouncesAndCleansUp(t *testing.T) {
	h := &usbHost{lsblk: `{"blockdevices":[]}`}
	withUsbHost(t, h)
	state := removableTick(nil, removableSettings{})
	if len(h.events) != 0 {
		t.Fatalf("no event at startup: %v", h.events)
	}
	h.lsblk = usbLsblk
	state = removableTick(state, removableSettings{})
	if strings.Join(h.events, ",") != "events.removable.added,events.removable.added" {
		t.Fatalf("events: %v", h.events)
	}
	// sdc is pulled while mounted: the stale mount goes, with its folder.
	h.events = nil
	h.lsblk = `{"blockdevices":[]}`
	h.mounts = "/dev/sdc /media/hsi/sdc exfat rw 0 0\n"
	h.exists = map[string]bool{}
	removableTick(state, removableSettings{})
	got := []string{}
	for _, a := range h.ran {
		got = append(got, strings.Join(a, " "))
	}
	if strings.Join(got, "|") != "umount -l /media/hsi/sdc" || len(h.removed) != 1 || h.removed[0] != "/media/hsi/sdc" {
		t.Fatalf("ran %q removed %q", got, h.removed)
	}
	if strings.Join(h.events, ",") != "events.removable.removed,events.removable.removed" {
		t.Fatalf("events: %v", h.events)
	}
}

func TestRemovableTickAutomounts(t *testing.T) {
	h := &usbHost{lsblk: `{"blockdevices":[]}`}
	withUsbHost(t, h)
	state := removableTick(nil, removableSettings{Automount: true})
	h.lsblk = usbLsblk
	removableTick(state, removableSettings{Automount: true})
	got := []string{}
	for _, a := range h.ran {
		got = append(got, strings.Join(a, " "))
	}
	// sdb1 is mounted; sdc was already mounted.
	if len(got) != 1 || !strings.HasPrefix(got[0], "mount -t vfat") || !strings.HasSuffix(got[0], "/dev/sdb1 /media/hsi/KINGSTON") {
		t.Fatalf("ran %q", got)
	}
	if !strings.Contains(strings.Join(h.events, ","), "events.removable.mounted") {
		t.Fatalf("events: %v", h.events)
	}
}

func TestCleanupUsbMountsRemovesOnlyUnmountedFolders(t *testing.T) {
	h := &usbHost{mounts: "/dev/sdb1 /media/hsi/KINGSTON vfat rw 0 0\n", exists: map[string]bool{"/dev/sdb1": true}}
	withUsbHost(t, h)
	hostUsbDirs = func() []string { return []string{"/media/hsi/KINGSTON", "/media/hsi/old"} }
	cleanupUsbMounts()
	if len(h.ran) != 0 || strings.Join(h.removed, ",") != "/media/hsi/old" {
		t.Fatalf("ran %q removed %q", h.ran, h.removed)
	}
}

func TestParseUsbDrivesLeavesOutStorageMembers(t *testing.T) {
	lsblk := `{"blockdevices":[
 {"name":"sdf","size":1,"type":"disk","fstype":null,"rm":false,"tran":"usb","children":[
  {"name":"sdf1","size":1,"type":"part","fstype":"LVM2_member","rm":false,"tran":null,
   "children":[{"name":"vg-data","size":1,"type":"lvm","fstype":"ext4","mountpoint":"/srv/data"}]}]},
 {"name":"sdg","size":1,"type":"disk","fstype":"zfs_member","rm":false,"tran":"usb"},
 {"name":"sdh","size":1,"type":"disk","fstype":null,"rm":true,"tran":"usb","children":[
  {"name":"sdh1","size":1,"type":"part","fstype":"crypto_LUKS","rm":true,"tran":null}]},
 {"name":"sdi","size":1,"type":"disk","fstype":null,"rm":true,"tran":"usb","children":[
  {"name":"sdi1","size":1,"type":"part","fstype":"linux_raid_member","rm":true,"tran":null}]}
]}`
	if d := parseUsbDrives([]byte(lsblk), nil); len(d) != 0 {
		t.Fatalf("disks holding volumes are not USB drives to eject: %+v", d)
	}
}

func TestPlanRemovableEjectRefusesAStorageMember(t *testing.T) {
	h := &usbHost{lsblk: usbLsblk}
	withUsbHost(t, h)
	hostMemberOf = func(dev string) (bool, string) { return dev == "sdb1", "sdb1 is a member of md0" }
	if _, fe := planRemovableEject([]byte(`{"disk":"sdb"}`)); fe == nil || fe.Code != "EBUSY" {
		t.Fatalf("got %+v", fe)
	}
}

func TestPlanRemovableMountCreatesTheShareGroup(t *testing.T) {
	h := &usbHost{lsblk: usbLsblk}
	withUsbHost(t, h)
	made := false
	hostLookupGroup = func(string) (int, bool) { return 1600, made }
	runArgv = func(argv []string) ([]byte, error) {
		h.ran = append(h.ran, argv)
		if argv[0] == "groupadd" {
			made = true
		}
		return nil, nil
	}
	p, fe := planRemovableMount([]byte(`{"device":"sdb1"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("mount failed")
	}
	got := []string{}
	for _, a := range h.ran {
		got = append(got, strings.Join(a, " "))
	}
	if len(got) != 2 || got[0] != "groupadd -f hsi-share" || !strings.Contains(got[1], "gid=1600,") {
		t.Fatalf("ran %q", got)
	}
}

func TestUsbUnsupported(t *testing.T) {
	for _, c := range []struct {
		fs            string
		ntfs3, ntfs3g bool
		want          string
	}{
		{"vfat", false, false, ""}, {"exfat", false, false, ""}, {"ext4", false, false, ""}, {"btrfs", false, false, ""},
		{"iso9660", false, false, ""}, {"swap", false, false, "fstype"}, {"apfs", false, false, "fstype"},
		{"ntfs", false, false, "ntfs-driver"}, {"ntfs", true, false, ""}, {"ntfs", false, true, ""},
	} {
		if got := usbUnsupported(c.fs, c.ntfs3, c.ntfs3g); got != c.want {
			t.Errorf("%s ntfs3=%v ntfs-3g=%v: %q, want %q", c.fs, c.ntfs3, c.ntfs3g, got, c.want)
		}
	}
}

const usbLsblkOdd = `{"blockdevices":[
 {"name":"sdf","size":32000000000,"type":"disk","fstype":null,"mountpoint":null,"model":"Odd","serial":"O","label":null,"uuid":null,"rm":true,"tran":"usb",
  "children":[{"name":"sdf1","size":1000000000,"type":"part","fstype":"swap","mountpoint":null,"model":null,"serial":null,"label":null,"uuid":"s1","rm":true,"tran":null},
   {"name":"sdf2","size":31000000000,"type":"part","fstype":"ntfs","mountpoint":null,"model":null,"serial":null,"label":"DATA","uuid":"n1","rm":true,"tran":null}]}
]}`

func TestCurrentUsbDrivesSaysWhatCannotMount(t *testing.T) {
	withUsbHost(t, &usbHost{lsblk: usbLsblkOdd})
	hostHasNtfs3 = func() bool { return false }
	old := hostHasNtfs3g
	t.Cleanup(func() { hostHasNtfs3g = old })
	hostHasNtfs3g = func() bool { return false }
	drives, fe := currentUsbDrives()
	if fe != nil || len(drives) != 1 || len(drives[0].Parts) != 2 {
		t.Fatalf("drives = %+v %v", drives, fe)
	}
	if drives[0].Parts[0].Unsupported != "fstype" || drives[0].Parts[1].Unsupported != "ntfs-driver" {
		t.Errorf("parts = %+v", drives[0].Parts)
	}
	for _, dev := range []string{"sdf1", "sdf2"} {
		if _, fe := planRemovableMount([]byte(`{"device":"` + dev + `"}`)); fe == nil || fe.Code != "ENOTSUP" {
			t.Errorf("%s: got %+v, want ENOTSUP", dev, fe)
		}
	}
	hostHasNtfs3g = func() bool { return true }
	if _, fe := planRemovableMount([]byte(`{"device":"sdf2"}`)); fe != nil {
		t.Errorf("ntfs with ntfs-3g mounts: %v", fe.Message)
	}
}

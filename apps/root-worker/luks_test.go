package main

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func stubLuks(t *testing.T, vols []luksVolume, open map[string]bool) {
	dir := t.TempDir()
	prevR, prevK, prevO := luksRegistryPath, luksKeyDir, luksIsOpen
	luksRegistryPath, luksKeyDir = filepath.Join(dir, "luks.json"), filepath.Join(dir, "keys")
	luksIsOpen = func(name string) bool { return open[name] }
	t.Cleanup(func() { luksRegistryPath, luksKeyDir, luksIsOpen = prevR, prevK, prevO })
	if vols != nil {
		if err := saveLuks(vols); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLuksName(t *testing.T) {
	if luksName("data", "vol") != "hsicrypt-data-vol" || luksName("a-b", "c") == luksName("a", "b-c") {
		t.Fatal("luksName")
	}
}

func TestLuksRegistry(t *testing.T) {
	stubLuks(t, nil, nil)
	v := luksVolume{MountPoint: "/srv/sec", Name: "hsicrypt-sec-vol", Device: "/dev/sec/vol", LuksUUID: "l", FsUUID: "f"}
	if err := editLuks(v.MountPoint, &v); err != nil {
		t.Fatal(err)
	}
	if got := luksByFsUUID("f"); got == nil || got.MountPoint != "/srv/sec" {
		t.Fatalf("by fs uuid: %+v", got)
	}
	if err := editLuks(v.MountPoint, nil); err != nil || luksByMount("/srv/sec") != nil {
		t.Fatal("not removed")
	}
}

func TestPlanVolumeUnlock(t *testing.T) {
	v := luksVolume{MountPoint: "/srv/sec", Name: "hsicrypt-sec-vol", Device: "/dev/sec/vol", LuksUUID: "lu", FsUUID: "fu"}
	stubLuks(t, []luksVolume{v}, map[string]bool{})
	prevM := hostProcMounts
	hostProcMounts = func() string { return "" }
	t.Cleanup(func() { hostProcMounts = prevM })
	p, fe := planVolumeUnlock([]byte(`{"mountpoint":"/srv/sec","passphrase":"correct horse","keep":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if cmd := strings.Join(p.Steps[0].Command, " "); cmd != "cryptsetup open --key-file=- /dev/disk/by-uuid/lu hsicrypt-sec-vol" {
		t.Errorf("open: %s", cmd)
	}
	if cmd := strings.Join(p.Steps[1].Command, " "); cmd != "mount /srv/sec" {
		t.Errorf("mount: %s", cmd)
	}
	if len(p.Steps) != 4 || p.Steps[2].Target != luksKeyPath("hsicrypt-sec-vol") {
		t.Errorf("keep steps: %+v", p.Steps)
	}
	b, _ := json.Marshal(p.Steps)
	if strings.Contains(string(b), "correct horse") {
		t.Error("the passphrase shows in the plan")
	}
	if _, fe := planVolumeUnlock([]byte(`{"mountpoint":"/srv/other","passphrase":"correct horse"}`)); fe == nil {
		t.Error("a volume that is not encrypted")
	}
}

func TestPlanVolumeLock(t *testing.T) {
	v := luksVolume{MountPoint: "/srv/sec", Name: "hsicrypt-sec-vol"}
	stubLuks(t, []luksVolume{v}, map[string]bool{"hsicrypt-sec-vol": true})
	prevM, prevB := hostProcMounts, hostBusy
	hostProcMounts = func() string { return "/dev/mapper/hsicrypt-sec-vol /srv/sec ext4 rw 0 0\n" }
	hostBusy = func(string) []string { return nil }
	t.Cleanup(func() { hostProcMounts, hostBusy = prevM, prevB })
	p, fe := planVolumeLock([]byte(`{"mountpoint":"/srv/sec"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if got := commands(p); got != "umount /srv/sec;cryptsetup close hsicrypt-sec-vol" {
		t.Errorf("lock: %s", got)
	}
	hostBusy = func(string) []string { return []string{"smbd"} }
	if _, fe := planVolumeLock([]byte(`{"mountpoint":"/srv/sec"}`)); fe == nil {
		t.Error("locked while in use")
	}
}

func TestPlanVolumeCreateEncrypted(t *testing.T) {
	stubVolumeHost(t)
	stubLuks(t, nil, nil)
	var req map[string]any
	_ = json.Unmarshal([]byte(mirrorReq), &req)
	req["passphrase"], req["keepKey"] = "correct horse", true
	raw, _ := json.Marshal(req)
	p, fe := planVolumeCreate(raw)
	if fe != nil {
		t.Fatal(fe.Message)
	}
	got := commands(p)
	for _, want := range []string{
		"lvcreate -y -l 100%FREE -n data data;cryptsetup luksFormat --type luks2 --batch-mode --key-file=- /dev/data/data;cryptsetup open --key-file=- /dev/data/data hsicrypt-data-data;mkfs.ext4 -F -E nodiscard -L data /dev/mapper/hsicrypt-data-data",
		"mount /dev/mapper/hsicrypt-data-data /srv/data",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %s", want, got)
		}
	}
	var targets []string
	for _, s := range p.Steps {
		targets = append(targets, s.Target)
	}
	if !strings.Contains(strings.Join(targets, " "), luksKeyPath("hsicrypt-data-data")+" "+luksRegistryPath) {
		t.Errorf("kept key then registry: %v", targets)
	}
	b, _ := json.Marshal(p.Steps)
	if strings.Contains(string(b), "correct horse") {
		t.Error("the passphrase shows in the plan")
	}
}

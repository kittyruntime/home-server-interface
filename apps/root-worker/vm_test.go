package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func vmFixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "vm", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestParseVirshList(t *testing.T) {
	if got := parseVirshList(vmFixture(t, "list.txt")); !reflect.DeepEqual(got, []string{"apps", "desktop"}) {
		t.Errorf("list = %q", got)
	}
}

func TestParseDomInfo(t *testing.T) {
	state, cpus, mem, auto := parseDomInfo(vmFixture(t, "dominfo.txt"))
	if state != "running" || cpus != 2 || mem != 4096 || !auto {
		t.Errorf("dominfo = %q %d %d %v", state, cpus, mem, auto)
	}
}

func TestParseDomainXMLLinux(t *testing.T) {
	v := parseDomainXML([]byte(vmFixture(t, "domain-linux.xml")))
	if len(v.NICs) != 1 || v.NICs[0].Kind != "bridge" || v.NICs[0].Source != "br0" || v.NICs[0].MAC != "52:54:00:aa:bb:01" {
		t.Errorf("nics = %+v", v.NICs)
	}
	if len(v.Disks) != 2 || v.Disks[0].Device != "disk" || v.Disks[0].Path != "/srv/data/vms/apps.qcow2" || v.Disks[1].Device != "cdrom" {
		t.Errorf("disks = %+v", v.Disks)
	}
	if !v.VNC || v.Desktop || v.Internal {
		t.Errorf("vnc %v desktop %v internal %v", v.VNC, v.Desktop, v.Internal)
	}
}

func TestParseDomainXMLDesktop(t *testing.T) {
	v := parseDomainXML([]byte(vmFixture(t, "domain-desktop.xml")))
	if !v.Desktop || !v.Internal || !v.VNC {
		t.Errorf("desktop %v internal %v vnc %v", v.Desktop, v.Internal, v.VNC)
	}
	if v.NICs[0].Kind != "direct" || v.NICs[0].Source != "enp3s0" || v.Disks[0].Path != "/dev/zvol/tank/vms-desktop" {
		t.Errorf("nics %+v disks %+v", v.NICs, v.Disks)
	}
}

func TestParseDomainXMLHandEdited(t *testing.T) {
	v := parseDomainXML([]byte(vmFixture(t, "domain-handedited.xml")))
	if v.VNC || len(v.Disks) != 2 || len(v.NICs) != 1 || v.NICs[0].Kind != "user" {
		t.Errorf("hand edited = %+v", v)
	}
	if got := parseDomainXML([]byte("<domain")); got.VNC || len(got.NICs) != 0 {
		t.Errorf("broken xml = %+v", got)
	}
}

func TestParseDomIfAddr(t *testing.T) {
	if got := parseDomIfAddr(vmFixture(t, "domifaddr.txt")); !reflect.DeepEqual(got, []string{"192.168.1.42"}) {
		t.Errorf("addresses = %q", got)
	}
}

func TestVMAvailable(t *testing.T) {
	oldV, oldK, oldL := hostVirsh, hostHasKVM, hostLookPath
	t.Cleanup(func() { hostVirsh, hostHasKVM, hostLookPath = oldV, oldK, oldL })
	hostLookPath = func(string) bool { return false }
	if a := vmAvailable(); a.Available || a.Missing != "virsh" {
		t.Errorf("no virsh = %+v", a)
	}
	hostLookPath = func(string) bool { return true }
	hostVirsh = func(args ...string) ([]byte, error) { return nil, errors.New("failed to connect") }
	if a := vmAvailable(); a.Missing != "libvirtd" {
		t.Errorf("no daemon = %+v", a)
	}
	hostVirsh = func(args ...string) ([]byte, error) { return []byte("Running hypervisor: QEMU 9.2.0"), nil }
	hostHasKVM = func() bool { return false }
	if a := vmAvailable(); a.Missing != "kvm" {
		t.Errorf("no kvm = %+v", a)
	}
	hostHasKVM = func() bool { return true }
	if a := vmAvailable(); !a.Available || a.Missing != "" {
		t.Errorf("all there = %+v", a)
	}
}

func TestVNCPort(t *testing.T) {
	old := hostVirsh
	t.Cleanup(func() { hostVirsh = old })
	hostVirsh = func(args ...string) ([]byte, error) { return []byte("127.0.0.1:3\n\n"), nil }
	if p, fe := vncPort("apps"); fe != nil || p != 5903 {
		t.Errorf("port = %d %v", p, fe)
	}
	hostVirsh = func(args ...string) ([]byte, error) { return []byte("\n"), nil }
	if _, fe := vncPort("apps"); fe == nil || fe.Code != "ENOVNC" {
		t.Errorf("no screen = %+v", fe)
	}
	hostVirsh = func(args ...string) ([]byte, error) { return nil, errors.New("domain is not running") }
	if _, fe := vncPort("apps"); fe == nil || fe.Code != "ENOVNC" {
		t.Errorf("not running = %+v", fe)
	}
	if _, fe := vncPort("../x"); fe == nil {
		t.Errorf("a bad name was accepted")
	}
}

func TestVMTick(t *testing.T) {
	oldV, oldP := hostVirsh, vmPublish
	t.Cleanup(func() { hostVirsh, vmPublish = oldV, oldP })
	var events []string
	vmPublish = func(subject string, payload any) {
		events = append(events, subject+" "+payload.(map[string]string)["name"])
	}
	table := " Id   Name   State\n------------------------\n 1    apps   running\n -    desk   shut off\n\n"
	hostVirsh = func(args ...string) ([]byte, error) { return []byte(table), nil }
	prev := vmTick(nil)
	if len(events) != 0 || prev["apps"] != "running" || prev["desk"] != "shut off" {
		t.Fatalf("first look: %v %v", events, prev)
	}
	table = " Id   Name   State\n------------------------\n -    apps   shut off\n 2    desk   running\n"
	prev = vmTick(prev)
	table = " Id   Name   State\n------------------------\n -    apps   shut off\n 2    desk   crashed\n"
	vmTick(prev)
	want := "events.vm.stopped apps,events.vm.started desk,events.vm.crashed desk"
	if got := strings.Join(events, ","); got != want {
		t.Errorf("events %q, want %q", got, want)
	}
}

func TestVMISORoots(t *testing.T) {
	mounts := "/dev/vda1 / ext4 rw 0 0\nnas:/isos /mnt/nas nfs4 rw 0 0\n//nas/iso /mnt/smb cifs rw 0 0\nproc /proc proc rw 0 0\n/dev/sdb1 /srv/data ext4 rw 0 0\ntank/media /srv/media zfs rw 0 0\n/dev/sdc1 /media/hsi/KEY vfat rw 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/vda2 /boot ext4 rw 0 0\n"
	if got := vmISORoots(mounts); !reflect.DeepEqual(got, []string{"/srv/data", "/srv/media", "/media/hsi/KEY"}) {
		t.Errorf("roots = %q", got)
	}
}

func TestFindISOs(t *testing.T) {
	root := t.TempDir()
	for _, p := range []string{"iso/debian.iso", "iso/Disk.ISO", "a/b/c/deep.iso", "a/b/ok.iso", "notes.txt", ".hidden/x.iso"} {
		full := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got := findISOs([]string{root, root + "/iso"}, 3, 200)
	want := []string{filepath.Join(root, "a/b/ok.iso"), filepath.Join(root, "iso/Disk.ISO"), filepath.Join(root, "iso/debian.iso")}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("isos = %q, want %q", got, want)
	}
	if got := findISOs([]string{root}, 3, 1); len(got) != 1 {
		t.Errorf("the limit holds: %q", got)
	}
}

func TestVMHostNetwork(t *testing.T) {
	stubNetworkManager(t, "")
	oldR, oldE := hostIPRoute, hostExists
	t.Cleanup(func() { hostIPRoute, hostExists = oldR, oldE })
	hostExists = func(string) bool { return false }
	hostIPRoute = func() ([]byte, error) { return []byte(`[{"dev":"eth0"}]`), nil }
	if n := vmHostNetwork(); n.Bridge != "" || n.Iface != "eth0" || !n.CanBridge {
		t.Errorf("managed eth0 = %+v", n)
	}
	hostIPRoute = func() ([]byte, error) { return []byte(`[{"dev":"lo"}]`), nil }
	if n := vmHostNetwork(); n.CanBridge || n.Why != "unmanaged" {
		t.Errorf("unmanaged = %+v", n)
	}
	hostIPRoute = func() ([]byte, error) { return []byte(`[{"dev":"br0"}]`), nil }
	hostExists = func(p string) bool { return p == "/sys/class/net/br0/bridge" }
	if n := vmHostNetwork(); n.Bridge != "br0" || n.CanBridge {
		t.Errorf("bridged = %+v", n)
	}
}

func TestReadVMShowsTheConfiguration(t *testing.T) {
	old := hostVirsh
	t.Cleanup(func() { hostVirsh = old })
	var calls []string
	hostVirsh = func(args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "dominfo" {
			return []byte("State: shut off\n"), nil
		}
		return []byte(vmFixture(t, "domain-linux.xml")), nil
	}
	if _, ok := readVM("apps"); !ok {
		t.Fatal("not read")
	}
	if calls[0] != "dumpxml --inactive apps" {
		t.Errorf("read %q: a change waiting for the next start must show", calls[0])
	}
}

func TestVMISOSearchRoots(t *testing.T) {
	got := vmISOSearchRoots("/dev/vda1 / ext4 rw 0 0\n/dev/sdb1 /srv/data ext4 rw 0 0\n")
	for _, want := range []string{"/srv/data", "/mnt", "/srv", "/media", "/home", "/var/lib/libvirt/images"} {
		found := false
		for _, g := range got {
			found = found || g == want
		}
		if !found {
			t.Errorf("%s not searched: %q", want, got)
		}
	}
}

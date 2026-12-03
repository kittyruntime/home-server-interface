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

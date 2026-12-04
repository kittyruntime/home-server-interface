package main

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

// vmHost fakes virsh (answers by subcommand and domain), the mounts and the
// files that exist.
type vmHost struct {
	domains map[string]string // name -> dominfo State
	xml     map[string]string // name -> dumpxml
	exists  map[string]bool
	mounts  string
}

func withVMHost(t *testing.T, h *vmHost) {
	t.Helper()
	oldV, oldE, oldM, oldC, oldMem, oldR, oldF := hostVirsh, hostExists, hostProcMounts, hostCPUs, hostMemMiB, hostIPRoute, hostRegularFile
	t.Cleanup(func() {
		hostVirsh, hostExists, hostProcMounts, hostCPUs, hostMemMiB, hostIPRoute, hostRegularFile = oldV, oldE, oldM, oldC, oldMem, oldR, oldF
	})
	hostVirsh = func(args ...string) ([]byte, error) {
		switch args[0] {
		case "dominfo":
			if st, ok := h.domains[args[1]]; ok {
				return []byte("Name: " + args[1] + "\nState:          " + st + "\nCPU(s):         2\nMax memory:     2097152 KiB\nAutostart:      disable\n"), nil
			}
			return nil, errors.New("failed to get domain")
		case "dumpxml":
			if x, ok := h.xml[args[len(args)-1]]; ok {
				return []byte(x), nil
			}
			return nil, errors.New("failed to get domain")
		case "net-info":
			return []byte("Active:         yes\n"), nil
		}
		return nil, nil
	}
	hostExists = func(p string) bool { return h.exists[p] }
	hostRegularFile = func(p string) (string, bool) { return p, h.exists[p] }
	oldU := hostHasUEFI
	t.Cleanup(func() { hostHasUEFI = oldU })
	hostHasUEFI = func() bool { return true }
	oldMk := hostMkdirAll
	t.Cleanup(func() { hostMkdirAll = oldMk })
	hostMkdirAll = func(string) error { return nil }
	hostProcMounts = func() string { return h.mounts }
	hostCPUs = func() int { return 8 }
	hostMemMiB = func() int { return 16384 }
	hostIPRoute = func() ([]byte, error) { return []byte(`[{"dev":"enp3s0"}]`), nil }
}

const vmMounts = "/dev/sdb1 /srv/data ext4 rw 0 0\ntank/media /srv/media zfs rw 0 0\n/dev/vda1 / ext4 rw 0 0\n/dev/sdc1 /srv/iso ext4 rw 0 0\n"

func createInput(over map[string]any) json.RawMessage {
	in := map[string]any{"name": "apps", "iso": "/srv/iso/debian.iso", "cpus": 2, "memoryMiB": 2048, "diskGiB": 20,
		"mountPoint": "/srv/data", "desktop": false, "network": "local", "internal": false}
	for k, v := range over {
		in[k] = v
	}
	b, _ := json.Marshal(in)
	return b
}

func stepLines(p *opPlan) string {
	var l []string
	for _, s := range p.Steps {
		l = append(l, strings.Join(s.Command, " "))
	}
	return strings.Join(l, "\n")
}

func TestPlanVMCreateLinux(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	p, fe := planVMCreate(createInput(nil))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	got := stepLines(p)
	if strings.Contains(got, "mkdir") {
		t.Errorf("the disk's folder is no step of its own:\n%s", got)
	}
	for _, want := range []string{"qemu-img create -f qcow2 /srv/data/vms/apps.qcow2 20G", "virsh -c qemu:///system define <file>"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in\n%s", want, got)
		}
	}
	if !strings.Contains(p.Steps[defineStep(p)].Diff, "<source dev='enp3s0' mode='bridge'/>") || p.Reply["name"] != "apps" {
		t.Errorf("define step = %+v reply %v", p.Steps[len(p.Steps)-1], p.Reply)
	}
}

func TestPlanVMCreateZvol(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	p, fe := planVMCreate(createInput(map[string]any{"mountPoint": "/srv/media"}))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	got := stepLines(p)
	if !strings.Contains(got, "zfs create -s -V 20G tank/media/vms-apps") || strings.Contains(got, "qemu-img") {
		t.Errorf("zvol steps:\n%s", got)
	}
	if !strings.Contains(p.Steps[defineStep(p)].Diff, "<source dev='/dev/zvol/tank/media/vms-apps'/>") {
		t.Errorf("zvol disk not in the XML")
	}
}

func TestPlanVMCreateRefusals(t *testing.T) {
	h := &vmHost{domains: map[string]string{"taken": "shut off"}, mounts: vmMounts,
		exists: map[string]bool{"/srv/iso/debian.iso": true, "/srv/data/vms/old.qcow2": true, "/dev/zvol/tank/media/vms-oldz": true}}
	withVMHost(t, h)
	for name, over := range map[string]map[string]any{
		"bad name":      {"name": "a b"},
		"exists":        {"name": "taken"},
		"disk there":    {"name": "old"},
		"zvol there":    {"name": "oldz", "mountPoint": "/srv/media"},
		"no iso":        {"iso": "/srv/iso/none.iso"},
		"little memory": {"memoryMiB": 256},
		"too much mem":  {"memoryMiB": 20000},
		"many cpus":     {"cpus": 9},
		"not a volume":  {"mountPoint": "/srv/nowhere"},
		"system":        {"mountPoint": "/"},
		"bad network":   {"network": "wifi"},
	} {
		if p, fe := planVMCreate(createInput(over)); fe == nil {
			t.Errorf("%s: accepted with steps\n%s", name, stepLines(p))
		}
	}
}

func TestPlanVMRemoveRunning(t *testing.T) {
	withVMHost(t, &vmHost{domains: map[string]string{"apps": "running"}, xml: map[string]string{"apps": "<domain/>"}})
	if _, fe := planVMRemove([]byte(`{"name":"apps","deleteDisk":true}`)); fe == nil || fe.Code != "EBUSY" || !strings.Contains(fe.Message, "shut it down first") {
		t.Errorf("got %+v", fe)
	}
}

func TestPlanVMRemoveKeepsDisk(t *testing.T) {
	x := vmFixture(t, "domain-linux.xml")
	withVMHost(t, &vmHost{domains: map[string]string{"apps": "shut off"}, xml: map[string]string{"apps": x}})
	p, fe := planVMRemove([]byte(`{"name":"apps","deleteDisk":false}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if got := stepLines(p); got != "virsh -c qemu:///system undefine --nvram --tpm apps" {
		t.Errorf("keep disk:\n%s", got)
	}
	p, _ = planVMRemove([]byte(`{"name":"apps","deleteDisk":true}`))
	if got := stepLines(p); !strings.Contains(got, "rm -f /srv/data/vms/apps.qcow2") || strings.Contains(got, "debian.iso") {
		t.Errorf("delete disk (never the ISO):\n%s", got)
	}
	withVMHost(t, &vmHost{domains: map[string]string{"desktop": "shut off"}, xml: map[string]string{"desktop": vmFixture(t, "domain-desktop.xml")}})
	p, _ = planVMRemove([]byte(`{"name":"desktop","deleteDisk":true}`))
	if got := stepLines(p); !strings.Contains(got, "zfs destroy tank/vms-desktop") {
		t.Errorf("delete zvol:\n%s", got)
	}
}

func TestPlanVMSimpleActions(t *testing.T) {
	withVMHost(t, &vmHost{domains: map[string]string{"on": "running", "off": "shut off"}})
	for _, c := range []struct {
		build func(json.RawMessage) (*opPlan, *fsError)
		input string
		want  string
	}{
		{planVMStart, `{"name":"off"}`, "virsh -c qemu:///system start off"},
		{planVMShutdown, `{"name":"on"}`, "virsh -c qemu:///system shutdown on"},
		{planVMDestroy, `{"name":"on"}`, "virsh -c qemu:///system destroy on"},
		{planVMReboot, `{"name":"on"}`, "virsh -c qemu:///system reboot on"},
		{planVMAutostart, `{"name":"off","on":true}`, "virsh -c qemu:///system autostart off"},
		{planVMAutostart, `{"name":"off","on":false}`, "virsh -c qemu:///system autostart --disable off"},
	} {
		p, fe := c.build([]byte(c.input))
		if fe != nil || stepLines(p) != c.want {
			t.Errorf("%s: %v %v", c.input, fe, p)
		}
	}
	for _, c := range []struct {
		build func(json.RawMessage) (*opPlan, *fsError)
		input string
	}{{planVMStart, `{"name":"on"}`}, {planVMShutdown, `{"name":"off"}`}, {planVMReboot, `{"name":"off"}`}, {planVMStart, `{"name":"nope"}`}} {
		if _, fe := c.build([]byte(c.input)); fe == nil {
			t.Errorf("%s accepted", c.input)
		}
	}
}

func TestPlanVMNetworkToggle(t *testing.T) {
	withVMHost(t, &vmHost{domains: map[string]string{"apps": "running", "desktop": "shut off"},
		xml: map[string]string{"apps": vmFixture(t, "domain-linux.xml"), "desktop": vmFixture(t, "domain-desktop.xml")}})
	p, fe := planVMNetwork([]byte(`{"name":"apps","internal":true}`))
	if fe != nil || !strings.Contains(stepLines(p), "attach-interface apps network hsi-internal --model virtio --config --live") {
		t.Errorf("attach: %v\n%v", fe, p)
	}
	p, fe = planVMNetwork([]byte(`{"name":"desktop","internal":false}`))
	if fe != nil || !strings.Contains(stepLines(p), "detach-interface desktop network --mac 52:54:00:aa:bb:03 --config") || strings.Contains(stepLines(p), "--live") {
		t.Errorf("detach: %v\n%v", fe, p)
	}
	if _, fe := planVMNetwork([]byte(`{"name":"desktop","internal":true}`)); fe == nil {
		t.Errorf("already on the internal network: accepted")
	}
}

func TestVMISOProblem(t *testing.T) {
	old := hostRegularFile
	t.Cleanup(func() { hostRegularFile = old })
	oldM := hostProcMounts
	t.Cleanup(func() { hostProcMounts = oldM })
	hostProcMounts = func() string { return "/dev/vda1 / ext4 rw 0 0\n/dev/sdb1 /srv ext4 rw 0 0\n" }
	files := map[string]string{"/srv/iso/debian.iso": "/srv/iso/debian.iso", "/srv/iso/link.iso": "/etc/shadow", "/srv/iso/Disk.ISO": "/srv/iso/Disk.ISO",
		"/root/x.iso": "/root/x.iso", "/mnt/isos/slitaz.iso": "/mnt/isos/slitaz.iso",
		"/var/lib/libvirt/images/x.iso": "/var/lib/libvirt/images/x.iso", "/var/lib/hsi/x.iso": "/var/lib/hsi/x.iso"}
	hostRegularFile = func(p string) (string, bool) { r, ok := files[p]; return r, ok }
	for path, ok := range map[string]bool{
		"/srv/iso/debian.iso": true, "/srv/iso/Disk.ISO": true,
		"/srv/iso/link.iso": false, "/dev/sda": false, "relative.iso": false, "/srv/iso/none.iso": false, "/etc/shadow": false,
		"/root/x.iso": false, "/var/lib/hsi/x.iso": false,
		// A folder of the system disk is fine: a server may have no other disk.
		"/mnt/isos/slitaz.iso": true, "/var/lib/libvirt/images/x.iso": true,
	} {
		if got := vmISOProblem(path) == ""; got != ok {
			t.Errorf("%s: ok %v, want %v (%s)", path, got, ok, vmISOProblem(path))
		}
	}
}

func TestPlanVMRemoveDeletesOnlyItsOwnDisks(t *testing.T) {
	x := `<domain><devices>
  <disk type='file' device='disk'><source file='/srv/data/vms/apps.qcow2'/></disk>
  <disk type='block' device='disk'><source dev='/dev/zvol/tank/media/photos-vol'/></disk>
  <disk type='block' device='disk'><source dev='/dev/sdb'/></disk>
  <disk type='file' device='disk'><source file='/srv/data/other/apps.qcow2'/></disk>
</devices></domain>`
	withVMHost(t, &vmHost{domains: map[string]string{"apps": "shut off"}, xml: map[string]string{"apps": x}})
	p, fe := planVMRemove([]byte(`{"name":"apps","deleteDisk":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	got := stepLines(p)
	if !strings.Contains(got, "rm -f /srv/data/vms/apps.qcow2") {
		t.Errorf("its own disk is not deleted:\n%s", got)
	}
	for _, kept := range []string{"photos-vol", "/dev/sdb", "/srv/data/other/apps.qcow2"} {
		if strings.Contains(got, kept) {
			t.Errorf("a disk HSI did not make is deleted (%s):\n%s", kept, got)
		}
	}
	kept := 0
	for _, st := range p.Steps {
		if st.Kind == "info" {
			kept++
		}
	}
	if kept != 3 {
		t.Errorf("the kept disks are not said: %d info steps", kept)
	}
}

func TestPlanVMCreateUsesTheResolvedISO(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts + "/dev/sdc1 /srv/iso ext4 rw 0 0\n"})
	hostRegularFile = func(p string) (string, bool) {
		if p == "/srv/iso/latest.iso" {
			return "/srv/iso/debian-13.iso", true
		}
		return p, false
	}
	p, fe := planVMCreate(createInput(map[string]any{"iso": "/srv/iso/latest.iso"}))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	x := p.Steps[defineStep(p)].Diff
	if !strings.Contains(x, "<source file='/srv/iso/debian-13.iso'/>") || strings.Contains(x, "latest.iso") {
		t.Errorf("the VM does not point at the resolved ISO:\n%s", x)
	}
}

func TestPlanVMCreateOnTheSystemDisk(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	p, fe := planVMCreate(createInput(map[string]any{"mountPoint": vmSystemImages}))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	got := stepLines(p)
	for _, want := range []string{"qemu-img create -f qcow2 /var/lib/libvirt/images/apps.qcow2 20G"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in\n%s", want, got)
		}
	}
	if !vmOwnDisk("apps", "/var/lib/libvirt/images/apps.qcow2") || vmOwnDisk("apps", "/var/lib/libvirt/images/other.qcow2") {
		t.Errorf("the system disk's VM disks are HSI's own")
	}
}

func TestPlanVMCreateFirmware(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	old := hostHasUEFI
	t.Cleanup(func() { hostHasUEFI = old })
	hostHasUEFI = func() bool { return false }
	p, fe := planVMCreate(createInput(nil))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if x := p.Steps[defineStep(p)].Diff; strings.Contains(x, "firmware='efi'") {
		t.Errorf("no UEFI firmware on the server: the VM must boot with BIOS")
	}
	if _, fe := planVMCreate(createInput(map[string]any{"desktop": true})); fe == nil || !strings.Contains(fe.Message, "ovmf") {
		t.Errorf("a recent desktop OS without UEFI firmware: %+v", fe)
	}
	hostHasUEFI = func() bool { return true }
	p, _ = planVMCreate(createInput(nil))
	if !strings.Contains(p.Steps[defineStep(p)].Diff, "firmware='efi'") {
		t.Errorf("UEFI firmware there: the VM boots with UEFI")
	}
}

func defineStep(p *opPlan) int {
	for i, s := range p.Steps {
		if strings.Contains(strings.Join(s.Command, " "), " define ") {
			return i
		}
	}
	return -1
}

func TestPlanVMCreateDefinesBeforeTheDisk(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	p, _ := planVMCreate(createInput(nil))
	got := stepLines(p)
	if strings.Index(got, " define ") > strings.Index(got, "qemu-img create") {
		t.Errorf("the disk is made before the VM is defined: a failed define leaves it behind\n%s", got)
	}
}

func TestDomcapsHasEFI(t *testing.T) {
	if !domcapsHasEFI([]byte(vmFixture(t, "domcaps-efi.xml"))) {
		t.Errorf("efi listed: UEFI usable")
	}
	if domcapsHasEFI([]byte(vmFixture(t, "domcaps-bios.xml"))) || domcapsHasEFI([]byte("<broken")) {
		t.Errorf("no efi listed: no UEFI")
	}
}

func TestPlanVMCreateFallsBackToBIOS(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	var defined []string
	oldR := runArgv
	t.Cleanup(func() { runArgv = oldR })
	runArgv = func(argv []string) ([]byte, error) {
		if len(argv) > 3 && argv[3] == "define" {
			b, _ := os.ReadFile(argv[4])
			defined = append(defined, string(b))
			if strings.Contains(string(b), "firmware='efi'") {
				return []byte("error: operation failed: Unable to find 'efi' firmware that is compatible with the current configuration"), errors.New("exit status 1")
			}
		}
		return nil, nil
	}
	p, fe := planVMCreate(createInput(nil))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	_, ok, _ := p.execute()
	if !ok || len(defined) != 2 || strings.Contains(defined[1], "firmware='efi'") {
		t.Fatalf("ok %v, defined %d times; last uses efi: %v", ok, len(defined), len(defined) > 1 && strings.Contains(defined[1], "efi"))
	}
	defined = nil
	p, _ = planVMCreate(createInput(map[string]any{"desktop": true}))
	results, ok, _ := p.execute()
	if ok || len(defined) != 1 || !strings.Contains(results[defineStep(p)].Error, "ovmf") {
		t.Errorf("a recent desktop OS without usable UEFI: ok %v, %+v", ok, results)
	}
}

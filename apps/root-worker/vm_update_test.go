package main

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

// withVMDisk makes virsh domblkinfo answer a disk of that many GiB.
func withVMDisk(gib int64) {
	answer := hostVirsh
	hostVirsh = func(args ...string) ([]byte, error) {
		if args[0] == "domblkinfo" {
			b, _ := json.Marshal(gib << 30)
			return []byte("Capacity:       " + string(b) + "\nAllocation:     1048576\nPhysical:       1048576\n"), nil
		}
		return answer(args...)
	}
}

func updateLines(t *testing.T, input string) string {
	t.Helper()
	p, fe := planVMUpdate(json.RawMessage(input))
	if fe != nil {
		return "refused: " + fe.Message
	}
	return strings.ReplaceAll(stepLines(p), "virsh -c qemu:///system ", "")
}

func TestPlanVMUpdateOff(t *testing.T) {
	withVMHost(t, &vmHost{domains: map[string]string{"apps": "shut off"}, xml: map[string]string{"apps": vmFixture(t, "domain-linux.xml")},
		exists: map[string]bool{"/srv/iso/other.iso": true}})
	withVMDisk(20)
	for input, want := range map[string]string{
		`{"name":"apps","cpus":4}`:                          "setvcpus apps 4 --maximum --config\nsetvcpus apps 4 --config",
		`{"name":"apps","memoryMiB":8192}`:                  "setmaxmem apps 8192MiB --config\nsetmem apps 8192MiB --config",
		`{"name":"apps","disk":{"target":"vda","gib":40}}`:  "qemu-img resize -f qcow2 /srv/data/vms/apps.qcow2 40G",
		`{"name":"apps","iso":""}`:                          "change-media apps sda --eject --config",
		`{"name":"apps","iso":"/srv/iso/other.iso"}`:        "change-media apps sda /srv/iso/other.iso --update --config",
		`{"name":"apps","cpus":2,"memoryMiB":4096}`:         "refused: Nothing changes",
		`{"name":"apps","disk":{"target":"vda","gib":20}}`:  "refused: Nothing changes",
		`{"name":"apps","disk":{"target":"vda","gib":10}}`:  "refused: A disk only grows: /srv/data/vms/apps.qcow2 is 20 GiB",
		`{"name":"apps","disk":{"target":"sda","gib":100}}`: "refused: apps has no disk sda",
		`{"name":"apps","cpus":9}`:                          "refused: CPUs: 1 to 8",
		`{"name":"apps","memoryMiB":128}`:                   "refused: Memory: 512 MiB to 16384 MiB",
		`{"name":"apps","iso":"/etc/shadow"}`:               "refused: The ISO /etc/shadow is not a file on the server",
		`{"name":"none","cpus":4}`:                          "refused: There is no VM named none",
	} {
		if got := updateLines(t, input); got != want {
			t.Errorf("%s\n got %s\nwant %s", input, got, want)
		}
	}
}

func TestPlanVMUpdateRunning(t *testing.T) {
	h := &vmHost{domains: map[string]string{"apps": "running", "desktop": "running"},
		xml: map[string]string{"apps": vmFixture(t, "domain-linux.xml"), "desktop": vmFixture(t, "domain-desktop.xml")}}
	withVMHost(t, h)
	withVMDisk(20)
	// CPUs and memory wait for the next start; the disk and the disc do not.
	p, fe := planVMUpdate(json.RawMessage(`{"name":"apps","cpus":4}`))
	if fe != nil || strings.Contains(stepLines(p), "--live") || !strings.Contains(p.Steps[0].Summary, "from its next start") {
		t.Errorf("cpus while running: %+v %v", p, fe)
	}
	for input, want := range map[string]string{
		`{"name":"apps","disk":{"target":"vda","gib":40}}`: "blockresize apps vda 40G",
		`{"name":"apps","iso":""}`:                         "change-media apps sda --eject --config --live",
		`{"name":"desktop","disk":{"target":"` + parseDomainXML([]byte(h.xml["desktop"])).Disks[0].Target + `","gib":40}}`: "zfs set volsize=40G tank/vms-desktop\nblockresize desktop vda 40G",
	} {
		if got := updateLines(t, input); got != want {
			t.Errorf("%s\n got %s\nwant %s", input, got, want)
		}
	}
	h.domains["apps"] = "in shutdown"
	if got := updateLines(t, `{"name":"apps","cpus":4}`); !strings.Contains(got, "wait until it is off") {
		t.Errorf("while shutting down: %s", got)
	}
}

func TestPlanVMUpdateHandMade(t *testing.T) {
	withVMHost(t, &vmHost{domains: map[string]string{"old": "shut off"}, xml: map[string]string{"old": vmFixture(t, "domain-handedited.xml")}})
	withVMDisk(20)
	if got := updateLines(t, `{"name":"old","disk":{"target":"hda","gib":40}}`); !strings.Contains(got, "HSI did not create") {
		t.Errorf("a disk made by hand: %s", got)
	}
	if got := updateLines(t, `{"name":"old","iso":""}`); got != "refused: old has no CD drive" {
		t.Errorf("no CD drive: %s", got)
	}
}

func TestDomainXMLNextValues(t *testing.T) {
	v := parseDomainXML([]byte(`<domain><memory unit='KiB'>8388608</memory><vcpu placement='static' current='2'>4</vcpu><devices>
		<disk type='file' device='cdrom'><source file='` + vmVirtioISO + `'/><target dev='sda'/></disk>
		<disk type='file' device='cdrom'><target dev='sdb'/></disk></devices></domain>`))
	if v.NextCPUs != 2 || v.NextMemoryMiB != 8192 || v.CDROM != "sdb" {
		t.Errorf("next = %d CPUs, %d MiB, cdrom %q", v.NextCPUs, v.NextMemoryMiB, v.CDROM)
	}
	if v := parseDomainXML([]byte(vmFixture(t, "domain-handedited.xml"))); v.NextCPUs != 1 || v.NextMemoryMiB != 1024 || v.CDROM != "" {
		t.Errorf("hand edited next = %+v", v)
	}
}

func TestVMUses(t *testing.T) {
	withVMHost(t, &vmHost{xml: map[string]string{"apps": vmFixture(t, "domain-linux.xml"), "off": vmFixture(t, "domain-handedited.xml")}})
	withVMDisk(20)
	oldNow, oldPause, oldFile := vmNow, vmPause, hostFileUse
	t.Cleanup(func() {
		vmNow, vmPause, hostFileUse = oldNow, oldPause, oldFile
		vmLastCPU, vmDiskCache = map[string]vmSample{}, map[string]vmDiskRead{}
	})
	clock := time.Unix(1000, 0)
	cpu := int64(5e9)
	balloon := "  balloon.rss=2097152\n"
	vmNow = func() time.Time { return clock }
	// Over any time, the VM keeps one of its two CPUs busy.
	pass := func(d time.Duration) { clock = clock.Add(d); cpu += d.Nanoseconds() }
	vmPause = func() { pass(500 * time.Millisecond) }
	hostFileUse = func(string) int64 { return 7 << 30 }
	answer := hostVirsh
	hostVirsh = func(args ...string) ([]byte, error) {
		switch args[0] {
		case "list":
			return []byte("apps\noff\n"), nil
		case "domstats":
			b, _ := json.Marshal(cpu)
			return []byte("Domain: 'apps'\n  cpu.time=" + string(b) + "\n  vcpu.current=2\n" + balloon + "\n"), nil
		}
		return answer(args...)
	}
	look := func() vmUse {
		uses, fe := vmUses()
		if fe != nil || len(uses) != 2 {
			t.Fatalf("uses = %+v %v", uses, fe)
		}
		if off := uses[1]; off.CPUPct != nil || off.Memory != nil || len(off.Disks) != 2 || off.Disks[0].Growable {
			t.Errorf("a VM that is off: %+v", off)
		}
		return uses[0]
	}
	u := look()
	if u.CPUPct == nil || math.Abs(*u.CPUPct-50) > 0.1 {
		t.Errorf("first look: cpu = %v", u.CPUPct)
	}
	if u.Memory == nil || *u.Memory != 2<<30 || u.MemoryFrom != "host" {
		t.Errorf("memory = %v from %s", u.Memory, u.MemoryFrom)
	}
	if len(u.Disks) != 1 || u.Disks[0] != (vmDiskUse{Target: "vda", Capacity: 20 << 30, Used: 7 << 30, Growable: true}) {
		t.Errorf("disks = %+v", u.Disks)
	}
	balloon = "  balloon.rss=2097152\n  balloon.available=4194304\n  balloon.usable=3145728\n"
	pass(5 * time.Second)
	if u = look(); *u.CPUPct != 50 || *u.Memory != 1<<30 || u.MemoryFrom != "guest" {
		t.Errorf("second look: %v%% %d from %s", *u.CPUPct, *u.Memory, u.MemoryFrom)
	}
	// Started again: its counter went back to zero.
	cpu = 0
	pass(5 * time.Second)
	cpu = 1e9
	if u = look(); u.CPUPct == nil || *u.CPUPct != 50 {
		t.Errorf("after a restart: cpu = %v", u.CPUPct)
	}
	hostVirsh = func(...string) ([]byte, error) { return nil, errors.New("down") }
	if _, fe := vmUses(); fe == nil {
		t.Error("libvirt down is an error, not an empty list")
	}
}

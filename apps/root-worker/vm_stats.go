package main

import (
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	nats "github.com/nats-io/nats.go"
)

// ── What VMs use ─────────────────────────────────────────────────────────────

type vmDiskUse struct {
	Target   string `json:"target"`
	Capacity int64  `json:"capacity"` // what the guest sees
	Used     int64  `json:"used"`     // what it takes on the server
	// HSI can make it larger.
	Growable bool `json:"growable"`
}

type vmUse struct {
	Name string `json:"name"`
	// Of the VM's own CPUs, 0 to 100; null while it is off.
	CPUPct *float64 `json:"cpuPct"`
	// Bytes; null while it is off.
	Memory *int64 `json:"memory"`
	// "guest": what its system uses. "host": what the VM holds on the server,
	// when its system does not say.
	MemoryFrom string      `json:"memoryFrom"`
	Disks      []vmDiskUse `json:"disks"`
}

type vmSample struct {
	at     time.Time
	cpuNs  int64
	vcpus  int
	memory int64
	from   string
}

var (
	vmStatsMu   sync.Mutex
	vmLastCPU   = map[string]vmSample{}
	vmDiskCache = map[string]vmDiskRead{}

	vmNow   = time.Now
	vmPause = func() { time.Sleep(500 * time.Millisecond) }

	// The room a file takes, holes left out; 0 when unreadable.
	hostFileUse = func(p string) int64 {
		fi, err := os.Stat(p)
		if err != nil {
			return 0
		}
		if st, ok := fi.Sys().(*syscall.Stat_t); ok {
			return st.Blocks * 512
		}
		return fi.Size()
	}
	hostZvolUse = func(zvol string) int64 {
		out, err := probe("zfs", "list", "-Hp", "-o", "referenced", zvol).Output()
		if err != nil {
			return 0
		}
		n, _ := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
		return n
	}
)

type vmDiskRead struct {
	at    time.Time
	disks []vmDiskUse
}

// A disk grows slowly, and each reading runs a command: kept for a while.
const vmDiskCacheFor = 30 * time.Second

func forgetVMDisks(name string) {
	vmStatsMu.Lock()
	defer vmStatsMu.Unlock()
	delete(vmDiskCache, name)
}

// parseDomStats reads `virsh domstats`: name -> field -> value.
func parseDomStats(out string) map[string]map[string]int64 {
	all := map[string]map[string]int64{}
	var cur map[string]int64
	for _, l := range strings.Split(out, "\n") {
		l = strings.TrimSpace(l)
		if name, ok := strings.CutPrefix(l, "Domain: "); ok {
			cur = map[string]int64{}
			all[strings.Trim(name, "'")] = cur
			continue
		}
		k, v, ok := strings.Cut(l, "=")
		if !ok || cur == nil {
			continue
		}
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			cur[k] = n
		}
	}
	return all
}

func sampleVMs() map[string]vmSample {
	samples := map[string]vmSample{}
	out, err := hostVirsh("domstats", "--cpu-total", "--vcpu", "--balloon", "--list-active", "--nowait")
	if err != nil {
		return samples
	}
	at := vmNow()
	for name, f := range parseDomStats(string(out)) {
		s := vmSample{at: at, cpuNs: f["cpu.time"], vcpus: int(f["vcpu.current"]), memory: f["balloon.rss"] << 10, from: "host"}
		// Said by the guest's balloon driver, when it reports.
		if avail, usable := f["balloon.available"], f["balloon.usable"]; usable > 0 && avail > usable {
			s.memory, s.from = (avail-usable)<<10, "guest"
		}
		samples[name] = s
	}
	return samples
}

// cpuShare: how busy the VM's CPUs were between two readings, in percent.
func cpuShare(was, now vmSample) (float64, bool) {
	wall := now.at.Sub(was.at)
	// A VM started again counts from zero.
	if was.at.IsZero() || wall <= 0 || now.cpuNs < was.cpuNs {
		return 0, false
	}
	pct := 100 * float64(now.cpuNs-was.cpuNs) / float64(wall.Nanoseconds()) / float64(max(now.vcpus, 1))
	return math.Round(min(pct, 100)*10) / 10, true
}

// parseBlkCapacity reads the Capacity line of `virsh domblkinfo`.
func parseBlkCapacity(out string) int64 {
	for _, l := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(l, ":"); ok && strings.TrimSpace(k) == "Capacity" {
			n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			return n
		}
	}
	return 0
}

func vmDiskCapacity(name, target string) int64 {
	out, err := hostVirsh("domblkinfo", name, target)
	if err != nil {
		return 0
	}
	return parseBlkCapacity(string(out))
}

func readVMDisks(name string) []vmDiskUse {
	disks := []vmDiskUse{}
	d, ok := vmDomain(name)
	if !ok {
		return disks
	}
	for _, disk := range d.Disks {
		if disk.Device != "disk" || disk.Path == "" {
			continue
		}
		u := vmDiskUse{Target: disk.Target, Capacity: vmDiskCapacity(name, disk.Target), Growable: vmOwnDisk(name, disk.Path)}
		if zvol, ok := strings.CutPrefix(disk.Path, "/dev/zvol/"); ok {
			u.Used = hostZvolUse(zvol)
		} else if !strings.HasPrefix(disk.Path, "/dev/") {
			u.Used = hostFileUse(disk.Path)
		}
		disks = append(disks, u)
	}
	return disks
}

func vmUses() ([]vmUse, *fsError) {
	out, err := hostVirsh("list", "--all", "--name")
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: "virsh list failed: " + cmdErrMessage(out, err)}
	}
	vmStatsMu.Lock()
	defer vmStatsMu.Unlock()
	names := parseVirshList(string(out))
	now, was := sampleVMs(), vmLastCPU
	// The first look, or one after a long pause, has nothing recent to
	// compare with: look twice.
	for name, s := range now {
		if prev, ok := was[name]; !ok || s.at.Sub(prev.at) > time.Minute || s.cpuNs < prev.cpuNs {
			vmPause()
			was, now = now, sampleVMs()
			break
		}
	}
	// Two pages asking at once: too short a time says nothing.
	for name, s := range now {
		if s.at.Sub(was[name].at) < 200*time.Millisecond {
			vmPause()
			now = sampleVMs()
			break
		}
	}
	vmLastCPU = now

	uses := make([]vmUse, 0, len(names))
	disks := map[string]vmDiskRead{}
	for _, name := range names {
		u := vmUse{Name: name}
		if s, ok := now[name]; ok {
			if pct, ok := cpuShare(was[name], s); ok {
				u.CPUPct = &pct
			}
			if s.memory > 0 {
				memory := s.memory
				u.Memory, u.MemoryFrom = &memory, s.from
			}
		}
		read, ok := vmDiskCache[name]
		if !ok || vmNow().Sub(read.at) > vmDiskCacheFor {
			read = vmDiskRead{at: vmNow(), disks: readVMDisks(name)}
		}
		disks[name] = read
		u.Disks = read.disks
		uses = append(uses, u)
	}
	vmDiskCache = disks // a VM removed since is forgotten
	return uses, nil
}

func handleVMStats(nc *nats.Conn, msg *nats.Msg) {
	if !vmAvailable().Available {
		replyOk(nc, msg.Reply, map[string]any{"vms": []vmUse{}})
		return
	}
	uses, fe := vmUses()
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"vms": uses})
}

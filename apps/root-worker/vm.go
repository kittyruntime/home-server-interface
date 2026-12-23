package main

import (
	"bufio"
	"encoding/json"
	"encoding/xml"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	nats "github.com/nats-io/nats.go"
)

// ── Virtual machines ─────────────────────────────────────────────────────────
//
// libvirt runs the VMs (QEMU/KVM, qemu:///system); HSI keeps no VM data of
// its own. Everything is read back from libvirt each time, so a domain edited
// by hand with `virsh edit` shows as it is.

// The internal network between VMs: isolated, no way out.
const vmInternalNetwork = "hsi-internal"

type vmAvailability struct {
	Available bool `json:"available"`
	// What is missing: "virsh" (the packages), "libvirtd" (the daemon does
	// not answer) or "kvm" (no /dev/kvm). Empty when available.
	Missing string `json:"missing"`
}

type vmNIC struct {
	Kind   string `json:"kind"` // bridge, direct, network, or what the XML says
	Source string `json:"source"`
	Model  string `json:"model"`
	MAC    string `json:"mac"`
}

type vmDisk struct {
	Device string `json:"device"` // disk, cdrom
	Path   string `json:"path"`
	Target string `json:"target"`
}

type vmInfo struct {
	Name      string   `json:"name"`
	State     string   `json:"state"` // running, shut off, paused, crashed, ...
	CPUs      int      `json:"cpus"`
	MemoryMiB int      `json:"memoryMiB"`
	Autostart bool     `json:"autostart"`
	NICs      []vmNIC  `json:"nics"`
	Disks     []vmDisk `json:"disks"`
	// The screen HSI shows: VNC graphics.
	VNC bool `json:"vnc"`
	// Made for a recent desktop OS: a TPM or Secure Boot.
	Desktop   bool     `json:"desktop"`
	Addresses []string `json:"addresses"`
	// A NIC on the internal network between VMs.
	Internal bool `json:"internal"`
	// What it gets from its next start: another value than CPUs or MemoryMiB
	// when it was changed while running.
	NextCPUs      int `json:"nextCpus"`
	NextMemoryMiB int `json:"nextMemoryMiB"`
	// The CD drive HSI changes the disc of, "" without one.
	CDROM string `json:"cdrom"`
}

var (
	hostVirsh = func(args ...string) ([]byte, error) {
		return probe("virsh", append([]string{"-c", "qemu:///system"}, args...)...).CombinedOutput()
	}
	hostHasKVM = func() bool { _, err := os.Stat("/dev/kvm"); return err == nil }
)

func vmAvailable() vmAvailability {
	if !hostLookPath("virsh") {
		return vmAvailability{Missing: "virsh"}
	}
	if _, err := hostVirsh("version"); err != nil {
		return vmAvailability{Missing: "libvirtd"}
	}
	if !hostHasKVM() {
		return vmAvailability{Missing: "kvm"}
	}
	return vmAvailability{Available: true}
}

// parseVirshList reads `virsh list --all --name`.
func parseVirshList(out string) []string {
	names := []string{}
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			names = append(names, l)
		}
	}
	return names
}

// parseDomInfo reads `virsh dominfo <name>`.
func parseDomInfo(out string) (state string, cpus, memMiB int, autostart bool) {
	for _, l := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(l, ":")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch strings.TrimSpace(k) {
		case "State":
			state = v
		case "CPU(s)":
			cpus, _ = strconv.Atoi(v)
		case "Max memory":
			kib, _ := strconv.Atoi(strings.TrimSuffix(v, " KiB"))
			memMiB = kib / 1024
		case "Autostart":
			autostart = v == "enable"
		}
	}
	return
}

type domainXML struct {
	Memory struct {
		Unit  string `xml:"unit,attr"`
		Value int    `xml:",chardata"`
	} `xml:"memory"`
	VCPU struct {
		Current int `xml:"current,attr"`
		Max     int `xml:",chardata"`
	} `xml:"vcpu"`
	OS struct {
		Firmware struct {
			Features []struct {
				Name    string `xml:"name,attr"`
				Enabled string `xml:"enabled,attr"`
			} `xml:"feature"`
		} `xml:"firmware"`
		Loader struct {
			Secure string `xml:"secure,attr"`
		} `xml:"loader"`
	} `xml:"os"`
	Devices struct {
		Disks []struct {
			Device string `xml:"device,attr"`
			Source struct {
				File string `xml:"file,attr"`
				Dev  string `xml:"dev,attr"`
			} `xml:"source"`
			Target struct {
				Dev string `xml:"dev,attr"`
			} `xml:"target"`
		} `xml:"disk"`
		Interfaces []struct {
			Type string `xml:"type,attr"`
			MAC  struct {
				Address string `xml:"address,attr"`
			} `xml:"mac"`
			Source struct {
				Bridge  string `xml:"bridge,attr"`
				Dev     string `xml:"dev,attr"`
				Network string `xml:"network,attr"`
			} `xml:"source"`
			Model struct {
				Type string `xml:"type,attr"`
			} `xml:"model"`
		} `xml:"interface"`
		TPMs     []struct{} `xml:"tpm"`
		Graphics []struct {
			Type string `xml:"type,attr"`
		} `xml:"graphics"`
	} `xml:"devices"`
}

// parseDomainXML reads `virsh dumpxml <name>`: whatever it does not know is
// left out, never an error.
func parseDomainXML(b []byte) vmInfo {
	v := vmInfo{NICs: []vmNIC{}, Disks: []vmDisk{}, Addresses: []string{}}
	var d domainXML
	if xml.Unmarshal(b, &d) != nil {
		return v
	}
	for _, disk := range d.Devices.Disks {
		path := disk.Source.File
		if path == "" {
			path = disk.Source.Dev
		}
		device := disk.Device
		if device == "" {
			device = "disk"
		}
		v.Disks = append(v.Disks, vmDisk{Device: device, Path: path, Target: disk.Target.Dev})
		// The drivers' disc stays where it is.
		if device == "cdrom" && v.CDROM == "" && path != vmVirtioISO {
			v.CDROM = disk.Target.Dev
		}
	}
	v.NextCPUs = d.VCPU.Current
	if v.NextCPUs == 0 {
		v.NextCPUs = d.VCPU.Max
	}
	// libvirt writes KiB, whatever unit was given.
	v.NextMemoryMiB = d.Memory.Value / 1024
	if d.Memory.Unit == "MiB" {
		v.NextMemoryMiB = d.Memory.Value
	}
	for _, i := range d.Devices.Interfaces {
		n := vmNIC{Kind: i.Type, Model: i.Model.Type, MAC: i.MAC.Address}
		switch i.Type {
		case "bridge":
			n.Source = i.Source.Bridge
		case "direct":
			n.Source = i.Source.Dev
		case "network":
			n.Source = i.Source.Network
			v.Internal = v.Internal || n.Source == vmInternalNetwork
		}
		v.NICs = append(v.NICs, n)
	}
	for _, g := range d.Devices.Graphics {
		v.VNC = v.VNC || g.Type == "vnc"
	}
	v.Desktop = len(d.Devices.TPMs) > 0 || d.OS.Loader.Secure == "yes"
	for _, f := range d.OS.Firmware.Features {
		v.Desktop = v.Desktop || (f.Name == "secure-boot" && f.Enabled == "yes")
	}
	return v
}

// parseDomIfAddr reads `virsh domifaddr`: the guest's addresses, without
// loopback and link-local ones.
func parseDomIfAddr(out string) []string {
	addrs := []string{}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) < 4 || (f[2] != "ipv4" && f[2] != "ipv6") {
			continue
		}
		ip, _, _ := strings.Cut(f[3], "/")
		if strings.HasPrefix(ip, "127.") || ip == "::1" || strings.HasPrefix(strings.ToLower(ip), "fe80:") {
			continue
		}
		addrs = append(addrs, ip)
	}
	return addrs
}

func vmAddresses(name string) []string {
	for _, source := range []string{"agent", "lease"} {
		if out, err := hostVirsh("domifaddr", name, "--source", source); err == nil {
			if a := parseDomIfAddr(string(out)); len(a) > 0 {
				return a
			}
		}
	}
	return []string{}
}

// readVM reads the VM's saved configuration (what it runs with from its next
// start): a change made in HSI or with virsh edit shows at once.
func readVM(name string) (vmInfo, bool) {
	x, err := hostVirsh("dumpxml", "--inactive", name)
	if err != nil {
		return vmInfo{}, false
	}
	v := parseDomainXML(x)
	v.Name = name
	if out, err := hostVirsh("dominfo", name); err == nil {
		v.State, v.CPUs, v.MemoryMiB, v.Autostart = parseDomInfo(string(out))
	}
	if v.State == "running" {
		v.Addresses = vmAddresses(name)
	}
	return v, true
}

func listVMs() ([]vmInfo, *fsError) {
	out, err := hostVirsh("list", "--all", "--name")
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: "virsh list failed: " + cmdErrMessage(out, err)}
	}
	vms := []vmInfo{}
	for _, name := range parseVirshList(string(out)) {
		if v, ok := readVM(name); ok {
			vms = append(vms, v)
		}
	}
	return vms, nil
}

func hostMemoryMiB() int {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		if f := strings.Fields(s.Text()); len(f) >= 2 && f[0] == "MemTotal:" {
			kib, _ := strconv.Atoi(f[1])
			return kib / 1024
		}
	}
	return 0
}

func handleVMList(nc *nats.Conn, msg *nats.Msg) {
	avail := vmAvailable()
	vms := []vmInfo{}
	if avail.Available {
		list, fe := listVMs()
		if fe != nil {
			replyErr(nc, msg.Reply, fe)
			return
		}
		vms = list
	}
	net := vmNetwork{}
	if avail.Available {
		net = vmHostNetwork()
	}
	replyOk(nc, msg.Reply, map[string]any{
		"availability": avail, "vms": vms, "network": net,
		"host": map[string]int{"cpus": runtime.NumCPU(), "memoryMiB": hostMemoryMiB()},
	})
}

// vncPort: the TCP port of a running VM's VNC screen (on 127.0.0.1).
func vncPort(name string) (int, *fsError) {
	if !reVMName.MatchString(name) {
		return 0, &fsError{Code: "ERR", Message: "invalid VM name"}
	}
	noScreen := &fsError{Code: "ENOVNC", Message: name + " has no screen to show (it is off, or has no VNC display)"}
	out, err := hostVirsh("vncdisplay", name)
	if err != nil {
		return 0, noScreen
	}
	d := strings.TrimSpace(string(out))
	_, n, ok := strings.Cut(d, ":")
	disp, convErr := strconv.Atoi(n)
	if !ok || convErr != nil || disp < 0 {
		return 0, noScreen
	}
	return 5900 + disp, nil
}

func handleVMVNC(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	port, fe := vncPort(req.Name)
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, map[string]int{"port": port})
}

// parseVirshStates reads the `virsh list --all` table: name -> state.
func parseVirshStates(out string) map[string]string {
	states := map[string]string{}
	past := false
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "---") {
			past = true
			continue
		}
		if f := strings.Fields(l); past && len(f) >= 3 {
			states[f[1]] = strings.Join(f[2:], " ")
		}
	}
	return states
}

var vmPublish = func(subject string, payload any) {}

// vmTick compares the VMs' states with the previous look and publishes what
// changed (nothing on the first look).
func vmTick(prev map[string]string) map[string]string {
	out, err := hostVirsh("list", "--all")
	if err != nil {
		return prev
	}
	now := parseVirshStates(string(out))
	if prev == nil {
		return now
	}
	names := make([]string, 0, len(now))
	for n := range now {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		was, state := prev[n], now[n]
		if was == "" || was == state {
			continue
		}
		switch {
		case state == "running":
			vmPublish("events.vm.started", map[string]string{"name": n})
		case state == "crashed":
			vmPublish("events.vm.crashed", map[string]string{"name": n})
		case state == "shut off" && was != "crashed":
			vmPublish("events.vm.stopped", map[string]string{"name": n})
		}
	}
	return now
}

func watchVMs(every time.Duration) {
	var prev map[string]string
	for {
		if vmAvailable().Available {
			prev = vmTick(prev)
		}
		time.Sleep(every)
	}
}

// Filesystems a data volume (or a USB drive) can be. Remote shares are left
// out: a share that hangs would hang the listing (its ISO can still be given
// by path).
var vmISOFsTypes = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true,
	"vfat": true, "exfat": true, "ntfs": true, "ntfs3": true, "fuseblk": true,
}

// vmISORoots: the mount points ISO images are looked for under, data
// volumes only (never the system's own mounts).
func vmISORoots(mounts string) []string {
	roots := []string{}
	for _, l := range strings.Split(mounts, "\n") {
		f := strings.Fields(l)
		if len(f) < 3 || !vmISOFsTypes[f[2]] || criticalMountPoints[f[1]] {
			continue
		}
		roots = append(roots, f[1])
	}
	return roots
}

// Folders of the system disk where ISOs usually are, searched too: a server
// may have no data volume.
var vmISOExtraDirs = []string{"/mnt", "/srv", "/media", "/home", vmSystemImages}

// vmISOSearchRoots: the data volumes and the usual folders, once each.
func vmISOSearchRoots(mounts string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, r := range append(vmISORoots(mounts), vmISOExtraDirs...) {
		if !seen[r] {
			seen[r] = true
			out = append(out, r)
		}
	}
	return out
}

// findISOs lists the .iso files under the roots, down to maxDepth folders,
// hidden folders skipped, at most max of them, sorted.
func findISOs(roots []string, maxDepth, max int) []string {
	found := []string{}
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			if len(found) >= max || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := dir + "/" + e.Name()
			if e.IsDir() {
				if depth < maxDepth {
					walk(p, depth+1)
				}
			} else if e.Type().IsRegular() && strings.EqualFold(filepathExt(e.Name()), ".iso") {
				found = append(found, p)
			}
		}
	}
	for _, r := range roots {
		walk(strings.TrimSuffix(r, "/"), 1)
	}
	sort.Strings(found)
	// Nested roots (a volume under /srv) find a file twice.
	uniq := found[:0]
	for i, f := range found {
		if i == 0 || f != found[i-1] {
			uniq = append(uniq, f)
		}
	}
	return uniq
}

func filepathExt(name string) string {
	if i := strings.LastIndex(name, "."); i >= 0 {
		return name[i:]
	}
	return ""
}

func handleVMISOs(nc *nats.Conn, msg *nats.Msg) {
	free := uint64(0)
	for _, dir := range []string{vmSystemImages, "/var/lib", "/"} {
		var st syscall.Statfs_t
		if syscall.Statfs(dir, &st) == nil {
			free = st.Bavail * uint64(st.Bsize)
			break
		}
	}
	replyOk(nc, msg.Reply, map[string]any{
		"isos": findISOs(vmISOSearchRoots(hostProcMounts()), 3, 200), "virtio": hostExists(vmVirtioISO),
		"system": map[string]any{"path": vmSystemImages, "free": free},
	})
}

// vmNetwork is what the VMs page says about the server's network: whether a
// bridge holds it, and whether HSI can make one (NetworkManager manages the
// interface).
type vmNetwork struct {
	Bridge    string `json:"bridge"`
	Iface     string `json:"iface"`
	CanBridge bool   `json:"canBridge"`
	// Why it cannot: "unmanaged", "container", "noroute"; "" when it can or a bridge exists.
	Why string `json:"why"`
}

func vmHostNetwork() vmNetwork {
	h := hostDefaultRoute()
	n := vmNetwork{Bridge: h.Bridge, Iface: h.Iface}
	switch {
	case h.Bridge != "":
	case h.Iface == "":
		n.Why = "noroute"
	default:
		st := readNetworkStatus()
		if st.Container != "" {
			n.Why = "container"
			break
		}
		n.Why = "unmanaged"
		for _, i := range st.Interfaces {
			if i.Device == h.Iface && i.Managed && i.UUID != "" && st.Unavailable == "" {
				n.CanBridge, n.Why = true, ""
			}
		}
	}
	return n
}

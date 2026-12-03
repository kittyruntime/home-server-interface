package main

import (
	"bufio"
	"encoding/xml"
	"os"
	"runtime"
	"strconv"
	"strings"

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

func readVM(name string) (vmInfo, bool) {
	x, err := hostVirsh("dumpxml", name)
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
	replyOk(nc, msg.Reply, map[string]any{
		"availability": avail, "vms": vms,
		"host": map[string]int{"cpus": runtime.NumCPU(), "memoryMiB": hostMemoryMiB()},
	})
}

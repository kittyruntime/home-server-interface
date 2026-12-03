package main

import (
	"encoding/json"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
)

// ── VM plans ─────────────────────────────────────────────────────────────────

var (
	vmMu     sync.Mutex
	reVMName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,40}$`)

	hostCPUs   = runtime.NumCPU
	hostMemMiB = hostMemoryMiB

	// UEFI firmware for VMs (the ovmf package), as libvirt sees it for the
	// machine HSI defines (x86_64, q35).
	hostHasUEFI = func() bool {
		out, err := hostVirsh("domcapabilities", "--virttype", "kvm", "--arch", "x86_64", "--machine", "q35")
		return err == nil && domcapsHasEFI(out)
	}

	// The path a file resolves to, when it is a regular file.
	hostRegularFile = func(p string) (string, bool) {
		r, err := filepath.EvalSymlinks(p)
		if err != nil {
			return "", false
		}
		fi, err := os.Stat(r)
		return r, err == nil && fi.Mode().IsRegular()
	}
)

// Where an ISO never comes from: the system's own folders. A VM's CD is
// readable from inside the guest, so it must be a data file.
// Where libvirt keeps VM disks and images on the system disk: VM disks go
// there when the server has no data volume, and ISOs may sit there.
const vmSystemImages = "/var/lib/libvirt/images"

var vmISOForbidden = []string{"/dev", "/proc", "/sys", "/etc", "/root", "/boot", "/run", "/var/lib", "/usr", "/opt/hsi"}

// domcapsHasEFI reads `virsh domcapabilities`: "efi" among the firmware
// libvirt can pick for this machine.
func domcapsHasEFI(b []byte) bool {
	var caps struct {
		OS struct {
			Enums []struct {
				Name   string   `xml:"name,attr"`
				Values []string `xml:"value"`
			} `xml:"enum"`
		} `xml:"os"`
	}
	if xml.Unmarshal(b, &caps) != nil {
		return false
	}
	for _, e := range caps.OS.Enums {
		for _, v := range e.Values {
			if e.Name == "firmware" && strings.TrimSpace(v) == "efi" {
				return true
			}
		}
	}
	return false
}

// vmISO resolves the path of a VM's ISO and says why it cannot be one, ""
// when it can: an absolute path to a regular .iso file (symlinks resolved)
// outside the system's folders (libvirt's images folder aside). The VM is
// given the resolved path, never the link.
func vmISO(p string) (resolved, problem string) {
	if !filepath.IsAbs(p) {
		return "", "The ISO path must be absolute"
	}
	r, ok := hostRegularFile(p)
	if !ok {
		return "", "The ISO " + p + " is not a file on the server"
	}
	if !strings.EqualFold(filepath.Ext(r), ".iso") {
		return "", "The ISO must be a .iso file"
	}
	if strings.HasPrefix(r, vmSystemImages+"/") {
		return r, ""
	}
	for _, dir := range vmISOForbidden {
		if r == dir || strings.HasPrefix(r, dir+"/") {
			return "", "The ISO cannot come from " + dir
		}
	}
	return r, ""
}

func vmISOProblem(p string) string {
	_, problem := vmISO(p)
	return problem
}

type vmNameInput struct {
	Name string `json:"name"`
}

// vmState reads a domain's state; ok is false when libvirt has no such VM.
func vmState(name string) (string, bool) {
	if !reVMName.MatchString(name) {
		return "", false
	}
	out, err := hostVirsh("dominfo", name)
	if err != nil {
		return "", false
	}
	state, _, _, _ := parseDomInfo(string(out))
	return state, true
}

func vmNotFound(name string) *fsError {
	return &fsError{Code: "ENOENT", Message: "There is no VM named " + name}
}

// mountSource: what is mounted at a mount point, and its type.
func mountSource(mp string) (source, fstype string, ok bool) {
	for _, l := range strings.Split(hostProcMounts(), "\n") {
		f := strings.Fields(l)
		if len(f) >= 3 && f[1] == mp {
			source, fstype, ok = f[0], f[2], true
		}
	}
	return
}

type vmCreateInput struct {
	Name       string `json:"name"`
	ISO        string `json:"iso"`
	CPUs       int    `json:"cpus"`
	MemoryMiB  int    `json:"memoryMiB"`
	DiskGiB    int    `json:"diskGiB"`
	MountPoint string `json:"mountPoint"`
	Desktop    bool   `json:"desktop"`
	Network    string `json:"network"`
	Internal   bool   `json:"internal"`
}

func planVMCreate(raw json.RawMessage) (*opPlan, *fsError) {
	var in vmCreateInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	bad := func(msg string) (*opPlan, *fsError) { return nil, &fsError{Code: "ERR", Message: msg} }
	switch {
	case !reVMName.MatchString(in.Name):
		return bad("A VM name is 1 to 40 letters, digits, dots, dashes or underscores")
	case in.Network != "local" && in.Network != "nat":
		return bad("network: local or nat")
	case in.CPUs < 1 || in.CPUs > hostCPUs():
		return bad(fmt.Sprintf("CPUs: 1 to %d", hostCPUs()))
	case in.MemoryMiB < 512 || in.MemoryMiB > hostMemMiB():
		return bad(fmt.Sprintf("Memory: 512 MiB to %d MiB", hostMemMiB()))
	case in.DiskGiB < 1:
		return bad("The disk needs at least 1 GiB")
	}
	iso, problem := vmISO(in.ISO)
	if problem != "" {
		return bad(problem)
	}
	if _, exists := vmState(in.Name); exists {
		return nil, &fsError{Code: "EEXIST", Message: "A VM named " + in.Name + " already exists"}
	}
	mp := filepath.Clean(in.MountPoint)
	source, fstype, mounted := mountSource(mp)
	onSystem := mp == vmSystemImages
	if !onSystem && (!mounted || criticalMountPoints[mp]) {
		return bad(mp + " is not a volume")
	}
	h := hostDefaultRoute()
	if in.Network == "local" && h.Iface == "" {
		return bad("The server has no default route: the local network cannot be reached")
	}

	uefi := hostHasUEFI()
	if in.Desktop && !uefi {
		return bad("A recent desktop OS needs UEFI firmware: install the ovmf package")
	}
	spec := vmSpec{Name: in.Name, ISO: iso, CPUs: in.CPUs, MemoryMiB: in.MemoryMiB, Desktop: in.Desktop, Network: in.Network, Internal: in.Internal, BIOS: !uefi}
	var steps []planStep
	if in.Network == "nat" {
		steps = append(steps, ensureNetworkSteps("default")...)
	}
	if in.Internal {
		steps = append(steps, ensureNetworkSteps(vmInternalNetwork)...)
	}
	size := fmt.Sprintf("%dG", in.DiskGiB)
	var disk []planStep
	if fstype == "zfs" && !onSystem {
		zvol := source + "/vms-" + in.Name
		spec.DiskPath, spec.DiskFormat = "/dev/zvol/"+zvol, "raw"
		if hostExists(spec.DiskPath) {
			return nil, &fsError{Code: "EEXIST", Message: "The zvol " + zvol + " already exists"}
		}
		disk = append(disk, cmdStep(zvol, "Create the disk, a sparse zvol of "+size, []string{"zfs", "create", "-s", "-V", size, zvol}))
	} else {
		dir := filepath.Join(mp, "vms")
		if onSystem {
			dir = vmSystemImages
		}
		spec.DiskPath, spec.DiskFormat = filepath.Join(dir, in.Name+".qcow2"), "qcow2"
		if hostExists(spec.DiskPath) {
			return nil, &fsError{Code: "EEXIST", Message: "The disk " + spec.DiskPath + " already exists"}
		}
		// Its folder is made when missing: a detail, not a step of its own.
		mk := cmdStep(spec.DiskPath, "Create the disk, "+size+" at most", []string{"qemu-img", "create", "-f", "qcow2", spec.DiskPath, size})
		create := mk.run
		mk.run = func() (string, error) {
			if err := hostMkdirAll(dir); err != nil {
				return "", err
			}
			return create()
		}
		disk = append(disk, mk)
	}
	virtio := ""
	if in.Desktop && hostExists(vmVirtioISO) {
		virtio = vmVirtioISO
	}
	// libvirt checks the configuration first: a refused definition leaves no
	// disk behind, and a disk that cannot be made takes the definition back.
	define := virshDefineStep("define", in.Name, "Define the VM "+in.Name, vmDomainXML(spec, h, virtio))
	// libvirt may list UEFI firmware it then cannot match (another variant
	// only): an ordinary VM is defined again with BIOS.
	define.run = func() (string, error) {
		err := virshDefine("define", vmDomainXML(spec, h, virtio))
		if err == nil || !strings.Contains(err.Error(), "'efi' firmware") {
			return "", err
		}
		if spec.Desktop {
			return "", fmt.Errorf("no UEFI firmware libvirt can use: install the ovmf package")
		}
		bios := spec
		bios.BIOS = true
		if err := virshDefine("define", vmDomainXML(bios, h, virtio)); err != nil {
			return "", err
		}
		return "No usable UEFI firmware: the VM starts with BIOS", nil
	}
	steps = append(steps, define)
	for _, d := range disk {
		run := d.run
		d.run = func() (string, error) {
			detail, err := run()
			if err != nil {
				_, _ = runArgv(virshArgv("undefine", "--nvram", in.Name))
			}
			return detail, err
		}
		steps = append(steps, d)
	}
	return &opPlan{Op: "vm.create", Steps: steps, Reply: map[string]any{"name": in.Name}}, nil
}

// vmAction builds the plan of a one-command action on an existing VM, when
// the VM is in one of the states it applies to.
func vmAction(raw json.RawMessage, op, summary string, states []string, argv func(name string) []string) (*opPlan, *fsError) {
	var in vmNameInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	state, ok := vmState(in.Name)
	if !ok {
		return nil, vmNotFound(in.Name)
	}
	allowed := false
	for _, s := range states {
		allowed = allowed || s == state
	}
	if !allowed {
		return nil, &fsError{Code: "EBUSY", Message: in.Name + " is " + state}
	}
	return &opPlan{Op: op, Steps: []planStep{cmdStep(in.Name, summary+" "+in.Name, argv(in.Name))},
		Observed: map[string]string{"state": state}}, nil
}

var vmStopped = []string{"shut off", "crashed"}

func planVMStart(raw json.RawMessage) (*opPlan, *fsError) {
	return vmAction(raw, "vm.start", "Start", vmStopped, func(n string) []string { return virshArgv("start", n) })
}

func planVMShutdown(raw json.RawMessage) (*opPlan, *fsError) {
	return vmAction(raw, "vm.shutdown", "Shut down", []string{"running"}, func(n string) []string { return virshArgv("shutdown", n) })
}

func planVMDestroy(raw json.RawMessage) (*opPlan, *fsError) {
	return vmAction(raw, "vm.destroy", "Force off", []string{"running", "paused", "in shutdown"}, func(n string) []string { return virshArgv("destroy", n) })
}

func planVMReboot(raw json.RawMessage) (*opPlan, *fsError) {
	return vmAction(raw, "vm.reboot", "Restart", []string{"running"}, func(n string) []string { return virshArgv("reboot", n) })
}

func planVMAutostart(raw json.RawMessage) (*opPlan, *fsError) {
	var in struct {
		Name string `json:"name"`
		On   bool   `json:"on"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	if _, ok := vmState(in.Name); !ok {
		return nil, vmNotFound(in.Name)
	}
	if in.On {
		return &opPlan{Op: "vm.autostart", Steps: []planStep{cmdStep(in.Name, "Start "+in.Name+" when the server starts", virshArgv("autostart", in.Name))}}, nil
	}
	return &opPlan{Op: "vm.autostart", Steps: []planStep{cmdStep(in.Name, "Do not start "+in.Name+" when the server starts", virshArgv("autostart", "--disable", in.Name))}}, nil
}

func vmDomain(name string) (vmInfo, bool) {
	x, err := hostVirsh("dumpxml", "--inactive", name)
	if err != nil {
		return vmInfo{}, false
	}
	return parseDomainXML(x), true
}

// vmOwnDisk: a disk HSI created for this VM, <volume>/vms/<name>.qcow2 or a
// zvol <dataset>/vms-<name>. Only those are deleted with the VM.
func vmOwnDisk(name, path string) bool {
	if zvol, ok := strings.CutPrefix(path, "/dev/zvol/"); ok {
		return filepath.Base(zvol) == "vms-"+name
	}
	return filepath.Base(path) == name+".qcow2" && (filepath.Base(filepath.Dir(path)) == "vms" || filepath.Dir(path) == vmSystemImages)
}

func planVMRemove(raw json.RawMessage) (*opPlan, *fsError) {
	var in struct {
		Name       string `json:"name"`
		DeleteDisk bool   `json:"deleteDisk"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	state, ok := vmState(in.Name)
	if !ok {
		return nil, vmNotFound(in.Name)
	}
	if state != "shut off" && state != "crashed" {
		return nil, &fsError{Code: "EBUSY", Message: in.Name + " is " + state + ": shut it down first"}
	}
	d, _ := vmDomain(in.Name)
	undefine := cmdStep(in.Name, "Remove the VM "+in.Name+" (its UEFI and TPM state go with it)", virshArgv("undefine", "--nvram", "--tpm", in.Name))
	undefine.Destructive = true
	steps := []planStep{undefine}
	if in.DeleteDisk {
		for _, disk := range d.Disks {
			if disk.Device != "disk" || disk.Path == "" {
				continue
			}
			if !vmOwnDisk(in.Name, disk.Path) {
				// Attached by hand (virsh edit): never HSI's to delete.
				steps = append(steps, planStep{Kind: "info", Target: disk.Path, Summary: "Keep " + disk.Path + ": HSI did not create it"})
				continue
			}
			var s planStep
			if zvol, isZvol := strings.CutPrefix(disk.Path, "/dev/zvol/"); isZvol {
				s = cmdStep(disk.Path, "Delete the disk "+zvol, []string{"zfs", "destroy", zvol})
			} else {
				s = cmdStep(disk.Path, "Delete the disk "+disk.Path, []string{"rm", "-f", disk.Path})
			}
			s.Destructive = true
			steps = append(steps, s)
		}
	}
	return &opPlan{Op: "vm.remove", Steps: steps, Observed: map[string]string{"state": state}}, nil
}

func planVMNetwork(raw json.RawMessage) (*opPlan, *fsError) {
	var in struct {
		Name     string `json:"name"`
		Internal bool   `json:"internal"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	state, ok := vmState(in.Name)
	if !ok {
		return nil, vmNotFound(in.Name)
	}
	d, _ := vmDomain(in.Name)
	if d.Internal == in.Internal {
		return nil, &fsError{Code: "ERR", Message: in.Name + " is already set so"}
	}
	live := func(argv []string) []string {
		if state == "running" {
			return append(argv, "--live")
		}
		return argv
	}
	if in.Internal {
		steps := ensureNetworkSteps(vmInternalNetwork)
		steps = append(steps, cmdStep(in.Name, "Connect "+in.Name+" to the internal network",
			live(virshArgv("attach-interface", in.Name, "network", vmInternalNetwork, "--model", "virtio", "--config"))))
		return &opPlan{Op: "vm.network", Steps: steps}, nil
	}
	var steps []planStep
	for _, n := range d.NICs {
		if n.Kind == "network" && n.Source == vmInternalNetwork {
			steps = append(steps, cmdStep(in.Name, "Disconnect "+in.Name+" from the internal network",
				live(virshArgv("detach-interface", in.Name, "network", "--mac", n.MAC, "--config"))))
		}
	}
	return &opPlan{Op: "vm.network", Steps: steps}, nil
}

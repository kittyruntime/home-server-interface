package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
)

// ── Change a VM ──────────────────────────────────────────────────────────────
//
// Every change goes through virsh, one setting at a time: a VM configured by
// hand keeps everything HSI knows nothing about.

type vmUpdateInput struct {
	Name string `json:"name"`
	// Each one is left out when it does not change.
	CPUs      *int `json:"cpus"`
	MemoryMiB *int `json:"memoryMiB"`
	Disk      *struct {
		Target string `json:"target"`
		GiB    int    `json:"gib"`
	} `json:"disk"`
	ISO *string `json:"iso"` // "" takes the disc out
}

func planVMUpdate(raw json.RawMessage) (*opPlan, *fsError) {
	var in vmUpdateInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, badRequest(err)
	}
	bad := func(msg string) (*opPlan, *fsError) { return nil, &fsError{Code: "ERR", Message: msg} }
	if _, ok := vmState(in.Name); !ok {
		return nil, vmNotFound(in.Name)
	}
	v, ok := readVM(in.Name)
	if !ok {
		return nil, vmNotFound(in.Name)
	}
	if v.State == "in shutdown" {
		return nil, &fsError{Code: "EBUSY", Message: in.Name + " is shutting down: wait until it is off"}
	}
	live := v.State != "shut off" && v.State != "crashed"
	later := ""
	if live {
		later = ", from its next start"
	}
	var steps []planStep

	if in.ISO != nil {
		if v.CDROM == "" {
			return bad(in.Name + " has no CD drive")
		}
		step, problem := vmDiscStep(v, *in.ISO, live)
		if problem != "" {
			return bad(problem)
		}
		steps = append(steps, step...)
	}
	if in.Disk != nil {
		step, fe := vmDiskSteps(v, in.Disk.Target, in.Disk.GiB, live)
		if fe != nil {
			return nil, fe
		}
		steps = append(steps, step...)
	}
	if in.CPUs != nil && *in.CPUs != v.NextCPUs {
		n := *in.CPUs
		if n < 1 || n > hostCPUs() {
			return bad(fmt.Sprintf("CPUs: 1 to %d", hostCPUs()))
		}
		// The most it may have first: the count in use cannot go past it.
		steps = append(steps,
			cmdStep(in.Name, fmt.Sprintf("Allow %s up to %d CPUs%s", in.Name, n, later), virshArgv("setvcpus", in.Name, fmt.Sprint(n), "--maximum", "--config")),
			cmdStep(in.Name, fmt.Sprintf("Give it %d CPUs%s", n, later), virshArgv("setvcpus", in.Name, fmt.Sprint(n), "--config")))
	}
	if in.MemoryMiB != nil && *in.MemoryMiB != v.NextMemoryMiB {
		n := *in.MemoryMiB
		if n < 512 || n > hostMemMiB() {
			return bad(fmt.Sprintf("Memory: 512 MiB to %d MiB", hostMemMiB()))
		}
		size := fmt.Sprintf("%dMiB", n)
		steps = append(steps,
			cmdStep(in.Name, fmt.Sprintf("Allow %s up to %d MiB of memory%s", in.Name, n, later), virshArgv("setmaxmem", in.Name, size, "--config")),
			cmdStep(in.Name, fmt.Sprintf("Give it %d MiB of memory%s", n, later), virshArgv("setmem", in.Name, size, "--config")))
	}
	if len(steps) == 0 {
		return bad("Nothing changes")
	}
	return &opPlan{Op: "vm.update", Steps: steps, Observed: map[string]string{"state": v.State}}, nil
}

// vmDiscStep changes what is in the CD drive, at once when the VM runs.
func vmDiscStep(v vmInfo, iso string, live bool) ([]planStep, string) {
	current := ""
	for _, d := range v.Disks {
		if d.Target == v.CDROM {
			current = d.Path
		}
	}
	scope := []string{"--config"}
	if live {
		scope = append(scope, "--live")
	}
	if iso == "" {
		if current == "" {
			return nil, ""
		}
		return []planStep{cmdStep(v.Name, "Take "+filepath.Base(current)+" out of the CD drive",
			virshArgv(append([]string{"change-media", v.Name, v.CDROM, "--eject"}, scope...)...))}, ""
	}
	resolved, problem := vmISO(iso)
	if problem != "" || resolved == current {
		return nil, problem
	}
	return []planStep{cmdStep(v.Name, "Put "+filepath.Base(resolved)+" in the CD drive",
		virshArgv(append([]string{"change-media", v.Name, v.CDROM, resolved, "--update"}, scope...)...))}, ""
}

// vmDiskSteps makes a disk HSI created larger. Never smaller: what the guest
// wrote past the new end would be lost.
func vmDiskSteps(v vmInfo, target string, gib int, live bool) ([]planStep, *fsError) {
	bad := func(msg string) ([]planStep, *fsError) { return nil, &fsError{Code: "ERR", Message: msg} }
	path := ""
	for _, d := range v.Disks {
		if d.Target == target && d.Device == "disk" {
			path = d.Path
		}
	}
	if path == "" {
		return bad(v.Name + " has no disk " + target)
	}
	if !vmOwnDisk(v.Name, path) {
		return bad("HSI did not create " + path + ": resize it by hand")
	}
	capacity := vmDiskCapacity(v.Name, target)
	if capacity <= 0 {
		return bad("The size of " + path + " could not be read")
	}
	want := int64(gib) << 30
	if want == capacity {
		return nil, nil
	}
	if want < capacity {
		return bad(fmt.Sprintf("A disk only grows: %s is %.4g GiB", path, float64(capacity)/(1<<30)))
	}
	size := fmt.Sprintf("%dG", gib)
	grow := func(argv []string) planStep {
		s := cmdStep(path, "Grow the disk to "+size, argv)
		run := s.run
		s.run = func() (string, error) {
			defer forgetVMDisks(v.Name)
			return run()
		}
		return s
	}
	tell := virshArgv("blockresize", v.Name, target, size)
	if zvol, ok := strings.CutPrefix(path, "/dev/zvol/"); ok {
		steps := []planStep{grow([]string{"zfs", "set", "volsize=" + size, zvol})}
		if live {
			steps = append(steps, cmdStep(v.Name, "Tell the running VM its disk is larger", tell))
		}
		return steps, nil
	}
	if live {
		return []planStep{grow(tell)}, nil
	}
	return []planStep{grow([]string{"qemu-img", "resize", "-f", "qcow2", path, size})}, nil
}

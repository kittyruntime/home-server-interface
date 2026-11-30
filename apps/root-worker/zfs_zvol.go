package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ── ZFS volumes (zvols): block devices cut from a pool ──────────────────────
// For virtual machines, iSCSI or a filesystem ZFS does not manage. HSI creates,
// grows and deletes them; it never shrinks one (what lies beyond is lost).

type zfsZvol struct {
	Name      string `json:"name"`
	Pool      string `json:"pool"`
	Size      int64  `json:"size"`
	Used      int64  `json:"used"`
	Sparse    bool   `json:"sparse"` // no space reserved: it takes only what is written
	BlockSize int64  `json:"blockSize"`
	Device    string `json:"device"`
	InUse     string `json:"inUse,omitempty"` // why it cannot be deleted now
}

const zvolListCols = "name,volsize,used,refreservation,volblocksize"

// parseZvols reads `zfs list -Hp -t volume -o name,volsize,used,refreservation,volblocksize`.
func parseZvols(out string) []zfsZvol {
	res := []zfsZvol{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(strings.TrimSpace(line), "\t")
		if len(f) < 5 {
			continue
		}
		res = append(res, zfsZvol{
			Name: f[0], Pool: strings.SplitN(f[0], "/", 2)[0], Size: atoi64(f[1]), Used: atoi64(f[2]),
			Sparse: f[3] == "none" || f[3] == "0", BlockSize: atoi64(f[4]), Device: "/dev/zvol/" + f[0],
		})
	}
	return res
}

func listZvols() []zfsZvol {
	out, err := hostOutput("zfs", "list", "-Hp", "-t", "volume", "-o", zvolListCols)
	if err != nil {
		return []zfsZvol{}
	}
	z := parseZvols(string(out))
	for i := range z {
		z[i].InUse = zvolInUse(z[i].Name)
	}
	return z
}

// zvolInUse says what holds a zvol, read on every listing: a mount of it or
// of a partition (by major:minor, whatever path was mounted), a swap, or a
// holder (device mapper, md, an LVM physical volume).
var zvolInUse = func(name string) string {
	real, err := filepath.EvalSymlinks("/dev/zvol/" + name)
	if err != nil {
		return ""
	}
	base := filepath.Base(real)
	parts, _ := filepath.Glob("/sys/block/" + base + "/" + base + "*")
	devs := map[string]bool{}
	for _, d := range append([]string{"/sys/block/" + base}, parts...) {
		if b, err := os.ReadFile(d + "/dev"); err == nil {
			devs[strings.TrimSpace(string(b))] = true
		}
	}
	if mi, err := os.ReadFile("/proc/self/mountinfo"); err == nil {
		if u := zvolMountUse(devs, string(mi)); u != "" {
			return u
		}
	}
	if sw, err := os.ReadFile("/proc/swaps"); err == nil {
		if u := zvolSwapUse(real, string(sw)); u != "" {
			return u
		}
	}
	for _, d := range append([]string{"/sys/block/" + base}, parts...) {
		if hs, err := os.ReadDir(d + "/holders"); err == nil && len(hs) > 0 {
			return "used by " + hs[0].Name()
		}
	}
	return ""
}

// zvolOpenCheck: a process holding the zvol open (a running VM). Scanning
// every process's descriptors costs more: only before a deletion.
var zvolOpenCheck = func(name string) string {
	real, err := filepath.EvalSymlinks("/dev/zvol/" + name)
	if err != nil {
		return ""
	}
	return zvolOpenBy(real, "/proc")
}

// zvolMountUse reads /proc/self/mountinfo: field 3 is the device's major:minor.
func zvolMountUse(devs map[string]bool, mountinfo string) string {
	for _, line := range strings.Split(mountinfo, "\n") {
		f := strings.Fields(line)
		if len(f) >= 5 && devs[f[2]] {
			return "mounted on " + f[4]
		}
	}
	return ""
}

// zvolSwapUse reads /proc/swaps.
func zvolSwapUse(real, swaps string) string {
	for _, line := range strings.Split(swaps, "\n") {
		f := strings.Fields(line)
		if len(f) > 0 && (f[0] == real || strings.HasPrefix(f[0], real+"p")) {
			return "used as swap"
		}
	}
	return ""
}

// zvolOpenBy finds a process with the zvol or one of its partitions open.
func zvolOpenBy(real, proc string) string {
	entries, _ := os.ReadDir(proc)
	self := strconv.Itoa(os.Getpid())
	for _, e := range entries {
		pid := e.Name()
		if _, err := strconv.Atoi(pid); err != nil || pid == self {
			continue
		}
		fds, _ := os.ReadDir(filepath.Join(proc, pid, "fd"))
		for _, fd := range fds {
			target, err := os.Readlink(filepath.Join(proc, pid, "fd", fd.Name()))
			if err == nil && (target == real || strings.HasPrefix(target, real+"p")) {
				comm, _ := os.ReadFile(filepath.Join(proc, pid, "comm"))
				return "open by " + strings.TrimSpace(string(comm)) + " (pid " + pid + ")"
			}
		}
	}
	return ""
}

func zvolsClause(names []string) string {
	if len(names) == 0 {
		return ""
	}
	return ", with its zvols " + strings.Join(names, ", ")
}

func findZvol(name string) *zfsZvol {
	for _, z := range listZvols() {
		if z.Name == name {
			return &z
		}
	}
	return nil
}

const mib = 1 << 20

func planZfsZvolCreate(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name   string `json:"name"`
		Size   int64  `json:"size"`
		Sparse bool   `json:"sparse"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	_, parent, _, ok := splitDataset(req.Name)
	if !ok {
		return nil, &fsError{Code: "ERR", Message: "invalid name: pool/name, with letters, digits, - _ . :"}
	}
	if req.Size <= 0 {
		return nil, &fsError{Code: "ERR", Message: "give the zvol a size"}
	}
	size := (req.Size + mib - 1) / mib * mib
	info := zfsSnapshot()
	exists := findDataset(info.Datasets, req.Name) != nil
	for _, z := range info.Zvols {
		exists = exists || z.Name == req.Name
	}
	if exists {
		return nil, &fsError{Code: "EEXIST", Message: req.Name + " already exists"}
	}
	if findDataset(info.Datasets, parent) == nil {
		return nil, &fsError{Code: "ENOENT", Message: parent + " does not exist"}
	}
	if !req.Sparse {
		out, err := hostOutput("zfs", "get", "-Hp", "-o", "value", "available", parent)
		// A reserved zvol also takes its metadata (and raidz padding): 2% kept aside.
		if avail := atoi64(strings.TrimSpace(string(out))); err == nil && avail > 0 && size > avail-avail/50 {
			return nil, &fsError{Code: "ENOSPC", Message: "about " + strconv.FormatInt(avail, 10) + " bytes are free in " + parent + ", some of which a reserved zvol needs for its metadata: choose a smaller size, or a sparse zvol"}
		}
	}
	argv := []string{"zfs", "create"}
	if req.Sparse {
		argv = append(argv, "-s")
	}
	argv = append(argv, "-V", strconv.FormatInt(size, 10), req.Name)
	summary := "Create the zvol " + req.Name + " (" + strconv.FormatInt(size, 10) + " bytes"
	if req.Sparse {
		summary += ", sparse: it takes only what is written"
	} else {
		summary += ", reserved in the pool"
	}
	summary += "), a block device at /dev/zvol/" + req.Name
	return &opPlan{Op: "zfs.zvol.create", Steps: []planStep{cmdStep(req.Name, summary, argv)}, Observed: map[string]string{}}, nil
}

func planZfsZvolResize(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	z := findZvol(req.Name)
	if z == nil {
		return nil, &fsError{Code: "ENOENT", Message: req.Name + " is not a zvol"}
	}
	size := (req.Size + mib - 1) / mib * mib
	if size <= z.Size {
		return nil, &fsError{Code: "ERR", Message: "a zvol can only grow here: shrinking it would cut what lies beyond the new size"}
	}
	s := cmdStep(req.Name, "Grow "+req.Name+" to "+strconv.FormatInt(size, 10)+" bytes (what uses it must then grow its own partition or filesystem)",
		[]string{"zfs", "set", "volsize=" + strconv.FormatInt(size, 10), req.Name})
	return &opPlan{Op: "zfs.zvol.resize", Steps: []planStep{s}, Observed: map[string]string{"size": strconv.FormatInt(z.Size, 10)}}, nil
}

func planZfsZvolDestroy(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	z := findZvol(req.Name)
	if z == nil {
		return nil, &fsError{Code: "ENOENT", Message: req.Name + " is not a zvol"}
	}
	if z.InUse != "" {
		return nil, &fsError{Code: "EBUSY", Message: req.Name + " is " + z.InUse + ": stop using it first"}
	}
	if open := zvolOpenCheck(req.Name); open != "" {
		return nil, &fsError{Code: "EBUSY", Message: req.Name + " is " + open + ": stop it first"}
	}
	// Snapshots or children: refused (zfs destroy without -r would refuse too).
	out, err := hostOutput("zfs", "list", "-H", "-o", "name", "-t", "all", "-r", req.Name)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: "could not list what " + req.Name + " holds: " + err.Error()}
	}
	{
		for _, line := range strings.Split(string(out), "\n") {
			n := strings.TrimSpace(line)
			if strings.HasPrefix(n, req.Name+"@") || strings.HasPrefix(n, req.Name+"/") {
				return nil, &fsError{Code: "ERR", Message: req.Name + " holds " + n + ": delete it first"}
			}
		}
	}
	s := cmdStep(req.Name, "Delete the zvol "+req.Name+" and everything written on it", []string{"zfs", "destroy", req.Name})
	s.Destructive = true
	return &opPlan{Op: "zfs.zvol.destroy", Steps: []planStep{s}, Observed: map[string]string{}}, nil
}

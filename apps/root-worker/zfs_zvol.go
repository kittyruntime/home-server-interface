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

// zvolInUse says what holds a zvol: a mount of it or of one of its
// partitions, or a holder (device mapper, md, a VM's open device is not seen).
var zvolInUse = func(name string) string {
	real, err := filepath.EvalSymlinks("/dev/zvol/" + name)
	if err != nil {
		return ""
	}
	base := filepath.Base(real)
	if mounts, err := os.ReadFile("/proc/self/mounts"); err == nil {
		for _, line := range strings.Split(string(mounts), "\n") {
			f := strings.Fields(line)
			if len(f) >= 2 && (f[0] == real || strings.HasPrefix(f[0], real+"p")) {
				return "mounted on " + f[1]
			}
		}
	}
	dirs, _ := filepath.Glob("/sys/block/" + base + "/" + base + "*/holders")
	for _, d := range append([]string{"/sys/block/" + base + "/holders"}, dirs...) {
		if hs, err := os.ReadDir(d); err == nil && len(hs) > 0 {
			return "used by " + hs[0].Name()
		}
	}
	return ""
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
	if findDataset(info.Datasets, req.Name) != nil || findZvol(req.Name) != nil {
		return nil, &fsError{Code: "EEXIST", Message: req.Name + " already exists"}
	}
	if findDataset(info.Datasets, parent) == nil {
		return nil, &fsError{Code: "ENOENT", Message: parent + " does not exist"}
	}
	if !req.Sparse {
		out, err := hostOutput("zfs", "get", "-Hp", "-o", "value", "available", parent)
		if avail := atoi64(strings.TrimSpace(string(out))); err == nil && avail > 0 && size > avail {
			return nil, &fsError{Code: "ENOSPC", Message: "only " + strconv.FormatInt(avail, 10) + " bytes are free in " + parent + ": choose a smaller size, or a sparse zvol"}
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
	if out, err := hostOutput("zfs", "list", "-H", "-o", "name", "-t", "all", "-r", req.Name); err == nil {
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

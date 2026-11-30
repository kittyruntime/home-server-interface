package main

import (
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"golang.org/x/sys/unix"
)

// ── LVM snapshots: copy-on-write copies of an LVM volume ────────────────────
// A snapshot takes a share of the volume group's free space; the blocks the
// volume changes are copied there first. Full, it becomes invalid.

var lvmSnapshotRulesPath = "/etc/hsi/lvm-snapshots.json"

type lvmSnap struct {
	Name    string  `json:"name"` // vg/snap
	VG      string  `json:"vg"`
	Short   string  `json:"short"`  // the snapshot LV
	Origin  string  `json:"origin"` // vg/lv
	Size    int64   `json:"size"`   // its copy-on-write space
	UsedPct float64 `json:"usedPct"`
	Created int64   `json:"created"`
	Invalid bool    `json:"invalid"` // full: its data is lost
}

type lvmSnapRule struct {
	LV      string `json:"lv"` // vg/lv
	Every   string `json:"every"`
	Keep    int    `json:"keep"`
	SizePct int    `json:"sizePct"`
}

var reLvName = regexp.MustCompile(`^[A-Za-z0-9+_.][A-Za-z0-9+_.-]{0,126}$`)

// splitLv checks vg/lv.
func splitLv(s string) (vg, lv string, ok bool) {
	vg, lv, found := strings.Cut(s, "/")
	if !found || !reLvName.MatchString(vg) || !reLvName.MatchString(lv) || vg == "." || vg == ".." || lv == "." || lv == ".." {
		return "", "", false
	}
	return vg, lv, true
}

type lvRow struct {
	Name, VG, Origin, Attr string
	Size                   int64
	DataPct                float64
	Time                   int64
}

func lvRows(report []byte) []lvRow {
	rows := []lvRow{}
	for _, r := range parseLvmReport(report, "lv") {
		pct, _ := strconv.ParseFloat(r["data_percent"], 64)
		var created int64
		if t, err := time.Parse("2006-01-02 15:04:05 -0700", r["lv_time"]); err == nil {
			created = t.Unix()
		}
		rows = append(rows, lvRow{Name: r["lv_name"], VG: r["vg_name"], Origin: r["origin"], Attr: r["lv_attr"], Size: lvmParseInt(r["lv_size"]), DataPct: pct, Time: created})
	}
	return rows
}

func lvsReport() []byte {
	out, err := hostOutput("lvs", "--reportformat", "json", "--units", "b", "--nosuffix", "-o", "lv_name,vg_name,origin,lv_size,data_percent,lv_time,lv_attr")
	if err != nil {
		return []byte(`{"report":[]}`)
	}
	return out
}

// parseLvmSnapshots keeps the snapshots (attr s, or S once invalid), oldest first.
func parseLvmSnapshots(report []byte) []lvmSnap {
	snaps := []lvmSnap{}
	for _, r := range lvRows(report) {
		if r.Origin == "" || r.Attr == "" || (r.Attr[0] != 's' && r.Attr[0] != 'S') {
			continue
		}
		snaps = append(snaps, lvmSnap{Name: r.VG + "/" + r.Name, VG: r.VG, Short: r.Name, Origin: r.VG + "/" + r.Origin,
			Size: r.Size, UsedPct: r.DataPct, Created: r.Time, Invalid: r.Attr[0] == 'S'})
	}
	sort.SliceStable(snaps, func(i, j int) bool { return snaps[i].Created < snaps[j].Created })
	return snaps
}

func listLvmSnapshots() []lvmSnap { return parseLvmSnapshots(lvsReport()) }

func findLvmSnapshot(name string) (*lvmSnap, *fsError) {
	if _, _, ok := splitLv(name); !ok {
		return nil, &fsError{Code: "ERR", Message: "invalid snapshot"}
	}
	for _, s := range listLvmSnapshots() {
		if s.Name == name {
			return &s, nil
		}
	}
	return nil, &fsError{Code: "ENOENT", Message: name + " is not a snapshot"}
}

// lvmOriginInfo: where an LV is mounted (empty when it is not) and its filesystem.
var lvmOriginInfo = func(vg, lv string) (mount, fstype string) {
	dev := "/dev/" + vg + "/" + lv
	if out, err := hostOutput("findmnt", "-n", "-o", "TARGET", "--source", dev); err == nil {
		mount = strings.TrimSpace(strings.SplitN(string(out), "\n", 2)[0])
	}
	return mount, hostBlkid(dev, "TYPE")
}

// dataMount: a volume HSI may snapshot is mounted in the data folders, or not at all.
var dataMountRoots = []string{"/srv/", "/mnt/", "/media/"}

func dataMount(mp string) bool {
	if mp == "" {
		return true
	}
	for _, r := range dataMountRoots {
		if strings.HasPrefix(mp, r) {
			return true
		}
	}
	return false
}

// lvmSnapSize: a percent of the origin, rounded up to the VG's extents.
func lvmSnapSize(vg string, originSize int64, pct int) (size, free int64, fe *fsError) {
	out, err := hostOutput("vgs", "--reportformat", "json", "--units", "b", "--nosuffix", "-o", "vg_name,vg_free,vg_extent_size", vg)
	if err != nil {
		return 0, 0, &fsError{Code: "ERR", Message: "could not read the volume group " + vg}
	}
	var extent int64 = 4 << 20
	for _, r := range parseLvmReport(out, "vg") {
		if r["vg_name"] == vg {
			free = lvmParseInt(r["vg_free"])
			if e := lvmParseInt(r["vg_extent_size"]); e > 0 {
				extent = e
			}
		}
	}
	size = (originSize*int64(pct)/100 + extent - 1) / extent * extent
	return size, free, nil
}

func lvmSnapName(lv, every string, at time.Time) string {
	format := "20060102-1504"
	if every == "manual" {
		format = "20060102-150405"
	}
	return lv + "-hsi-" + every + "-" + at.Format(format)
}

func planLvmSnapshotCreate(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		LV      string `json:"lv"`
		SizePct int    `json:"sizePct"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	vg, lv, ok := splitLv(req.LV)
	if !ok {
		return nil, &fsError{Code: "ERR", Message: "invalid volume: vg/lv"}
	}
	if req.SizePct < 1 || req.SizePct > 100 {
		return nil, &fsError{Code: "ERR", Message: "give the snapshot between 1 and 100 % of the volume's size"}
	}
	var origin *lvRow
	for _, r := range lvRows(lvsReport()) {
		if r.VG == vg && r.Name == lv {
			row := r
			origin = &row
		}
	}
	if origin == nil {
		return nil, &fsError{Code: "ENOENT", Message: req.LV + " does not exist"}
	}
	if origin.Origin != "" {
		return nil, &fsError{Code: "ERR", Message: req.LV + " is itself a snapshot"}
	}
	mp, _ := lvmOriginInfo(vg, lv)
	if !dataMount(mp) {
		return nil, &fsError{Code: "ERR", Message: req.LV + " is mounted on " + mp + ", a system folder: HSI snapshots data volumes only"}
	}
	size, free, fe := lvmSnapSize(vg, origin.Size, req.SizePct)
	if fe != nil {
		return nil, fe
	}
	if size > free {
		return nil, &fsError{Code: "ENOSPC", Message: vg + " has " + strconv.FormatInt(free, 10) + " bytes free, the snapshot needs " + strconv.FormatInt(size, 10) + ": choose a smaller size"}
	}
	sizeArg := strconv.FormatInt(size, 10) + "b"
	shown := lv + "-hsi-manual-<date>-<time>"
	step := planStep{Kind: "run", Target: req.LV,
		Summary: "Take a snapshot of " + req.LV + " (" + shown + "), with " + sizeArg + " of " + vg + " for the blocks the volume changes; full, the snapshot becomes invalid",
		Command: []string{"lvcreate", "-s", "-L", sizeArg, "-n", shown, req.LV},
		run: func() (string, error) {
			name := lvmSnapName(lv, "manual", zfsNow())
			if out, err := runArgv([]string{"lvcreate", "-s", "-L", sizeArg, "-n", name, req.LV}); err != nil {
				return "", cmdError{cmdErrMessage(out, err)}
			}
			return vg + "/" + name, nil
		}}
	return &opPlan{Op: "lvm.snapshot.create", Steps: []planStep{step}, Observed: map[string]string{"free": strconv.FormatInt(free, 10)}}, nil
}

func planLvmSnapshotDestroy(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Snapshot string `json:"snapshot"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	s, fe := findLvmSnapshot(req.Snapshot)
	if fe != nil {
		return nil, fe
	}
	step := cmdStep(s.Name, "Delete the snapshot "+s.Name+" of "+s.Origin, []string{"lvremove", "-y", s.Name})
	step.Destructive = true
	return &opPlan{Op: "lvm.snapshot.destroy", Steps: []planStep{step}, Observed: map[string]string{}}, nil
}

func planLvmSnapshotRollback(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Snapshot string `json:"snapshot"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	s, fe := findLvmSnapshot(req.Snapshot)
	if fe != nil {
		return nil, fe
	}
	if s.Invalid {
		return nil, &fsError{Code: "ERR", Message: s.Name + " is full and invalid: its data is lost, it can only be deleted"}
	}
	vg, lv, _ := splitLv(s.Origin)
	mp, _ := lvmOriginInfo(vg, lv)
	if !dataMount(mp) {
		return nil, &fsError{Code: "ERR", Message: s.Origin + " is mounted on " + mp + ", a system folder"}
	}
	steps := []planStep{}
	if mp != "" {
		steps = append(steps, cmdStep(mp, "Unmount "+mp+" (if it is busy, nothing is changed)", []string{"umount", mp}))
	}
	merge := cmdStep(s.Origin, "Roll "+s.Origin+" back to "+s.Short+": every change made since is lost, and the snapshot is used up", []string{"lvconvert", "--merge", s.Name})
	merge.Destructive = true
	steps = append(steps, merge)
	if mp != "" {
		m := cmdStep(mp, "Mount "+mp+" again", []string{"mount", mp})
		m.OnFailure = "warn"
		steps = append(steps, m)
	}
	return &opPlan{Op: "lvm.snapshot.rollback", Steps: steps, Observed: map[string]string{"mount": mp}}, nil
}

// lvmSnapMount mounts a snapshot read-only for one browse or restore.
var lvmSnapMount = func(vg, snap, fstype string) (string, error) {
	dir := filepath.Join("/run/hsi/lvm-snap", vg+"-"+snap)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	opts := "ro,nosuid,nodev,noexec"
	switch fstype {
	case "ext4", "ext3", "ext2":
		opts += ",noload"
	case "xfs":
		opts += ",nouuid,norecovery"
	}
	if out, err := runArgv([]string{"mount", "-o", opts, "/dev/" + vg + "/" + snap, dir}); err != nil {
		return "", errors.New(cmdErrMessage(out, err))
	}
	return dir, nil
}

var lvmSnapUmount = func(dir string) error {
	if out, err := runArgv([]string{"umount", dir}); err != nil {
		return errors.New(cmdErrMessage(out, err))
	}
	_ = os.Remove(dir)
	return nil
}

// lvmSnapOpen mounts a valid snapshot and gives its origin's mount point.
func lvmSnapOpen(snapshot string) (s *lvmSnap, dir, originMount string, fe *fsError) {
	s, fe = findLvmSnapshot(snapshot)
	if fe != nil {
		return nil, "", "", fe
	}
	if s.Invalid {
		return nil, "", "", &fsError{Code: "ERR", Message: s.Name + " is full and invalid: it cannot be read"}
	}
	vg, lv, _ := splitLv(s.Origin)
	originMount, fstype := lvmOriginInfo(vg, lv)
	if !dataMount(originMount) {
		return nil, "", "", &fsError{Code: "ERR", Message: s.Origin + " is not a data volume"}
	}
	dir, err := lvmSnapMount(s.VG, s.Short, fstype)
	if err != nil {
		return nil, "", "", &fsError{Code: "ERR", Message: "could not mount " + s.Name + ": " + err.Error()}
	}
	return s, dir, originMount, nil
}

func lvmSnapshotLs(snapshot, p string) ([]snapEntry, bool, *fsError) {
	rel, ok := cleanSnapPath(p)
	if !ok {
		return nil, false, &fsError{Code: "ERR", Message: "invalid path"}
	}
	_, dir, _, fe := lvmSnapOpen(snapshot)
	if fe != nil {
		return nil, false, fe
	}
	defer func() { _ = lvmSnapUmount(dir) }()
	return listNoLinks(dir, rel, p, func(string) bool { return false })
}

func planLvmSnapshotRestore(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Snapshot string `json:"snapshot"`
		Path     string `json:"path"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	rel, ok := cleanSnapPath(req.Path)
	if !ok || rel == "" {
		return nil, &fsError{Code: "ERR", Message: "pick a file or a folder to restore"}
	}
	s, dir, mount, fe := lvmSnapOpen(req.Snapshot)
	if fe != nil {
		return nil, fe
	}
	parentRel, base := path.Split(rel)
	parentRel = strings.TrimSuffix(parentRel, "/")
	// Checked on the mounted snapshot, then unmounted: the copy mounts it again.
	isDir, fe := func() (bool, *fsError) {
		defer func() { _ = lvmSnapUmount(dir) }()
		sfd, err := openNoLinks(dir, parentRel)
		if err != nil {
			return false, &fsError{Code: "ERR", Message: req.Path + " is not in the snapshot"}
		}
		defer unix.Close(sfd)
		var st unix.Stat_t
		if unix.Fstatat(sfd, base, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
			return false, &fsError{Code: "ENOENT", Message: req.Path + " is not in the snapshot"}
		}
		return st.Mode&unix.S_IFMT == unix.S_IFDIR, nil
	}()
	if fe != nil {
		return nil, fe
	}
	if mount == "" {
		return nil, &fsError{Code: "ERR", Message: s.Origin + " is not mounted: mount it to restore into it"}
	}
	dfd, err := openNoLinks(mount, parentRel)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: "the folder of " + req.Path + " no longer exists as a folder in " + mount + ": restore its parent folder instead"}
	}
	unix.Close(dfd)
	if restoreBusy.Load() {
		return nil, &fsError{Code: "EBUSY", Message: "a restore is still copying: wait for it to finish"}
	}
	shown := strings.Replace(restoredName(base, isDir, time.Date(2006, 1, 2, 15, 4, 0, 0, time.Local)), "2006-01-02 15-04", "<date> <time>", 1)
	target := filepath.Join(mount, parentRel, shown)
	vg, lv, _ := splitLv(s.Origin)
	step := planStep{Kind: "create", Target: target,
		Summary: "Copy " + req.Path + " from the snapshot " + s.Short + " (mounted read-only for the copy) next to the original, as " + shown + " (nothing is overwritten)",
		Command: []string{"cp", "-a", "--", "/dev/" + s.Name + ":/" + rel, target},
		run: func() (string, error) {
			_, fstype := lvmOriginInfo(vg, lv)
			dir, err := lvmSnapMount(s.VG, s.Short, fstype)
			if err != nil {
				return "", err
			}
			return restoreFromSnapshotThen(mount, parentRel, filepath.Join(dir, rel), restoredName(base, isDir, zfsNow()), func() { _ = lvmSnapUmount(dir) })
		}}
	return &opPlan{Op: "lvm.snapshot.restore", Steps: []planStep{step}, Observed: map[string]string{}}, nil
}

func loadLvmSnapRules() []lvmSnapRule {
	rules := []lvmSnapRule{}
	if b, err := os.ReadFile(lvmSnapshotRulesPath); err == nil {
		_ = json.Unmarshal(b, &rules)
	}
	return rules
}

func planLvmSnapshotRules(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Rules []lvmSnapRule `json:"rules"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	lvs := map[string]bool{}
	for _, r := range lvRows(lvsReport()) {
		if r.Origin == "" {
			lvs[r.VG+"/"+r.Name] = true
		}
	}
	saved := map[lvmSnapRule]bool{}
	for _, r := range loadLvmSnapRules() {
		saved[r] = true
	}
	seen := map[string]bool{}
	for _, r := range req.Rules {
		switch {
		case !lvs[r.LV] && !saved[r]:
			return nil, &fsError{Code: "ERR", Message: r.LV + " does not exist"}
		case !snapEvery[r.Every]:
			return nil, &fsError{Code: "ERR", Message: "invalid period " + r.Every}
		case r.Keep < 1 || r.Keep > 1000:
			return nil, &fsError{Code: "ERR", Message: "keep between 1 and 1000 snapshots"}
		case r.SizePct < 1 || r.SizePct > 100:
			return nil, &fsError{Code: "ERR", Message: "a snapshot takes between 1 and 100 % of its volume"}
		case seen[r.LV+"@"+r.Every]:
			return nil, &fsError{Code: "ERR", Message: r.LV + " has two " + r.Every + " rules"}
		}
		seen[r.LV+"@"+r.Every] = true
	}
	if req.Rules == nil {
		req.Rules = []lvmSnapRule{}
	}
	before, readErr := os.ReadFile(lvmSnapshotRulesPath)
	kind := "update"
	if readErr != nil {
		kind = "create"
	}
	b, _ := json.MarshalIndent(req.Rules, "", "  ")
	next := append(b, '\n')
	step := planStep{Kind: kind, Target: lvmSnapshotRulesPath, Summary: "Save the scheduled LVM snapshots",
		Diff: unifiedDiff(lvmSnapshotRulesPath, string(before), string(next)),
		run: func() (string, error) {
			if err := os.MkdirAll(filepath.Dir(lvmSnapshotRulesPath), 0o755); err != nil {
				return "", err
			}
			return "", writeFileAtomic(lvmSnapshotRulesPath, next, 0o644)
		}}
	return &opPlan{Op: "lvm.snapshot.rules", Steps: []planStep{step}, Observed: map[string]string{}}, nil
}

// runLvmSnapshotRules takes the due scheduled snapshots and deletes the
// oldest beyond each rule's keep: only <lv>-hsi-<every>-* snapshots of that volume.
func runLvmSnapshotRules() []taskResult {
	rules := loadLvmSnapRules()
	if len(rules) == 0 {
		return nil
	}
	rows := lvRows(lvsReport())
	snaps := parseLvmSnapshots(lvsReport())
	now := zfsNow()
	results := []taskResult{}
	for _, r := range rules {
		vg, lv, ok := splitLv(r.LV)
		var origin *lvRow
		for _, x := range rows {
			if ok && x.VG == vg && x.Name == lv && x.Origin == "" {
				row := x
				origin = &row
			}
		}
		if origin == nil || !snapEvery[r.Every] || r.Keep < 1 || r.SizePct < 1 {
			results = append(results, taskResult{Device: r.LV, Status: "skipped", Message: "the volume is gone or the rule is invalid"})
			continue
		}
		prefix := lv + "-hsi-" + r.Every + "-"
		mine := []lvmSnap{}
		for _, s := range snaps {
			if s.Origin == r.LV && strings.HasPrefix(s.Short, prefix) {
				mine = append(mine, s)
			}
		}
		name := lvmSnapName(lv, r.Every, now)
		taken := false
		for _, s := range mine {
			taken = taken || s.Short == name
		}
		if !taken && (len(mine) == 0 || snapDue(r.Every, time.Unix(mine[len(mine)-1].Created, 0), now)) {
			size, free, fe := lvmSnapSize(vg, origin.Size, r.SizePct)
			switch {
			case fe != nil:
				results = append(results, taskResult{Device: r.LV, Status: "error", Message: fe.Message})
			case size > free:
				results = append(results, taskResult{Device: r.LV, Status: "error", Message: "not enough free space in " + vg})
			default:
				if out, err := runArgv([]string{"lvcreate", "-s", "-L", strconv.FormatInt(size, 10) + "b", "-n", name, r.LV}); err != nil {
					results = append(results, taskResult{Device: r.LV, Status: "error", Message: cmdErrMessage(out, err)})
				} else {
					mine = append(mine, lvmSnap{Name: vg + "/" + name, Short: name})
					results = append(results, taskResult{Device: vg + "/" + name, Status: "started"})
				}
			}
		}
		for len(mine) > r.Keep {
			if out, err := runArgv([]string{"lvremove", "-y", mine[0].Name}); err != nil {
				results = append(results, taskResult{Device: mine[0].Name, Status: "error", Message: cmdErrMessage(out, err)})
			}
			mine = mine[1:]
		}
	}
	return results
}

func handleLvmSnapshots(nc *nats.Conn, msg *nats.Msg) {
	replyOk(nc, msg.Reply, map[string]any{"snapshots": listLvmSnapshots(), "rules": loadLvmSnapRules()})
}

func handleLvmSnapshotLs(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Snapshot string `json:"snapshot"`
		Path     string `json:"path"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	entries, truncated, fe := lvmSnapshotLs(req.Snapshot, req.Path)
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"entries": entries, "truncated": truncated})
}

// lvmDmName: the device-mapper name of vg/lv (a dash in a name is doubled).
func lvmDmName(vg, lv string) string {
	return strings.ReplaceAll(vg, "-", "--") + "-" + strings.ReplaceAll(lv, "-", "--")
}

// markLvmRoles marks LVM snapshots and the -real/-cow devices LVM puts
// under a volume with snapshots (a single dash: an LV's own dash is doubled).
func markLvmRoles(devs []BlockDev, snapDm map[string]bool) {
	for i := range devs {
		d := &devs[i]
		if d.Type == "lvm" {
			switch {
			case snapDm[d.Name]:
				d.LvmRole = "snapshot"
			case (strings.HasSuffix(d.Name, "-real") && !strings.HasSuffix(d.Name, "--real")) ||
				(strings.HasSuffix(d.Name, "-cow") && !strings.HasSuffix(d.Name, "--cow")):
				d.LvmRole = "internal"
			}
		}
		markLvmRoles(d.Children, snapDm)
	}
}

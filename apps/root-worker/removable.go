package main

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	nats "github.com/nats-io/nats.go"
)

// USB drives: detected when plugged in, mounted in one click (or on their own
// when the admin turned automount on) under /media/hsi, and ejected. Nothing
// goes to fstab: a drive that is not there at boot is simply not mounted.

const usbMountRoot = "/media/hsi"

// usbMu keeps a mount the admin asked for and an automatic one from picking
// the same folder.
var usbMu sync.Mutex

type usbPart struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	FsType     string `json:"fstype"`
	Label      string `json:"label"`
	UUID       string `json:"uuid"`
	Size       int64  `json:"size"`
	MountPoint string `json:"mountpoint"`
	// Why HSI cannot mount it: "fstype" (a format it does not mount here) or
	// "ntfs-driver" (NTFS with neither ntfs3 nor ntfs-3g). Empty when it can.
	Unsupported string `json:"unsupported,omitempty"`
}

type usbDrive struct {
	Name   string    `json:"name"`
	Path   string    `json:"path"`
	Model  string    `json:"model"`
	Serial string    `json:"serial"`
	Size   int64     `json:"size"`
	Parts  []usbPart `json:"parts"`
}

type usbLsblkNode struct {
	Name       string         `json:"name"`
	Size       interface{}    `json:"size"`
	Type       string         `json:"type"`
	FsType     interface{}    `json:"fstype"`
	MountPoint interface{}    `json:"mountpoint"`
	Model      interface{}    `json:"model"`
	Serial     interface{}    `json:"serial"`
	Label      interface{}    `json:"label"`
	UUID       interface{}    `json:"uuid"`
	RM         interface{}    `json:"rm"`
	Tran       interface{}    `json:"tran"`
	Children   []usbLsblkNode `json:"children"`
}

// usbLsblkColumns is what parseUsbDrives reads.
var usbLsblkColumns = "NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,MODEL,SERIAL,LABEL,UUID,RM,TRAN"

func usbPartOf(n usbLsblkNode) usbPart {
	return usbPart{Name: n.Name, Path: "/dev/" + n.Name, FsType: ifaceStr(n.FsType), Label: ifaceStr(n.Label),
		UUID: ifaceStr(n.UUID), Size: ifaceInt64(n.Size), MountPoint: ifaceStr(n.MountPoint)}
}

// parseUsbDrives keeps the disks on the USB bus (or flagged removable) and
// their partitions that hold a filesystem. A disk holding the system is never
// a USB drive here, even when the server boots from one.
func parseUsbDrives(lsblkJSON []byte, systemDisks map[string]bool) []usbDrive {
	var raw struct {
		BlockDevices []usbLsblkNode `json:"blockdevices"`
	}
	out := []usbDrive{}
	if json.Unmarshal(lsblkJSON, &raw) != nil {
		return out
	}
	for _, d := range raw.BlockDevices {
		if d.Type != "disk" || systemDisks[d.Name] {
			continue
		}
		if !strings.EqualFold(ifaceStr(d.Tran), "usb") && !ifaceBool(d.RM) {
			continue
		}
		if usbHoldsStorage(d) {
			continue
		}
		drive := usbDrive{Name: d.Name, Path: "/dev/" + d.Name, Model: strings.TrimSpace(ifaceStr(d.Model)),
			Serial: ifaceStr(d.Serial), Size: ifaceInt64(d.Size), Parts: []usbPart{}}
		if ifaceStr(d.FsType) != "" {
			drive.Parts = append(drive.Parts, usbPartOf(d))
		}
		system := false
		for _, c := range d.Children {
			if systemDisks[c.Name] {
				system = true
			}
			if c.Type == "part" && ifaceStr(c.FsType) != "" {
				drive.Parts = append(drive.Parts, usbPartOf(c))
			}
		}
		if !system {
			out = append(out, drive)
		}
	}
	return out
}

// storageMemberTypes are signatures of a disk that belongs to a volume (an
// array, a volume group, a pool, an encrypted volume): such a disk is storage,
// never a drive to mount here or to eject.
var storageMemberTypes = map[string]bool{"LVM2_member": true, "linux_raid_member": true, "zfs_member": true, "crypto_LUKS": true}

func usbHoldsStorage(n usbLsblkNode) bool {
	if storageMemberTypes[ifaceStr(n.FsType)] {
		return true
	}
	for _, c := range n.Children {
		if usbHoldsStorage(c) {
			return true
		}
	}
	return false
}

// usbMountName turns a filesystem label into a folder name under /media/hsi:
// letters, digits, dot, dash and underscore only, the device name when
// nothing is left, and a numbered suffix when the name is taken.
func usbMountName(label, dev string, taken func(string) bool) string {
	var b strings.Builder
	for _, r := range label {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	name := b.String()
	if strings.Trim(name, "._") == "" {
		name = dev
	}
	if !taken(name) {
		return name
	}
	for i := 2; ; i++ {
		if n := fmt.Sprintf("%s-%d", name, i); !taken(n) {
			return n
		}
	}
}

// usbMountOptions: filesystems without Unix owners (FAT, exFAT, NTFS) are
// given to the hsi-share group so HSI users can write; the others keep the
// owners stored on the drive. NTFS uses the kernel driver when it exists.
func usbNeedsOwner(fstype string) bool {
	return fstype == "vfat" || fstype == "exfat" || fstype == "ntfs"
}

// usbMountable are the formats a drive is mounted with here. Swap, and
// formats Linux reads badly or not at all, are listed but never mounted.
var usbMountable = map[string]bool{
	"vfat": true, "exfat": true, "ntfs": true, "ext2": true, "ext3": true, "ext4": true,
	"xfs": true, "btrfs": true, "iso9660": true, "udf": true,
}

// usbUnsupported says why a filesystem cannot be mounted, empty when it can.
func usbUnsupported(fstype string, ntfs3, ntfs3g bool) string {
	switch {
	case !usbMountable[fstype]:
		return "fstype"
	case fstype == "ntfs" && !ntfs3 && !ntfs3g:
		return "ntfs-driver"
	}
	return ""
}

func usbMountOptions(fstype string, shareGID int, haveNtfs3 bool) (string, string) {
	opts := "nosuid,nodev"
	owned := fmt.Sprintf("%s,uid=0,gid=%d,dmask=0002,fmask=0113", opts, shareGID)
	if !usbNeedsOwner(fstype) {
		return fstype, opts
	}
	if fstype == "ntfs" {
		if haveNtfs3 {
			return "ntfs3", owned
		}
		return "ntfs-3g", owned
	}
	return fstype, owned
}

// ── Settings ─────────────────────────────────────────────────────────────────

type removableSettings struct {
	Automount bool `json:"automount"`
}

// A file of HSI's own, which older releases ignore.
var removableSettingsPath = "/etc/hsi/removable.json"

func loadRemovableSettings() removableSettings {
	var s removableSettings
	if b, err := os.ReadFile(removableSettingsPath); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	return s
}

func saveRemovableSettings(s removableSettings) error {
	if err := os.MkdirAll(filepath.Dir(removableSettingsPath), 0755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	tmp := removableSettingsPath + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0644); err != nil {
		return err
	}
	return os.Rename(tmp, removableSettingsPath)
}

// ── Host seams ───────────────────────────────────────────────────────────────

var (
	hostUsbLsblk = func() ([]byte, error) {
		return probe("lsblk", "-J", "-b", "-o", usbLsblkColumns).Output()
	}
	// The kernel NTFS driver (5.15 and later) when it can be loaded.
	hostHasNtfs3 = func() bool {
		if b, err := os.ReadFile("/proc/filesystems"); err == nil && strings.Contains(string(b), "ntfs3") {
			return true
		}
		return command("modprobe", "-n", "ntfs3").Run() == nil
	}
	// The FUSE NTFS driver, from the optional ntfs-3g package.
	hostHasNtfs3g = func() bool {
		_, err := exec.LookPath("ntfs-3g")
		return err == nil
	}
	hostRemoveDir = os.Remove // removes an empty directory only
	hostMkdirAll  = func(p string) error { return os.MkdirAll(p, 0755) }
	hostWriteSys  = func(p, v string) error { return os.WriteFile(p, []byte(v), 0200) }
	hostUsbDirs   = func() []string {
		entries, _ := os.ReadDir(usbMountRoot)
		out := []string{}
		for _, e := range entries {
			if e.IsDir() {
				out = append(out, filepath.Join(usbMountRoot, e.Name()))
			}
		}
		return out
	}
	// removablePublish announces a drive event; main sets it once NATS is up.
	removablePublish = func(subject string, payload any) {}
)

func currentUsbDrives() ([]usbDrive, *fsError) {
	out, err := hostUsbLsblk()
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: "lsblk failed: " + err.Error()}
	}
	drives := parseUsbDrives(out, hostSystemDevs())
	ntfsChecked, ntfs3, ntfs3g := false, false, false
	for i := range drives {
		for j := range drives[i].Parts {
			p := &drives[i].Parts[j]
			if p.FsType == "ntfs" && !ntfsChecked {
				ntfsChecked, ntfs3, ntfs3g = true, hostHasNtfs3(), hostHasNtfs3g()
			}
			p.Unsupported = usbUnsupported(p.FsType, ntfs3, ntfs3g)
		}
	}
	return drives, nil
}

func findUsbPart(drives []usbDrive, dev string) (usbDrive, usbPart, bool) {
	for _, d := range drives {
		for _, p := range d.Parts {
			if p.Name == dev {
				return d, p, true
			}
		}
	}
	return usbDrive{}, usbPart{}, false
}

func partNames(d *usbDrive) []string {
	out := []string{}
	for _, p := range d.Parts {
		if p.Name != d.Name {
			out = append(out, p.Name)
		}
	}
	return out
}

func underUsbRoot(mp string) bool { return strings.HasPrefix(mp, usbMountRoot+"/") }

// ── Plans ────────────────────────────────────────────────────────────────────

func planRemovableMount(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Device string `json:"device"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	if !reBlockDev.MatchString(req.Device) || strings.Contains(req.Device, "/") {
		return nil, &fsError{Code: "ERR", Message: "invalid device name"}
	}
	drives, fe := currentUsbDrives()
	if fe != nil {
		return nil, fe
	}
	_, part, ok := findUsbPart(drives, req.Device)
	if !ok {
		return nil, &fsError{Code: "ERR", Message: req.Device + " is not a filesystem on a USB drive"}
	}
	if part.MountPoint != "" {
		return nil, &fsError{Code: "EBUSY", Message: part.Path + " is already mounted on " + part.MountPoint}
	}
	switch part.Unsupported {
	case "fstype":
		return nil, &fsError{Code: "ENOTSUP", Message: part.Path + " holds " + part.FsType + ", which HSI does not mount"}
	case "ntfs-driver":
		return nil, &fsError{Code: "ENOTSUP", Message: part.Path + " is NTFS: install the ntfs-3g package to mount it"}
	}
	if member, reason := hostMemberOf(req.Device); member {
		return nil, &fsError{Code: "EBUSY", Message: reason}
	}
	mounts := hostProcMounts()
	name := usbMountName(part.Label, part.Name, func(n string) bool {
		p := filepath.Join(usbMountRoot, n)
		return hostExists(p) || strings.Contains(mounts, " "+p+" ")
	})
	mp := filepath.Join(usbMountRoot, name)
	ntfs3 := part.FsType == "ntfs" && hostHasNtfs3()
	mountArgv := func(gid int) []string {
		fstype, opts := usbMountOptions(part.FsType, gid, ntfs3)
		return []string{"mount", "-t", fstype, "-o", opts, part.Path, mp}
	}
	var steps []planStep
	gid, ok := hostLookupGroup(shareGroup)
	if !usbNeedsOwner(part.FsType) {
		ok = true // ext4, XFS, Btrfs keep the owners stored on the drive
	}
	if !ok {
		// The share group is made with the first Place or share; a drive
		// mounted before that still belongs to it.
		steps = append(steps, cmdStep(shareGroup, "Create the "+shareGroup+" group, which owns the drive's files", []string{"groupadd", "-f", shareGroup}))
	}
	mount := cmdStep(mp, "Mount "+part.Path+" on "+mp, mountArgv(gid))
	if !ok {
		// Its number is known once the group exists.
		mount.run = func() (string, error) {
			gid, found := hostLookupGroup(shareGroup)
			if !found {
				return "", fmt.Errorf("the %s group does not exist", shareGroup)
			}
			if out, err := runArgv(mountArgv(gid)); err != nil {
				return "", cmdError{cmdErrMessage(out, err)}
			}
			return "", nil
		}
	}
	steps = append(steps,
		planStep{Kind: "create", Target: mp, Summary: "Create the folder " + mp,
			run: func() (string, error) { return "", hostMkdirAll(mp) }},
		mount)
	obs := map[string]string{"device": part.Path + " " + part.FsType + " " + part.UUID}
	return &opPlan{Op: "removable.mount", Steps: steps, Observed: obs, Reply: map[string]any{"mountpoint": mp}}, nil
}

func planRemovableEject(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Disk string `json:"disk"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	if !reBlockDev.MatchString(req.Disk) || strings.Contains(req.Disk, "/") {
		return nil, &fsError{Code: "ERR", Message: "invalid disk name"}
	}
	drives, fe := currentUsbDrives()
	if fe != nil {
		return nil, fe
	}
	var drive *usbDrive
	for i := range drives {
		if drives[i].Name == req.Disk {
			drive = &drives[i]
		}
	}
	if drive == nil {
		return nil, &fsError{Code: "ERR", Message: req.Disk + " is not a USB drive"}
	}
	for _, name := range append([]string{drive.Name}, partNames(drive)...) {
		if member, reason := hostMemberOf(name); member {
			return nil, &fsError{Code: "EBUSY", Message: reason}
		}
	}
	steps := []planStep{cmdStep(drive.Path, "Write what is still cached to the drive", []string{"sync"})}
	for _, p := range drive.Parts {
		if p.MountPoint == "" {
			continue
		}
		if !underUsbRoot(p.MountPoint) {
			return nil, &fsError{Code: "EBUSY", Message: p.Path + " is mounted on " + p.MountPoint + " as a volume; unmount it from its volume first"}
		}
		mp := p.MountPoint
		steps = append(steps, closeSftpViewsSteps(mp)...)
		steps = append(steps, cmdStep(mp, "Unmount "+mp, []string{"umount", mp}))
		steps = append(steps, planStep{Kind: "delete", Target: mp, Summary: "Remove the empty folder " + mp, OnFailure: "warn",
			run: func() (string, error) { return "", hostRemoveDir(mp) }})
	}
	sys := "/sys/block/" + drive.Name + "/device/delete"
	steps = append(steps, planStep{Kind: "run", Target: drive.Path, Summary: "Power " + drive.Path + " off so it can be unplugged", OnFailure: "warn",
		run: func() (string, error) { return "", hostWriteSys(sys, "1") }})
	return &opPlan{Op: "removable.eject", Steps: steps, Observed: map[string]string{"drive": drive.Path + " " + drive.Serial}}, nil
}

// ── Watcher ──────────────────────────────────────────────────────────────────

type usbEvent struct {
	Drive       string   `json:"drive"`
	Model       string   `json:"model"`
	Labels      []string `json:"labels"`
	MountPoints []string `json:"mountpoints,omitempty"`
}

func usbEventOf(d usbDrive, mounted []string) usbEvent {
	e := usbEvent{Drive: d.Name, Model: d.Model, Labels: []string{}, MountPoints: mounted}
	for _, p := range d.Parts {
		if p.Label != "" {
			e.Labels = append(e.Labels, p.Label)
		}
	}
	return e
}

// automountDrive mounts every filesystem of a drive that is not mounted yet.
func automountDrive(d usbDrive) []string {
	usbMu.Lock()
	defer usbMu.Unlock()
	mounted := []string{}
	for _, p := range d.Parts {
		if p.MountPoint != "" {
			continue
		}
		plan, fe := planRemovableMount(json.RawMessage(fmt.Sprintf(`{"device":%q}`, p.Name)))
		if fe != nil {
			slog.Info("usb: not mounted automatically", "device", p.Path, "reason", fe.Message)
			continue
		}
		if _, ok, _ := plan.execute(); ok {
			mounted = append(mounted, plan.Reply["mountpoint"].(string))
		} else {
			slog.Warn("usb: automatic mount failed", "device", p.Path)
		}
	}
	return mounted
}

// cleanupUsbMounts lazily unmounts what is still mounted under /media/hsi
// although its device is gone (a drive pulled without eject), and removes the
// folders left empty.
func cleanupUsbMounts() {
	for _, l := range strings.Split(hostProcMounts(), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 || !underUsbRoot(f[1]) || !strings.HasPrefix(f[0], "/dev/") || hostExists(f[0]) {
			continue
		}
		if out, err := runArgv([]string{"umount", "-l", f[1]}); err != nil {
			slog.Warn("usb: could not release a pulled drive", "mountpoint", f[1], "error", cmdErrMessage(out, err))
			continue
		}
		if err := hostRemoveDir(f[1]); err != nil {
			slog.Warn("usb: folder left behind", "mountpoint", f[1], "error", err)
		}
	}
	mounts := hostProcMounts()
	for _, dir := range hostUsbDirs() {
		if !strings.Contains(mounts, " "+dir+" ") {
			_ = hostRemoveDir(dir)
		}
	}
}

// removableTick compares the USB drives with the previous look. The first
// look (prev nil) announces nothing: those drives were there before the
// worker started.
func removableTick(prev map[string]usbDrive, settings removableSettings) map[string]usbDrive {
	drives, fe := currentUsbDrives()
	if fe != nil {
		return prev
	}
	now := map[string]usbDrive{}
	for _, d := range drives {
		now[d.Name] = d
	}
	for name, d := range prev {
		if _, ok := now[name]; !ok {
			removablePublish("events.removable.removed", usbEventOf(d, nil))
		}
	}
	// Every look: a drive pulled without eject, or a filesystem unmounted
	// from its disk card, leaves no mount or empty folder behind.
	usbMu.Lock()
	cleanupUsbMounts()
	usbMu.Unlock()
	for _, d := range drives {
		_, known := prev[d.Name]
		if prev != nil && !known {
			removablePublish("events.removable.added", usbEventOf(d, nil))
		}
		if settings.Automount && (prev == nil || !known) {
			if mounted := automountDrive(d); len(mounted) > 0 {
				removablePublish("events.removable.mounted", usbEventOf(d, mounted))
			}
		}
	}
	return now
}

// watchRemovable looks at the USB drives every few seconds.
func watchRemovable(every time.Duration) {
	state := removableTick(nil, loadRemovableSettings())
	t := time.NewTicker(every)
	defer t.Stop()
	for range t.C {
		state = removableTick(state, loadRemovableSettings())
	}
}

// ── Handlers ─────────────────────────────────────────────────────────────────

func handleRemovableList(nc *nats.Conn, msg *nats.Msg) {
	drives, fe := currentUsbDrives()
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"drives": drives, "automount": loadRemovableSettings().Automount, "root": usbMountRoot})
}

func handleRemovableSettings(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Automount *bool `json:"automount"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil || req.Automount == nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "automount: true or false"})
		return
	}
	if err := saveRemovableSettings(removableSettings{Automount: *req.Automount}); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	replyOk(nc, msg.Reply, map[string]any{"automount": *req.Automount})
}

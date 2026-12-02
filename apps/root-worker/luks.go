package main

import (
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"strings"

	"github.com/nats-io/nats.go"
)

// ── Encrypted volumes (LUKS2) ────────────────────────────────────────────────
// A volume made by HSI can be encrypted at creation: LUKS2 on its logical
// volume, the filesystem inside. HSI opens it, not the boot: its fstab entry
// is noauto, and its registry (/etc/hsi/luks.json) says where it is. After a
// start it stays locked until its passphrase is typed in HSI (volume.unlock),
// or, when its key is kept here, the worker opens and mounts it as it starts
// from a root-only file. The same steps on every distribution, no crypttab.

type luksVolume struct {
	MountPoint string `json:"mountPoint"`
	Name       string `json:"name"`   // /dev/mapper/<name>
	Device     string `json:"device"` // the logical volume holding it
	LuksUUID   string `json:"luksUUID"`
	FsUUID     string `json:"fsUUID"`
	KeyKept    bool   `json:"keyKept"`
}

var (
	luksRegistryPath = "/etc/hsi/luks.json"
	luksKeyDir       = "/etc/hsi/luks-keys"
	// The mapper device exists: the volume is unlocked (tests swap it).
	luksIsOpen = func(name string) bool { return hostExists("/dev/mapper/" + name) }
)

func loadLuks() []luksVolume {
	out := []luksVolume{}
	b, err := os.ReadFile(luksRegistryPath)
	if err != nil || json.Unmarshal(b, &out) != nil || out == nil {
		return []luksVolume{}
	}
	return out
}

func saveLuks(list []luksVolume) error {
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(strings.TrimSuffix(luksRegistryPath, "/luks.json"), 0o755); err != nil {
		return err
	}
	// The registry names no secret; root-only anyway, like the keys beside it.
	return writeFileAtomic(luksRegistryPath, append(data, '\n'), 0o600)
}

// editLuks replaces the entry of mp (nil removes it).
func editLuks(mp string, next *luksVolume) error {
	var out []luksVolume
	for _, v := range loadLuks() {
		if v.MountPoint != mp {
			out = append(out, v)
		}
	}
	if next != nil {
		out = append(out, *next)
	}
	if out == nil {
		out = []luksVolume{}
	}
	return saveLuks(out)
}

func luksByMount(mp string) *luksVolume {
	for _, v := range loadLuks() {
		if v.MountPoint == mp {
			v := v
			return &v
		}
	}
	return nil
}

func luksByFsUUID(uuid string) *luksVolume {
	for _, v := range loadLuks() {
		if v.FsUUID == uuid {
			v := v
			return &v
		}
	}
	return nil
}

// luksName: the mapper name of an encrypted volume on vg/lv, escaped like
// LVM's own names so two volumes never share one.
func luksName(vg, lv string) string {
	esc := func(s string) string { return strings.ReplaceAll(s, "-", "--") }
	return "hsicrypt-" + esc(vg) + "-" + esc(lv)
}

func luksKeyPath(name string) string { return luksKeyDir + "/" + name + ".key" }

// luksStep: a cryptsetup command reading the passphrase on stdin, exactly as
// typed (no newline), so a key file holding the same bytes opens it too. The
// plan shows the command, never the passphrase; a failure stops the plan.
func luksStep(target, summary string, argv []string, passphrase string) planStep {
	s := stdinStep(target, summary, argv, passphrase)
	s.OnFailure = ""
	return s
}

func luksKeepStep(name, passphrase string) planStep {
	path := luksKeyPath(name)
	return planStep{Kind: "create", Target: path, Summary: "Keep the key on this server (" + path + ", root only)", run: func() (string, error) {
		if err := os.MkdirAll(luksKeyDir, 0o700); err != nil {
			return "", err
		}
		return "", writeFileAtomic(path, []byte(passphrase), 0o600)
	}}
}

// luksRegistryStep records the volume once its UUIDs exist (after mkfs).
func luksRegistryStep(mp, name, device string, keep bool) planStep {
	return planStep{Kind: "update", Target: luksRegistryPath, Deferred: true,
		Summary: "Record " + mp + " as an encrypted volume HSI opens",
		run: func() (string, error) {
			luksUUID, fsUUID := hostBlkid(device, "UUID"), hostBlkid("/dev/mapper/"+name, "UUID")
			if luksUUID == "" || fsUUID == "" {
				return "", errors.New("the UUIDs of the encrypted volume could not be read")
			}
			return "", editLuks(mp, &luksVolume{MountPoint: mp, Name: name, Device: device, LuksUUID: luksUUID, FsUUID: fsUUID, KeyKept: keep})
		}}
}

func encryptedVolume(mp string) (*luksVolume, *fsError) {
	v := luksByMount(mp)
	if v == nil {
		return nil, &fsError{Code: "ENOENT", Message: mp + " is not an encrypted volume of HSI"}
	}
	return v, nil
}

func planVolumeUnlock(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountpoint"`
		Passphrase string `json:"passphrase"`
		Keep       bool   `json:"keep"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	if err := validPassphrase(req.Passphrase); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	v, fe := encryptedVolume(req.MountPoint)
	if fe != nil {
		return nil, fe
	}
	var steps []planStep
	if !luksIsOpen(v.Name) {
		s := luksStep(v.Name, "Unlock "+v.MountPoint+" with its passphrase",
			[]string{"cryptsetup", "open", "--key-file=-", "/dev/disk/by-uuid/" + v.LuksUUID, v.Name}, req.Passphrase)
		s.failCode = "EKEY"
		steps = append(steps, s)
	}
	if mountPointOf(hostProcMounts(), "/dev/mapper/"+v.Name) == "" {
		steps = append(steps, cmdStep(v.MountPoint, "Mount "+v.MountPoint, []string{"mount", v.MountPoint}))
	}
	if req.Keep && !v.KeyKept {
		next := *v
		next.KeyKept = true
		steps = append(steps, luksKeepStep(v.Name, req.Passphrase), planStep{Kind: "update", Target: luksRegistryPath,
			Summary: "Unlock " + v.MountPoint + " with that key at each start",
			run:     func() (string, error) { return "", editLuks(next.MountPoint, &next) }})
	}
	if len(steps) == 0 {
		return nil, &fsError{Code: "ERR", Message: v.MountPoint + " is already unlocked and mounted"}
	}
	return &opPlan{Op: "volume.unlock", Steps: steps, Observed: map[string]string{}}, nil
}

func planVolumeLock(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountpoint"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	v, fe := encryptedVolume(req.MountPoint)
	if fe != nil {
		return nil, fe
	}
	if !luksIsOpen(v.Name) {
		return nil, &fsError{Code: "ERR", Message: v.MountPoint + " is already locked"}
	}
	var steps []planStep
	if mountPointOf(hostProcMounts(), "/dev/mapper/"+v.Name) != "" {
		if busy := hostBusy(v.MountPoint); len(busy) > 0 {
			return nil, &fsError{Code: "EBUSY", Message: v.MountPoint + " is in use by " + strings.Join(busy, ", ") + ": stop them first"}
		}
		steps = append(steps, cmdStep(v.MountPoint, "Unmount "+v.MountPoint, []string{"umount", v.MountPoint}))
	}
	steps = append(steps, cmdStep(v.Name, "Lock "+v.MountPoint+": its data stays unreadable until the passphrase is typed again", []string{"cryptsetup", "close", v.Name}))
	return &opPlan{Op: "volume.lock", Steps: steps, Observed: map[string]string{}}, nil
}

func planVolumeForgetKey(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountpoint"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	v, fe := encryptedVolume(req.MountPoint)
	if fe != nil {
		return nil, fe
	}
	if !v.KeyKept {
		return nil, &fsError{Code: "ERR", Message: "the key of " + v.MountPoint + " is not kept on this server"}
	}
	next := *v
	next.KeyKept = false
	path := luksKeyPath(v.Name)
	return &opPlan{Op: "volume.forgetKey", Steps: []planStep{
		{Kind: "update", Target: luksRegistryPath, Summary: "Ask for the passphrase of " + v.MountPoint + " after each start",
			run: func() (string, error) { return "", editLuks(next.MountPoint, &next) }},
		{Kind: "delete", Target: path, Summary: "Delete the kept key " + path, run: func() (string, error) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return "", err
			}
			return "", nil
		}},
	}, Observed: map[string]string{}}, nil
}

// openKeptLuks: at startup, the encrypted volumes whose key is kept are
// opened and mounted. A failure is logged; the volume stays locked.
func openKeptLuks() {
	for _, v := range loadLuks() {
		if !v.KeyKept {
			continue
		}
		if !luksIsOpen(v.Name) {
			if out, err := hostOutput("cryptsetup", "open", "--key-file", luksKeyPath(v.Name), "/dev/disk/by-uuid/"+v.LuksUUID, v.Name); err != nil {
				slog.Warn("luks: could not open a volume with its kept key", "mountpoint", v.MountPoint, "error", cmdErrMessage(out, err))
				continue
			}
		}
		if mountPointOf(hostProcMounts(), "/dev/mapper/"+v.Name) == "" {
			if out, err := hostOutput("mount", v.MountPoint); err != nil {
				slog.Warn("luks: could not mount an unlocked volume", "mountpoint", v.MountPoint, "error", cmdErrMessage(out, err))
				continue
			}
		}
		slog.Info("luks: unlocked with its kept key", "mountpoint", v.MountPoint)
	}
}

// handleLuksList: the encrypted volumes, whether each is unlocked, mounted,
// and whether its key is kept here.
func handleLuksList(nc *nats.Conn, msg *nats.Msg) {
	type row struct {
		luksVolume
		Open    bool `json:"open"`
		Mounted bool `json:"mounted"`
	}
	mounts := hostProcMounts()
	rows := []row{}
	for _, v := range loadLuks() {
		rows = append(rows, row{v, luksIsOpen(v.Name), mountPointOf(mounts, "/dev/mapper/"+v.Name) != ""})
	}
	replyOk(nc, msg.Reply, map[string]any{"volumes": rows, "tools": hostLookPath("cryptsetup")})
}

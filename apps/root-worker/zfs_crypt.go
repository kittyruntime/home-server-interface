package main

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/url"
	"os"
	"strings"
)

// ── ZFS native encryption ────────────────────────────────────────────────────
// A dataset is encrypted at creation (aes-256-gcm, a passphrase): its data,
// its children and its snapshots, on the disks and in a raw replication. Its
// key is loaded after a boot by typing the passphrase in HSI (zfs.key.load),
// or, when the admin chose to keep it here, by the worker as it starts, from
// a root-only file. Without the key the dataset stays unmounted.

const zfsKeyDir = "/etc/hsi/zfs-keys"

// zfsKeyPath: the file that keeps an encryption root's passphrase. The name is
// escaped whole, so tank/a/b and tank/a_b never share one.
func zfsKeyPath(root string) string {
	return zfsKeyDir + "/" + url.PathEscape(root) + ".key"
}

// validPassphrase: what ZFS accepts (8 to 512 bytes), on one line.
func validPassphrase(p string) error {
	switch {
	case len(p) < 8 || len(p) > 512:
		return errors.New("the passphrase is 8 to 512 characters")
	case strings.ContainsAny(p, "\n\r\x00"):
		return errors.New("the passphrase is on one line")
	}
	return nil
}

// keptKeysToLoad: the encryption roots whose kept key is not loaded.
func keptKeysToLoad(ds []zfsDataset) []string {
	var res []string
	for _, d := range ds {
		if d.Encrypted && d.Name == d.EncryptionRoot && d.KeyKept && d.KeyStatus == "unavailable" {
			res = append(res, d.Name)
		}
	}
	return res
}

// mountsUnder: name and its descendants that ZFS mounts by itself, parents first.
func mountsUnder(ds []zfsDataset, name string) []string {
	var res []string
	for _, d := range ds {
		if (d.Name == name || strings.HasPrefix(d.Name, name+"/")) && zfsDatasetIsVolume(d) {
			res = append(res, d.Name)
		}
	}
	return res
}

// secretStep: a command that reads a secret on stdin; the plan shows the
// command, never the secret. It stops the plan when it fails.
func secretStep(target, summary string, argv []string, secret string) planStep {
	s := stdinStep(target, summary, argv, secret+"\n")
	s.OnFailure = ""
	return s
}

// keepKeyStep writes the passphrase to the root-only key file; its content
// never shows in the plan.
func keepKeyStep(root, passphrase string) planStep {
	path := zfsKeyPath(root)
	return planStep{Kind: "create", Target: path, Summary: "Keep the key of " + root + " on this server (" + path + ", root only)", run: func() (string, error) {
		if err := os.MkdirAll(zfsKeyDir, 0o700); err != nil {
			return "", err
		}
		return "", writeFileAtomic(path, []byte(passphrase), 0o600)
	}}
}

// encryptedRoot: the dataset, refused unless it is an encryption root.
func encryptedRoot(name string) (*zfsDataset, []zfsDataset, *fsError) {
	if !zfsAvailable() {
		return nil, nil, &fsError{Code: "ENOENT", Message: "ZFS is not available"}
	}
	ds := zfsSnapshot().Datasets
	d := findDataset(ds, name)
	if d == nil {
		return nil, nil, &fsError{Code: "ENOENT", Message: name + " does not exist"}
	}
	if !d.Encrypted || d.EncryptionRoot != d.Name {
		return nil, nil, &fsError{Code: "ERR", Message: name + " is not an encrypted dataset with its own key"}
	}
	return d, ds, nil
}

func planZfsKeyLoad(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name       string `json:"name"`
		Passphrase string `json:"passphrase"`
		Keep       bool   `json:"keep"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	if err := validPassphrase(req.Passphrase); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	d, ds, fe := encryptedRoot(req.Name)
	if fe != nil {
		return nil, fe
	}
	var steps []planStep
	if d.KeyStatus != "available" {
		s := secretStep(d.Name, "Unlock "+d.Name+" with its passphrase", []string{"zfs", "load-key", "-L", "prompt", d.Name}, req.Passphrase)
		s.failCode = "EKEY"
		steps = append(steps, s)
	}
	for _, m := range mountsUnder(ds, d.Name) {
		if dd := findDataset(ds, m); dd != nil && !dd.Mounted {
			st := cmdStep(m, "Mount "+m+" on "+dd.MountPoint, []string{"zfs", "mount", m})
			st.OnFailure = "warn"
			steps = append(steps, st)
		}
	}
	if req.Keep && !d.KeyKept {
		steps = append(steps, keepKeyStep(d.Name, req.Passphrase),
			cmdStep(d.Name, "Load the key of "+d.Name+" from that file at startup", []string{"zfs", "set", "keylocation=file://" + zfsKeyPath(d.Name), d.Name}))
	}
	if len(steps) == 0 {
		return nil, &fsError{Code: "ERR", Message: d.Name + " is already unlocked and mounted"}
	}
	return &opPlan{Op: "zfs.key.load", Steps: steps, Observed: map[string]string{}}, nil
}

func planZfsKeyUnload(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	d, ds, fe := encryptedRoot(req.Name)
	if fe != nil {
		return nil, fe
	}
	if d.KeyStatus != "available" {
		return nil, &fsError{Code: "ERR", Message: d.Name + " is already locked"}
	}
	var steps []planStep
	mounts := mountsUnder(ds, d.Name)
	for i := len(mounts) - 1; i >= 0; i-- { // children first
		if dd := findDataset(ds, mounts[i]); dd != nil && dd.Mounted {
			steps = append(steps, cmdStep(mounts[i], "Unmount "+dd.MountPoint+" (refused while a file there is open)", []string{"zfs", "unmount", mounts[i]}))
		}
	}
	steps = append(steps, cmdStep(d.Name, "Lock "+d.Name+": its data stays unreadable until the passphrase is typed again", []string{"zfs", "unload-key", d.Name}))
	return &opPlan{Op: "zfs.key.unload", Steps: steps, Observed: map[string]string{}}, nil
}

func planZfsKeyForget(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	d, _, fe := encryptedRoot(req.Name)
	if fe != nil {
		return nil, fe
	}
	if !d.KeyKept {
		return nil, &fsError{Code: "ERR", Message: "the key of " + d.Name + " is not kept on this server"}
	}
	path := zfsKeyPath(d.Name)
	return &opPlan{Op: "zfs.key.forget", Steps: []planStep{
		cmdStep(d.Name, "Ask for the passphrase of "+d.Name+" after each start", []string{"zfs", "set", "keylocation=prompt", d.Name}),
		{Kind: "delete", Target: path, Summary: "Delete the kept key " + path, run: func() (string, error) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return "", err
			}
			return "", nil
		}},
	}, Observed: map[string]string{}}, nil
}

// loadKeptZfsKeys: at startup, the kept keys not loaded yet (after a boot, a
// pool import) are loaded and their datasets mounted. A failure is logged and
// the dataset stays locked for the admin to unlock by hand.
func loadKeptZfsKeys() {
	if !zfsAvailable() {
		return
	}
	ds := zfsSnapshot().Datasets
	for _, root := range keptKeysToLoad(ds) {
		if out, err := hostOutput("zfs", "load-key", root); err != nil {
			slog.Warn("zfs: could not load a kept key", "dataset", root, "error", cmdErrMessage(out, err))
			continue
		}
		for _, m := range mountsUnder(ds, root) {
			if out, err := hostOutput("zfs", "mount", m); err != nil && !strings.Contains(string(out), "already mounted") {
				slog.Warn("zfs: could not mount an unlocked dataset", "dataset", m, "error", cmdErrMessage(out, err))
			}
		}
		slog.Info("zfs: unlocked with its kept key", "dataset", root)
	}
}

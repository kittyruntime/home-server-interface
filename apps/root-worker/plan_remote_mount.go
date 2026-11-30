package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/nats-io/nats.go"
)

// ── Remote mounts: an NFS export or an SMB share of another machine ─────────
// A standard /etc/fstab line (marked as HSI's), _netdev and nofail so a server
// that is down never holds the boot; optionally mounted on first access
// (systemd automount). SMB credentials live in a root-only file.

var cifsCredDir = "/etc/hsi/cifs"

var remoteLookPath = exec.LookPath

// hostEvalSymlinks resolves a path (tests swap it).
var hostEvalSymlinks = filepath.EvalSymlinks

// reRemoteMountPoint: no comma (mount options), no backslash (fstab's octal
// escapes), no space: a plain path.
var reRemoteMountPoint = regexp.MustCompile(`^/(mnt|srv)/[A-Za-z0-9._/-]{1,200}$`)

var (
	reRemoteServer = regexp.MustCompile(`^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$`)
	reNfsExport    = regexp.MustCompile(`^/[A-Za-z0-9._+/-]{0,200}$`)
	reSmbShare     = regexp.MustCompile(`^[A-Za-z0-9._$-]{1,80}$`)
	reSmbUser      = regexp.MustCompile(`^[A-Za-z0-9._@-]{1,64}$`)
)

type remoteMount struct {
	Kind       string `json:"kind"` // nfs, smb
	Server     string `json:"server"`
	Share      string `json:"share"`
	MountPoint string `json:"mountPoint"`
	ReadOnly   bool   `json:"readOnly"`
	Automount  bool   `json:"automount"`
	Mounted    bool   `json:"mounted"`
	Username   string `json:"username,omitempty"`
}

// systemdEscapePath is `systemd-escape --path`: the unit name of a mount point.
func systemdEscapePath(p string) string {
	p = strings.Trim(filepath.Clean(p), "/")
	var b strings.Builder
	for i, c := range []byte(p) {
		switch {
		case c == '/':
			b.WriteByte('-')
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == ':' || c == '_' || (c == '.' && i > 0):
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, `\x%02x`, c)
		}
	}
	return b.String()
}

// credFileFor: one file per mount point, named as systemd names its unit
// (unique: /mnt/a-b and /mnt/a/b differ).
func credFileFor(mp string) string {
	return filepath.Join(cifsCredDir, systemdEscapePath(mp)+".cred")
}

// remoteMountPoint: a folder inside /mnt or /srv, not mounted, empty or absent.
func remoteMountPoint(raw string) (string, *fsError) {
	mp, fe := validMountPoint(raw)
	if fe != nil {
		return "", fe
	}
	if !reRemoteMountPoint.MatchString(mp) {
		return "", &fsError{Code: "ERR", Message: "mount a remote share in a folder inside /mnt or /srv, named with letters, digits, . _ - only"}
	}
	// No link on the way: mkdir and mount would follow it out of the data area.
	for p := mp; p != "/"; p = filepath.Dir(p) {
		if !hostExists(p) {
			continue
		}
		if real, err := hostEvalSymlinks(p); err != nil || real != p {
			return "", &fsError{Code: "ERR", Message: p + " is a link: choose a real folder"}
		}
		break
	}
	// A volume of HSI mounts there, offline now: its line is not replaced.
	lines := splitConf(readFstab())
	for i := 0; i+1 < len(lines); i++ {
		if lines[i] == hsiMountMarker+mp {
			if f := strings.Fields(lines[i+1]); len(f) >= 3 && f[2] != "nfs" && f[2] != "nfs4" && f[2] != "cifs" {
				return "", &fsError{Code: "EBUSY", Message: "a volume of HSI mounts on " + mp + " (offline now): choose another folder"}
			}
		}
	}
	for _, l := range strings.Split(hostProcMounts(), "\n") {
		if f := strings.Fields(l); len(f) >= 2 && f[1] == mp {
			return "", &fsError{Code: "EBUSY", Message: f[0] + " is already mounted on " + mp + "; choose another folder"}
		}
	}
	if hostExists(mp) && !hostDirEmpty(mp) {
		return "", &fsError{Code: "ERR", Message: mp + " is not empty; choose another folder"}
	}
	return mp, nil
}

func planRemoteMount(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Kind       string `json:"kind"`
		Server     string `json:"server"`
		Share      string `json:"share"`
		MountPoint string `json:"mountPoint"`
		ReadOnly   bool   `json:"readOnly"`
		Automount  bool   `json:"automount"`
		Username   string `json:"username"`
		Password   string `json:"password"`
		Domain     string `json:"domain"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	if !reRemoteServer.MatchString(req.Server) || len(req.Server) > 253 {
		return nil, &fsError{Code: "ERR", Message: "invalid server: a host name or an IPv4 address"}
	}
	var source, fstype, helper, pkg string
	switch req.Kind {
	case "nfs":
		if !reNfsExport.MatchString(req.Share) || containsString(strings.Split(req.Share, "/"), "..") {
			return nil, &fsError{Code: "ERR", Message: "invalid NFS export: an absolute path such as /srv/export"}
		}
		source, fstype, helper, pkg = req.Server+":"+req.Share, "nfs", "mount.nfs", "nfs-common"
	case "smb":
		if !reSmbShare.MatchString(req.Share) {
			return nil, &fsError{Code: "ERR", Message: "invalid SMB share name: letters, digits, . _ $ -"}
		}
		if !reSmbUser.MatchString(req.Username) || (req.Domain != "" && !reSmbUser.MatchString(req.Domain)) {
			return nil, &fsError{Code: "ERR", Message: "invalid user or domain name"}
		}
		if strings.ContainsAny(req.Password, "\n\r") || len(req.Password) > 256 {
			return nil, &fsError{Code: "ERR", Message: "the password cannot hold a line break"}
		}
		source, fstype, helper, pkg = "//"+req.Server+"/"+req.Share, "cifs", "mount.cifs", "cifs-utils"
	default:
		return nil, &fsError{Code: "ERR", Message: "unknown kind of share " + req.Kind}
	}
	if _, err := remoteLookPath(helper); err != nil {
		return nil, &fsError{Code: "ENOTOOL", Message: helper + " is not installed: sudo apt install " + pkg}
	}
	mp, fe := remoteMountPoint(req.MountPoint)
	if fe != nil {
		return nil, fe
	}

	opts := []string{}
	if req.ReadOnly {
		opts = append(opts, "ro")
	}
	cred := ""
	if req.Kind == "smb" {
		cred = credFileFor(mp)
		opts = append(opts, "credentials="+cred)
		if gid, ok := hostLookupGroup("hsi-share"); ok {
			opts = append(opts, "gid="+strconv.Itoa(gid))
		}
		opts = append(opts, "file_mode=0664", "dir_mode=0775", "iocharset=utf8")
	}
	// A remote server never brings setuid programs or device files here.
	opts = append(opts, "nosuid", "nodev", "_netdev", "nofail", "x-systemd.mount-timeout=30")
	if req.Automount {
		opts = append(opts, "x-systemd.automount", "x-systemd.idle-timeout=600")
	}
	optStr := strings.Join(opts, ",")
	entry := fmt.Sprintf("%s\t%s\t%s\t%s\t0\t0", source, mp, fstype, optStr)

	madeFolder := !hostExists(mp)
	steps := []planStep{cmdStep(mp, "Create the folder "+mp, []string{"mkdir", "-p", mp})}
	// The previous credentials of this folder (a retry), put back if the try fails.
	var before []byte
	hadBefore := false
	if cred != "" {
		content := "username=" + req.Username + "\npassword=" + req.Password + "\n"
		if req.Domain != "" {
			content += "domain=" + req.Domain + "\n"
		}
		if b, err := hostReadFile(cred); err == nil {
			before, hadBefore = b, true
		}
		// No password in the diff, old or new: it goes to the audit log.
		steps = append(steps, planStep{Kind: "create", Target: cred, Summary: "Save the SMB user and password for " + source + ", readable by root only",
			Diff: unifiedDiff(cred, maskPassword(string(before)), maskPassword(content)),
			run: func() (string, error) {
				if err := os.MkdirAll(cifsCredDir, 0o700); err != nil {
					return "", err
				}
				return "", writeFileAtomic(cred, []byte(content), 0o600)
			}})
	}
	// Tried first, once (retry=0 for NFS): a server that cannot be reached, or
	// refuses, leaves fstab untouched, the folder and the credentials as they were.
	tryOpts := optStr
	if req.Kind == "nfs" {
		tryOpts += ",retry=0"
	}
	tryArgv := []string{"mount", "-t", fstype, "-o", tryOpts, source, mp}
	steps = append(steps, planStep{Kind: "run", Target: mp, Summary: "Mount " + source + " on " + mp + " to check it answers", Command: tryArgv,
		run: func() (string, error) {
			out, err := runArgv(tryArgv)
			if err == nil {
				return "", nil
			}
			if cred != "" {
				if hadBefore {
					_ = writeFileAtomic(cred, before, 0o600)
				} else {
					_ = os.Remove(cred)
				}
			}
			if madeFolder {
				_, _ = runArgv([]string{"rmdir", mp})
			}
			return "", cmdError{cmdErrMessage(out, err)}
		}})
	current := readFstab()
	fs, err := fstabStep("Mount "+source+" on "+mp+" at every boot"+map[bool]string{true: ", on first access", false: ""}[req.Automount], current, func(conf string) (string, error) {
		return upsertFstabEntry(conf, mp, source, entry)
	})
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	steps = append(steps, fs, cmdStep("systemd", "Let systemd read the new fstab line", []string{"systemctl", "daemon-reload"}))
	if req.Automount {
		unit := systemdEscapePath(mp) + ".automount"
		steps = append(steps,
			cmdStep(mp, "Unmount it: systemd mounts it again on first access", []string{"umount", mp}),
			cmdStep(unit, "Mount "+mp+" on first access, and unmount it after 10 minutes unused", []string{"systemctl", "start", unit}))
	}
	// The password never enters the plan's fingerprint.
	var fp map[string]any
	_ = json.Unmarshal(raw, &fp)
	delete(fp, "password")
	fpRaw, _ := json.Marshal(fp)
	return &opPlan{Op: "mount.remote", Steps: steps, Observed: map[string]string{"fstab": current}, FingerprintInput: fpRaw}, nil
}

// listRemoteMounts reads HSI's NFS and SMB lines of /etc/fstab.
func listRemoteMounts() []remoteMount {
	res := []remoteMount{}
	lines := splitConf(readFstab())
	mounted := map[string]bool{}
	for _, l := range strings.Split(hostProcMounts(), "\n") {
		if f := strings.Fields(l); len(f) >= 3 && (f[2] == "nfs" || f[2] == "nfs4" || f[2] == "cifs") {
			mounted[f[1]] = true
		}
	}
	for i := 0; i+1 < len(lines); i++ {
		if !strings.HasPrefix(lines[i], hsiMountMarker) {
			continue
		}
		f := strings.Fields(lines[i+1])
		if len(f) < 4 || (f[2] != "nfs" && f[2] != "nfs4" && f[2] != "cifs") {
			continue
		}
		r := remoteMount{MountPoint: f[1], Mounted: mounted[f[1]]}
		opts := strings.Split(f[3], ",")
		r.ReadOnly = containsString(opts, "ro")
		r.Automount = containsString(opts, "x-systemd.automount")
		if f[2] == "cifs" {
			r.Kind = "smb"
			parts := strings.SplitN(strings.TrimPrefix(f[0], "//"), "/", 2)
			if len(parts) == 2 {
				r.Server, r.Share = parts[0], parts[1]
			}
			if b, err := hostReadFile(credFileFor(f[1])); err == nil {
				for _, kv := range strings.Split(string(b), "\n") {
					if v, ok := strings.CutPrefix(kv, "username="); ok {
						r.Username = v
					}
				}
			}
		} else {
			r.Kind = "nfs"
			r.Server, r.Share, _ = strings.Cut(f[0], ":")
		}
		res = append(res, r)
	}
	return res
}

func planRemoteMountRemove(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountPoint"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	var m *remoteMount
	for _, r := range listRemoteMounts() {
		if r.MountPoint == filepath.Clean(req.MountPoint) {
			rr := r
			m = &rr
		}
	}
	if m == nil {
		return nil, &fsError{Code: "ENOENT", Message: req.MountPoint + " is not a remote share HSI mounted"}
	}
	mp := m.MountPoint
	source := m.Server + ":" + m.Share
	if m.Kind == "smb" {
		source = "//" + m.Server + "/" + m.Share
	}
	steps := []planStep{}
	// Unmounted first (detached if busy, or a dead server, so nothing hangs),
	// then the automount stopped.
	if strings.Contains(hostProcMounts(), " "+mp+" ") {
		steps = append(steps, planStep{Kind: "run", Target: mp, Summary: "Unmount " + mp + " (detached if it is busy)", Command: []string{"umount", mp},
			run: func() (string, error) {
				if _, err := runArgv([]string{"umount", mp}); err != nil {
					if out, err := runArgv([]string{"umount", "-l", mp}); err != nil {
						return "", cmdError{cmdErrMessage(out, err)}
					}
				}
				return "", nil
			}})
	}
	if m.Automount {
		unit := systemdEscapePath(mp) + ".automount"
		s := cmdStep(unit, "Stop mounting "+mp+" on access", []string{"systemctl", "stop", unit})
		s.OnFailure = "warn"
		steps = append(steps, s)
	}
	current := readFstab()
	fs, _ := fstabStep("Stop mounting "+source+" on "+mp, current, func(conf string) (string, error) {
		return removeFstabLines(conf, mp, source), nil
	})
	steps = append(steps, fs, cmdStep("systemd", "Let systemd forget the fstab line", []string{"systemctl", "daemon-reload"}))
	if m.Kind == "smb" {
		cred := credFileFor(mp)
		steps = append(steps, planStep{Kind: "delete", Target: cred, Summary: "Delete the saved SMB password", OnFailure: "warn",
			run: func() (string, error) {
				if err := os.Remove(cred); err != nil && !os.IsNotExist(err) {
					return "", err
				}
				return "", nil
			}})
	}
	if hostExists(mp) {
		s := cmdStep(mp, "Remove the empty folder "+mp, []string{"rmdir", mp})
		s.OnFailure = "warn"
		steps = append(steps, s)
	}
	return &opPlan{Op: "mount.remote.remove", Steps: steps, Observed: map[string]string{"fstab": current}}, nil
}

func handleRemoteMounts(nc *nats.Conn, msg *nats.Msg) {
	replyOk(nc, msg.Reply, map[string]any{"mounts": listRemoteMounts()})
}

// maskPassword hides the password line of an SMB credentials file.
func maskPassword(content string) string {
	lines := strings.Split(content, "\n")
	for i, l := range lines {
		if strings.HasPrefix(l, "password=") {
			lines[i] = "password=********"
		}
	}
	return strings.Join(lines, "\n")
}

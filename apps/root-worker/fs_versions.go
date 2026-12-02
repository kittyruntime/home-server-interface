package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
	"golang.org/x/sys/unix"
)

// ── Previous versions of a file, from snapshots ─────────────────────────────
// A user sees the versions of a file that the snapshots of its volume hold
// (ZFS and LVM) and restores one as a copy beside the current file. Root only
// opens each snapshot's root folder; every lookup below it runs as the user
// and never follows a link, so a version shows only to whoever could read it
// when the snapshot was taken.

type fileVersion struct {
	Snapshot string `json:"snapshot"`
	Engine   string `json:"engine"` // zfs, lvm
	Created  int64  `json:"created"`
	Kind     string `json:"kind"` // file, dir
	Size     int64  `json:"size"`
	MTime    int64  `json:"mtime"`
}

// versionSource is one snapshot of the volume holding a path.
type versionSource struct {
	Engine   string
	Snapshot string
	Created  int64
	// open gives the folder that is the volume's mount point in the snapshot
	// (mounting it when needed); release undoes what open did.
	open func() (root string, release func(), fe *fsError)
}

var versionNow = time.Now

var versionMountinfo = func() string {
	b, _ := os.ReadFile("/proc/self/mountinfo")
	return string(b)
}

// versionSources lists the snapshots of the volume mounted at mp.
var versionSources = func(mp, fstype, source string) []versionSource {
	var res []versionSource
	switch fstype {
	case "zfs":
		for _, s := range snapshotsOf(listZfsSnapshots(), source) {
			root := filepath.Join(mp, ".zfs", "snapshot", s.Short)
			res = append(res, versionSource{Engine: "zfs", Snapshot: s.Name, Created: s.Created,
				open: func() (string, func(), *fsError) { return root, func() {}, nil }})
		}
	case "ext2", "ext3", "ext4", "xfs":
		mounts := map[string]string{}
		for _, s := range listLvmSnapshots() {
			if s.Invalid || s.Merging {
				continue
			}
			m, ok := mounts[s.Origin]
			if !ok {
				vg, lv, _ := splitLv(s.Origin)
				m, _ = lvmOriginInfo(vg, lv)
				mounts[s.Origin] = m
			}
			if m == "" || m != mp {
				continue
			}
			vg, short := s.VG, s.Short
			res = append(res, versionSource{Engine: "lvm", Snapshot: s.Name, Created: s.Created,
				open: func() (string, func(), *fsError) {
					dir, err := lvmSnapMount(vg, short, fstype)
					if err != nil {
						return "", nil, &fsError{Code: "ERR", Message: "could not mount " + vg + "/" + short + ": " + err.Error()}
					}
					return dir, func() { _ = lvmSnapUmount(dir) }, nil
				}})
		}
	}
	return res
}

// versionTarget resolves p (which may no longer exist) to its volume.
func versionTarget(p, allowedRoot string) (rel string, srcs []versionSource, fe *fsError) {
	if err := validatePath(p); err != nil {
		return "", nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	// Resolved once: the containment check and the snapshot lookup use the
	// same path, so a link swapped in between cannot point elsewhere.
	real, err := resolveExisting(p)
	if err != nil {
		return "", nil, mapOsErr(err)
	}
	if allowedRoot != "" {
		root, err := filepath.EvalSymlinks(allowedRoot)
		if err != nil || (real != root && !strings.HasPrefix(real, root+"/")) {
			return "", nil, &fsError{Code: "EACCES", Message: "path escapes the allowed root"}
		}
	}
	mp, fstype, source := mountEntryOf(versionMountinfo(), real)
	if mp == "" {
		return "", nil, &fsError{Code: "ERR", Message: "no volume holds " + p}
	}
	rel, err = filepath.Rel(mp, real)
	if err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
		return "", nil, &fsError{Code: "ERR", Message: "invalid path"}
	}
	if rel == "." {
		rel = ""
	}
	srcs = versionSources(mp, fstype, source)
	sort.SliceStable(srcs, func(i, j int) bool { return srcs[i].Created > srcs[j].Created })
	return rel, srcs, nil
}

// openedSource is a snapshot root held open by root.
type openedSource struct {
	src versionSource
	fd  int
}

func openSources(srcs []versionSource) (opened []openedSource, closeAll func()) {
	var releases []func()
	for _, s := range srcs {
		root, release, fe := s.open()
		if fe != nil {
			logger.Warn("versions: cannot open snapshot", "snapshot", s.Snapshot, "error", fe.Message)
			continue
		}
		fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			release()
			continue
		}
		opened = append(opened, openedSource{src: s, fd: fd})
		releases = append(releases, func() { unix.Close(fd); release() })
	}
	return opened, func() {
		for _, r := range releases {
			r()
		}
	}
}

// openDirUnder opens dir/rel as a folder (an O_PATH descriptor), refusing a
// link at any part. The caller's rights apply to every part of rel, never to
// dir's own path, and only the right to pass through a folder is needed.
func openDirUnder(dir int, rel string) (int, error) {
	fd, err := unix.Openat(dir, ".", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	if rel == "" || rel == "." {
		return fd, nil
	}
	for _, part := range strings.Split(rel, "/") {
		next, err := unix.Openat(fd, part, unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		unix.Close(fd)
		if err != nil {
			return -1, err
		}
		fd = next
	}
	return fd, nil
}

// readDirUnder opens dir/rel to list it, which needs the right to read it.
func readDirUnder(dir int, rel string) (int, error) {
	pfd, err := openDirUnder(dir, rel)
	if err != nil {
		return -1, err
	}
	defer unix.Close(pfd)
	return unix.Openat(pfd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
}

// statUnder: what rel is in the folder dir, never following a link.
func statUnder(dir int, rel string) (kind string, size, mtime int64, ok bool) {
	parent, base := filepath.Split(rel)
	if base == "" {
		return "", 0, 0, false
	}
	pfd, err := openDirUnder(dir, strings.TrimSuffix(parent, "/"))
	if err != nil {
		return "", 0, 0, false
	}
	defer unix.Close(pfd)
	var st unix.Stat_t
	if unix.Fstatat(pfd, base, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
		return "", 0, 0, false
	}
	switch st.Mode & unix.S_IFMT {
	case unix.S_IFREG:
		return "file", st.Size, st.Mtim.Sec, true
	case unix.S_IFDIR:
		return "dir", 0, st.Mtim.Sec, true
	}
	return "", 0, 0, false
}

// fileVersions lists the versions of p, newest first. For a file: one per
// change, and none that matches the current file.
func fileVersions(user, p, allowedRoot string) ([]fileVersion, *fsError) {
	rel, srcs, fe := versionTarget(p, allowedRoot)
	if fe != nil {
		return nil, fe
	}
	if rel == "" {
		return []fileVersion{}, nil
	}
	opened, closeAll := openSources(srcs)
	defer closeAll()
	res := []fileVersion{}
	err := withUser(user, func() error {
		type state struct {
			kind        string
			size, mtime int64
		}
		var last *state
		var cur unix.Stat_t
		if real, err := resolveExisting(p); err == nil && unix.Lstat(real, &cur) == nil {
			switch cur.Mode & unix.S_IFMT {
			case unix.S_IFREG:
				last = &state{"file", cur.Size, cur.Mtim.Sec}
			case unix.S_IFDIR:
				last = &state{"dir", 0, cur.Mtim.Sec}
			}
		}
		for _, o := range opened {
			kind, size, mtime, ok := statUnder(o.fd, rel)
			if !ok {
				continue
			}
			// A file shows once per change. A folder shows in every snapshot:
			// its own date does not change when a file in it does.
			s := state{kind, size, mtime}
			if kind == "file" && last != nil && *last == s {
				continue
			}
			last = &s
			res = append(res, fileVersion{Snapshot: o.src.Snapshot, Engine: o.src.Engine, Created: o.src.Created, Kind: kind, Size: size, MTime: mtime})
		}
		return nil
	})
	if err != nil {
		return nil, mapOsErr(err)
	}
	return res, nil
}

func findVersionSource(srcs []versionSource, snapshot string) (versionSource, *fsError) {
	for _, s := range srcs {
		if s.Snapshot == snapshot {
			return s, nil
		}
	}
	return versionSource{}, &fsError{Code: "ENOENT", Message: snapshot + " is not a snapshot of this volume"}
}

// versionLs lists the folder dir as a snapshot holds it.
func versionLs(user, dir, snapshot, allowedRoot string) ([]snapEntry, bool, *fsError) {
	rel, srcs, fe := versionTarget(dir, allowedRoot)
	if fe != nil {
		return nil, false, fe
	}
	src, fe := findVersionSource(srcs, snapshot)
	if fe != nil {
		return nil, false, fe
	}
	opened, closeAll := openSources([]versionSource{src})
	defer closeAll()
	if len(opened) == 0 {
		return nil, false, &fsError{Code: "ERR", Message: "cannot open " + snapshot}
	}
	var entries []snapEntry
	var truncated bool
	err := withUser(user, func() error {
		fd, err := readDirUnder(opened[0].fd, rel)
		if err != nil {
			return err
		}
		entries, truncated = listDirFd(fd, func(string) bool { return false })
		return nil
	})
	if err != nil {
		return nil, false, &fsError{Code: "ENOENT", Message: "this folder is not in " + snapshot}
	}
	return entries, truncated, nil
}

// numberedName: the nth name for a restored copy ("a (restored ...) 2.txt").
func numberedName(name string, n int) string {
	if n < 2 {
		return name
	}
	ext := filepath.Ext(name)
	if ext == "" || ext == name {
		return name + " " + strconv.Itoa(n)
	}
	return strings.TrimSuffix(name, ext) + " " + strconv.Itoa(n) + ext
}

var errNotAFile = errors.New("only a file can be restored here")

// restoreVersion copies the file p as snapshot holds it into its folder,
// under a new name, as the user. It never replaces anything.
func restoreVersion(user, p, snapshot, allowedRoot string) (string, *fsError) {
	if fe := validateScoped(p, allowedRoot); fe != nil {
		return "", fe
	}
	parent := filepath.Dir(filepath.Clean(p))
	realParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", &fsError{Code: "ENOENT", Message: "the folder of this file no longer exists"}
	}
	base := filepath.Base(p)
	rel, srcs, fe := versionTarget(filepath.Join(realParent, base), allowedRoot)
	if fe != nil {
		return "", fe
	}
	src, fe := findVersionSource(srcs, snapshot)
	if fe != nil {
		return "", fe
	}
	opened, closeAll := openSources([]versionSource{src})
	defer closeAll()
	if len(opened) == 0 {
		return "", &fsError{Code: "ERR", Message: "cannot open " + snapshot}
	}
	var restored string
	err = withUser(user, func() error {
		dir, leaf := filepath.Split(rel)
		sdir, err := openDirUnder(opened[0].fd, strings.TrimSuffix(dir, "/"))
		if err != nil {
			return err
		}
		sfd, err := unix.Openat(sdir, leaf, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		unix.Close(sdir)
		if err != nil {
			return err
		}
		in := os.NewFile(uintptr(sfd), "version")
		defer in.Close()
		var st unix.Stat_t
		if err := unix.Fstat(sfd, &st); err != nil {
			return err
		}
		if st.Mode&unix.S_IFMT != unix.S_IFREG {
			return errNotAFile
		}
		dfd, err := openScopedDirectory(realParent, allowedRoot)
		if err != nil {
			return err
		}
		defer unix.Close(dfd)
		name := restoredName(base, false, versionNow())
		for n := 1; n <= 50; n++ {
			try := numberedName(name, n)
			ofd, err := unix.Openat(dfd, try, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, st.Mode&0o777)
			if errors.Is(err, unix.EEXIST) {
				continue
			}
			if err != nil {
				return err
			}
			out := os.NewFile(uintptr(ofd), try)
			_, cerr := io.Copy(out, in)
			if cerr == nil {
				cerr = unix.Futimes(ofd, []unix.Timeval{unix.NsecToTimeval(st.Atim.Nano()), unix.NsecToTimeval(st.Mtim.Nano())})
			}
			out.Close()
			if cerr != nil {
				_ = unix.Unlinkat(dfd, try, 0)
				return cerr
			}
			restored = try
			return nil
		}
		return unix.EEXIST
	})
	if errors.Is(err, errNotAFile) {
		return "", &fsError{Code: "ERR", Message: errNotAFile.Error()}
	}
	if err != nil {
		return "", mapOsErr(err)
	}
	return restored, nil
}

// ── NATS ──────────────────────────────────────────────────────────────────────

// versionSlots bounds the lookups running at once (an LVM one mounts every
// snapshot of the volume).
var versionSlots = make(chan struct{}, 2)

type versionReq struct {
	Path          string `json:"path"`
	Snapshot      string `json:"snapshot"`
	LinuxUsername string `json:"linuxUsername"`
	AllowedRoot   string `json:"allowedRoot"`
}

func versionHandler(run func(req versionReq) (any, *fsError)) func(nc *nats.Conn, msg *nats.Msg) {
	return func(nc *nats.Conn, msg *nats.Msg) {
		var req versionReq
		if err := json.Unmarshal(msg.Data, &req); err != nil {
			replyErr(nc, msg.Reply, badRequest(err))
			return
		}
		select {
		case versionSlots <- struct{}{}:
		default:
			replyErr(nc, msg.Reply, &fsError{Code: "EBUSY", Message: "other versions are being looked up, try again in a moment"})
			return
		}
		go func() {
			defer func() { <-versionSlots }()
			res, fe := run(req)
			if fe != nil {
				replyErr(nc, msg.Reply, fe)
				return
			}
			replyOk(nc, msg.Reply, res)
		}()
	}
}

// handleFsVersionsAvailable: whether the volume of a folder has any snapshot
// to show previous versions from; the menu only offers them then. Lists the
// snapshots, mounts none.
func handleFsVersionsAvailable(nc *nats.Conn, msg *nats.Msg) {
	var req versionReq
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	_, srcs, fe := versionTarget(req.Path, req.AllowedRoot)
	replyOk(nc, msg.Reply, map[string]any{"available": fe == nil && len(srcs) > 0})
}

var (
	handleFsVersions = versionHandler(func(r versionReq) (any, *fsError) {
		vs, fe := fileVersions(r.LinuxUsername, r.Path, r.AllowedRoot)
		return map[string]any{"versions": vs}, fe
	})
	handleFsVersionLs = versionHandler(func(r versionReq) (any, *fsError) {
		entries, truncated, fe := versionLs(r.LinuxUsername, r.Path, r.Snapshot, r.AllowedRoot)
		return map[string]any{"entries": entries, "truncated": truncated}, fe
	})
	handleFsVersionRestore = versionHandler(func(r versionReq) (any, *fsError) {
		name, fe := restoreVersion(r.LinuxUsername, r.Path, r.Snapshot, r.AllowedRoot)
		return map[string]any{"name": name}, fe
	})
)

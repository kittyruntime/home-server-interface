package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// fakeProc writes one /proc/<pid> entry under root.
func fakeProc(t *testing.T, root string, pid int, stat, status, cmdline, io string) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"stat": stat, "status": status, "cmdline": cmdline, "io": io} {
		if body == "" {
			continue
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// statLine builds a /proc/<pid>/stat line; fields after comm start at state.
func statLine(pid int, comm, state string, ppid int, flags uint64, utime, stime uint64, threads int, start uint64, rssPages int) string {
	f := make([]string, 50)
	for i := range f {
		f[i] = "0"
	}
	f[0] = state
	f[1] = strconv.Itoa(ppid)
	f[6] = strconv.FormatUint(flags, 10)
	f[11] = strconv.FormatUint(utime, 10)
	f[12] = strconv.FormatUint(stime, 10)
	f[17] = strconv.Itoa(threads)
	f[19] = strconv.FormatUint(start, 10)
	f[21] = strconv.Itoa(rssPages)
	line := strconv.Itoa(pid) + " (" + comm + ")"
	for _, v := range f {
		line += " " + v
	}
	return line + "\n"
}

func TestParseProcStatKeepsParensInName(t *testing.T) {
	s, err := parseProcStat(statLine(42, "tmux: server (1)", "S", 1, 0, 120, 30, 3, 9876, 512))
	if err != nil {
		t.Fatal(err)
	}
	if s.name != "tmux: server (1)" || s.state != "S" || s.ppid != 1 || s.ticks != 150 || s.threads != 3 || s.start != 9876 || s.rssPages != 512 {
		t.Fatalf("got %+v", s)
	}
}

func TestParseProcStatRejectsGarbage(t *testing.T) {
	if _, err := parseProcStat("42 nope"); err == nil {
		t.Fatal("want an error")
	}
}

func TestListProcessesReadsEveryField(t *testing.T) {
	root := t.TempDir()
	fakeProc(t, root, 812, statLine(812, "smbd", "S", 1, 0, 400, 100, 2, 5000, 1000),
		"Name:\tsmbd\nUid:\t1001\t1001\t1001\t1001\n", "/usr/sbin/smbd\x00--foreground\x00",
		"rchar: 1\nread_bytes: 4096\nwrite_bytes: 8192\n")
	fakeProc(t, root, 2, statLine(2, "kthreadd", "S", 0, pfKthread, 0, 0, 1, 1, 0), "Uid:\t0\t0\t0\t0\n", "", "")
	if err := os.WriteFile(filepath.Join(root, "uptime"), []byte("1.0 1.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pr := procReader{root: root, pageSize: 4096, self: 1, install: "/opt/hsi", user: func(uid string) string {
		if uid == "1001" {
			return "camille"
		}
		return "root"
	}}
	list := pr.list()
	if len(list) != 2 {
		t.Fatalf("want 2 processes, got %d", len(list))
	}
	var smbd *procInfo
	for i := range list {
		if list[i].Pid == 812 {
			smbd = &list[i]
		}
	}
	if smbd == nil {
		t.Fatal("smbd missing")
	}
	if smbd.Name != "smbd" || smbd.User != "camille" || smbd.Cmd != "/usr/sbin/smbd --foreground" || smbd.Ticks != 500 ||
		smbd.Rss != 1000*4096 || smbd.Start != "5000" || smbd.Read != 4096 || smbd.Write != 8192 || smbd.Threads != 2 || smbd.Protected {
		t.Fatalf("got %+v", *smbd)
	}
}

func TestProtectedProcesses(t *testing.T) {
	pr := procReader{self: 77, install: "/opt/hsi"}
	cases := []struct {
		name string
		p    procStat
		cmd  []string
		want bool
	}{
		{"init", procStat{pid: 1}, []string{"/sbin/init"}, true},
		{"kernel thread", procStat{pid: 30, flags: pfKthread}, nil, true},
		{"child of kthreadd", procStat{pid: 31, ppid: 2}, nil, true},
		{"the worker", procStat{pid: 77}, []string{"/usr/local/bin/hsi-worker"}, true},
		{"the backend", procStat{pid: 90}, []string{"/usr/bin/node", "/opt/hsi/current/backend/dist/index.js"}, true},
		{"a user program", procStat{pid: 92, name: "rsync"}, []string{"rsync", "-a", "/srv"}, false},
		{"lookalike path", procStat{pid: 93, name: "cat"}, []string{"cat", "/opt/hsi-old/x"}, false},
	}
	for _, c := range cases {
		if got := pr.protected(c.p, c.cmd); got != c.want {
			t.Errorf("%s: protected = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestKillChecksTheProcessIsTheSameOne(t *testing.T) {
	root := t.TempDir()
	fakeProc(t, root, 500, statLine(500, "rsync", "R", 1, 0, 1, 1, 1, 7000, 10), "Uid:\t0\t0\t0\t0\n", "rsync\x00", "")
	fakeProc(t, root, 600, statLine(600, "node", "S", 1, 0, 1, 1, 1, 7100, 10), "Uid:\t0\t0\t0\t0\n", "/usr/bin/node\x00/opt/hsi/current/server.js\x00", "")
	var sent []string
	pr := procReader{root: root, self: 1, install: "/opt/hsi", signal: func(pid int, force bool) error {
		sent = append(sent, strconv.Itoa(pid)+":"+strconv.FormatBool(force))
		return nil
	}}
	if fe := pr.kill(500, "6999", false); fe == nil || fe.Code != "NOT_FOUND" {
		t.Fatalf("a reused pid must be refused, got %+v", fe)
	}
	if fe := pr.kill(501, "7000", false); fe == nil || fe.Code != "NOT_FOUND" {
		t.Fatalf("a gone process must be NOT_FOUND, got %+v", fe)
	}
	if fe := pr.kill(600, "7100", true); fe == nil || fe.Code != "PROTECTED" {
		t.Fatalf("the backend must be protected, got %+v", fe)
	}
	if fe := pr.kill(500, "7000", true); fe != nil {
		t.Fatalf("kill: %+v", fe)
	}
	if len(sent) != 1 || sent[0] != "500:true" {
		t.Fatalf("signals sent: %v", sent)
	}
}

func TestContainerFromCgroup(t *testing.T) {
	id := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	cases := map[string]string{
		"0::/system.slice/docker-" + id + ".scope\n":     id,
		"12:pids:/docker/" + id + "\n0::/docker/" + id:   id,
		"0::/kubepods/burstable/cri-containerd-" + id:    id,
		"0::/user.slice/user-1000.slice/session-2.scope": "",
		"": "",
	}
	for in, want := range cases {
		if got := containerFromCgroup(in); got != want {
			t.Errorf("containerFromCgroup(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestListGroupsProcessesByOwner(t *testing.T) {
	root := t.TempDir()
	id := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	fakeProc(t, root, 2, statLine(2, "kthreadd", "S", 0, pfKthread, 0, 0, 1, 1, 0), "Uid:\t0\t0\t0\t0\n", "", "")
	fakeProc(t, root, 300, statLine(300, "sshd", "S", 1, 0, 1, 1, 1, 10, 1), "Uid:\t0\t0\t0\t0\n", "/usr/sbin/sshd\x00", "")
	fakeProc(t, root, 301, statLine(301, "node", "S", 1, 0, 1, 1, 1, 11, 1), "Uid:\t998\t998\t998\t998\n", "/usr/bin/node\x00/opt/hsi/current/backend/dist/index.js\x00", "")
	fakeProc(t, root, 302, statLine(302, "jellyfin", "S", 1, 0, 1, 1, 1, 12, 1), "Uid:\t1000\t1000\t1000\t1000\n", "/jellyfin/jellyfin\x00", "")
	fakeProc(t, root, 303, statLine(303, "bash", "S", 1, 0, 1, 1, 1, 13, 1), "Uid:\t1000\t1000\t1000\t1000\n", "-bash\x00", "")
	fakeProc(t, root, 304, statLine(304, "orphan", "S", 1, 0, 1, 1, 1, 14, 1), "Uid:\t0\t0\t0\t0\n", "/bin/orphan\x00", "")
	for pid, body := range map[int]string{302: "0::/system.slice/docker-" + id + ".scope\n", 304: "0::/docker/" + strings.Repeat("f", 64) + "\n"} {
		if err := os.WriteFile(filepath.Join(root, strconv.Itoa(pid), "cgroup"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pr := procReader{root: root, pageSize: 4096, self: 1, install: "/opt/hsi",
		user:       func(uid string) string { return map[string]string{"1000": "camille"}[uid] },
		containers: func() map[string]string { return map[string]string{id: "jellyfin"} }}
	want := map[int][2]string{2: {"system", ""}, 300: {"system", ""}, 301: {"hsi", ""}, 302: {"app", "jellyfin"}, 303: {"user", "camille"}, 304: {"app", "ffffffffffff"}}
	for _, p := range pr.list() {
		w := want[p.Pid]
		if p.Kind != w[0] || p.Owner != w[1] {
			t.Errorf("pid %d: kind %q owner %q, want %v", p.Pid, p.Kind, p.Owner, w)
		}
	}
}

func TestSystemUnit(t *testing.T) {
	cases := map[string]string{
		"0::/system.slice/ssh.service\n":                                "ssh",
		"0::/system.slice/systemd-udevd.service/udev":                   "systemd-udevd",
		"0::/system.slice/system-getty.slice/getty@tty1.service":        "getty@tty1",
		"12:pids:/system.slice/docker.service\n1:name=systemd:/x":       "docker",
		"0::/system.slice/docker-" + strings.Repeat("a", 64) + ".scope": "",
		"0::/user.slice/user-1000.slice/session-2.scope":                "",
		"": "",
	}
	for in, want := range cases {
		if got := systemUnit(in); got != want {
			t.Errorf("systemUnit(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestVitalServicesAreProtected(t *testing.T) {
	root := t.TempDir()
	id := strings.Repeat("a", 64)
	procs := []struct {
		pid       int
		comm      string
		cgroup    string
		protected bool
		kind      string
	}{
		{300, "sshd", "0::/system.slice/ssh.service", true, "system"},
		{301, "dockerd", "0::/system.slice/docker.service", true, "system"},
		{302, "containerd", "0::/system.slice/containerd.service", true, "system"},
		{303, "systemd-journal", "0::/system.slice/systemd-journald.service", true, "system"},
		{304, "NetworkManager", "0::/system.slice/NetworkManager.service", true, "system"},
		{305, "dbus-daemon", "0::/system.slice/dbus.service", true, "system"},
		{306, "caddy", "0::/system.slice/hsi-caddy.service", true, "hsi"},
		{307, "smbd", "0::/system.slice/smbd.service", false, "system"},
		// A program the worker started (a copy that hangs) can still be ended.
		{308, "rsync", "0::/system.slice/hsi-worker.service", false, "system"},
		{309, "sshd", "0::/user.slice/user-1000.slice/session-2.scope", false, "system"},
		// The SSH server of a container that runs its own systemd is an app's.
		{310, "sshd", "0::/system.slice/docker-" + id + ".scope/system.slice/ssh.service", false, "app"},
	}
	for _, p := range procs {
		fakeProc(t, root, p.pid, statLine(p.pid, p.comm, "S", 1, 0, 1, 1, 1, 7000, 1), "Uid:\t0\t0\t0\t0\n", "/usr/sbin/"+p.comm+"\x00", "")
		if err := os.WriteFile(filepath.Join(root, strconv.Itoa(p.pid), "cgroup"), []byte(p.cgroup+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	signals := 0
	pr := procReader{root: root, pageSize: 4096, self: 1, install: "/opt/hsi", signal: func(int, bool) error { signals++; return nil }}
	listed := map[int]procInfo{}
	for _, p := range pr.list() {
		listed[p.Pid] = p
	}
	allowed := 0
	for _, p := range procs {
		if got := listed[p.pid]; got.Protected != p.protected || got.Kind != p.kind {
			t.Errorf("%s in %s: protected %v kind %q, want %v %q", p.comm, p.cgroup, got.Protected, got.Kind, p.protected, p.kind)
		}
		fe := pr.kill(p.pid, "7000", true)
		if p.protected && (fe == nil || fe.Code != "PROTECTED") {
			t.Errorf("%s: ending it must be refused, got %+v", p.comm, fe)
		}
		if !p.protected {
			allowed++
			if fe != nil {
				t.Errorf("%s: %+v", p.comm, fe)
			}
		}
	}
	if signals != allowed {
		t.Errorf("%d signals sent, want %d", signals, allowed)
	}
}

func TestDisplayName(t *testing.T) {
	cases := []struct {
		comm string
		cmd  []string
		want string
	}{
		{"systemd-resolve", []string{"/usr/lib/systemd/systemd-resolved"}, "systemd-resolved"},
		{"networkd-dispat", []string{"/usr/bin/python3", "/usr/bin/networkd-dispatcher", "--run-startup-triggers"}, "networkd-dispatcher"},
		{"node-MainThread", []string{"/opt/hsi/node/bin/node", "/opt/hsi/current/server.js"}, "node"},
		{"MainThread", []string{"node", "app.js"}, "node"},
		{"node-MainThread", nil, "node-MainThread"},
		{"smbd", []string{"/usr/sbin/smbd", "--foreground"}, "smbd"},
		{"exactly15chars_", []string{"/usr/bin/other"}, "exactly15chars_"},
		{"postgres", []string{"postgres: checkpointer"}, "postgres"},
	}
	for _, c := range cases {
		if got := displayName(c.comm, c.cmd); got != c.want {
			t.Errorf("displayName(%q, %v) = %q, want %q", c.comm, c.cmd, got, c.want)
		}
	}
}

func TestListNamesThePartsOfHSI(t *testing.T) {
	root := t.TempDir()
	add := func(pid int, comm, cmd, cgroup string) {
		fakeProc(t, root, pid, statLine(pid, comm, "S", 1, 0, 1, 1, 1, 10, 1), "Uid:\t0\t0\t0\t0\n", cmd, "")
		if err := os.WriteFile(filepath.Join(root, strconv.Itoa(pid), "cgroup"), []byte(cgroup), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	add(77, "hsi-worker", "/usr/local/bin/hsi-worker\x00", "0::/system.slice/hsi-worker.service")
	add(90, "node-MainThread", "/opt/hsi/node/bin/node\x00/opt/hsi/current/server.js\x00", "0::/system.slice/hsi-server.service")
	add(91, "caddy", "/usr/local/bin/caddy\x00run\x00", "0::/system.slice/hsi-caddy.service")
	add(92, "nano", "nano\x00/opt/hsi/notes.txt\x00", "0::/user.slice/user-1000.slice/session-2.scope")
	pr := procReader{root: root, pageSize: 4096, self: 77, install: "/opt/hsi"}
	want := map[int]string{77: "worker", 90: "server", 91: "proxy", 92: ""}
	for _, p := range pr.list() {
		if p.Role != want[p.Pid] {
			t.Errorf("pid %d: role %q, want %q", p.Pid, p.Role, want[p.Pid])
		}
	}
}

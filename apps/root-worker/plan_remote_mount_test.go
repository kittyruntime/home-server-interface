package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// remoteHost: an fstab in a temp folder, nothing mounted, both mount helpers
// installed, hsi-share with gid 990, /mnt/nfs absent.
func remoteHost(t *testing.T) (fstab string, ran *[]string) {
	t.Helper()
	dir := t.TempDir()
	fstab = filepath.Join(dir, "fstab")
	if err := os.WriteFile(fstab, []byte("UUID=abc / ext4 defaults 0 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prevF, prevC, prevP, prevE, prevD, prevG, prevR, prevL := fstabPath, cifsCredDir, hostProcMounts, hostExists, hostDirEmpty, hostLookupGroup, runArgv, remoteLookPath
	t.Cleanup(func() {
		fstabPath, cifsCredDir, hostProcMounts, hostExists, hostDirEmpty, hostLookupGroup, runArgv, remoteLookPath = prevF, prevC, prevP, prevE, prevD, prevG, prevR, prevL
	})
	fstabPath = fstab
	cifsCredDir = filepath.Join(dir, "cifs")
	hostProcMounts = func() string { return "" }
	hostExists = func(string) bool { return false }
	hostDirEmpty = func(string) bool { return true }
	hostLookupGroup = func(string) (int, bool) { return 990, true }
	remoteLookPath = func(string) (string, error) { return "/sbin/x", nil }
	var r []string
	runArgv = func(argv []string) ([]byte, error) { r = append(r, strings.Join(argv, " ")); return nil, nil }
	return fstab, &r
}

func TestSystemdEscapePath(t *testing.T) {
	if got := systemdEscapePath("/mnt/my share-1"); got != `mnt-my\x20share\x2d1` {
		t.Error(got)
	}
	if got := systemdEscapePath("/srv/nfs"); got != "srv-nfs" {
		t.Error(got)
	}
}

func TestPlanRemoteMountNfsAutomount(t *testing.T) {
	fstab, ran := remoteHost(t)
	p, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"192.168.1.20","share":"/srv/export","mountPoint":"/mnt/nfs","readOnly":true,"automount":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	for _, s := range p.Steps {
		if s.run != nil {
			if _, err := s.run(); err != nil && s.Kind != "create" {
				t.Fatalf("%s: %v", s.Summary, err)
			}
		}
	}
	opts := "ro,nosuid,nodev,_netdev,nofail,x-systemd.mount-timeout=30,x-systemd.automount,x-systemd.idle-timeout=600"
	want := []string{
		"mkdir -p /mnt/nfs",
		"mount -t nfs -o " + opts + ",retry=0 192.168.1.20:/srv/export /mnt/nfs",
		"systemctl daemon-reload",
		"umount /mnt/nfs",
		"systemctl start mnt-nfs.automount",
	}
	if strings.Join(*ran, "\n") != strings.Join(want, "\n") {
		t.Errorf("ran\n%s\nwant\n%s", strings.Join(*ran, "\n"), strings.Join(want, "\n"))
	}
	b, _ := os.ReadFile(fstab)
	if strings.Count(string(b), hsiMountMarker) != 1 {
		t.Errorf("one marker for one line:\n%s", b)
	}
	if !strings.Contains(string(b), hsiMountMarker+"/mnt/nfs\n192.168.1.20:/srv/export\t/mnt/nfs\tnfs\t"+opts+"\t0\t0") {
		t.Errorf("fstab:\n%s", b)
	}
	l := listRemoteMounts()
	if len(l) != 1 || l[0].Kind != "nfs" || l[0].Server != "192.168.1.20" || l[0].Share != "/srv/export" || !l[0].Automount || !l[0].ReadOnly {
		t.Errorf("listed %+v", l)
	}
}

func TestPlanRemoteMountSmbCredentials(t *testing.T) {
	fstab, _ := remoteHost(t)
	in := `{"kind":"smb","server":"nas2.lan","share":"media","mountPoint":"/srv/nas2","username":"theo","password":"s3cr=t!","domain":"WORKGROUP"}`
	p, fe := planRemoteMount([]byte(in))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	p2, _ := planRemoteMount([]byte(strings.Replace(in, "s3cr=t!", "other", 1)))
	if p.fingerprint([]byte(in)) != p2.fingerprint([]byte(strings.Replace(in, "s3cr=t!", "other", 1))) {
		t.Error("the password is in the fingerprint")
	}
	for _, s := range p.Steps {
		if strings.Contains(s.Diff, "s3cr=t!") || strings.Contains(strings.Join(s.Command, " "), "s3cr=t!") || strings.Contains(s.Summary, "s3cr=t!") {
			t.Errorf("the password shows in the plan: %+v", s)
		}
		if s.run != nil {
			_, _ = s.run()
		}
	}
	cred := filepath.Join(cifsCredDir, "srv-nas2.cred")
	b, err := os.ReadFile(cred)
	st, _ := os.Stat(cred)
	if err != nil || string(b) != "username=theo\npassword=s3cr=t!\ndomain=WORKGROUP\n" || st.Mode().Perm() != 0o600 {
		t.Errorf("credentials %q %v %v", b, err, st.Mode())
	}
	f, _ := os.ReadFile(fstab)
	if !strings.Contains(string(f), "//nas2.lan/media\t/srv/nas2\tcifs\tcredentials="+cred+",gid=990,file_mode=0664,dir_mode=0775,iocharset=utf8,nosuid,nodev,_netdev,nofail,x-systemd.mount-timeout=30\t0\t0") {
		t.Errorf("fstab:\n%s", f)
	}
}

func TestPlanRemoteMountRefusals(t *testing.T) {
	remoteHost(t)
	for in, why := range map[string]string{
		`{"kind":"nfs","server":"a;b","share":"/x","mountPoint":"/mnt/x"}`:                               "a bad server",
		`{"kind":"nfs","server":"h","share":"x","mountPoint":"/mnt/x"}`:                                  "a relative export",
		`{"kind":"nfs","server":"h","share":"/a/../b","mountPoint":"/mnt/x"}`:                            "an export with ..",
		`{"kind":"smb","server":"h","share":"my share","mountPoint":"/mnt/x","username":"u"}`:            "a share with a space",
		`{"kind":"smb","server":"h","share":"s","mountPoint":"/mnt/x","username":"u","password":"a\nb"}`: "a password with a newline",
		`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/etc/x"}`:                                 "a system folder",
		`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/mnt"}`:                                   "the data root itself",
		`{"kind":"ftp","server":"h","share":"/x","mountPoint":"/mnt/x"}`:                                 "an unknown kind",
	} {
		if _, fe := planRemoteMount([]byte(in)); fe == nil {
			t.Errorf("accepted %s (%s)", in, why)
		}
	}
	hostProcMounts = func() string { return "/dev/sdb1 /mnt/x ext4 rw 0 0\n" }
	if _, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/mnt/x"}`)); fe == nil {
		t.Error("a folder already mounted was accepted")
	}
	hostProcMounts = func() string { return "" }
	remoteLookPath = func(string) (string, error) { return "", os.ErrNotExist }
	if _, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/mnt/x"}`)); fe == nil || !strings.Contains(fe.Message, "nfs-common") {
		t.Errorf("a missing mount.nfs was accepted: %v", fe)
	}
}

func TestPlanRemoteMountRemove(t *testing.T) {
	fstab, ran := remoteHost(t)
	p, _ := planRemoteMount([]byte(`{"kind":"smb","server":"h","share":"s","mountPoint":"/mnt/s","username":"u","password":"p","automount":true}`))
	for _, s := range p.Steps {
		if s.run != nil {
			_, _ = s.run()
		}
	}
	*ran = nil
	hostProcMounts = func() string { return "//h/s /mnt/s cifs rw 0 0\n" }
	hostExists = func(string) bool { return true }
	r, fe := planRemoteMountRemove([]byte(`{"mountPoint":"/mnt/s"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	for _, s := range r.Steps {
		if s.run != nil {
			if _, err := s.run(); err != nil {
				t.Logf("%s: %v", s.Summary, err)
			}
		}
	}
	if strings.Join(*ran, ";") != "umount /mnt/s;systemctl stop mnt-s.automount;systemctl daemon-reload;rmdir /mnt/s" {
		t.Errorf("ran %v", *ran)
	}
	if b, _ := os.ReadFile(fstab); strings.Contains(string(b), "/mnt/s") {
		t.Errorf("fstab still has it:\n%s", b)
	}
	if _, err := os.Stat(filepath.Join(cifsCredDir, "mnt-s.cred")); !os.IsNotExist(err) {
		t.Error("the credentials file was left")
	}
	if _, fe := planRemoteMountRemove([]byte(`{"mountPoint":"/srv/data"}`)); fe == nil {
		t.Error("a mount that is not a remote one of HSI was removed")
	}
}

func TestRemoteMountReviewFixes(t *testing.T) {
	fstab, ran := remoteHost(t)
	// A comma, a backslash or a space in the folder: refused (options, fstab escapes).
	for _, mp := range []string{"/mnt/x,sec=none", `/mnt/a\040b`, "/mnt/a b"} {
		if _, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"h","share":"/x","mountPoint":"` + strings.ReplaceAll(mp, `\`, `\\`) + `"}`)); fe == nil {
			t.Errorf("accepted the folder %q", mp)
		}
	}
	// Two folders never share a credentials file.
	if credFileFor("/mnt/a-b") == credFileFor("/mnt/a/b") {
		t.Error("credentials files collide")
	}
	// A link on the way: refused.
	prevE := hostEvalSymlinks
	t.Cleanup(func() { hostEvalSymlinks = prevE })
	hostExists = func(p string) bool { return p == "/srv/dl" || p == "/srv" }
	hostEvalSymlinks = func(p string) (string, error) {
		if p == "/srv/dl" {
			return "/var/spool/cron/crontabs", nil
		}
		return p, nil
	}
	if _, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/srv/dl"}`)); fe == nil {
		t.Error("a folder that is a link was accepted")
	}
	hostExists = func(string) bool { return false }
	// A volume of HSI mounts there (offline now): refused.
	_ = os.WriteFile(fstab, []byte(hsiMountMarker+"/srv/backup\nUUID=abc\t/srv/backup\text4\tdefaults,nofail\t0\t2\n"), 0o644)
	if _, fe := planRemoteMount([]byte(`{"kind":"nfs","server":"h","share":"/x","mountPoint":"/srv/backup"}`)); fe == nil {
		t.Error("a volume's folder was taken")
	}
	// The old password never shows; a failed try puts the old file back.
	cred := credFileFor("/mnt/s")
	_ = os.MkdirAll(filepath.Dir(cred), 0o700)
	_ = os.WriteFile(cred, []byte("username=u\npassword=oldsecret\n"), 0o600)
	p, fe := planRemoteMount([]byte(`{"kind":"smb","server":"h","share":"s","mountPoint":"/mnt/s","username":"u","password":"new"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	for _, s := range p.Steps {
		if strings.Contains(s.Diff, "oldsecret") || strings.Contains(s.Diff, "new\n") {
			t.Errorf("a password shows in the diff:\n%s", s.Diff)
		}
	}
	runArgv = func(argv []string) ([]byte, error) {
		*ran = append(*ran, strings.Join(argv, " "))
		if argv[0] == "mount" {
			return []byte("mount error(13): Permission denied"), os.ErrPermission
		}
		return nil, nil
	}
	var failed error
	for _, s := range p.Steps {
		if _, err := s.run(); err != nil {
			failed = err
			break
		}
	}
	if failed == nil {
		t.Fatal("the failed try was not reported")
	}
	if b, _ := os.ReadFile(cred); string(b) != "username=u\npassword=oldsecret\n" {
		t.Errorf("the credentials file was not put back: %q", b)
	}
	if !strings.Contains(strings.Join(*ran, ";"), "rmdir /mnt/s") {
		t.Errorf("the folder made for it was left: %v", *ran)
	}
	if b, _ := os.ReadFile(fstab); strings.Contains(string(b), "/mnt/s") {
		t.Error("fstab was written after a failed try")
	}
}

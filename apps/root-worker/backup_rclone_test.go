package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const driveToken = `{"access_token":"ya29.x","token_type":"Bearer","refresh_token":"1//r","expiry":"2026-12-01T10:00:00Z"}`

func TestRcloneRepositoryLocation(t *testing.T) {
	r := repositoryCfg{ID: "00000000-0000-4000-8000-000000000001", Type: "rclone", Provider: "drive", Path: "hsi/backups"}
	if got := resticRepository(r); got != "rclone:hsi-drive:hsi/backups" {
		t.Fatalf("location = %q", got)
	}
}

func TestValidateRcloneRepository(t *testing.T) {
	ok := repositoryCfg{Name: "Drive", Type: "rclone", Provider: "drive", Path: "hsi", Check: checkSchedule{Every: "off"}}
	if err := validateRepository(ok); err != nil {
		t.Fatalf("valid repository refused: %v", err)
	}
	for _, bad := range []repositoryCfg{
		{Name: "x", Type: "rclone", Provider: "sftp", Path: "hsi"},
		{Name: "x", Type: "rclone", Provider: "drive", Path: ""},
		{Name: "x", Type: "rclone", Provider: "drive", Path: "/abs"},
		{Name: "x", Type: "rclone", Provider: "drive", Path: "a/../b"},
		{Name: "x", Type: "rclone", Provider: "drive", Path: "a:b"},
		{Name: "x", Type: "rclone", Provider: "drive", Path: "a\nb"},
	} {
		if err := validateRepository(bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
}

func TestRcloneConfigSection(t *testing.T) {
	conf, err := rcloneConfigSection("drive", "type = drive\nscope = drive\ntoken = "+driveToken+"\n")
	if err != nil {
		t.Fatal(err)
	}
	want := "[hsi-drive]\ntype = drive\nscope = drive\ntoken = " + driveToken + "\n"
	if conf != want {
		t.Fatalf("conf =\n%s\nwant\n%s", conf, want)
	}
	// A section pasted from `rclone config show`, with its own name: kept for other.
	conf, err = rcloneConfigSection("other", "[mycloud]\ntype = onedrive\ntoken = {}\ndrive_id = abc\ndrive_type = personal\n\n")
	if err != nil || !strings.HasPrefix(conf, "[hsi-other]\ntype = onedrive\n") {
		t.Fatalf("other conf = %q, %v", conf, err)
	}
}

func TestRcloneConfigRefusals(t *testing.T) {
	for name, c := range map[string][2]string{
		"no type":              {"other", "token = {}\n"},
		"type of another kind": {"drive", "type = dropbox\ntoken = {}\n"},
		"local backend":        {"other", "type = local\n"},
		"sftp backend":         {"other", "type = sftp\nhost = x\n"},
		"a command":            {"other", "type = webdav\nurl = https://x\nbearer_token_command = id\n"},
		"two sections":         {"other", "[a]\ntype = drive\n[b]\ntype = local\n"},
		"a bad line":           {"other", "type = drive\nnot a setting\n"},
		"a bad key":            {"other", "type = drive\nTo-ken = x\n"},
		"a nul":                {"other", "type = drive\ntoken = a\x00b\n"},
	} {
		if _, err := rcloneConfigSection(c[0], c[1]); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestRcloneEnvAndArgs(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HSI_BACKUP_SECRETS", dir)
	t.Setenv("HSI_RCLONE", "/opt/rclone")
	r := repositoryCfg{ID: "00000000-0000-4000-8000-000000000001", Type: "rclone", Provider: "drive", Path: "hsi"}
	env := resticEnv(r, repoSecrets{Password: "p"})
	if !containsString(env, "RCLONE_CONFIG="+filepath.Join(backupSecretsDir(), r.ID+".rclone.conf")) {
		t.Fatalf("env = %v", env)
	}
	args, err := resticGlobalArgs(r, repoSecrets{})
	if err != nil || strings.Join(args, " ") != "-o rclone.program=/opt/rclone" {
		t.Fatalf("args = %v, %v", args, err)
	}
	// A probe before the save uses its own file.
	env = resticEnv(r, repoSecrets{Password: "p", rcloneConfPath: "/tmp/probe.conf"})
	if !containsString(env, "RCLONE_CONFIG=/tmp/probe.conf") {
		t.Fatalf("probe env = %v", env)
	}
}

func TestEnsureRcloneConfWritesItOnceFromTheSecrets(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HSI_BACKUP_SECRETS", dir)
	id := "00000000-0000-4000-8000-000000000001"
	s := repoSecrets{RcloneConfig: "[hsi-drive]\ntype = drive\n"}
	if err := ensureRcloneConf(id, s); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(backupSecretsDir(), id+".rclone.conf")
	st, err := os.Stat(p)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("conf %v %v", st, err)
	}
	// rclone refreshed its token in the file: never overwritten from the secrets.
	_ = os.WriteFile(p, []byte("[hsi-drive]\ntype = drive\ntoken = new\n"), 0o600)
	if err := ensureRcloneConf(id, s); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); !strings.Contains(string(b), "token = new") {
		t.Fatal("the refreshed file was overwritten")
	}
}

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// ── Cloud repositories through rclone ────────────────────────────────────────
// restic reaches Google Drive, Dropbox, OneDrive, Backblaze B2 and other cloud
// storage through rclone. Each repository has its own rclone configuration,
// one section named hsi-<provider>, in a root-only file next to its secrets:
// rclone writes refreshed tokens back into it. The secrets keep the text given
// at the save, to write the file again after a configuration restore.

func rclonePath() string {
	return envOr("HSI_RCLONE", "/usr/local/lib/hsi/rclone")
}

func rcloneInstalled() bool {
	st, err := os.Stat(rclonePath())
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// rcloneProviders: what a repository is made with. "other" takes any section
// of an allowed backend.
var rcloneProviders = map[string]bool{"drive": true, "dropbox": true, "onedrive": true, "b2": true, "other": true}

// rcloneBackends a pasted section may use: cloud storage only. Nothing that
// reaches this server's files (local, alias, union...) or runs a program (sftp).
var rcloneBackends = map[string]bool{
	"drive": true, "dropbox": true, "onedrive": true, "b2": true, "s3": true, "box": true, "pcloud": true,
	"mega": true, "webdav": true, "swift": true, "azureblob": true, "azurefiles": true, "gcs": true, "koofr": true,
	"jottacloud": true, "yandex": true, "protondrive": true, "seafile": true, "hidrive": true, "storj": true,
	"sharefile": true, "zoho": true, "opendrive": true, "putio": true, "pikpak": true, "filefabric": true,
	"internetarchive": true, "quatrix": true, "sugarsync": true, "mailru": true, "fichier": true,
}

var (
	rcloneKeyPattern  = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)
	rcloneLinePattern = regexp.MustCompile(`^([^=]+?)\s*=\s*(.*)$`)
)

// rcloneCommandKey: a setting that names a program to run.
func rcloneCommandKey(k string) bool {
	return k == "ssh" || strings.Contains(k, "command") || strings.Contains(k, "program") || strings.Contains(k, "exec")
}

func rcloneRemote(provider string) string { return "hsi-" + provider }

// rcloneConfigSection checks the settings given for a repository (key = value
// lines, a [name] header allowed) and gives its configuration file.
func rcloneConfigSection(provider, text string) (string, error) {
	if !rcloneProviders[provider] {
		return "", errors.New("invalid cloud provider")
	}
	if strings.ContainsAny(text, "\x00\r") || len(text) > 64*1024 {
		return "", errors.New("invalid rclone configuration")
	}
	var lines []string
	backend, headers := "", 0
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") || strings.HasPrefix(l, ";") {
			continue
		}
		if strings.HasPrefix(l, "[") && strings.HasSuffix(l, "]") {
			if headers++; headers > 1 {
				return "", errors.New("the rclone configuration holds more than one remote")
			}
			continue
		}
		m := rcloneLinePattern.FindStringSubmatch(l)
		if m == nil || !rcloneKeyPattern.MatchString(m[1]) {
			return "", fmt.Errorf("invalid rclone setting %q", strings.SplitN(l, "=", 2)[0])
		}
		if rcloneCommandKey(m[1]) {
			return "", fmt.Errorf("the rclone setting %s runs a program: not allowed", m[1])
		}
		if m[1] == "type" {
			backend = m[2]
		}
		lines = append(lines, m[1]+" = "+m[2])
	}
	switch {
	case backend == "":
		return "", errors.New("the rclone configuration has no type")
	case !rcloneBackends[backend]:
		return "", fmt.Errorf("the rclone backend %s is not allowed for a backup repository", backend)
	case provider != "other" && backend != provider:
		return "", fmt.Errorf("a %s repository needs a %s configuration", provider, provider)
	}
	return "[" + rcloneRemote(provider) + "]\n" + strings.Join(lines, "\n") + "\n", nil
}

func rcloneConfPath(id string) string {
	return filepath.Join(backupSecretsDir(), id+".rclone.conf")
}

// validRclonePath: a folder in the remote, relative, without "..".
func validRclonePath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.ContainsAny(p, "\x00\r\n:") || len(p) > 1024 {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." {
			return false
		}
	}
	return true
}

func writeRcloneConf(id, conf string) error {
	if !backupIDPattern.MatchString(id) {
		return errors.New("invalid repository id")
	}
	if err := os.MkdirAll(backupSecretsDir(), 0o700); err != nil {
		return err
	}
	return writeBackupFile(rcloneConfPath(id), []byte(conf), 0o600)
}

// ensureRcloneConf writes the configuration from the secrets when its file is
// missing (after a configuration restore); an existing one holds the tokens
// rclone refreshed and is kept.
func ensureRcloneConf(id string, s repoSecrets) error {
	if _, err := os.Stat(rcloneConfPath(id)); err == nil {
		return nil
	}
	if s.RcloneConfig == "" {
		return errors.New("this repository has no rclone configuration: edit it to give one")
	}
	return writeRcloneConf(id, s.RcloneConfig)
}

func removeRcloneConf(id string) error {
	if !backupIDPattern.MatchString(id) {
		return errors.New("invalid repository id")
	}
	if err := os.Remove(rcloneConfPath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// writeProbeRcloneConf writes conf to a root-only file for one probe.
func writeProbeRcloneConf(conf string) (string, error) {
	if err := os.MkdirAll(backupSecretsDir(), 0o700); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(backupSecretsDir(), ".probe-*.rclone.conf")
	if err != nil {
		return "", err
	}
	_, err = f.WriteString(conf)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

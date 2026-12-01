package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestParseZfsListEncryption(t *testing.T) {
	out := "tank/secret\t1\t2\t0\t/srv/tank/secret\tno\tlz4\t1.00x\ton\taes-256-gcm\tunavailable\ttank/secret\tprompt\n" +
		"tank/secret/sub\t1\t2\t0\t/srv/tank/secret/sub\tno\tlz4\t1.00x\ton\taes-256-gcm\tunavailable\ttank/secret\tnone\n" +
		"tank/plain\t1\t2\t0\t/srv/tank/plain\tyes\tlz4\t1.00x\ton\toff\t-\t-\tnone\n"
	ds := parseZfsList(out)
	if len(ds) != 3 {
		t.Fatalf("got %d datasets", len(ds))
	}
	if !ds[0].Encrypted || ds[0].KeyStatus != "unavailable" || ds[0].EncryptionRoot != "tank/secret" || ds[0].KeyKept {
		t.Errorf("root: %+v", ds[0])
	}
	if !ds[1].Encrypted || ds[1].EncryptionRoot != "tank/secret" {
		t.Errorf("child: %+v", ds[1])
	}
	if ds[2].Encrypted || ds[2].EncryptionRoot != "" || ds[2].KeyStatus != "" {
		t.Errorf("plain: %+v", ds[2])
	}
	kept := parseZfsList("tank/k\t1\t2\t0\t/srv/tank/k\tyes\tlz4\t1.00x\ton\taes-256-gcm\tavailable\ttank/k\tfile://" + zfsKeyPath("tank/k") + "\n")
	if !kept[0].KeyKept {
		t.Errorf("kept: %+v", kept[0])
	}
}

func TestZfsKeyPath(t *testing.T) {
	p := zfsKeyPath("tank/a/b")
	if !strings.HasPrefix(p, zfsKeyDir+"/") || strings.Count(p, "/") != strings.Count(zfsKeyDir, "/")+1 {
		t.Fatalf("zfsKeyPath = %q", p)
	}
	if zfsKeyPath("tank/a_b") == zfsKeyPath("tank/a/b") {
		t.Fatal("two datasets share a key file")
	}
}

func TestValidPassphrase(t *testing.T) {
	for _, ok := range []string{"12345678", strings.Repeat("x", 512), "with spaces \u00e9"} {
		if validPassphrase(ok) != nil {
			t.Errorf("refused %q", ok)
		}
	}
	for _, bad := range []string{"", "short", strings.Repeat("x", 513), "line\nbreak", "nul\x00"} {
		if validPassphrase(bad) == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestKeptKeysToLoad(t *testing.T) {
	ds := []zfsDataset{
		{Name: "tank/a", Encrypted: true, EncryptionRoot: "tank/a", KeyStatus: "unavailable", KeyKept: true},
		{Name: "tank/a/c", Encrypted: true, EncryptionRoot: "tank/a", KeyStatus: "unavailable", KeyKept: true},
		{Name: "tank/b", Encrypted: true, EncryptionRoot: "tank/b", KeyStatus: "unavailable"},
		{Name: "tank/d", Encrypted: true, EncryptionRoot: "tank/d", KeyStatus: "available", KeyKept: true},
	}
	got := keptKeysToLoad(ds)
	if len(got) != 1 || got[0] != "tank/a" {
		t.Fatalf("got %v", got)
	}
}

func TestMountsUnder(t *testing.T) {
	ds := []zfsDataset{
		{Name: "tank/a", MountPoint: "/srv/tank/a", CanMount: "on"},
		{Name: "tank/a/b", MountPoint: "/srv/tank/a/b", CanMount: "on"},
		{Name: "tank/a/c", MountPoint: "none", CanMount: "on"},
		{Name: "tank/a/d", MountPoint: "/srv/tank/a/d", CanMount: "noauto"},
		{Name: "tank/ab", MountPoint: "/srv/tank/ab", CanMount: "on"},
	}
	got := mountsUnder(ds, "tank/a")
	if strings.Join(got, ",") != "tank/a,tank/a/b" {
		t.Fatalf("got %v", got)
	}
}

func TestPlanZfsDatasetCreateEncrypted(t *testing.T) {
	stubTankPool(t)
	p, fe := planZfsDatasetCreate([]byte(`{"name":"tank/secret","passphrase":"correct horse","keepKey":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if cmd := strings.Join(p.Steps[0].Command, " "); cmd != "zfs create -o encryption=aes-256-gcm -o keyformat=passphrase -o keylocation=prompt tank/secret" {
		t.Errorf("command: %s", cmd)
	}
	if p.Steps[0].OnFailure != "" {
		t.Error("a failed encrypted create does not stop the plan")
	}
	if len(p.Steps) != 3 || p.Steps[1].Target != zfsKeyPath("tank/secret") || !strings.HasSuffix(strings.Join(p.Steps[2].Command, " "), "keylocation=file://"+zfsKeyPath("tank/secret")+" tank/secret") {
		t.Errorf("kept key steps: %+v", p.Steps)
	}
	b, _ := json.Marshal(p.Steps)
	if strings.Contains(string(b), "correct horse") {
		t.Error("the passphrase shows in the plan")
	}
	if _, fe := planZfsDatasetCreate([]byte(`{"name":"tank/x","passphrase":"short"}`)); fe == nil {
		t.Error("a short passphrase was accepted")
	}
}

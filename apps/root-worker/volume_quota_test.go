package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseRepquotaCSV(t *testing.T) {
	out := "User,BlockStatus,FileStatus,BlockUsed,BlockSoftLimit,BlockHardLimit,BlockGrace,FileUsed,FileSoftLimit,FileHardLimit,FileGrace\n" +
		"root,ok,ok,20,0,0,,2,0,0,\n" +
		"alice,ok,ok,1024,0,2048,,5,0,0,\n" +
		"#1005,ok,ok,8,0,0,,1,0,0,\n"
	got := parseRepquotaCSV(out)
	want := []userQuota{{User: "root", Used: 20 * 1024}, {User: "alice", Used: 1024 * 1024, Quota: 2048 * 1024}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

func TestVolumeQuotaOptions(t *testing.T) {
	if quotaOption("ext4") != "usrquota" || quotaOption("xfs") != "uquota" || quotaOption("btrfs") != "" {
		t.Fatal("quotaOption")
	}
	for opts, want := range map[string]bool{"defaults,nofail": false, "defaults,usrquota,nofail": true, "uquota": true, "usrjquota=aquota.user,jqfmt=vfsv1": true, "quota": true} {
		if hasUserQuota(opts) != want {
			t.Errorf("hasUserQuota(%q) = %v", opts, !want)
		}
	}
	if got := withQuotaOption("defaults,nofail,x-systemd.device-timeout=10s", "ext4"); got != "defaults,nofail,x-systemd.device-timeout=10s,usrquota" {
		t.Errorf("withQuotaOption: %s", got)
	}
}

func TestQuotaKiB(t *testing.T) {
	for in, want := range map[int64]string{0: "0", 1 << 30: "1048576", 1<<20 + 1: "1025"} {
		if got, err := quotaKiB(in); err != nil || got != want {
			t.Errorf("quotaKiB(%d) = %q, %v", in, got, err)
		}
	}
	if _, err := quotaKiB(1024); err == nil {
		t.Error("a quota under 1 MiB was accepted")
	}
}

func stubQuotaVolume(t *testing.T, opts string, busy []string) {
	stubConfigFiles(t, hsiMountMarker+"/srv/data\nUUID=1111-aaaa\t/srv/data\text4\t"+opts+"\t0\t2\n", "")
	prevB, prevT := hostBusy, hostLookPath
	hostBusy = func(string) []string { return busy }
	hostLookPath = func(string) bool { return true }
	t.Cleanup(func() { hostBusy, hostLookPath = prevB, prevT })
}

func TestPlanVolumeQuotaEnable(t *testing.T) {
	stubQuotaVolume(t, "defaults,nofail", nil)
	p, fe := planVolumeQuotaEnable([]byte(`{"mountpoint":"/srv/data"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	var cmds []string
	for _, s := range p.Steps {
		cmds = append(cmds, s.Kind+":"+strings.Join(s.Command, " "))
	}
	got := strings.Join(cmds, ";")
	for _, want := range []string{"run:umount /srv/data", "run:tune2fs -O quota -Q usrquota /dev/disk/by-uuid/1111-aaaa", "run:mount /srv/data", "run:quotaon -u /srv/data"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in %s", want, got)
		}
	}
	if strings.Index(got, "umount") > strings.Index(got, "tune2fs") || strings.Index(got, "update:") > strings.LastIndex(got, "run:mount") {
		t.Errorf("order: %s", got)
	}
}

func TestPlanVolumeQuotaEnableRefusals(t *testing.T) {
	stubQuotaVolume(t, "defaults,usrquota", nil)
	if _, fe := planVolumeQuotaEnable([]byte(`{"mountpoint":"/srv/data"}`)); fe == nil {
		t.Error("enabled twice")
	}
	stubQuotaVolume(t, "defaults", []string{"smbd"})
	if _, fe := planVolumeQuotaEnable([]byte(`{"mountpoint":"/srv/data"}`)); fe == nil || !strings.Contains(fe.Message, "smbd") {
		t.Errorf("a busy volume: %+v", fe)
	}
	if _, fe := planVolumeQuotaEnable([]byte(`{"mountpoint":"/srv/other"}`)); fe == nil {
		t.Error("a folder that is not an HSI volume")
	}
}

func TestPlanVolumeUserQuota(t *testing.T) {
	stubQuotaVolume(t, "defaults,usrquota", nil)
	prev := quotaUserExists
	quotaUserExists = func(string) bool { return true }
	t.Cleanup(func() { quotaUserExists = prev })
	p, fe := planVolumeUserQuota([]byte(`{"mountpoint":"/srv/data","user":"alice","bytes":1073741824}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if cmd := strings.Join(p.Steps[0].Command, " "); cmd != "setquota -u alice 0 1048576 0 0 /srv/data" {
		t.Errorf("command: %s", cmd)
	}
	stubQuotaVolume(t, "defaults", nil)
	if _, fe := planVolumeUserQuota([]byte(`{"mountpoint":"/srv/data","user":"alice","bytes":1073741824}`)); fe == nil {
		t.Error("a quota on a volume without quotas")
	}
}

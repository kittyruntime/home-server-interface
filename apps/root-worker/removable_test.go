package main

import (
	"path/filepath"
	"testing"
)

const usbLsblk = `{"blockdevices":[
 {"name":"vda","size":21474836480,"type":"disk","fstype":null,"mountpoint":null,"model":null,"serial":null,"label":null,"uuid":null,"rm":false,"tran":null,
  "children":[{"name":"vda1","size":21474836480,"type":"part","fstype":"ext4","mountpoint":"/","model":null,"serial":null,"label":null,"uuid":"r","rm":false,"tran":null}]},
 {"name":"sdb","size":16008609792,"type":"disk","fstype":null,"mountpoint":null,"model":"DataTraveler 3.0","serial":"ABC","label":null,"uuid":null,"rm":true,"tran":"usb",
  "children":[{"name":"sdb1","size":16007561216,"type":"part","fstype":"vfat","mountpoint":null,"model":null,"serial":null,"label":"KINGSTON","uuid":"1234-ABCD","rm":true,"tran":null}]},
 {"name":"sdc","size":500107862016,"type":"disk","fstype":"exfat","mountpoint":"/media/hsi/sdc","model":"Portable","serial":"X1","label":null,"uuid":"AA-BB","rm":"0","tran":"usb"},
 {"name":"sdd","size":64023257088,"type":"disk","fstype":null,"mountpoint":null,"model":"Boot","serial":"B","label":null,"uuid":null,"rm":"1","tran":"usb",
  "children":[{"name":"sdd1","size":64022208512,"type":"part","fstype":"ext4","mountpoint":"/","model":null,"serial":null,"label":null,"uuid":"s","rm":"1","tran":null}]},
 {"name":"sde","size":4000787030016,"type":"disk","fstype":null,"mountpoint":null,"model":"WD","serial":"W","label":null,"uuid":null,"rm":false,"tran":"sata"}
]}`

func TestParseUsbDrivesKeepsUsbAndSkipsSystem(t *testing.T) {
	drives := parseUsbDrives([]byte(usbLsblk), map[string]bool{"sdd": true, "sdd1": true})
	if len(drives) != 2 {
		t.Fatalf("want sdb and sdc, got %+v", drives)
	}
	b := drives[0]
	if b.Name != "sdb" || b.Model != "DataTraveler 3.0" || len(b.Parts) != 1 {
		t.Fatalf("sdb: %+v", b)
	}
	if p := b.Parts[0]; p.Name != "sdb1" || p.FsType != "vfat" || p.Label != "KINGSTON" || p.Path != "/dev/sdb1" || p.MountPoint != "" {
		t.Fatalf("sdb1: %+v", p)
	}
	c := drives[1]
	// A filesystem directly on the disk is its own single part.
	if c.Name != "sdc" || len(c.Parts) != 1 || c.Parts[0].Name != "sdc" || c.Parts[0].MountPoint != "/media/hsi/sdc" {
		t.Fatalf("sdc: %+v", c)
	}
}

func TestParseUsbDrivesBadJSON(t *testing.T) {
	if d := parseUsbDrives([]byte("nope"), nil); len(d) != 0 {
		t.Fatalf("got %+v", d)
	}
}

func TestUsbMountNameSanitizesAndSuffixes(t *testing.T) {
	none := func(string) bool { return false }
	cases := []struct{ label, dev, want string }{
		{"KINGSTON", "sdb1", "KINGSTON"},
		{"My Photos/2024", "sdb1", "My_Photos_2024"},
		{"Clé", "sdb1", "Cl_"},
		{"", "sdb1", "sdb1"},
		{"..", "sdb1", "sdb1"},
		{"___", "sdb1", "sdb1"},
	}
	for _, c := range cases {
		if got := usbMountName(c.label, c.dev, none); got != c.want {
			t.Errorf("usbMountName(%q) = %q, want %q", c.label, got, c.want)
		}
	}
	taken := map[string]bool{"KINGSTON": true, "KINGSTON-2": true}
	if got := usbMountName("KINGSTON", "sdc1", func(n string) bool { return taken[n] }); got != "KINGSTON-3" {
		t.Fatalf("got %q", got)
	}
}

func TestUsbMountOptionsPerFs(t *testing.T) {
	cases := []struct {
		fs       string
		ntfs3    bool
		wantType string
		wantOpts string
	}{
		{"vfat", false, "vfat", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"exfat", false, "exfat", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ntfs", true, "ntfs3", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ntfs", false, "ntfs-3g", "nosuid,nodev,uid=0,gid=1500,dmask=0002,fmask=0113"},
		{"ext4", false, "ext4", "nosuid,nodev"},
		{"xfs", false, "xfs", "nosuid,nodev"},
	}
	for _, c := range cases {
		typ, opts := usbMountOptions(c.fs, 1500, c.ntfs3)
		if typ != c.wantType || opts != c.wantOpts {
			t.Errorf("%s: got %s %q", c.fs, typ, opts)
		}
	}
}

func TestRemovableSettingsRoundTripAndDefault(t *testing.T) {
	old := removableSettingsPath
	defer func() { removableSettingsPath = old }()
	removableSettingsPath = filepath.Join(t.TempDir(), "hsi", "removable.json")
	if s := loadRemovableSettings(); s.Automount {
		t.Fatal("automount must default to off")
	}
	if err := saveRemovableSettings(removableSettings{Automount: true}); err != nil {
		t.Fatal(err)
	}
	if s := loadRemovableSettings(); !s.Automount {
		t.Fatal("automount not kept")
	}
}

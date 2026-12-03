package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// USB drives: detected when plugged in, mounted in one click (or on their own
// when the admin turned automount on) under /media/hsi, and ejected. Nothing
// goes to fstab: a drive that is not there at boot is simply not mounted.

const usbMountRoot = "/media/hsi"

type usbPart struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	FsType     string `json:"fstype"`
	Label      string `json:"label"`
	UUID       string `json:"uuid"`
	Size       int64  `json:"size"`
	MountPoint string `json:"mountpoint"`
}

type usbDrive struct {
	Name   string    `json:"name"`
	Path   string    `json:"path"`
	Model  string    `json:"model"`
	Serial string    `json:"serial"`
	Size   int64     `json:"size"`
	Parts  []usbPart `json:"parts"`
}

type usbLsblkNode struct {
	Name       string         `json:"name"`
	Size       interface{}    `json:"size"`
	Type       string         `json:"type"`
	FsType     interface{}    `json:"fstype"`
	MountPoint interface{}    `json:"mountpoint"`
	Model      interface{}    `json:"model"`
	Serial     interface{}    `json:"serial"`
	Label      interface{}    `json:"label"`
	UUID       interface{}    `json:"uuid"`
	RM         interface{}    `json:"rm"`
	Tran       interface{}    `json:"tran"`
	Children   []usbLsblkNode `json:"children"`
}

// usbLsblkColumns is what parseUsbDrives reads.
var usbLsblkColumns = "NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,MODEL,SERIAL,LABEL,UUID,RM,TRAN"

func usbPartOf(n usbLsblkNode) usbPart {
	return usbPart{Name: n.Name, Path: "/dev/" + n.Name, FsType: ifaceStr(n.FsType), Label: ifaceStr(n.Label),
		UUID: ifaceStr(n.UUID), Size: ifaceInt64(n.Size), MountPoint: ifaceStr(n.MountPoint)}
}

// parseUsbDrives keeps the disks on the USB bus (or flagged removable) and
// their partitions that hold a filesystem. A disk holding the system is never
// a USB drive here, even when the server boots from one.
func parseUsbDrives(lsblkJSON []byte, systemDisks map[string]bool) []usbDrive {
	var raw struct {
		BlockDevices []usbLsblkNode `json:"blockdevices"`
	}
	out := []usbDrive{}
	if json.Unmarshal(lsblkJSON, &raw) != nil {
		return out
	}
	for _, d := range raw.BlockDevices {
		if d.Type != "disk" || systemDisks[d.Name] {
			continue
		}
		if !strings.EqualFold(ifaceStr(d.Tran), "usb") && !ifaceBool(d.RM) {
			continue
		}
		drive := usbDrive{Name: d.Name, Path: "/dev/" + d.Name, Model: strings.TrimSpace(ifaceStr(d.Model)),
			Serial: ifaceStr(d.Serial), Size: ifaceInt64(d.Size), Parts: []usbPart{}}
		if ifaceStr(d.FsType) != "" {
			drive.Parts = append(drive.Parts, usbPartOf(d))
		}
		system := false
		for _, c := range d.Children {
			if systemDisks[c.Name] {
				system = true
			}
			if c.Type == "part" && ifaceStr(c.FsType) != "" {
				drive.Parts = append(drive.Parts, usbPartOf(c))
			}
		}
		if !system {
			out = append(out, drive)
		}
	}
	return out
}

// usbMountName turns a filesystem label into a folder name under /media/hsi:
// letters, digits, dot, dash and underscore only, the device name when
// nothing is left, and a numbered suffix when the name is taken.
func usbMountName(label, dev string, taken func(string) bool) string {
	var b strings.Builder
	for _, r := range label {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	name := b.String()
	if strings.Trim(name, "._") == "" {
		name = dev
	}
	if !taken(name) {
		return name
	}
	for i := 2; ; i++ {
		if n := fmt.Sprintf("%s-%d", name, i); !taken(n) {
			return n
		}
	}
}

// usbMountOptions: filesystems without Unix owners (FAT, exFAT, NTFS) are
// given to the hsi-share group so HSI users can write; the others keep the
// owners stored on the drive. NTFS uses the kernel driver when it exists.
func usbMountOptions(fstype string, shareGID int, haveNtfs3 bool) (string, string) {
	opts := "nosuid,nodev"
	owned := fmt.Sprintf("%s,uid=0,gid=%d,dmask=0002,fmask=0113", opts, shareGID)
	switch fstype {
	case "vfat", "exfat":
		return fstype, owned
	case "ntfs":
		if haveNtfs3 {
			return "ntfs3", owned
		}
		return "ntfs-3g", owned
	}
	return fstype, opts
}

// ── Settings ─────────────────────────────────────────────────────────────────

type removableSettings struct {
	Automount bool `json:"automount"`
}

// A file of HSI's own, which older releases ignore.
var removableSettingsPath = "/etc/hsi/removable.json"

func loadRemovableSettings() removableSettings {
	var s removableSettings
	if b, err := os.ReadFile(removableSettingsPath); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	return s
}

func saveRemovableSettings(s removableSettings) error {
	if err := os.MkdirAll(filepath.Dir(removableSettingsPath), 0755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	tmp := removableSettingsPath + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0644); err != nil {
		return err
	}
	return os.Rename(tmp, removableSettingsPath)
}

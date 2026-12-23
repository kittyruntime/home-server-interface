package main

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"strings"
)

// The drivers ISO a recent desktop OS needs for VirtIO disks and network,
// where the distribution packages put it.
const vmVirtioISO = "/usr/share/virtio-win/virtio-win.iso"

// vmSpec is what the create form asks.
type vmSpec struct {
	Name       string `json:"name"`
	ISO        string `json:"iso"`
	DiskPath   string `json:"diskPath"`
	DiskFormat string `json:"diskFormat"` // qcow2 (a file) or raw (a zvol)
	CPUs       int    `json:"cpus"`
	MemoryMiB  int    `json:"memoryMiB"`
	// A recent desktop OS: Secure Boot, a TPM, the VirtIO drivers ISO.
	Desktop  bool   `json:"desktop"`
	Network  string `json:"network"` // local or nat
	Internal bool   `json:"internal"`
	// BIOS: no UEFI firmware on the server (the ovmf package), so the VM
	// boots the classic way.
	BIOS bool `json:"bios"`
}

// hostNet is where the host's default route goes.
type hostNet struct {
	Bridge string `json:"bridge"` // a Linux bridge holding it, "" when none
	Iface  string `json:"iface"`
}

func xmlAttr(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return strings.ReplaceAll(b.String(), "'", "&#39;")
}

// vmMainNIC: the local network goes through the host's bridge when it has
// one, else macvtap on the default-route interface (the host itself then
// cannot reach the VM); the private network is libvirt's NAT network.
func vmMainNIC(s vmSpec, h hostNet) vmNIC {
	switch {
	case s.Network == "nat":
		return vmNIC{Kind: "network", Source: "default", Model: "virtio"}
	case h.Bridge != "":
		return vmNIC{Kind: "bridge", Source: h.Bridge, Model: "virtio"}
	default:
		return vmNIC{Kind: "direct", Source: h.Iface, Model: "virtio"}
	}
}

func nicXML(n vmNIC) string {
	var src string
	switch n.Kind {
	case "bridge":
		src = fmt.Sprintf("<source bridge='%s'/>", xmlAttr(n.Source))
	case "direct":
		src = fmt.Sprintf("<source dev='%s' mode='bridge'/>", xmlAttr(n.Source))
	default:
		src = fmt.Sprintf("<source network='%s'/>", xmlAttr(n.Source))
	}
	return fmt.Sprintf("    <interface type='%s'>\n      %s\n      <model type='virtio'/>\n    </interface>\n", xmlAttr(n.Kind), src)
}

func cdromXML(path, target string) string {
	return fmt.Sprintf("    <disk type='file' device='cdrom'>\n      <driver name='qemu' type='raw'/>\n      <source file='%s'/>\n      <target dev='%s' bus='sata'/>\n      <readonly/>\n    </disk>\n", xmlAttr(path), target)
}

// vmDomainXML is the domain HSI defines for a new VM: q35, UEFI, VirtIO,
// a VNC screen on 127.0.0.1 only, the guest agent channel, the ISO first
// in the boot order.
func vmDomainXML(s vmSpec, h hostNet, virtioISO string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "<domain type='kvm'>\n  <name>%s</name>\n", xmlAttr(s.Name))
	fmt.Fprintf(&b, "  <memory unit='MiB'>%d</memory>\n  <vcpu>%d</vcpu>\n", s.MemoryMiB, s.CPUs)
	if s.BIOS {
		b.WriteString("  <os>\n    <type arch='x86_64' machine='q35'>hvm</type>\n")
	} else {
		b.WriteString("  <os firmware='efi'>\n    <type arch='x86_64' machine='q35'>hvm</type>\n")
	}
	if s.Desktop {
		b.WriteString("    <firmware>\n      <feature enabled='yes' name='secure-boot'/>\n      <feature enabled='yes' name='enrolled-keys'/>\n    </firmware>\n")
	}
	b.WriteString("    <boot dev='cdrom'/>\n    <boot dev='hd'/>\n  </os>\n")
	if s.BIOS {
		b.WriteString("  <features>\n    <acpi/>\n    <apic/>\n  </features>\n")
	} else {
		b.WriteString("  <features>\n    <acpi/>\n    <apic/>\n    <smm state='on'/>\n  </features>\n")
	}
	b.WriteString("  <cpu mode='host-passthrough'/>\n  <clock offset='utc'/>\n")
	b.WriteString("  <on_poweroff>destroy</on_poweroff>\n  <on_reboot>restart</on_reboot>\n  <on_crash>destroy</on_crash>\n")
	b.WriteString("  <devices>\n")
	if s.DiskFormat == "raw" {
		fmt.Fprintf(&b, "    <disk type='block' device='disk'>\n      <driver name='qemu' type='raw' cache='none' io='native' discard='unmap'/>\n      <source dev='%s'/>\n      <target dev='vda' bus='virtio'/>\n    </disk>\n", xmlAttr(s.DiskPath))
	} else {
		fmt.Fprintf(&b, "    <disk type='file' device='disk'>\n      <driver name='qemu' type='qcow2' discard='unmap'/>\n      <source file='%s'/>\n      <target dev='vda' bus='virtio'/>\n    </disk>\n", xmlAttr(s.DiskPath))
	}
	b.WriteString(cdromXML(s.ISO, "sda"))
	if s.Desktop && virtioISO != "" {
		b.WriteString(cdromXML(virtioISO, "sdb"))
	}
	b.WriteString(nicXML(vmMainNIC(s, h)))
	if s.Internal {
		b.WriteString(nicXML(vmNIC{Kind: "network", Source: vmInternalNetwork}))
	}
	if s.Desktop {
		b.WriteString("    <tpm model='tpm-crb'>\n      <backend type='emulator' version='2.0'/>\n    </tpm>\n")
	}
	b.WriteString("    <channel type='unix'>\n      <target type='virtio' name='org.qemu.guest_agent.0'/>\n    </channel>\n")
	b.WriteString("    <input type='tablet' bus='usb'/>\n")
	b.WriteString("    <graphics type='vnc' port='-1' autoport='yes' listen='127.0.0.1'>\n      <listen type='address' address='127.0.0.1'/>\n    </graphics>\n")
	b.WriteString("    <video>\n      <model type='virtio'/>\n    </video>\n")
	// The guest says how much memory it really uses.
	b.WriteString("    <memballoon model='virtio'>\n      <stats period='10'/>\n    </memballoon>\n")
	b.WriteString("    <rng model='virtio'>\n      <backend model='random'>/dev/urandom</backend>\n    </rng>\n")
	b.WriteString("  </devices>\n</domain>\n")
	return b.String()
}

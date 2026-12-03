package main

import (
	"strings"
	"testing"
)

func linuxSpec() vmSpec {
	return vmSpec{Name: "apps", ISO: "/srv/iso/debian.iso", DiskPath: "/srv/data/vms/apps.qcow2", DiskFormat: "qcow2", CPUs: 2, MemoryMiB: 4096, Network: "local"}
}

func mustContain(t *testing.T, x string, parts ...string) {
	t.Helper()
	for _, p := range parts {
		if !strings.Contains(x, p) {
			t.Errorf("missing %q in\n%s", p, x)
		}
	}
}

func TestVMDomainXMLLinux(t *testing.T) {
	x := vmDomainXML(linuxSpec(), hostNet{Bridge: "br0"}, vmVirtioISO)
	mustContain(t, x, "machine='q35'", "mode='host-passthrough'",
		"<graphics type='vnc' port='-1' autoport='yes' listen='127.0.0.1'", "org.qemu.guest_agent.0",
		"bus='virtio'", "<boot dev='cdrom'/>", "<boot dev='hd'/>", "firmware='efi'", "<memory unit='MiB'>4096</memory>", "<vcpu>2</vcpu>")
	if strings.Contains(x, "secure-boot") || strings.Contains(x, "<tpm") || strings.Contains(x, "virtio-win") {
		t.Errorf("a plain VM has no secure boot, TPM or drivers ISO:\n%s", x)
	}
	if strings.Index(x, "<boot dev='cdrom'/>") > strings.Index(x, "<boot dev='hd'/>") {
		t.Errorf("boots from the CD first")
	}
}

func TestVMDomainXMLDesktop(t *testing.T) {
	s := linuxSpec()
	s.Desktop = true
	x := vmDomainXML(s, hostNet{Bridge: "br0"}, vmVirtioISO)
	mustContain(t, x, "<feature enabled='yes' name='secure-boot'/>", "<tpm model='tpm-crb'>", "<backend type='emulator' version='2.0'/>", vmVirtioISO)
	if strings.Contains(vmDomainXML(s, hostNet{Bridge: "br0"}, ""), "virtio-win") {
		t.Errorf("no drivers ISO when absent")
	}
}

func TestVMMainNIC(t *testing.T) {
	s := linuxSpec()
	if n := vmMainNIC(s, hostNet{Bridge: "br0", Iface: "br0"}); n.Kind != "bridge" || n.Source != "br0" {
		t.Errorf("bridge = %+v", n)
	}
	if n := vmMainNIC(s, hostNet{Iface: "enp3s0"}); n.Kind != "direct" || n.Source != "enp3s0" {
		t.Errorf("macvtap = %+v", n)
	}
	s.Network = "nat"
	if n := vmMainNIC(s, hostNet{Bridge: "br0"}); n.Kind != "network" || n.Source != "default" {
		t.Errorf("nat = %+v", n)
	}
}

func TestVMDomainXMLInternal(t *testing.T) {
	s := linuxSpec()
	s.Internal = true
	x := vmDomainXML(s, hostNet{Iface: "enp3s0"}, "")
	mustContain(t, x, "<interface type='network'>", "<source network='hsi-internal'/>", "<source dev='enp3s0' mode='bridge'/>")
}

func TestVMDomainXMLEscapes(t *testing.T) {
	s := linuxSpec()
	s.ISO = "/srv/iso/a&b <x>.iso"
	x := vmDomainXML(s, hostNet{Bridge: "br0"}, "")
	v := parseDomainXML([]byte(x))
	if len(v.Disks) != 2 || v.Disks[1].Path != s.ISO || v.Disks[0].Path != s.DiskPath || len(v.NICs) != 1 || v.NICs[0].Source != "br0" {
		t.Errorf("round trip = %+v", v)
	}
}

func TestVMDomainXMLBIOS(t *testing.T) {
	s := linuxSpec()
	s.BIOS = true
	x := vmDomainXML(s, hostNet{Bridge: "br0"}, "")
	if strings.Contains(x, "firmware='efi'") || strings.Contains(x, "<smm") {
		t.Errorf("a BIOS VM asks for UEFI:\n%s", x)
	}
	mustContain(t, x, "machine='q35'", "<boot dev='cdrom'/>")
}

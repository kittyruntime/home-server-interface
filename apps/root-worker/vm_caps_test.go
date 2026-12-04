package main

import (
	"strings"
	"testing"
)

func TestParseDomcapsFull(t *testing.T) {
	c := parseDomcaps([]byte(vmFixture(t, "domcaps-full.xml")))
	if !c.KVM || !c.UEFI || !c.SecureBoot || !c.TPM || strings.Join(c.Buses, ",") != "fdc,scsi,virtio,usb,sata" {
		t.Errorf("full = %+v", c)
	}
}

func TestParseDomcapsBare(t *testing.T) {
	c := parseDomcaps([]byte(vmFixture(t, "domcaps-bare.xml")))
	if !c.KVM || c.UEFI || c.SecureBoot || c.TPM {
		t.Errorf("bare = %+v", c)
	}
	if c := parseDomcaps([]byte("<broken")); c.KVM || c.UEFI {
		t.Errorf("broken = %+v", c)
	}
}

func TestVMCapsProblem(t *testing.T) {
	full := parseDomcaps([]byte(vmFixture(t, "domcaps-full.xml")))
	bare := parseDomcaps([]byte(vmFixture(t, "domcaps-bare.xml")))
	noTPM := full
	noTPM.TPM = false
	for _, c := range []struct {
		spec vmSpec
		caps vmCaps
		want string
	}{
		{vmSpec{}, full, ""},
		{vmSpec{}, bare, "ovmf"},
		{vmSpec{BIOS: true}, bare, ""},
		{vmSpec{Desktop: true}, full, ""},
		{vmSpec{Desktop: true}, noTPM, "swtpm"},
		{vmSpec{Desktop: true}, bare, "ovmf"},
		{vmSpec{BIOS: true}, vmCaps{}, "KVM"},
	} {
		got := vmCapsProblem(c.spec, c.caps)
		if (c.want == "") != (got == "") || !strings.Contains(got, c.want) {
			t.Errorf("%+v on %+v: %q, want %q", c.spec, c.caps, got, c.want)
		}
	}
}

func TestPlanVMCreateRefusedAtPreview(t *testing.T) {
	withVMHost(t, &vmHost{exists: map[string]bool{"/srv/iso/debian.iso": true}, mounts: vmMounts})
	hostVMCaps = func() vmCaps { return parseDomcaps([]byte(vmFixture(t, "domcaps-bare.xml"))) }
	if _, fe := planVMCreate(createInput(map[string]any{"desktop": true})); fe == nil || !strings.Contains(fe.Message, "ovmf") {
		t.Errorf("a recent desktop OS on a host without ovmf: %+v", fe)
	}
	p, fe := planVMCreate(createInput(nil))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if strings.Contains(p.Steps[defineStep(p)].Diff, "firmware='efi'") {
		t.Errorf("no UEFI on the host: the VM must be planned with BIOS")
	}
}

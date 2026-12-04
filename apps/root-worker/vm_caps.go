package main

import (
	"encoding/xml"
	"strings"

	nats "github.com/nats-io/nats.go"
)

// ── What the server can run ──────────────────────────────────────────────────
//
// Every VM is built only from what libvirt says it supports here, for the
// machine HSI defines (KVM, x86_64, q35): a choice it does not list is
// refused at preview with its reason, never discovered when defining.

type vmCaps struct {
	KVM        bool     `json:"kvm"`
	UEFI       bool     `json:"uefi"`
	SecureBoot bool     `json:"secureBoot"`
	TPM        bool     `json:"tpm"`
	Buses      []string `json:"buses"`
}

func parseDomcaps(b []byte) vmCaps {
	type enum struct {
		Name   string   `xml:"name,attr"`
		Values []string `xml:"value"`
	}
	var d struct {
		Domain string `xml:"domain"`
		OS     struct {
			Enums  []enum `xml:"enum"`
			Loader struct {
				Enums []enum `xml:"enum"`
			} `xml:"loader"`
		} `xml:"os"`
		Devices struct {
			Disk struct {
				Enums []enum `xml:"enum"`
			} `xml:"disk"`
			TPM struct {
				Supported string `xml:"supported,attr"`
				Enums     []enum `xml:"enum"`
			} `xml:"tpm"`
		} `xml:"devices"`
	}
	c := vmCaps{Buses: []string{}}
	if xml.Unmarshal(b, &d) != nil {
		return c
	}
	has := func(es []enum, name, value string) bool {
		for _, e := range es {
			for _, v := range e.Values {
				if e.Name == name && strings.TrimSpace(v) == value {
					return true
				}
			}
		}
		return false
	}
	c.KVM = strings.TrimSpace(d.Domain) == "kvm"
	c.UEFI = has(d.OS.Enums, "firmware", "efi")
	c.SecureBoot = c.UEFI && has(d.OS.Loader.Enums, "secure", "yes")
	c.TPM = d.Devices.TPM.Supported == "yes" && has(d.Devices.TPM.Enums, "backendModel", "emulator")
	for _, e := range d.Devices.Disk.Enums {
		if e.Name == "bus" {
			for _, v := range e.Values {
				c.Buses = append(c.Buses, strings.TrimSpace(v))
			}
		}
	}
	return c
}

// hostVMCaps asks libvirt; the TPM also needs swtpm, which libvirt runs.
var hostVMCaps = func() vmCaps {
	out, err := hostVirsh("domcapabilities", "--virttype", "kvm", "--arch", "x86_64", "--machine", "q35")
	if err != nil {
		return vmCaps{Buses: []string{}}
	}
	c := parseDomcaps(out)
	c.TPM = c.TPM && hostLookPath("swtpm")
	return c
}

// vmCapsProblem names the first choice of a VM the server cannot run, in
// plain words with what to install; "" when it can run all of them.
func vmCapsProblem(s vmSpec, c vmCaps) string {
	switch {
	case !c.KVM:
		return "libvirt cannot run KVM machines here (KVM, x86_64, q35)"
	case !s.BIOS && !c.UEFI:
		return "UEFI firmware is not installed: install the ovmf package"
	case s.Desktop && !c.SecureBoot:
		return "No Secure Boot firmware: install the ovmf package"
	case s.Desktop && !c.TPM:
		return "No TPM emulator: install the swtpm package"
	}
	return ""
}

// handleVMCaps: what the VMs page shows about the server, each missing piece
// with what to install.
func handleVMCaps(nc *nats.Conn, msg *nats.Msg) {
	avail := vmAvailable()
	caps := vmCaps{Buses: []string{}}
	net := vmNetwork{}
	if avail.Available {
		caps = hostVMCaps()
		net = vmHostNetwork()
	}
	replyOk(nc, msg.Reply, map[string]any{
		"availability": avail, "caps": caps, "network": net,
		"container": hostContainer(), "virtio": hostExists(vmVirtioISO),
	})
}

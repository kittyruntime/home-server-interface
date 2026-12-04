package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
)

// ── VM networks ──────────────────────────────────────────────────────────────
//
// The private network is libvirt's NAT network "default"; the internal
// network between VMs is "hsi-internal", isolated (no forward). HSI defines,
// autostarts and starts them on first use.

var (
	hostIPRoute = func() ([]byte, error) { return probe("ip", "-j", "route", "show", "default").Output() }
	hostIPAddr  = func() ([]byte, error) { return probe("ip", "-j", "-4", "addr", "show").Output() }
)

func virshArgv(args ...string) []string {
	return append([]string{"virsh", "-c", "qemu:///system"}, args...)
}

// hostDefaultRoute: the interface holding the default route, and whether it
// is a Linux bridge (VMs on the local network then use it).
func hostDefaultRoute() hostNet {
	out, err := hostIPRoute()
	if err != nil {
		return hostNet{}
	}
	var routes []struct {
		Dev string `json:"dev"`
	}
	if json.Unmarshal(out, &routes) != nil || len(routes) == 0 {
		return hostNet{}
	}
	h := hostNet{Iface: routes[0].Dev}
	if h.Iface != "" && hostExists("/sys/class/net/"+h.Iface+"/bridge") {
		h.Bridge = h.Iface
	}
	return h
}

// hostUsedCIDRs: the IPv4 networks the host has addresses on.
func hostUsedCIDRs() []string {
	out, err := hostIPAddr()
	if err != nil {
		return nil
	}
	var links []struct {
		Addrs []struct {
			Local  string `json:"local"`
			Prefix int    `json:"prefixlen"`
		} `json:"addr_info"`
	}
	if json.Unmarshal(out, &links) != nil {
		return nil
	}
	var cidrs []string
	for _, l := range links {
		for _, a := range l.Addrs {
			cidrs = append(cidrs, fmt.Sprintf("%s/%d", a.Local, a.Prefix))
		}
	}
	return cidrs
}

// pickInternalSubnet: the first 10.77.x.0/24 (then 10.78.x.0/24) no host
// network overlaps.
func pickInternalSubnet(used []string) string {
	var nets []*net.IPNet
	for _, c := range used {
		if _, n, err := net.ParseCIDR(c); err == nil {
			nets = append(nets, n)
		}
	}
	for _, second := range []int{77, 78} {
		for third := 0; third < 256; third++ {
			cand := &net.IPNet{IP: net.IPv4(10, byte(second), byte(third), 0).To4(), Mask: net.CIDRMask(24, 32)}
			free := true
			for _, n := range nets {
				if n.Contains(cand.IP) || cand.Contains(n.IP) {
					free = false
					break
				}
			}
			if free {
				return cand.String()
			}
		}
	}
	return "10.79.0.0/24"
}

func internalNetworkXML(cidr string) string {
	_, n, err := net.ParseCIDR(cidr)
	if err != nil {
		n = &net.IPNet{IP: net.IPv4(10, 77, 0, 0).To4(), Mask: net.CIDRMask(24, 32)}
	}
	ip := n.IP.To4()
	at := func(last byte) string { return net.IPv4(ip[0], ip[1], ip[2], last).String() }
	return fmt.Sprintf("<network>\n  <name>%s</name>\n  <bridge name='virbr-hsi'/>\n  <ip address='%s' netmask='%s'>\n    <dhcp>\n      <range start='%s' end='%s'/>\n    </dhcp>\n  </ip>\n</network>\n",
		vmInternalNetwork, at(1), net.IP(n.Mask).String(), at(10), at(250))
}

// natNetworkXML is libvirt's usual default network, for a host that lost it.
const natNetworkXML = `<network>
  <name>default</name>
  <forward mode='nat'/>
  <bridge name='virbr0'/>
  <ip address='192.168.122.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='192.168.122.2' end='192.168.122.254'/>
    </dhcp>
  </ip>
</network>
`

// virshDefineStep writes an XML to a temporary file and hands it to virsh
// (define or net-define); the preview shows the XML.
func virshDefineStep(verb, target, summary, content string) planStep {
	argv := virshArgv(verb, "<file>")
	return planStep{Kind: "create", Target: target, Summary: summary, Command: argv, Diff: content, run: func() (string, error) {
		return "", virshDefine(verb, content)
	}}
}

// virshDefine hands an XML to virsh through a temporary file.
func virshDefine(verb, content string) error {
	f, err := os.CreateTemp("", "hsi-vm-*.xml")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.WriteString(content); err != nil {
		f.Close()
		return err
	}
	f.Close()
	if out, err := runArgv(virshArgv(verb, f.Name())); err != nil {
		return cmdError{cmdErrMessage(out, err)}
	}
	return nil
}

// ensureNetworkSteps defines, autostarts and starts a libvirt network that
// is missing, starts one that is down, and does nothing for one that runs.
func ensureNetworkSteps(name string) []planStep {
	out, err := hostVirsh("net-info", name)
	if err != nil {
		content := natNetworkXML
		summary := "Create the private network (NAT) for VMs"
		if name == vmInternalNetwork {
			content = internalNetworkXML(pickInternalSubnet(hostUsedCIDRs()))
			summary = "Create the internal network between VMs"
		}
		return []planStep{
			virshDefineStep("net-define", name, summary, content),
			cmdStep(name, "Start "+name+" at boot", virshArgv("net-autostart", name)),
			cmdStep(name, "Start "+name, virshArgv("net-start", name)),
		}
	}
	for _, l := range strings.Split(string(out), "\n") {
		if k, v, ok := strings.Cut(l, ":"); ok && strings.TrimSpace(k) == "Active" && strings.TrimSpace(v) == "no" {
			return []planStep{cmdStep(name, "Start "+name, virshArgv("net-start", name))}
		}
	}
	return nil
}

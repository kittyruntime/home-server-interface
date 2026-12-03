package main

import (
	"errors"
	"strings"
	"testing"
)

func TestPickInternalSubnet(t *testing.T) {
	if got := pickInternalSubnet(nil); got != "10.77.0.0/24" {
		t.Errorf("empty host = %s", got)
	}
	if got := pickInternalSubnet([]string{"192.168.1.10/24", "10.77.0.1/24"}); got != "10.77.1.0/24" {
		t.Errorf("first used = %s", got)
	}
	if got := pickInternalSubnet([]string{"10.77.0.5/16"}); got != "10.78.0.0/24" {
		t.Errorf("a /16 covering 10.77 = %s", got)
	}
}

func TestInternalNetworkXML(t *testing.T) {
	x := internalNetworkXML("10.77.1.0/24")
	mustContain(t, x, "<name>hsi-internal</name>", "<bridge name='virbr-hsi'/>", "<ip address='10.77.1.1' netmask='255.255.255.0'>",
		"<range start='10.77.1.10' end='10.77.1.250'/>")
	if strings.Contains(x, "<forward") {
		t.Errorf("the internal network has no way out:\n%s", x)
	}
}

func TestEnsureNetworkSteps(t *testing.T) {
	old := hostVirsh
	t.Cleanup(func() { hostVirsh = old })
	cases := map[string]struct {
		out  string
		err  error
		want []string
	}{
		"missing":  {"", errors.New("network not found"), []string{"net-define", "net-autostart", "net-start"}},
		"inactive": {"Name: default\nActive:         no\nAutostart:      yes\n", nil, []string{"net-start"}},
		"active":   {"Name: default\nActive:         yes\nAutostart:      yes\n", nil, nil},
	}
	for name, c := range cases {
		hostVirsh = func(args ...string) ([]byte, error) { return []byte(c.out), c.err }
		var got []string
		for _, s := range ensureNetworkSteps("default") {
			for _, w := range []string{"net-define", "net-autostart", "net-start"} {
				if strings.Contains(strings.Join(s.Command, " "), w) {
					got = append(got, w)
				}
			}
		}
		if strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("%s: steps %q, want %q", name, got, c.want)
		}
	}
}

func TestHostDefaultRoute(t *testing.T) {
	oldR, oldE := hostIPRoute, hostExists
	t.Cleanup(func() { hostIPRoute, hostExists = oldR, oldE })
	hostIPRoute = func() ([]byte, error) {
		return []byte(`[{"dst":"default","gateway":"192.168.1.1","dev":"br0","protocol":"dhcp"}]`), nil
	}
	hostExists = func(p string) bool { return p == "/sys/class/net/br0/bridge" }
	if h := hostDefaultRoute(); h.Bridge != "br0" || h.Iface != "br0" {
		t.Errorf("bridge = %+v", h)
	}
	hostIPRoute = func() ([]byte, error) {
		return []byte(`[{"dst":"default","gateway":"192.168.1.1","dev":"enp3s0"}]`), nil
	}
	if h := hostDefaultRoute(); h.Bridge != "" || h.Iface != "enp3s0" {
		t.Errorf("plain = %+v", h)
	}
}

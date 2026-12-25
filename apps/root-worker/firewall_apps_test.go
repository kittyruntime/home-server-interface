package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestParseDockerBridges(t *testing.T) {
	got, err := parseDockerBridges([]byte(`[
		{"Id":"fedcba9876543210ffff","Options":{"com.docker.network.bridge.name":"docker0"}},
		{"Id":"0123456789abcdef0123","Options":{}},
		{"Id":"0123456789abcdef0123","Options":null},
		{"Id":"aaaaaaaaaaaaaaaa","Options":{"com.docker.network.bridge.name":"a\", \"eth0"}},
		{"Id":"bbbbbbbbbbbbbbbb","Options":{"com.docker.network.bridge.name":"br*"}},
		{"Id":"short"}]`))
	if err != nil || !slices.Equal(got, []string{"br-0123456789ab", "docker0"}) {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := parseDockerBridges([]byte("oops")); err == nil {
		t.Error("an unreadable answer passed for no network")
	}
}

func fakeNet(t *testing.T) {
	prev := sysClassNet
	sysClassNet = t.TempDir()
	t.Cleanup(func() { sysClassNet = prev })
	for _, d := range []string{"docker0/brif/veth1", "veth1", "br0/brif/enp3s0", "enp3s0/device", "br1/brif/enp3s0.10", "enp3s0.10/lower_enp3s0"} {
		if err := os.MkdirAll(filepath.Join(sysClassNet, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFirewallAppIfacesLeavesTheLocalNetworkOut(t *testing.T) {
	fakeNet(t)
	prevOut, prevLook := hostOutput, hostLookPath
	t.Cleanup(func() { hostOutput, hostLookPath = prevOut, prevLook })
	hostLookPath = func(string) bool { return true }
	hostOutput = func(_ string, args ...string) ([]byte, error) {
		if args[1] == "ls" {
			return []byte("a\nb\nc\n"), nil
		}
		return []byte(`[{"Id":"a","Options":{"com.docker.network.bridge.name":"docker0"}},
			{"Id":"b","Options":{"com.docker.network.bridge.name":"br0"}},{"Id":"c","Options":{"com.docker.network.bridge.name":"br1"}}]`), nil
	}
	got, err := firewallAppIfaces()
	if err != nil || !slices.Equal(got, []string{"docker0"}) {
		t.Fatalf("got %q, %v: a bridge with a network card or a VLAN must stay filtered", got, err)
	}
}

// firewallOn: a kept firewall, and what is asked of nft.
func firewallOn(t *testing.T, rules string) *[]string {
	stubFirewallHost(t, "")
	if err := saveJSON(firewallConfigPath, fwConfig{Enabled: true, HsiFrom: "any", SshFrom: "any", AppsFrom: "any"}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(firewallRulesPath, []byte(rules), 0o600); err != nil {
		t.Fatal(err)
	}
	var loaded []string
	prev := hostOutput
	t.Cleanup(func() { hostOutput = prev })
	hostOutput = func(_ string, args ...string) ([]byte, error) {
		if args[0] == "-f" {
			b, _ := os.ReadFile(args[1])
			loaded = append(loaded, string(b))
		}
		return nil, nil
	}
	return &loaded
}

func TestSyncFirewallAppsFollowsDocker(t *testing.T) {
	c := fwConfig{Enabled: true, HsiFrom: "any", SshFrom: "any", AppsFrom: "any"}
	rules, _ := renderFirewall(c, []int{9001}, nil, []string{"docker0"})
	loaded := firewallOn(t, rules)
	firewallAppIfaces = func() ([]string, error) { return []string{"br-0123456789ab", "docker0"}, nil }
	if err := syncFirewallApps(); err != nil {
		t.Fatal(err)
	}
	if len(*loaded) != 1 || (*loaded)[0] != "flush set inet hsi apps\nadd element inet hsi apps { \"br-0123456789ab\", \"docker0\" }\n" {
		t.Fatalf("loaded %q: only the set must change", *loaded)
	}
	kept, _ := os.ReadFile(firewallRulesPath)
	want, _ := renderFirewall(c, []int{9001}, nil, []string{"br-0123456789ab", "docker0"})
	if string(kept) != want {
		t.Errorf("the rules loaded at boot:\n%s", kept)
	}
	// Docker down: the known networks stay.
	firewallAppIfaces = func() ([]string, error) { return nil, errors.New("down") }
	if err := syncFirewallApps(); err == nil || len(*loaded) != 1 {
		t.Errorf("err %v, loaded %q", err, *loaded)
	}
	if got := firewallAppIfacesOrKept(); !slices.Equal(got, []string{"br-0123456789ab", "docker0"}) {
		t.Errorf("read back %q", got)
	}
}

func TestSyncFirewallAppsUpgradesOldRules(t *testing.T) {
	loaded := firewallOn(t, "table inet hsi\ndelete table inet hsi\ntable inet hsi {\n}\n")
	if err := syncFirewallApps(); err != nil {
		t.Fatal(err)
	}
	kept, _ := os.ReadFile(firewallRulesPath)
	if len(*loaded) != 1 || !strings.Contains(string(kept), "iifname @apps accept") {
		t.Fatalf("loaded %q, kept:\n%s", *loaded, kept)
	}
}

func TestSyncFirewallAppsLeavesAnOffFirewall(t *testing.T) {
	loaded := firewallOn(t, "x")
	_ = saveJSON(firewallConfigPath, fwConfig{})
	if err := syncFirewallApps(); err != nil || len(*loaded) != 0 {
		t.Fatalf("%v, loaded %q", err, *loaded)
	}
}

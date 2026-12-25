package main

import (
	"strings"
	"testing"
)

func TestFirewallPorts(t *testing.T) {
	for in, want := range map[string]string{"445": "445", "137-139, 445": "137-139, 445", " 80 ,443": "80, 443"} {
		got, err := firewallPorts(in)
		if err != nil || got != want {
			t.Errorf("firewallPorts(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "0", "65536", "10-5", "a", "22;drop", "1-2-3", strings.Repeat("1,", 40) + "1"} {
		if _, err := firewallPorts(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestFirewallFrom(t *testing.T) {
	for _, ok := range []string{"any", "lan", "192.168.1.0/24", "10.0.0.5, fd00::/8"} {
		if _, _, err := firewallFrom(ok); err != nil {
			t.Errorf("refused %q: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "everyone", "300.1.1.1", "1.2.3.4/40", "lan, 10.0.0.0/8", "@lan4"} {
		if _, _, err := firewallFrom(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestRenderFirewall(t *testing.T) {
	c := fwConfig{Enabled: true, HsiFrom: "any", SshFrom: "lan", AppsFrom: "lan", Rules: []fwRule{
		{ID: "a", Name: "SMB", Proto: "tcp", Ports: "139, 445", From: "lan"},
		{ID: "b", Name: "NetBIOS", Proto: "udp", Ports: "137-138", From: "192.168.1.0/24, fd00::/8"},
		{ID: "c", Name: "Game", Proto: "both", Ports: "27015", From: "any"},
	}}
	out, err := renderFirewall(c, []int{9001, 443, 80}, []int{22}, []string{"br-0123456789ab", "docker0"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"table inet hsi\ndelete table inet hsi\ntable inet hsi {",
		"policy drop;",
		"\tset apps {\n\t\ttype ifname\n\t\telements = { \"br-0123456789ab\", \"docker0\" }\n\t}\n",
		"iifname @apps accept",
		"ct state established,related accept",
		`iif "lo" accept`,
		"meta l4proto { icmp, ipv6-icmp } accept",
		"udp dport { 68, 546 } accept",
		"tcp dport { 9001, 443, 80 } accept",
		"ip saddr @lan4 tcp dport { 22 } accept",
		"ip6 saddr @lan6 tcp dport { 22 } accept",
		"ip saddr @lan4 tcp dport { 139, 445 } accept",
		"ip saddr { 192.168.1.0/24 } udp dport { 137-138 } accept",
		"ip6 saddr { fd00::/8 } udp dport { 137-138 } accept",
		"meta l4proto { tcp, udp } th dport { 27015 } accept",
		"type filter hook forward priority filter; policy accept;",
		"ct status dnat meta nfproto ipv4 ip saddr != @lan4 drop",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in:\n%s", want, out)
		}
	}
	c.BlockApps = true
	out, _ = renderFirewall(c, []int{9001}, nil, nil)
	if strings.Contains(out, "@apps") || !strings.Contains(out, "\tset apps {\n\t\ttype ifname\n\t}\n") {
		t.Errorf("blocked apps get in, or their empty set is gone:\n%s", out)
	}
	c.BlockApps = false
	// Apps from anywhere: no forward filtering at all.
	c.AppsFrom = "any"
	out, _ = renderFirewall(c, []int{9001}, nil, nil)
	if strings.Contains(out, "ct status dnat") || strings.Contains(out, "tcp dport { 22 }") {
		t.Errorf("apps from anywhere filter something, or SSH without sshd:\n%s", out)
	}
}

func TestParseSshdPorts(t *testing.T) {
	got := parseSshdPorts("port 22\naddressfamily any\nport 2222\n")
	if len(got) != 2 || got[0] != 22 || got[1] != 2222 {
		t.Fatalf("got %v", got)
	}
}

func TestFirewallConflict(t *testing.T) {
	if firewallConflict("Status: active\n", "inactive") != "ufw" || firewallConflict("Status: inactive", "active") != "firewalld" || firewallConflict("", "inactive") != "" {
		t.Fatal("firewallConflict")
	}
}

func stubFirewallHost(t *testing.T, conflict string) {
	prevW, prevL, prevC, prevS := hostWhich, hostLookPath, firewallHostConflict, firewallSshPorts
	prevCfg, prevRules, prevDir := firewallConfigPath, firewallRulesPath, firewallStateDir
	prevApps := firewallAppIfaces
	firewallAppIfaces = func() ([]string, error) { return []string{"docker0"}, nil }
	dir := t.TempDir()
	firewallConfigPath, firewallRulesPath, firewallStateDir = dir+"/firewall.json", dir+"/firewall.nft", dir
	hostWhich = func(n string) string { return "/usr/sbin/" + n }
	hostLookPath = func(string) bool { return true }
	firewallHostConflict = func() string { return conflict }
	firewallSshPorts = func() []int { return []int{22} }
	t.Cleanup(func() {
		hostWhich, hostLookPath, firewallHostConflict, firewallSshPorts = prevW, prevL, prevC, prevS
		firewallAppIfaces = prevApps
		firewallConfigPath, firewallRulesPath, firewallStateDir = prevCfg, prevRules, prevDir
	})
}

func TestPlanFirewallApply(t *testing.T) {
	stubFirewallHost(t, "")
	p, fe := planFirewallApply([]byte(`{"enabled":true,"hsiFrom":"any","sshFrom":"lan","appsFrom":"any","rules":[{"id":"smb","name":"SMB","proto":"tcp","ports":"445","from":"lan"}]}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if len(p.Steps) != 3 || !strings.Contains(p.Steps[0].Diff, "ip saddr @lan4 tcp dport { 445 } accept") {
		t.Fatalf("steps: %+v", p.Steps)
	}
	if !strings.Contains(strings.Join(p.Steps[1].Command, " "), "--on-active=120s") {
		t.Errorf("safety net: %v", p.Steps[1].Command)
	}
	if err := saveJSON(firewallConfigPath, fwConfig{Enabled: true, BlockApps: true}); err != nil {
		t.Fatal(err)
	}
	for in, blocked := range map[string]bool{`{"enabled":true}`: true, `{"enabled":true,"blockApps":true}`: true, `{"enabled":true,"blockApps":false}`: false} {
		p, fe := planFirewallApply([]byte(in))
		if fe != nil || strings.Contains(p.Steps[0].Diff, "iifname @apps accept") == blocked {
			t.Errorf("%s: blocked should be %v", in, blocked)
		}
	}
	if _, fe := planFirewallApply([]byte(`{"enabled":true,"hsiFrom":"nowhere"}`)); fe == nil {
		t.Error("HSI unreachable was accepted")
	}
	if _, fe := planFirewallApply([]byte(`{"enabled":true,"rules":[{"id":"x","name":"X","proto":"tcp","ports":"22;flush ruleset","from":"any"}]}`)); fe == nil {
		t.Error("an injected port list was accepted")
	}
	stubFirewallHost(t, "ufw")
	if _, fe := planFirewallApply([]byte(`{"enabled":true}`)); fe == nil || !strings.Contains(fe.Message, "ufw") {
		t.Errorf("enabled next to ufw: %+v", fe)
	}
	if _, fe := planFirewallApply([]byte(`{"enabled":false}`)); fe != nil {
		t.Errorf("turning it off next to ufw: %s", fe.Message)
	}
}

func TestConfirmFirewallToken(t *testing.T) {
	stubFirewallHost(t, "")
	if err := confirmFirewall("nope"); err == nil {
		t.Error("confirmed without anything pending")
	}
	if err := saveJSON(firewallPendingPath(), fwPending{Token: "t1", ExpiresAt: 1}); err != nil {
		t.Fatal(err)
	}
	if err := confirmFirewall("t1"); err == nil {
		t.Error("confirmed after the delay")
	}
}

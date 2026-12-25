package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nats-io/nats.go"
)

// ── Firewall ─────────────────────────────────────────────────────────────────
// HSI's own nftables table (inet hsi): incoming connections are dropped unless
// a rule lets them in. HSI's web ports and SSH are always let in (from
// anywhere or the private networks only); every other rule is the admin's.
// Apps' published ports go through Docker's forwarding: reachable from
// anywhere or the private networks only. The apps themselves reach this server
// unless the admin blocks them (firewall_apps.go). Rules are applied under a safety net:
// unless the dashboard keeps them within the delay, the previous ones come
// back by themselves (a systemd timer, so even a stopped worker restores
// them). Kept rules load at boot from hsi-firewall.service, before the network.

type fwRule struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Proto string `json:"proto"` // tcp, udp, both
	Ports string `json:"ports"` // 445, 137-139, ...
	From  string `json:"from"`  // any, lan, or addresses and networks
}

type fwConfig struct {
	Enabled  bool   `json:"enabled"`
	HsiFrom  string `json:"hsiFrom"`  // any, lan
	SshFrom  string `json:"sshFrom"`  // any, lan
	AppsFrom string `json:"appsFrom"` // any, lan
	// Apps running here may not call this server's own ports. Said this way
	// round so that a configuration saved before it existed lets them.
	BlockApps bool     `json:"blockApps"`
	Rules     []fwRule `json:"rules"`
}

var (
	firewallConfigPath  = "/etc/hsi/firewall.json"
	firewallRulesPath   = "/etc/hsi/firewall.nft"
	firewallUnitPath    = "/etc/systemd/system/hsi-firewall.service"
	firewallStateDir    = "/var/lib/hsi"
	firewallRevertUnit  = "hsi-firewall-revert"
	firewallLan4        = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"}
	firewallLan6        = []string{"fc00::/7", "fe80::/10"}
	reFirewallRuleID    = regexp.MustCompile(`^[A-Za-z0-9-]{1,40}$`)
	reFirewallPortRange = regexp.MustCompile(`^([0-9]{1,5})(?:-([0-9]{1,5}))?$`)
)

func firewallConfirmSeconds() int {
	if n, err := strconv.Atoi(os.Getenv("HSI_FIREWALL_CONFIRM_SECONDS")); err == nil && n >= 10 && n <= 600 {
		return n
	}
	return 120
}

func firewallCandidatePath() string { return firewallStateDir + "/firewall-candidate.nft" }
func firewallRevertPath() string    { return firewallStateDir + "/firewall-revert.nft" }
func firewallPendingPath() string   { return firewallStateDir + "/firewall-pending.json" }

// firewallPorts: a list of ports and ranges, normalized ("137-139, 445").
func firewallPorts(s string) (string, error) {
	var out []string
	for _, p := range strings.Split(s, ",") {
		p = strings.TrimSpace(p)
		m := reFirewallPortRange.FindStringSubmatch(p)
		if m == nil {
			return "", fmt.Errorf("%q is not a port or a range (80, 137-139)", p)
		}
		lo, _ := strconv.Atoi(m[1])
		hi := lo
		if m[2] != "" {
			hi, _ = strconv.Atoi(m[2])
		}
		if lo < 1 || hi > 65535 || hi < lo {
			return "", fmt.Errorf("%q is not a port or a range between 1 and 65535", p)
		}
		out = append(out, p)
	}
	if len(out) > 32 {
		return "", errors.New("a rule holds at most 32 ports or ranges")
	}
	return strings.Join(out, ", "), nil
}

// firewallFrom: any, lan, or a list of addresses and networks, split into
// IPv4 and IPv6.
func firewallFrom(s string) (kind string, cidrs []string, err error) {
	s = strings.TrimSpace(s)
	if s == "any" || s == "lan" {
		return s, nil, nil
	}
	for _, a := range strings.Split(s, ",") {
		a = strings.TrimSpace(a)
		if _, _, e := net.ParseCIDR(a); e != nil && net.ParseIP(a) == nil {
			return "", nil, fmt.Errorf("%q is not anywhere, the private networks, or an address or network", a)
		}
		cidrs = append(cidrs, a)
	}
	if len(cidrs) == 0 || len(cidrs) > 32 {
		return "", nil, errors.New("give 1 to 32 addresses or networks")
	}
	return "list", cidrs, nil
}

func isIPv6(a string) bool { return strings.Contains(a, ":") }

func joinPorts(ps []int) string {
	var s []string
	for _, p := range ps {
		s = append(s, strconv.Itoa(p))
	}
	return strings.Join(s, ", ")
}

// fwAccept: the accept lines of one rule.
func fwAccept(proto, ports, from string) ([]string, error) {
	kind, cidrs, err := firewallFrom(from)
	if err != nil {
		return nil, err
	}
	var match string
	switch proto {
	case "tcp", "udp":
		match = proto + " dport { " + ports + " } accept"
	case "both":
		match = "meta l4proto { tcp, udp } th dport { " + ports + " } accept"
	default:
		return nil, fmt.Errorf("unknown protocol %q", proto)
	}
	switch kind {
	case "any":
		return []string{match}, nil
	case "lan":
		return []string{"ip saddr @lan4 " + match, "ip6 saddr @lan6 " + match}, nil
	}
	var v4, v6 []string
	for _, c := range cidrs {
		if isIPv6(c) {
			v6 = append(v6, c)
		} else {
			v4 = append(v4, c)
		}
	}
	var out []string
	if len(v4) > 0 {
		out = append(out, "ip saddr { "+strings.Join(v4, ", ")+" } "+match)
	}
	if len(v6) > 0 {
		out = append(out, "ip6 saddr { "+strings.Join(v6, ", ")+" } "+match)
	}
	return out, nil
}

// renderFirewall: the nft script, applied atomically (the table is created if
// absent, then replaced as a whole in the same transaction).
func renderFirewall(c fwConfig, hsiPorts, sshPorts []int, appIfaces []string) (string, error) {
	var in []string
	if !c.BlockApps {
		in = append(in, "iifname @apps accept")
	}
	if len(hsiPorts) > 0 {
		l, err := fwAccept("tcp", joinPorts(hsiPorts), c.HsiFrom)
		if err != nil {
			return "", fmt.Errorf("HSI: %w", err)
		}
		in = append(in, l...)
	}
	if len(sshPorts) > 0 {
		l, err := fwAccept("tcp", joinPorts(sshPorts), c.SshFrom)
		if err != nil {
			return "", fmt.Errorf("SSH: %w", err)
		}
		in = append(in, l...)
	}
	for _, r := range c.Rules {
		ports, err := firewallPorts(r.Ports)
		if err != nil {
			return "", fmt.Errorf("%s: %w", r.Name, err)
		}
		l, err := fwAccept(r.Proto, ports, r.From)
		if err != nil {
			return "", fmt.Errorf("%s: %w", r.Name, err)
		}
		in = append(in, l...)
	}
	var fwd []string
	switch c.AppsFrom {
	case "", "any":
	case "lan":
		fwd = []string{"ct status dnat meta nfproto ipv4 ip saddr != @lan4 drop", "ct status dnat meta nfproto ipv6 ip6 saddr != @lan6 drop"}
	default:
		return "", fmt.Errorf("apps: unknown scope %q", c.AppsFrom)
	}
	var b strings.Builder
	b.WriteString("# Written by HSI: edit the firewall in HSI, not here.\n")
	b.WriteString("table inet hsi\ndelete table inet hsi\ntable inet hsi {\n")
	fmt.Fprintf(&b, "\tset lan4 {\n\t\ttype ipv4_addr\n\t\tflags interval\n\t\telements = { %s }\n\t}\n", strings.Join(firewallLan4, ", "))
	fmt.Fprintf(&b, "\tset lan6 {\n\t\ttype ipv6_addr\n\t\tflags interval\n\t\telements = { %s }\n\t}\n", strings.Join(firewallLan6, ", "))
	b.WriteString(renderFirewallAppsSet(appIfaces))
	b.WriteString("\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n")
	for _, l := range []string{"ct state established,related accept", "ct state invalid drop", `iif "lo" accept`,
		"meta l4proto { icmp, ipv6-icmp } accept", "udp dport { 68, 546 } accept"} {
		b.WriteString("\t\t" + l + "\n")
	}
	for _, l := range in {
		b.WriteString("\t\t" + l + "\n")
	}
	b.WriteString("\t}\n\tchain forward {\n\t\ttype filter hook forward priority filter; policy accept;\n")
	for _, l := range fwd {
		b.WriteString("\t\t" + l + "\n")
	}
	b.WriteString("\t}\n}\n")
	return b.String(), nil
}

func parseSshdPorts(out string) []int {
	var ports []int
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) == 2 && f[0] == "port" {
			if n, err := strconv.Atoi(f[1]); err == nil && n > 0 && n < 65536 {
				ports = append(ports, n)
			}
		}
	}
	return ports
}

// firewallConflict: another firewall manager in charge ("" when none).
func firewallConflict(ufwStatus, firewalldState string) string {
	switch {
	case strings.Contains(ufwStatus, "Status: active"):
		return "ufw"
	case strings.TrimSpace(firewalldState) == "active":
		return "firewalld"
	}
	return ""
}

// Host reads (tests swap them).
var (
	// hostWhich: the full path of a command, "" when it is not installed.
	hostWhich = func(name string) string {
		p, err := exec.LookPath(name)
		if err != nil {
			return ""
		}
		return p
	}
	firewallHostConflict = func() string {
		ufw := ""
		if hostLookPath("ufw") {
			out, _ := hostOutput("ufw", "status")
			ufw = string(out)
		}
		fd, _ := hostOutput("systemctl", "is-active", "firewalld")
		return firewallConflict(ufw, string(fd))
	}
	firewallSshPorts = func() []int {
		if !hostLookPath("sshd") {
			return nil
		}
		out, err := hostOutput("sshd", "-T")
		if err != nil {
			return []int{22}
		}
		if p := parseSshdPorts(string(out)); len(p) > 0 {
			return p
		}
		return []int{22}
	}
)

// firewallHsiPorts: the port HSI serves on, and 80/443 when it uses them.
func firewallHsiPorts() []int {
	c := loadTLSConfig()
	ports := []int{c.Port}
	if c.StandardPorts || loadProxyState().Enabled {
		for _, p := range []int{443, 80} {
			if p != c.Port {
				ports = append(ports, p)
			}
		}
	}
	return ports
}

func loadFirewallConfig() fwConfig {
	c := fwConfig{HsiFrom: "any", SshFrom: "any", AppsFrom: "any", Rules: []fwRule{}}
	if b, err := os.ReadFile(firewallConfigPath); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	if c.Rules == nil {
		c.Rules = []fwRule{}
	}
	return c
}

// validateFirewall checks a configuration from the dashboard.
func validateFirewall(c *fwConfig) error {
	for _, s := range []*string{&c.HsiFrom, &c.SshFrom, &c.AppsFrom} {
		if *s == "" {
			*s = "any"
		}
		if *s != "any" && *s != "lan" {
			return errors.New("HSI, SSH and apps are reachable from anywhere or from the private networks")
		}
	}
	if len(c.Rules) > 64 {
		return errors.New("at most 64 rules")
	}
	seen := map[string]bool{}
	for i := range c.Rules {
		r := &c.Rules[i]
		if !reFirewallRuleID.MatchString(r.ID) || seen[r.ID] {
			return errors.New("invalid or repeated rule id")
		}
		seen[r.ID] = true
		r.Name = strings.TrimSpace(r.Name)
		if r.Name == "" || len(r.Name) > 60 || strings.ContainsAny(r.Name, "\n\r\t\x00") {
			return errors.New("a rule needs a name of up to 60 characters")
		}
		p, err := firewallPorts(r.Ports)
		if err != nil {
			return fmt.Errorf("%s: %w", r.Name, err)
		}
		r.Ports = p
		if r.Proto != "tcp" && r.Proto != "udp" && r.Proto != "both" {
			return fmt.Errorf("%s: the protocol is tcp, udp or both", r.Name)
		}
		if _, _, err := firewallFrom(r.From); err != nil {
			return fmt.Errorf("%s: %w", r.Name, err)
		}
	}
	return nil
}

type fwPending struct {
	Token     string   `json:"token"`
	ExpiresAt int64    `json:"expiresAt"`
	Config    fwConfig `json:"config"`
}

func loadFirewallPending() *fwPending {
	var p fwPending
	b, err := os.ReadFile(firewallPendingPath())
	if err != nil || json.Unmarshal(b, &p) != nil || p.Token == "" {
		return nil
	}
	return &p
}

const firewallDropScript = "table inet hsi\ndelete table inet hsi\n"

func firewallUnit(nft string) string {
	return `# Written by HSI: loads the firewall HSI manages, before the network.
[Unit]
Description=HSI firewall
DefaultDependencies=no
Before=network-pre.target shutdown.target
Wants=network-pre.target
Conflicts=shutdown.target
ConditionPathExists=` + firewallRulesPath + `

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=` + nft + ` -f ` + firewallRulesPath + `

[Install]
WantedBy=sysinit.target
`
}

func stopFirewallRevert() {
	_, _ = hostOutput("systemctl", "stop", firewallRevertUnit+".timer")
	_, _ = hostOutput("systemctl", "reset-failed", firewallRevertUnit+".service")
}

func planFirewallApply(raw json.RawMessage) (*opPlan, *fsError) {
	// A caller that does not name blockApps does not lift the block.
	c := fwConfig{BlockApps: loadFirewallConfig().BlockApps}
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, badRequest(err)
	}
	if err := validateFirewall(&c); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	nft := hostWhich("nft")
	if nft == "" {
		return nil, &fsError{Code: "ENOTOOL", Message: "nft is not installed: sudo apt install nftables"}
	}
	if conflict := firewallHostConflict(); conflict != "" && c.Enabled {
		return nil, &fsError{Code: "ERR", Message: conflict + " manages the firewall of this server: turn it off first (HSI and " + conflict + " would block each other)"}
	}
	obs := map[string]string{}
	if !c.Enabled {
		steps := []planStep{
			{Kind: "run", Target: "nftables", Summary: "Remove HSI's firewall rules: every port is reachable again", Command: []string{"nft", "delete", "table", "inet", "hsi"},
				run: func() (string, error) {
					firewallMu.Lock()
					defer firewallMu.Unlock()
					stopFirewallRevert()
					_ = os.Remove(firewallPendingPath())
					_, _ = hostOutput(nft, "delete", "table", "inet", "hsi") // already gone: fine
					return "", nil
				}},
			{Kind: "update", Target: firewallUnitPath, Summary: "Stop loading HSI's firewall at boot", OnFailure: "warn",
				run: func() (string, error) {
					firewallMu.Lock()
					defer firewallMu.Unlock()
					_, _ = hostOutput("systemctl", "disable", "hsi-firewall.service")
					for _, p := range []string{firewallUnitPath, firewallRulesPath} {
						if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
							return "", err
						}
					}
					_, _ = hostOutput("systemctl", "daemon-reload")
					return "", saveJSON(firewallConfigPath, c)
				}},
		}
		return &opPlan{Op: "firewall.apply", Steps: steps, Observed: obs}, nil
	}
	if !hostLookPath("systemd-run") {
		return nil, &fsError{Code: "ENOTOOL", Message: "systemd-run is missing: the safety net cannot be armed"}
	}
	rules, err := renderFirewall(c, firewallHsiPorts(), firewallSshPorts(), firewallAppIfacesOrKept())
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	current, _ := os.ReadFile(firewallRulesPath)
	secs := firewallConfirmSeconds()
	reply := map[string]any{}
	cand := firewallCandidatePath()
	steps := []planStep{
		{Kind: "update", Target: firewallRulesPath, Summary: "The new rules (kept only once you confirm them)", Diff: unifiedDiff(firewallRulesPath, string(current), rules),
			run: func() (string, error) {
				firewallMu.Lock()
				defer firewallMu.Unlock()
				if err := os.MkdirAll(firewallStateDir, 0o755); err != nil {
					return "", err
				}
				if err := writeFileAtomic(cand, []byte(rules), 0o600); err != nil {
					return "", err
				}
				if out, err := hostOutput(nft, "-c", "-f", cand); err != nil {
					return "", fmt.Errorf("nft refused the rules: %s", cmdErrMessage(out, err))
				}
				return "", nil
			}},
		{Kind: "run", Target: firewallRevertUnit, Summary: fmt.Sprintf("Arm the safety net: the previous rules come back in %d seconds unless you keep the new ones", secs),
			Command: []string{"systemd-run", "--unit=" + firewallRevertUnit, fmt.Sprintf("--on-active=%ds", secs), nft, "-f", firewallRevertPath()},
			run: func() (string, error) {
				firewallMu.Lock()
				defer firewallMu.Unlock()
				// Back to the kept rules, or to no HSI table at all.
				prev := firewallDropScript
				if b, err := os.ReadFile(firewallRulesPath); err == nil && len(b) > 0 {
					prev = string(b)
				}
				if err := writeFileAtomic(firewallRevertPath(), []byte(prev), 0o600); err != nil {
					return "", err
				}
				stopFirewallRevert()
				out, err := hostOutput("systemd-run", "--unit="+firewallRevertUnit, fmt.Sprintf("--on-active=%ds", secs),
					"--timer-property=AccuracySec=1s", nft, "-f", firewallRevertPath())
				if err != nil {
					return "", errors.New(cmdErrMessage(out, err))
				}
				return "", nil
			}},
		{Kind: "run", Target: "nftables", Summary: "Apply the new rules", Command: []string{nft, "-f", cand},
			run: func() (string, error) {
				firewallMu.Lock()
				defer firewallMu.Unlock()
				if out, err := hostOutput(nft, "-f", cand); err != nil {
					return "", errors.New(cmdErrMessage(out, err))
				}
				tok := make([]byte, 16)
				_, _ = rand.Read(tok)
				p := fwPending{Token: hex.EncodeToString(tok), ExpiresAt: time.Now().Add(time.Duration(secs) * time.Second).Unix(), Config: c}
				if err := saveJSON(firewallPendingPath(), p); err != nil {
					return "", err
				}
				reply["token"], reply["expiresAt"] = p.Token, p.ExpiresAt
				return "", nil
			}},
	}
	return &opPlan{Op: "firewall.apply", Steps: steps, Observed: obs, Reply: reply}, nil
}

// confirmFirewall keeps the pending rules: the safety net is disarmed, the
// rules and the configuration saved, and the boot unit installed.
func confirmFirewall(token string) error {
	firewallMu.Lock()
	defer firewallMu.Unlock()
	p := loadFirewallPending()
	if p == nil || p.Token != token || time.Now().Unix() > p.ExpiresAt {
		return errors.New("these rules were already kept or undone, or their time ran out")
	}
	stopFirewallRevert()
	rules, err := os.ReadFile(firewallCandidatePath())
	if err != nil {
		return err
	}
	if err := writeFileAtomic(firewallRulesPath, rules, 0o600); err != nil {
		return err
	}
	if err := saveJSON(firewallConfigPath, p.Config); err != nil {
		return err
	}
	if err := writeFileAtomic(firewallUnitPath, []byte(firewallUnit(hostWhich("nft"))), 0o644); err != nil {
		return err
	}
	_, _ = hostOutput("systemctl", "daemon-reload")
	if out, err := hostOutput("systemctl", "enable", "hsi-firewall.service"); err != nil {
		return fmt.Errorf("kept, but not loaded at boot: %s", cmdErrMessage(out, err))
	}
	_ = os.Remove(firewallPendingPath())
	return nil
}

// rollbackFirewall puts the previous rules back now.
func rollbackFirewall(token string) error {
	firewallMu.Lock()
	defer firewallMu.Unlock()
	p := loadFirewallPending()
	if p == nil || p.Token != token {
		return errors.New("these rules were already kept or undone")
	}
	stopFirewallRevert()
	out, err := hostOutput(hostWhich("nft"), "-f", firewallRevertPath())
	_ = os.Remove(firewallPendingPath())
	if err != nil {
		return errors.New(cmdErrMessage(out, err))
	}
	return nil
}

func handleFirewallDecision(confirm bool) func(nc *nats.Conn, msg *nats.Msg) {
	return func(nc *nats.Conn, msg *nats.Msg) {
		var req struct {
			Token string `json:"token"`
		}
		if err := json.Unmarshal(msg.Data, &req); err != nil {
			replyErr(nc, msg.Reply, badRequest(err))
			return
		}
		do := rollbackFirewall
		if confirm {
			do = confirmFirewall
		}
		if err := do(req.Token); err != nil {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
			return
		}
		replyOk(nc, msg.Reply, map[string]bool{"ok": true})
	}
}

// fwSuggestion: a rule for a service installed here, offered when enabling.
type fwSuggestion struct {
	Key   string `json:"key"`
	Proto string `json:"proto"`
	Ports string `json:"ports"`
}

func firewallSuggestions() []fwSuggestion {
	var s []fwSuggestion
	if hostLookPath("smbd") {
		s = append(s, fwSuggestion{"smb", "tcp", "139, 445"}, fwSuggestion{"netbios", "udp", "137-138"})
	}
	if hostLookPath("exportfs") {
		s = append(s, fwSuggestion{"nfs", "both", "111, 2049"})
	}
	if hostLookPath("avahi-daemon") {
		s = append(s, fwSuggestion{"mdns", "udp", "5353"})
	}
	if s == nil {
		s = []fwSuggestion{}
	}
	return s
}

func handleFirewallStatus(nc *nats.Conn, msg *nats.Msg) {
	nft := hostWhich("nft")
	res := map[string]any{
		"available": nft != "", "conflict": firewallHostConflict(), "config": loadFirewallConfig(),
		"hsiPorts": firewallHsiPorts(), "sshPorts": firewallSshPorts(), "confirmSeconds": firewallConfirmSeconds(),
		"suggestions": firewallSuggestions(), "lan": append(append([]string{}, firewallLan4...), firewallLan6...),
		"active": false,
	}
	if nft != "" {
		_, err := hostOutput(nft, "list", "table", "inet", "hsi")
		res["active"] = err == nil
	}
	if p := loadFirewallPending(); p != nil && time.Now().Unix() <= p.ExpiresAt {
		res["pending"] = map[string]any{"token": p.Token, "expiresAt": p.ExpiresAt}
	}
	if ps, _ := res["sshPorts"].([]int); ps == nil {
		res["sshPorts"] = []int{}
	}
	sort.Ints(res["hsiPorts"].([]int))
	replyOk(nc, msg.Reply, res)
}

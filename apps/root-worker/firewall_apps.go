package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// ── Firewall: the apps of this server ────────────────────────────────────────
// A container that calls the server's own address (a name served by the proxy,
// a DNS server run as an app) reaches the input chain like a computer of the
// network would. HSI's table lets in what comes from the bridges of Docker's
// networks, held in a set of their own: it follows the networks as they come
// and go without the other rules being loaded again. The set is always there;
// only the rule that reads it depends on the admin's choice (blockApps).

var (
	sysClassNet = "/sys/class/net"
	// firewallMu: the watcher and the admin's changes write the same files.
	firewallMu sync.Mutex

	reIfaceName       = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,15}$`)
	reFirewallAppsSet = regexp.MustCompile(`(?s)\tset apps \{\n.*?\n\t\}\n`)
)

// parseDockerBridges: the interface of each network, from docker network
// inspect. Docker names it after the network's id unless the network says
// otherwise.
func parseDockerBridges(out []byte) ([]string, error) {
	var nets []struct {
		ID      string `json:"Id"`
		Options map[string]string
	}
	if err := json.Unmarshal(out, &nets); err != nil {
		return nil, err
	}
	var names []string
	for _, n := range nets {
		name := n.Options["com.docker.network.bridge.name"]
		if name == "" && len(n.ID) >= 12 {
			name = "br-" + n.ID[:12]
		}
		if reIfaceName.MatchString(name) && !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names, nil
}

// bridgeHasUplink: the bridge also holds a network card (or a bond, a VLAN...).
// A Docker network can be told to use such a bridge: what comes from it is the
// local network, not only apps.
func bridgeHasUplink(name string) bool {
	ports, _ := os.ReadDir(filepath.Join(sysClassNet, name, "brif"))
	for _, p := range ports {
		dir := filepath.Join(sysClassNet, p.Name())
		if _, err := os.Stat(filepath.Join(dir, "device")); err == nil {
			return true
		}
		if lower, _ := filepath.Glob(filepath.Join(dir, "lower_*")); len(lower) > 0 {
			return true
		}
	}
	return false
}

// firewallAppIfaces: the bridges of Docker's networks that only hold apps.
// None without Docker; an error when Docker does not answer.
var firewallAppIfaces = func() ([]string, error) {
	if !hostLookPath("docker") {
		return nil, nil
	}
	out, err := hostOutput("docker", "network", "ls", "--filter", "driver=bridge", "--quiet", "--no-trunc")
	if err != nil {
		return nil, errors.New(cmdErrMessage(out, err))
	}
	ids := strings.Fields(string(out))
	if len(ids) == 0 {
		return nil, nil
	}
	out, err = hostOutput("docker", append([]string{"network", "inspect"}, ids...)...)
	if err != nil {
		return nil, errors.New(cmdErrMessage(out, err))
	}
	names, err := parseDockerBridges(out)
	if err != nil {
		return nil, fmt.Errorf("docker network inspect: %w", err)
	}
	return slices.DeleteFunc(names, bridgeHasUplink), nil
}

// firewallAppIfacesOrKept: when Docker does not answer, the ones of the kept
// rules.
func firewallAppIfacesOrKept() []string {
	names, err := firewallAppIfaces()
	if err == nil {
		return names
	}
	b, _ := os.ReadFile(firewallRulesPath)
	return appIfacesOf(string(b))
}

func quotedIfaces(names []string) string {
	q := make([]string, len(names))
	for i, n := range names {
		q[i] = `"` + n + `"`
	}
	return strings.Join(q, ", ")
}

func renderFirewallAppsSet(names []string) string {
	s := "\tset apps {\n\t\ttype ifname\n"
	if len(names) > 0 { // nft refuses an empty list
		s += "\t\telements = { " + quotedIfaces(names) + " }\n"
	}
	return s + "\t}\n"
}

// appIfacesOf reads the set back from rules HSI wrote.
func appIfacesOf(rules string) []string {
	var names []string
	_, list, ok := strings.Cut(reFirewallAppsSet.FindString(rules), "elements = {")
	if !ok {
		return nil
	}
	list, _, _ = strings.Cut(list, "}")
	for _, n := range strings.Split(list, ",") {
		names = append(names, strings.Trim(strings.TrimSpace(n), `"`))
	}
	return names
}

func firewallAppsPath() string { return firewallStateDir + "/firewall-apps.nft" }

// updateFirewallApps puts the bridges in the live table, then in every rules
// file that may be loaded later (at boot, kept, or put back).
func updateFirewallApps(nft string, names []string) error {
	script := "flush set inet hsi apps\n"
	if len(names) > 0 {
		script += "add element inet hsi apps { " + quotedIfaces(names) + " }\n"
	}
	if err := writeFileAtomic(firewallAppsPath(), []byte(script), 0o600); err != nil {
		return err
	}
	if out, err := hostOutput(nft, "-f", firewallAppsPath()); err != nil {
		return errors.New(cmdErrMessage(out, err))
	}
	set := renderFirewallAppsSet(names)
	for _, p := range []string{firewallRulesPath, firewallCandidatePath(), firewallRevertPath()} {
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if next := reFirewallAppsSet.ReplaceAllLiteralString(string(b), set); next != string(b) {
			if err := writeFileAtomic(p, []byte(next), 0o600); err != nil {
				return err
			}
		}
	}
	return nil
}

// syncFirewallApps brings the firewall up to date with Docker's networks.
// Rules kept by a version that did not have the set are written again with it.
func syncFirewallApps() error {
	firewallMu.Lock()
	defer firewallMu.Unlock()
	p := loadFirewallPending()
	pending := p != nil && time.Now().Unix() <= p.ExpiresAt
	if !pending && !loadFirewallConfig().Enabled {
		return nil
	}
	nft := hostWhich("nft")
	if nft == "" {
		return nil
	}
	if _, err := hostOutput(nft, "list", "table", "inet", "hsi"); err != nil {
		return nil // taken down by hand: stays so
	}
	if !pending {
		if b, err := os.ReadFile(firewallRulesPath); err == nil && !reFirewallAppsSet.Match(b) {
			return refreshKeptFirewallLocked()
		}
	}
	names, err := firewallAppIfaces()
	if err != nil {
		return err
	}
	return updateFirewallApps(nft, names)
}

// bridgesNow: a cheap picture of the bridges, to ask Docker only when it moved.
func bridgesNow() string {
	found, _ := filepath.Glob(filepath.Join(sysClassNet, "*", "bridge"))
	var b strings.Builder
	for _, f := range found {
		name := filepath.Base(filepath.Dir(f))
		fmt.Fprintf(&b, "%s %t\n", name, bridgeHasUplink(name))
	}
	return b.String()
}

// watchFirewallApps follows Docker's networks. Once a minute it looks again
// whatever happened: rules put back by the safety net hold an older list.
func watchFirewallApps(every time.Duration) {
	seen, last, lastErr := "", time.Time{}, ""
	for {
		if now := bridgesNow(); now != seen || time.Since(last) > time.Minute {
			seen, last = now, time.Now()
			msg := ""
			if err := syncFirewallApps(); err != nil {
				msg = err.Error()
			}
			if msg != "" && msg != lastErr {
				logger.Warn("firewall: the apps' networks were not updated", "err", msg)
			}
			lastErr = msg
		}
		time.Sleep(every)
	}
}

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/mail"
	"os"
	"strings"
	"time"

	nats "github.com/nats-io/nats.go"
)

// ── Built-in reverse proxy: operations ──────────────────────────────────────
// proxy.enable, proxy.disable and proxy.settings are plans the admin confirms.
// root.proxy.routes is not: the routes follow from app changes the admin
// already confirmed, and the backend sends them after each one.

const caddyUnit = "hsi-caddy.service"

func caddyInstalled() bool {
	st, err := os.Stat(caddyBin())
	return err == nil && !st.IsDir()
}

func caddyActive() bool {
	_, err := runArgv([]string{"systemctl", "is-active", "--quiet", caddyUnit})
	return err == nil
}

func renderCaddyConfig(s proxyState) ([]byte, error) {
	return buildCaddyConfig(s, loadTLSConfig(), currentTLSNames().list())
}

// applyCaddyConfig writes caddy.json and, when Caddy runs, reloads it. A
// refused reload puts the previous file back: Caddy keeps the configuration
// it was running.
func applyCaddyConfig(s proxyState) error {
	cfg, err := renderCaddyConfig(s)
	if err != nil {
		return err
	}
	subjects, err := proxyLocalSubjects(s, currentTLSNames().list())
	if err != nil {
		return err
	}
	if _, err := ensureProxyLocalCert(subjects, time.Now()); err != nil {
		return err
	}
	path := caddyConfigPath()
	prev, prevErr := os.ReadFile(path)
	if err := writeFileAtomic(path, cfg, 0o644); err != nil {
		return err
	}
	if !caddyActive() {
		return nil
	}
	// --force: the certificate files may have changed while caddy.json did not.
	out, err := runArgv([]string{caddyBin(), "reload", "--config", path, "--address", "unix/" + caddyAdminSocket, "--force"})
	if err == nil {
		return nil
	}
	if prevErr == nil {
		_ = writeFileAtomic(path, prev, 0o644)
	} else {
		_ = os.Remove(path)
	}
	return errors.New(cmdErrMessage(out, err))
}

// refreshKeptFirewall renders HSI's kept firewall rules again after the ports
// HSI serves on changed. The admin's rules are unchanged and HSI's own port
// stays open, so no safety net is needed. A disabled firewall is left alone.
func refreshKeptFirewall() error {
	firewallMu.Lock()
	defer firewallMu.Unlock()
	return refreshKeptFirewallLocked()
}

func refreshKeptFirewallLocked() error {
	c := loadFirewallConfig()
	if !c.Enabled {
		return nil
	}
	if _, err := os.Stat(firewallRulesPath); err != nil {
		return nil
	}
	nft := hostWhich("nft")
	if nft == "" {
		return errors.New("nft is not installed")
	}
	rules, err := renderFirewall(c, firewallHsiPorts(), firewallSshPorts(), firewallAppIfacesOrKept())
	if err != nil {
		return err
	}
	cand := firewallCandidatePath()
	if err := writeFileAtomic(cand, []byte(rules), 0o600); err != nil {
		return err
	}
	if out, err := hostOutput(nft, "-f", cand); err != nil {
		return errors.New(cmdErrMessage(out, err))
	}
	return writeFileAtomic(firewallRulesPath, []byte(rules), 0o600)
}

func firewallRefreshStep(summary string) planStep {
	return planStep{Kind: "update", Target: firewallRulesPath, Summary: summary, OnFailure: "warn",
		run: func() (string, error) { return "", refreshKeptFirewall() }}
}

func proxyStateStep(summary string, next proxyState) planStep {
	before, _ := os.ReadFile(proxyStatePath())
	after, _ := json.MarshalIndent(next, "", "  ")
	return planStep{Kind: "update", Target: proxyStatePath(), Summary: summary,
		Diff: unifiedDiff(proxyStatePath(), string(before), string(after)+"\n"),
		run:  func() (string, error) { return "", saveProxyState(next) }}
}

func proxyObserved() map[string]string {
	raw, _ := os.ReadFile(proxyStatePath())
	obs := tlsObserved()
	obs["proxy"] = string(raw)
	return obs
}

func planProxyEnable(json.RawMessage) (*opPlan, *fsError) {
	s := loadProxyState()
	if s.Enabled {
		return nil, &fsError{Code: "ENOOP", Message: "The built-in proxy is already on"}
	}
	if !caddyInstalled() {
		return nil, &fsError{Code: "ENOTOOL", Message: "Caddy is not installed: run the installer again to download it"}
	}
	c := loadTLSConfig()
	if !c.StandardPorts { // otherwise HSI itself holds them and lets them go below
		for _, port := range []int{443, 80} {
			if h := portHolder(port); h != "" {
				return nil, &fsError{Code: "ERR", Message: fmt.Sprintf("Port %d is used by %s: free it first", port, h)}
			}
		}
	}
	next := s
	next.Enabled = true
	next.LastError = ""
	cfg, err := renderCaddyConfig(next)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	var steps []planStep
	if c.StandardPorts {
		tc := c
		tc.StandardPorts = false
		steps = append(steps, tlsConfigStep("Let ports 443 and 80 go: the proxy takes them", tc), tlsRestartStep())
	}
	before, _ := os.ReadFile(caddyConfigPath())
	start := cmdStep(caddyUnit, "Start the proxy now and at every boot", []string{"systemctl", "enable", "--now", caddyUnit})
	start.OnFailure = "warn"
	subjects, _ := proxyLocalSubjects(next, currentTLSNames().list())
	steps = append(steps, planStep{Kind: "create", Target: proxyLocalCertPath(),
		Summary: "Issue the certificate of the local names from the local authority (" + strings.Join(subjects, ", ") + ")",
		run:     func() (string, error) { _, err := ensureProxyLocalCert(subjects, time.Now()); return "", err }})
	steps = append(steps,
		proxyStateStep("Turn the built-in proxy on", next),
		planStep{Kind: "update", Target: caddyConfigPath(), Summary: "Write the proxy's configuration",
			Diff: unifiedDiff(caddyConfigPath(), string(before), string(cfg)),
			run:  func() (string, error) { return "", writeFileAtomic(caddyConfigPath(), cfg, 0o644) }},
		firewallRefreshStep("Let ports 443 and 80 through HSI's firewall"),
		start,
	)
	return &opPlan{Op: "proxy.enable", Observed: proxyObserved(), Steps: steps}, nil
}

func planProxyDisable(json.RawMessage) (*opPlan, *fsError) {
	s := loadProxyState()
	if !s.Enabled {
		return nil, &fsError{Code: "ENOOP", Message: "The built-in proxy is already off"}
	}
	next := s
	next.Enabled = false
	stop := cmdStep(caddyUnit, "Stop the proxy and no longer start it at boot", []string{"systemctl", "disable", "--now", caddyUnit})
	stop.OnFailure = "warn"
	return &opPlan{Op: "proxy.disable", Observed: proxyObserved(), Steps: []planStep{
		stop,
		proxyStateStep("Turn the built-in proxy off (the apps' names are kept)", next),
		firewallRefreshStep("Close ports 443 and 80 in HSI's firewall"),
	}}, nil
}

func planProxySettings(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		DashboardDomain string `json:"dashboardDomain"`
		AcmeEmail       string `json:"acmeEmail"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	domain, email, err := proxySettings(req.DashboardDomain, req.AcmeEmail)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	s := loadProxyState()
	next := s
	next.DashboardDomain, next.AcmeEmail = domain, email
	if _, err := validateRoutes(next.Routes, domain, currentTLSNames().list()); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	steps := []planStep{proxyStateStep("Save the proxy's settings", next)}
	if s.Enabled {
		steps = append(steps, planStep{Kind: "run", Target: caddyConfigPath(), Summary: "Apply them to the running proxy",
			run: func() (string, error) { return "", applyCaddyConfig(next) }})
	}
	return &opPlan{Op: "proxy.settings", Observed: proxyObserved(), Steps: steps}, nil
}

// proxySettings checks and normalizes the dashboard's name and the ACME email.
func proxySettings(dashboardDomain, acmeEmail string) (string, string, error) {
	domain := normalizeHost(dashboardDomain)
	if domain != "" && !validHostname(domain) {
		return "", "", fmt.Errorf("%q is not a valid name", dashboardDomain)
	}
	email := strings.TrimSpace(acmeEmail)
	if email != "" {
		if a, err := mail.ParseAddress(email); err != nil || a.Address != email {
			return "", "", fmt.Errorf("%q is not an email address", acmeEmail)
		}
	}
	return domain, email, nil
}

// proxyRefreshStep follows a change of how the dashboard is served (its
// scheme or certificate names) in the proxy's configuration.
func proxyRefreshStep() []planStep {
	if !loadProxyState().Enabled {
		return nil
	}
	return []planStep{{Kind: "run", Target: caddyConfigPath(), Summary: "Update the built-in proxy", OnFailure: "warn",
		run: func() (string, error) { return "", applyCaddyConfig(loadProxyState()) }}}
}

// applyProxyRoutes stores the routes sent by the backend and applies them
// when the proxy is on. On any failure the previous routes and configuration
// stay, and the error is kept for the status.
func applyProxyRoutes(raw json.RawMessage) map[string]any {
	var req struct {
		Routes []proxyRoute `json:"routes"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return map[string]any{"applied": false, "error": err.Error()}
	}
	s := loadProxyState()
	fail := func(err error) map[string]any {
		s.LastError = err.Error()
		_ = saveProxyState(s)
		return map[string]any{"applied": false, "error": err.Error()}
	}
	routes, err := validateRoutes(req.Routes, s.DashboardDomain, currentTLSNames().list())
	if err != nil {
		return fail(err)
	}
	next := s
	next.Routes = routes
	next.LastError = ""
	if next.Enabled {
		if err := applyCaddyConfig(next); err != nil {
			return fail(err)
		}
	}
	if err := saveProxyState(next); err != nil {
		return map[string]any{"applied": false, "error": err.Error()}
	}
	return map[string]any{"applied": true}
}

func handleProxyRoutes(nc *nats.Conn, msg *nats.Msg) {
	replyOk(nc, msg.Reply, applyProxyRoutes(msg.Data))
}

func handleProxyStatus(nc *nats.Conn, msg *nats.Msg) {
	s := loadProxyState()
	replyOk(nc, msg.Reply, map[string]any{
		"available": caddyInstalled(), "enabled": s.Enabled, "active": s.Enabled && caddyActive(),
		"dashboardDomain": s.DashboardDomain, "acmeEmail": s.AcmeEmail, "routes": s.Routes, "lastError": s.LastError,
	})
}

// refreshProxyOnStart regenerates the configuration when the worker starts:
// the server's addresses or the dashboard's mode may have changed meanwhile.
func refreshProxyOnStart() {
	s := loadProxyState()
	if !s.Enabled {
		return
	}
	cfg, err := renderCaddyConfig(s)
	if err != nil {
		return
	}
	if cur, _ := os.ReadFile(caddyConfigPath()); string(cur) == string(cfg) {
		// Same configuration: the certificate may still be due.
		if err := refreshProxyCert(time.Now()); err != nil {
			s.LastError = err.Error()
			_ = saveProxyState(s)
		}
		return
	}
	if err := applyCaddyConfig(s); err != nil {
		s.LastError = err.Error()
		_ = saveProxyState(s)
	}
}

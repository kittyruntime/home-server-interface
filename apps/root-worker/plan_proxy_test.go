package main

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// stubProxy isolates the proxy's files, the TLS directory, the Caddy binary
// and the commands; it returns the commands run.
func stubProxy(t *testing.T, withBinary bool) *[][]string {
	t.Helper()
	stubTLS(t)
	dir := t.TempDir()
	t.Setenv("HSI_CADDY_DIR", filepath.Join(dir, "caddy"))
	bin := filepath.Join(dir, "caddy-bin")
	if withBinary {
		_ = os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755)
	}
	t.Setenv("HSI_CADDY_BIN", bin)
	oldFw := firewallConfigPath
	firewallConfigPath = filepath.Join(dir, "firewall.json")
	oldHolder, oldGroup := portHolder, proxyCertGroup
	portHolder = func(int) string { return "" }
	proxyCertGroup = func() (int, error) { return os.Getgid(), nil }
	ran := &[][]string{}
	oldRun := runArgv
	runArgv = func(argv []string) ([]byte, error) { *ran = append(*ran, argv); return nil, nil }
	t.Cleanup(func() { runArgv, portHolder, firewallConfigPath, proxyCertGroup = oldRun, oldHolder, oldFw, oldGroup })
	return ran
}

func hasCommand(ran [][]string, want ...string) bool {
	for _, argv := range ran {
		if slices.Equal(argv, want) {
			return true
		}
	}
	return false
}

func TestProxyEnableTurnsStandardPortsOff(t *testing.T) {
	ran := stubProxy(t, true)
	_ = saveTLSConfig(tlsConfig{Mode: "local", Port: 9001, StandardPorts: true})
	portHolder = func(int) string { return "the process node" }
	p := planFor(t, "proxy.enable", map[string]any{})

	var kinds []string
	for _, s := range p.Steps {
		kinds = append(kinds, s.Target)
	}
	if !strings.Contains(p.Steps[0].Diff, `"standardPorts": false`) || p.Steps[1].Command == nil {
		t.Fatalf("standard ports off and the server restarted first: %v", kinds)
	}
	last := p.Steps[len(p.Steps)-1]
	if !slices.Equal(last.Command, []string{"systemctl", "enable", "--now", "hsi-caddy.service"}) || last.OnFailure != "warn" {
		t.Fatalf("Caddy started last, its failure only warns (systemd retries once the ports are free): %+v", last)
	}
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("plan failed")
	}
	if !loadProxyState().Enabled || loadTLSConfig().StandardPorts {
		t.Fatal("proxy on, HSI off the standard ports")
	}
	if _, err := os.Stat(caddyConfigPath()); err != nil {
		t.Fatal("caddy.json written")
	}
	if !hasCommand(*ran, "systemctl", "enable", "--now", "hsi-caddy.service") {
		t.Fatalf("unit started: %v", *ran)
	}
	if _, ferr := buildPlan("proxy.enable", []byte("{}")); ferr == nil || ferr.Code != "ENOOP" {
		t.Fatal("already on")
	}
}

func TestProxyEnableRefusesForeignHolder(t *testing.T) {
	stubProxy(t, true)
	_ = saveTLSConfig(tlsConfig{Mode: "local", Port: 9001})
	portHolder = func(port int) string {
		if port == 443 {
			return "the container npm"
		}
		return ""
	}
	_, ferr := buildPlan("proxy.enable", []byte("{}"))
	if ferr == nil || ferr.Message != "Port 443 is used by the container npm: free it first" {
		t.Fatalf("%v", ferr)
	}
}

func TestProxyEnableRefusesWithoutBinary(t *testing.T) {
	stubProxy(t, false)
	if _, ferr := buildPlan("proxy.enable", []byte("{}")); ferr == nil || !strings.Contains(ferr.Message, "installer") {
		t.Fatalf("%v", ferr)
	}
}

func TestProxyDisable(t *testing.T) {
	ran := stubProxy(t, true)
	_ = saveProxyState(proxyState{Enabled: true, Routes: []proxyRoute{{Domain: "a.lan", Port: 8080, App: "a"}}})
	p := planFor(t, "proxy.disable", map[string]any{})
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("plan failed")
	}
	s := loadProxyState()
	if s.Enabled || len(s.Routes) != 1 {
		t.Fatalf("off, routes kept: %+v", s)
	}
	if !hasCommand(*ran, "systemctl", "disable", "--now", "hsi-caddy.service") {
		t.Fatalf("unit stopped: %v", *ran)
	}
	if _, ferr := buildPlan("proxy.disable", []byte("{}")); ferr == nil || ferr.Code != "ENOOP" {
		t.Fatal("already off")
	}
}

func TestProxySettings(t *testing.T) {
	ran := stubProxy(t, true)
	_ = saveProxyState(proxyState{Enabled: true})
	_ = os.MkdirAll(proxyDir(), 0o755)
	p := planFor(t, "proxy.settings", map[string]any{"dashboardDomain": " HSI.Example.com. ", "acmeEmail": "me@example.com"})
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("plan failed")
	}
	if s := loadProxyState(); s.DashboardDomain != "hsi.example.com" || s.AcmeEmail != "me@example.com" {
		t.Fatalf("%+v", s)
	}
	b, _ := os.ReadFile(caddyConfigPath())
	if !strings.Contains(string(b), "hsi.example.com") || !hasCommand(*ran, caddyBin(), "reload", "--config", caddyConfigPath(), "--address", "unix/"+caddyAdminSocket, "--force") {
		t.Fatalf("config rewritten and reloaded: %v", *ran)
	}
	for _, in := range []string{`{"dashboardDomain":"bad name","acmeEmail":""}`, `{"dashboardDomain":"","acmeEmail":"not an email"}`} {
		if _, ferr := buildPlan("proxy.settings", []byte(in)); ferr == nil {
			t.Fatalf("accepted %s", in)
		}
	}
}

func TestStandardPortsRefusedWhileProxyOn(t *testing.T) {
	stubProxy(t, true)
	_ = saveTLSConfig(tlsConfig{Mode: "local", Port: 9001})
	_ = saveProxyState(proxyState{Enabled: true})
	_, ferr := buildPlan("tls.standardPorts", []byte(`{"enabled":true}`))
	if ferr == nil || !strings.Contains(ferr.Message, "the built-in proxy holds ports 443 and 80") {
		t.Fatalf("%v", ferr)
	}
}

func TestFirewallOpensStandardPortsForProxy(t *testing.T) {
	stubProxy(t, true)
	_ = saveTLSConfig(tlsConfig{Mode: "local", Port: 9001})
	_ = saveProxyState(proxyState{Enabled: true})
	got := firewallHsiPorts()
	for _, p := range []int{9001, 443, 80} {
		if !slices.Contains(got, p) {
			t.Fatalf("%v lacks %d", got, p)
		}
	}
}

func proxyRoutesReply(t *testing.T, routes []proxyRoute) map[string]any {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{"routes": routes})
	out, _ := json.Marshal(applyProxyRoutes(raw))
	var m map[string]any
	_ = json.Unmarshal(out, &m)
	return m
}

func TestProxyRoutesRejectsAndKeepsConfig(t *testing.T) {
	stubProxy(t, true)
	_ = saveProxyState(proxyState{Enabled: true})
	if r := proxyRoutesReply(t, []proxyRoute{{Domain: "a.lan", Port: 8080, TLS: true, App: "a"}}); r["applied"] != true {
		t.Fatalf("first sync: %v", r)
	}
	before, _ := os.ReadFile(caddyConfigPath())
	stateBefore, _ := os.ReadFile(proxyStatePath())
	r := proxyRoutesReply(t, []proxyRoute{{Domain: "b.lan", Port: 1, App: "x"}, {Domain: "B.lan", Port: 2, App: "y"}})
	if r["applied"] != false || !strings.Contains(r["error"].(string), "x") {
		t.Fatalf("duplicate: %v", r)
	}
	after, _ := os.ReadFile(caddyConfigPath())
	if string(before) != string(after) {
		t.Fatal("caddy.json unchanged")
	}
	if s := loadProxyState(); len(s.Routes) != 1 || s.LastError == "" {
		t.Fatalf("routes kept, error recorded: %+v (was %s)", s, stateBefore)
	}
}

func TestProxyRoutesRestoresConfigWhenCaddyRefuses(t *testing.T) {
	stubProxy(t, true)
	_ = saveProxyState(proxyState{Enabled: true})
	proxyRoutesReply(t, []proxyRoute{{Domain: "a.lan", Port: 8080, TLS: true, App: "a"}})
	before, _ := os.ReadFile(caddyConfigPath())
	runArgv = func(argv []string) ([]byte, error) {
		if len(argv) > 1 && argv[1] == "reload" {
			return []byte("caddy responded with error: HTTP 400"), errors.New("exit status 1")
		}
		return nil, nil
	}
	r := proxyRoutesReply(t, []proxyRoute{{Domain: "c.lan", Port: 9090, TLS: true, App: "c"}})
	if r["applied"] != false || !strings.Contains(r["error"].(string), "HTTP 400") {
		t.Fatalf("%v", r)
	}
	after, _ := os.ReadFile(caddyConfigPath())
	if string(before) != string(after) || loadProxyState().Routes[0].Domain != "a.lan" {
		t.Fatal("previous config and routes restored")
	}
}

func TestProxyRoutesWhileOffOnlyStores(t *testing.T) {
	ran := stubProxy(t, true)
	if r := proxyRoutesReply(t, []proxyRoute{{Domain: "a.lan", Port: 8080, App: "a"}}); r["applied"] != true {
		t.Fatalf("%v", r)
	}
	if len(*ran) != 0 || len(loadProxyState().Routes) != 1 {
		t.Fatalf("stored, nothing run: %v", *ran)
	}
}

func TestProxyEnableIssuesTheLocalCertificate(t *testing.T) {
	stubProxy(t, true)
	_ = saveTLSConfig(tlsConfig{Mode: "off", Port: 9001})
	_ = saveProxyState(proxyState{Routes: []proxyRoute{{Domain: "jellyfin.lan", Port: 8096, TLS: true, App: "jellyfin"}}})
	p := planFor(t, "proxy.enable", map[string]any{})
	if _, ok, _ := p.execute(); !ok {
		t.Fatal("plan failed")
	}
	crt := readLeaf(t, filepath.Join(proxyDir(), "local.crt"))
	if !slices.Contains(crt.DNSNames, "jellyfin.lan") || !slices.Contains(crt.DNSNames, "nas") {
		t.Fatalf("local names covered: %v", crt.DNSNames)
	}
	st, err := os.Stat(filepath.Join(proxyDir(), "local.key"))
	if err != nil || st.Mode().Perm() != 0o640 {
		t.Fatalf("key readable by the proxy's group only: %v %v", st, err)
	}
	cfg, _ := os.ReadFile(caddyConfigPath())
	if strings.Contains(string(cfg), "ca.key") || strings.Contains(string(cfg), `"pki"`) {
		t.Fatal("Caddy never gets the authority's key")
	}
}

func TestProxyLocalCertReissuedOnlyWhenNamesChange(t *testing.T) {
	stubProxy(t, true)
	now := time.Now()
	if changed, err := ensureProxyLocalCert([]string{"a.lan", "192.168.1.48"}, now); err != nil || !changed {
		t.Fatalf("first issue: %v %v", changed, err)
	}
	if changed, _ := ensureProxyLocalCert([]string{"192.168.1.48", "a.lan"}, now); changed {
		t.Fatal("same names: kept")
	}
	if changed, _ := ensureProxyLocalCert([]string{"a.lan", "b.lan", "192.168.1.48"}, now); !changed {
		t.Fatal("new name: reissued")
	}
	if changed, _ := ensureProxyLocalCert([]string{"a.lan", "b.lan", "192.168.1.48"}, now.Add(serverLifetime-10*24*time.Hour)); !changed {
		t.Fatal("expiring: reissued")
	}
}

func readLeaf(t *testing.T, path string) *x509.Certificate {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	blk, _ := pem.Decode(b)
	c, err := x509.ParseCertificate(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestProxyStartRenewsAnExpiringCertificate(t *testing.T) {
	stubProxy(t, true)
	s := proxyState{Enabled: true, Routes: []proxyRoute{{Domain: "a.lan", Port: 8080, TLS: true, App: "a"}}}
	_ = saveProxyState(s)
	subjects, _ := proxyLocalSubjects(s, currentTLSNames().list())
	if _, err := ensureProxyLocalCert(subjects, time.Now().Add(-serverLifetime+5*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	cfg, _ := renderCaddyConfig(s)
	_ = writeFileAtomic(caddyConfigPath(), cfg, 0o644)
	refreshProxyOnStart()
	if c := readLeaf(t, proxyLocalCertPath()); time.Until(c.NotAfter) < 300*24*time.Hour {
		t.Fatalf("the certificate expiring in 5 days was not renewed at start: %v", c.NotAfter)
	}
}

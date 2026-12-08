package main

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// ── Built-in reverse proxy: state and Caddy configuration ────────────────────
// Caddy (downloaded by install.sh, run by hsi-caddy.service) holds ports 443
// and 80 when the proxy is on. proxy.json is HSI's state (settings and the
// routes derived from the apps' port domains); caddy.json is generated from
// it and is never edited by hand. The previous release ignores both files.

const (
	caddyAdminSocket = "/run/hsi-caddy/admin.sock"
	// systemd's LoadCredential gives the service a private copy of the local
	// authority's key; the key file itself keeps its root-only mode.
	caddyCAKeyPath = "/run/credentials/hsi-caddy.service/ca.key"
	caddyCAID      = "hsi"
)

type proxyRoute struct {
	Domain  string `json:"domain"`
	Port    int    `json:"port"`
	TLS     bool   `json:"tls"`
	LocalCA bool   `json:"localCa"`
	App     string `json:"app"`
}

type proxyState struct {
	Enabled         bool         `json:"enabled"`
	DashboardDomain string       `json:"dashboardDomain"`
	AcmeEmail       string       `json:"acmeEmail"`
	Routes          []proxyRoute `json:"routes"`
	LastError       string       `json:"lastError,omitempty"`
}

func proxyDir() string       { return envOr("HSI_CADDY_DIR", "/var/lib/hsi/caddy") }
func proxyStatePath() string { return filepath.Join(proxyDir(), "proxy.json") }
func caddyConfigPath() string {
	return filepath.Join(proxyDir(), "caddy.json")
}
func caddyBin() string { return envOr("HSI_CADDY_BIN", "/usr/local/lib/hsi/caddy") }

func loadProxyState() proxyState {
	var s proxyState
	if b, err := os.ReadFile(proxyStatePath()); err == nil {
		if json.Unmarshal(b, &s) != nil {
			s = proxyState{}
		}
	}
	if s.Routes == nil {
		s.Routes = []proxyRoute{}
	}
	return s
}

func saveProxyState(s proxyState) error {
	if s.Routes == nil {
		s.Routes = []proxyRoute{}
	}
	b, _ := json.MarshalIndent(s, "", "  ")
	return writeFileAtomic(proxyStatePath(), append(b, '\n'), 0o644)
}

func normalizeHost(h string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(h)), ".")
}

var reDomainName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)

func validHostname(h string) bool { return len(h) <= 253 && reDomainName.MatchString(h) }

// isLocalName: names only reachable on the LAN get a certificate from the
// local authority; Let's Encrypt cannot validate them.
func isLocalName(host string) bool {
	h := normalizeHost(host)
	if net.ParseIP(strings.Trim(h, "[]")) != nil || !strings.Contains(h, ".") {
		return true
	}
	for _, suffix := range []string{".lan", ".local", ".home.arpa", ".internal"} {
		if strings.HasSuffix(h, suffix) {
			return true
		}
	}
	return false
}

// validateRoutes returns the routes with normalized domains, or the first
// problem found, naming the apps involved.
func validateRoutes(routes []proxyRoute, dashboardDomain string) ([]proxyRoute, error) {
	dash := normalizeHost(dashboardDomain)
	seen := map[string]string{}
	out := make([]proxyRoute, 0, len(routes))
	for _, r := range routes {
		r.Domain = normalizeHost(r.Domain)
		if !validHostname(r.Domain) {
			return nil, fmt.Errorf("%q (app %s) is not a valid name", r.Domain, r.App)
		}
		if r.Port < 1 || r.Port > 65535 {
			return nil, fmt.Errorf("port %d of the app %s is out of range", r.Port, r.App)
		}
		if dash != "" && r.Domain == dash {
			return nil, fmt.Errorf("%s (app %s) is the dashboard's name", r.Domain, r.App)
		}
		if other, ok := seen[r.Domain]; ok {
			return nil, fmt.Errorf("%s is used by both %s and %s", r.Domain, other, r.App)
		}
		seen[r.Domain] = r.App
		out = append(out, r)
	}
	return out, nil
}

func proxyHandler(dial string, tlsUpstream bool) map[string]any {
	h := map[string]any{"handler": "reverse_proxy", "upstreams": []any{map[string]any{"dial": dial}}}
	if tlsUpstream {
		// Loopback only: the dashboard's own certificate does not name 127.0.0.1
		// when it was imported.
		h["transport"] = map[string]any{"protocol": "http", "tls": map[string]any{"insecure_skip_verify": true}}
	}
	return h
}

func hostRoute(hosts []string, handler map[string]any) map[string]any {
	return map[string]any{
		"match":    []any{map[string]any{"host": hosts}},
		"handle":   []any{handler},
		"terminal": true,
	}
}

// buildCaddyConfig renders caddy.json. ownNames are the server's own names and
// addresses, on which the dashboard is served besides DashboardDomain.
func buildCaddyConfig(s proxyState, t tlsConfig, ownNames []string) ([]byte, error) {
	routes, err := validateRoutes(s.Routes, s.DashboardDomain)
	if err != nil {
		return nil, err
	}
	dashHosts := []string{}
	if d := normalizeHost(s.DashboardDomain); d != "" {
		if !validHostname(d) {
			return nil, fmt.Errorf("%q is not a valid name for the dashboard", d)
		}
		dashHosts = append(dashHosts, d)
	}
	for _, n := range ownNames {
		if n = normalizeHost(n); n != "" && !slices.Contains(dashHosts, n) {
			dashHosts = append(dashHosts, n)
		}
	}

	var httpsRoutes, httpRoutes []any
	var local, public []string
	for _, r := range routes {
		route := hostRoute([]string{r.Domain}, proxyHandler(fmt.Sprintf("127.0.0.1:%d", r.Port), false))
		if !r.TLS {
			httpRoutes = append(httpRoutes, route)
			continue
		}
		httpsRoutes = append(httpsRoutes, route)
		if r.LocalCA || isLocalName(r.Domain) {
			local = append(local, r.Domain)
		} else {
			public = append(public, r.Domain)
		}
	}
	if len(dashHosts) > 0 {
		httpsRoutes = append(httpsRoutes, hostRoute(dashHosts, proxyHandler(fmt.Sprintf("127.0.0.1:%d", t.Port), tlsOn(t))))
		for _, h := range dashHosts {
			if isLocalName(h) {
				local = append(local, h)
			} else {
				public = append(public, h)
			}
		}
	}
	sort.Strings(local)
	sort.Strings(public)

	servers := map[string]any{}
	if len(httpsRoutes) > 0 {
		servers["https"] = map[string]any{"listen": []string{":443"}, "routes": httpsRoutes}
	}
	// Plain routes; Caddy adds the HTTPS redirects of the other names here.
	servers["http"] = map[string]any{"listen": []string{":80"}, "routes": orEmpty(httpRoutes)}

	var policies []any
	if len(local) > 0 {
		policies = append(policies, map[string]any{
			"subjects": local,
			"issuers":  []any{map[string]any{"module": "internal", "ca": caddyCAID}},
		})
	}
	if len(public) > 0 {
		acme := map[string]any{"module": "acme"}
		if s.AcmeEmail != "" {
			acme["email"] = s.AcmeEmail
		}
		policies = append(policies, map[string]any{"subjects": public, "issuers": []any{acme}})
	}

	apps := map[string]any{
		"http": map[string]any{"servers": servers},
		"pki": map[string]any{"certificate_authorities": map[string]any{
			caddyCAID: map[string]any{
				"name":          "HSI local authority",
				"install_trust": false,
				"root": map[string]any{
					"certificate": filepath.Join(tlsDir(), "ca.crt"),
					"private_key": caddyCAKeyPath,
				},
			},
		}},
	}
	if len(policies) > 0 {
		apps["tls"] = map[string]any{"automation": map[string]any{"policies": policies}}
	}
	cfg := map[string]any{
		"admin": map[string]any{"listen": "unix/" + caddyAdminSocket},
		"apps":  apps,
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

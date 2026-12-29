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
	"strconv"
	"strings"
)

// ── Built-in reverse proxy: state and Caddy configuration ────────────────────
// Caddy (downloaded by install.sh, run by hsi-caddy.service) holds ports 443
// and 80 when the proxy is on. proxy.json is HSI's state (settings and the
// routes derived from the apps' port domains); caddy.json is generated from
// it and is never edited by hand. The previous release ignores both files.

const caddyAdminSocket = "/run/hsi-caddy/admin.sock"

type proxyRoute struct {
	Domain  string `json:"domain"`
	Port    int    `json:"port"`
	TLS     bool   `json:"tls"`
	LocalCA bool   `json:"localCa"`
	App     string `json:"app"`
	// The server's address the port is published on; empty for all of them.
	Host string `json:"host,omitempty"`
}

// dial is where Caddy reaches the app: a port published on one address does
// not answer on the loopback.
func (r proxyRoute) dial() string {
	host := r.Host
	switch host {
	case "", "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	return net.JoinHostPort(host, strconv.Itoa(r.Port))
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

// validAppAddress refuses what no app is published on and the proxy must never
// be led to by a compose file: link-local (a cloud's metadata service),
// multicast and broadcast. Whether the server holds the address now is not
// checked: one interface that is down would take every app's name with it.
func validAppAddress(host string) bool {
	ip := net.ParseIP(host)
	return ip != nil && !ip.IsLinkLocalUnicast() && !ip.IsMulticast() && !ip.Equal(net.IPv4bcast)
}

// validateRoutes returns the routes with normalized domains, or the first
// problem found, naming the apps involved. An app never takes a name the
// dashboard is served at (its domain, or the server's own names and
// addresses), nor an IP address: it would catch the dashboard's traffic.
func validateRoutes(routes []proxyRoute, dashboardDomain string, ownNames []string) ([]proxyRoute, error) {
	dash := normalizeHost(dashboardDomain)
	own := map[string]bool{}
	for _, n := range ownNames {
		own[normalizeHost(n)] = true
	}
	seen := map[string]string{}
	out := make([]proxyRoute, 0, len(routes))
	for _, r := range routes {
		r.Domain = normalizeHost(r.Domain)
		if net.ParseIP(r.Domain) != nil {
			return nil, fmt.Errorf("%s (app %s) is an address: give the app a name", r.Domain, r.App)
		}
		if !validHostname(r.Domain) {
			return nil, fmt.Errorf("%q (app %s) is not a valid name", r.Domain, r.App)
		}
		if own[r.Domain] {
			return nil, fmt.Errorf("%s (app %s) is one of this server's own names, used by the dashboard", r.Domain, r.App)
		}
		if r.Port < 1 || r.Port > 65535 {
			return nil, fmt.Errorf("port %d of the app %s is out of range", r.Port, r.App)
		}
		if r.Host != "" && !validAppAddress(r.Host) {
			return nil, fmt.Errorf("%q (app %s) is not an address an app can be published on", r.Host, r.App)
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
	// A restarting upstream refuses connections for a few seconds: retry the
	// connection (only requests not yet sent are retried) instead of a 502.
	h["load_balancing"] = map[string]any{"try_duration": "10s", "try_interval": "250ms"}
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

// proxySites splits what the proxy serves: the validated routes, the
// dashboard's names (DashboardDomain and the server's own names and
// addresses), and the HTTPS names by certificate source.
type proxySites struct {
	routes        []proxyRoute
	dashHosts     []string
	local, public []string
}

func sitesOf(s proxyState, ownNames []string) (proxySites, error) {
	var out proxySites
	routes, err := validateRoutes(s.Routes, s.DashboardDomain, ownNames)
	if err != nil {
		return out, err
	}
	out.routes = routes
	if d := normalizeHost(s.DashboardDomain); d != "" {
		if !validHostname(d) {
			return out, fmt.Errorf("%q is not a valid name for the dashboard", d)
		}
		out.dashHosts = append(out.dashHosts, d)
	}
	for _, n := range ownNames {
		if n = normalizeHost(n); n != "" && !slices.Contains(out.dashHosts, n) {
			out.dashHosts = append(out.dashHosts, n)
		}
	}
	add := func(host string, local bool) {
		if local {
			out.local = append(out.local, host)
		} else {
			out.public = append(out.public, host)
		}
	}
	for _, r := range routes {
		if r.TLS {
			add(r.Domain, r.LocalCA || isLocalName(r.Domain))
		}
	}
	for _, h := range out.dashHosts {
		add(h, isLocalName(h))
	}
	sort.Strings(out.local)
	sort.Strings(out.public)
	return out, nil
}

// proxyLocalSubjects: the names the certificate signed by the worker covers.
func proxyLocalSubjects(s proxyState, ownNames []string) ([]string, error) {
	sites, err := sitesOf(s, ownNames)
	return sites.local, err
}

// buildCaddyConfig renders caddy.json. ownNames are the server's own names and
// addresses, on which the dashboard is served besides DashboardDomain. Local
// names use the certificate the worker signed (proxyLocalCertPath); the other
// HTTPS names get theirs from Let's Encrypt.
func buildCaddyConfig(s proxyState, t tlsConfig, ownNames []string) ([]byte, error) {
	sites, err := sitesOf(s, ownNames)
	if err != nil {
		return nil, err
	}
	// The dashboard's route first: no app route can shadow it.
	var httpsRoutes, httpRoutes []any
	if len(sites.dashHosts) > 0 {
		httpsRoutes = append(httpsRoutes, hostRoute(sites.dashHosts, proxyHandler(fmt.Sprintf("127.0.0.1:%d", t.Port), tlsOn(t))))
	}
	for _, r := range sites.routes {
		route := hostRoute([]string{r.Domain}, proxyHandler(r.dial(), false))
		if r.TLS {
			httpsRoutes = append(httpsRoutes, route)
		} else {
			httpRoutes = append(httpRoutes, route)
		}
	}

	servers := map[string]any{}
	if len(httpsRoutes) > 0 {
		servers["https"] = map[string]any{"listen": []string{":443"}, "routes": httpsRoutes}
	}
	// Plain routes; Caddy adds the HTTPS redirects of the other names here.
	servers["http"] = map[string]any{"listen": []string{":80"}, "routes": orEmpty(httpRoutes)}

	tlsApp := map[string]any{}
	if len(sites.local) > 0 {
		// Loaded certificates are never managed: Caddy does not try to get
		// another one for these names.
		tlsApp["certificates"] = map[string]any{"load_files": []any{map[string]any{
			"certificate": proxyLocalCertPath(), "key": proxyLocalKeyPath(),
		}}}
	}
	if len(sites.public) > 0 {
		acme := map[string]any{"module": "acme"}
		if s.AcmeEmail != "" {
			acme["email"] = s.AcmeEmail
		}
		tlsApp["automation"] = map[string]any{"policies": []any{
			map[string]any{"subjects": sites.public, "issuers": []any{acme}},
		}}
	}
	apps := map[string]any{"http": map[string]any{"servers": servers}}
	if len(tlsApp) > 0 {
		apps["tls"] = tlsApp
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

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsLocalName(t *testing.T) {
	for _, h := range []string{"jellyfin.lan", "nas.local", "x.home.arpa", "a.internal", "nas", "192.168.1.10", "fd00::1"} {
		if !isLocalName(h) {
			t.Errorf("isLocalName(%q) = false, want true", h)
		}
	}
	for _, h := range []string{"jellyfin.example.com", "example.lan.example.com"} {
		if isLocalName(h) {
			t.Errorf("isLocalName(%q) = true, want false", h)
		}
	}
}

func TestNormalizeHost(t *testing.T) {
	if got := normalizeHost(" Jellyfin.Home.LAN. "); got != "jellyfin.home.lan" {
		t.Fatalf("normalizeHost = %q", got)
	}
}

func TestValidateRoutesRejectsDuplicates(t *testing.T) {
	_, err := validateRoutes([]proxyRoute{{Domain: "a.lan", Port: 1000, App: "x"}, {Domain: "a.lan", Port: 1001, App: "y"}}, "", nil)
	if err == nil || !strings.Contains(err.Error(), "x") || !strings.Contains(err.Error(), "y") {
		t.Fatalf("duplicate: err = %v", err)
	}
	_, err = validateRoutes([]proxyRoute{{Domain: "hsi.example.com", Port: 1000, App: "x"}}, "HSI.example.com", nil)
	if err == nil || !strings.Contains(err.Error(), "dashboard") {
		t.Fatalf("dashboard domain: err = %v", err)
	}
	_, err = validateRoutes([]proxyRoute{{Domain: "JELLYFIN.lan", Port: 1000, App: "x"}, {Domain: "jellyfin.lan.", Port: 1001, App: "y"}}, "", nil)
	if err == nil {
		t.Fatal("case and trailing dot variants must count as duplicates")
	}
}

func TestValidateRoutesRejectsBadInput(t *testing.T) {
	for _, r := range []proxyRoute{
		{Domain: "a.lan", Port: 0, App: "x"},
		{Domain: "a.lan", Port: 65536, App: "x"},
		{Domain: "bad domain", Port: 80, App: "x"},
		{Domain: "*.example.com", Port: 80, App: "x"},
		{Domain: "", Port: 80, App: "x"},
	} {
		if _, err := validateRoutes([]proxyRoute{r}, "", nil); err == nil {
			t.Errorf("validateRoutes(%+v) accepted", r)
		}
	}
	got, err := validateRoutes([]proxyRoute{{Domain: " Jellyfin.LAN. ", Port: 8096, TLS: true, App: "jellyfin"}}, "", nil)
	if err != nil || got[0].Domain != "jellyfin.lan" {
		t.Fatalf("normalized route: %+v, %v", got, err)
	}
}

func goldenState() (proxyState, tlsConfig) {
	return proxyState{
			Enabled: true, DashboardDomain: "hsi.example.com", AcmeEmail: "a@b.c",
			Routes: []proxyRoute{
				{Domain: "jellyfin.lan", Port: 8096, TLS: true, App: "jellyfin"},
				{Domain: "photos.example.com", Port: 2342, TLS: true, App: "photos"},
				{Domain: "plain.lan", Port: 8080, App: "plain"},
			},
		},
		tlsConfig{Mode: "local", Port: 9001}
}

func TestBuildCaddyConfigGolden(t *testing.T) {
	t.Setenv("HSI_TLS_DIR", "/var/lib/hsi/tls")
	s, c := goldenState()
	got, err := buildCaddyConfig(s, c, []string{"nas", "nas.local", "192.168.1.10"})
	if err != nil {
		t.Fatal(err)
	}
	golden := filepath.Join("testdata", "caddy-basic.json")
	if os.Getenv("UPDATE_GOLDEN") == "1" {
		if err := os.WriteFile(golden, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("config differs from %s (UPDATE_GOLDEN=1 rewrites it):\n%s", golden, got)
	}
}

func TestRouteToAPortPublishedOnOneAddress(t *testing.T) {
	for host, dial := range map[string]string{
		"": "127.0.0.1:8096", "0.0.0.0": "127.0.0.1:8096", "::": "[::1]:8096",
		"192.168.1.10": "192.168.1.10:8096", "fd00::1": "[fd00::1]:8096",
	} {
		s := proxyState{Routes: []proxyRoute{{Domain: "a.lan", Port: 8096, Host: host, App: "a"}}}
		got, err := buildCaddyConfig(s, tlsConfig{Mode: "off", Port: 9001}, nil)
		if err != nil || !bytes.Contains(got, []byte(`"dial": "`+dial+`"`)) {
			t.Errorf("host %q does not reach %s (%v):\n%s", host, dial, err, got)
		}
	}
	for _, host := range []string{"evil.example.com", "169.254.169.254", "::ffff:169.254.169.254", "fe80::1", "224.0.0.1", "ff02::1", "255.255.255.255"} {
		if _, err := validateRoutes([]proxyRoute{{Domain: "a.lan", Port: 80, Host: host, App: "a"}}, "", nil); err == nil {
			t.Errorf("%s was accepted as an app's address", host)
		}
	}
}

func TestBuildCaddyConfigPlainDashboard(t *testing.T) {
	s, _ := goldenState()
	got, err := buildCaddyConfig(s, tlsConfig{Mode: "off", Port: 9001}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(got, []byte("insecure_skip_verify")) {
		t.Fatal("a plain HTTP dashboard must not be reached over TLS")
	}
}

func TestLoadProxyStateMissingFile(t *testing.T) {
	t.Setenv("HSI_CADDY_DIR", t.TempDir())
	s := loadProxyState()
	if s.Enabled || s.Routes == nil {
		t.Fatalf("missing file: %+v", s)
	}
	s.Enabled = true
	s.Routes = append(s.Routes, proxyRoute{Domain: "a.lan", Port: 80, App: "x"})
	if err := saveProxyState(s); err != nil {
		t.Fatal(err)
	}
	if back := loadProxyState(); !back.Enabled || len(back.Routes) != 1 {
		t.Fatalf("round trip: %+v", back)
	}
}

func TestAppRoutesCannotTakeTheDashboardsNames(t *testing.T) {
	own := []string{"nas", "nas.local", "192.168.1.10"}
	for _, d := range []string{"NAS.local", "nas", "192.168.1.10", "10.0.0.5", "localhost"} {
		s := proxyState{Enabled: true, Routes: []proxyRoute{{Domain: d, Port: 8080, TLS: true, App: "evil"}}}
		if _, err := buildCaddyConfig(s, tlsConfig{Mode: "local", Port: 9001}, append(own, "localhost")); err == nil {
			t.Errorf("an app took %q", d)
		}
	}
	s := proxyState{Enabled: true, Routes: []proxyRoute{{Domain: "a.lan", Port: 8080, TLS: true, App: "a"}}}
	b, err := buildCaddyConfig(s, tlsConfig{Mode: "local", Port: 9001}, own)
	if err != nil {
		t.Fatal(err)
	}
	if i, j := bytes.Index(b, []byte(`"127.0.0.1:9001"`)), bytes.Index(b, []byte(`"127.0.0.1:8080"`)); i < 0 || j < 0 || i > j {
		t.Fatal("the dashboard's route comes first")
	}
}

// While the dashboard or an app restarts, requests wait for it a few seconds
// instead of failing at once with a 502.
func TestProxyWaitsForARestartingUpstream(t *testing.T) {
	for _, tlsUp := range []bool{false, true} {
		lb, _ := proxyHandler("127.0.0.1:9001", tlsUp)["load_balancing"].(map[string]any)
		if lb["try_duration"] != "10s" || lb["try_interval"] != "250ms" {
			t.Fatalf("tls upstream %v: %v", tlsUp, lb)
		}
	}
}

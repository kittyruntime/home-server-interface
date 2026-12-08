package main

import (
	"crypto/x509"
	"encoding/pem"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"time"
)

// ── Built-in reverse proxy: certificate of the local names ───────────────────
// The worker signs one certificate for every local name the proxy serves, from
// the local authority, and hands Caddy only that certificate and its key.
// Caddy never holds a key able to sign: a compromised proxy cannot mint
// certificates the devices trusting the authority would accept.

const proxyRenewBefore = 30 * 24 * time.Hour

func proxyLocalCertPath() string { return filepath.Join(proxyDir(), "local.crt") }
func proxyLocalKeyPath() string  { return filepath.Join(proxyDir(), "local.key") }

// proxyCertGroup: the group Caddy runs as, allowed to read the key.
var proxyCertGroup = func() (int, error) {
	g, err := user.LookupGroup(envOr("HSI_CADDY_GROUP", "hsi-caddy"))
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(g.Gid)
}

func namesOf(subjects []string) tlsNames {
	var n tlsNames
	for _, s := range subjects {
		if ip := net.ParseIP(s); ip != nil {
			n.IPs = append(n.IPs, ip)
		} else {
			n.DNS = append(n.DNS, s)
		}
	}
	return n
}

// ensureProxyLocalCert issues the certificate when it is missing, names
// other subjects, comes from another authority or expires within 30 days. It
// reports whether it issued one.
func ensureProxyLocalCert(subjects []string, now time.Time) (bool, error) {
	want := append([]string{}, subjects...)
	slices.Sort(want)
	if b, err := os.ReadFile(proxyLocalCertPath()); err == nil {
		if blk, _ := pem.Decode(b); blk != nil {
			if c, err := x509.ParseCertificate(blk.Bytes); err == nil && now.Add(proxyRenewBefore).Before(c.NotAfter) &&
				slices.Equal(infoOf(c).Names, want) && infoOf(c).FromAuthority {
				if _, err := os.Stat(proxyLocalKeyPath()); err == nil {
					return false, nil
				}
			}
		}
	}
	cn := "HSI proxy"
	if len(want) > 0 {
		cn = want[0]
	}
	der, kd, err := signLeaf(namesOf(want), cn, now)
	if err != nil {
		return false, err
	}
	gid, err := proxyCertGroup()
	if err != nil {
		return false, err
	}
	// The key first: a certificate never names a key that is not there yet.
	if err := writeFileAtomic(proxyLocalKeyPath(), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kd}), 0o640); err != nil {
		return false, err
	}
	if err := os.Chmod(proxyLocalKeyPath(), 0o640); err != nil {
		return false, err
	}
	if err := os.Chown(proxyLocalKeyPath(), -1, gid); err != nil {
		return false, err
	}
	return true, writeFileAtomic(proxyLocalCertPath(), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
}

// refreshProxyCert renews the certificate of the local names when needed and
// reloads the proxy. The worker runs it every day itself (startProxyCertWatch):
// the dashboard's own renewal only runs in local mode.
func refreshProxyCert(now time.Time) error {
	s := loadProxyState()
	if !s.Enabled {
		return nil
	}
	subjects, err := proxyLocalSubjects(s, currentTLSNames().list())
	if err != nil {
		return err
	}
	changed, err := ensureProxyLocalCert(subjects, now)
	if err != nil || !changed {
		return err
	}
	return applyCaddyConfig(s)
}

// startProxyCertWatch checks the certificate of the local names once a day.
func startProxyCertWatch() {
	go func() {
		t := time.NewTicker(24 * time.Hour)
		defer t.Stop()
		for now := range t.C {
			if err := refreshProxyCert(now); err != nil {
				s := loadProxyState()
				s.LastError = "Renewing the certificate of local names: " + err.Error()
				_ = saveProxyState(s)
			}
		}
	}()
}

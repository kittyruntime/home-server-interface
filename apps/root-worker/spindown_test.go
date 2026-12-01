package main

import (
	"strings"
	"testing"
)

func TestHdparmStandbyValue(t *testing.T) {
	for minutes, want := range map[int]int{0: 0, 10: 120, 20: 240, 30: 241, 60: 242, 120: 244, 300: 250} {
		got, err := hdparmStandby(minutes)
		if err != nil || got != want {
			t.Errorf("hdparmStandby(%d) = %d, %v; want %d", minutes, got, err, want)
		}
	}
	for _, bad := range []int{-1, 5, 25, 45, 330, 1000} {
		if _, err := hdparmStandby(bad); err == nil {
			t.Errorf("hdparmStandby(%d) accepted", bad)
		}
	}
}

func TestRenderSpindownRules(t *testing.T) {
	got := renderSpindownRules(map[string]int{"WD-ABC123": 20, "ZA1B2C": 60, "OFF1": 0}, "/usr/sbin/hdparm")
	if !strings.HasPrefix(got, "# Managed by HSI") {
		t.Fatalf("no header:\n%s", got)
	}
	for _, want := range []string{
		`ENV{ID_SERIAL_SHORT}=="WD-ABC123", RUN+="/usr/sbin/hdparm -S 240 /dev/%k"`,
		`ENV{ID_SERIAL_SHORT}=="ZA1B2C", RUN+="/usr/sbin/hdparm -S 242 /dev/%k"`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in\n%s", want, got)
		}
	}
	if strings.Contains(got, "OFF1") {
		t.Error("a disk that never sleeps got a rule")
	}
	// Sorted, so the file does not change from one write to the next.
	if strings.Index(got, "WD-ABC123") > strings.Index(got, "ZA1B2C") {
		t.Error("rules are not sorted")
	}
	if renderSpindownRules(map[string]int{}, "/usr/sbin/hdparm") != "" {
		t.Error("no disk should give no file")
	}
}

func TestValidSpindownSerial(t *testing.T) {
	for _, ok := range []string{"WD-WCC4N1234567", "S3Z9NB0K123456X", "ZA1B2C_3.4"} {
		if !validSpindownSerial(ok) {
			t.Errorf("%q refused", ok)
		}
	}
	for _, bad := range []string{"", `a"b`, "a b", "x\nRUN", "a,b", strings.Repeat("a", 65)} {
		if validSpindownSerial(bad) {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestParseHdparmState(t *testing.T) {
	for out, want := range map[string]string{
		"\n/dev/sdb:\n drive state is:  standby\n":     "standby",
		"\n/dev/sdb:\n drive state is:  active/idle\n": "active",
		"\n/dev/sdb:\n drive state is:  idle_a\n":      "active",
		"\n/dev/sdb:\n drive state is:  unknown\n":     "unknown",
		"SG_IO: bad/missing sense data\n":              "unknown",
	} {
		if got := parseHdparmState(out); got != want {
			t.Errorf("parseHdparmState(%q) = %q, want %q", out, got, want)
		}
	}
}

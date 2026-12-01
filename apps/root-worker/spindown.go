package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/nats-io/nats.go"
)

// ── Disk standby (spin-down) ─────────────────────────────────────────────────
// A hard disk with a standby delay spins down after that much idle time. HSI
// sets it with hdparm -S and keeps it in a udev rule, so it applies again at
// boot and when the disk is plugged in: /etc/udev/rules.d/69-hsi-spindown.rules,
// one line per disk, by serial number. The choices are kept in
// /etc/hsi/spindown.json. The system disk and SSDs are left alone.

func spindownConfigPath() string { return envOr("HSI_SPINDOWN_CONFIG", "/etc/hsi/spindown.json") }
func spindownRulesPath() string {
	return envOr("HSI_SPINDOWN_RULES", "/etc/udev/rules.d/69-hsi-spindown.rules")
}

// spindownChoices: the delays offered, in minutes (0 never spins down).
var spindownChoices = []int{0, 10, 20, 30, 60, 120, 180, 240, 300}

// hdparmStandby: the hdparm -S value of a delay. 1 to 240 count 5 seconds,
// 241 to 251 count half hours.
func hdparmStandby(minutes int) (int, error) {
	switch {
	case minutes == 0:
		return 0, nil
	case minutes == 10 || minutes == 20:
		return minutes * 12, nil
	case minutes >= 30 && minutes <= 300 && minutes%30 == 0:
		return 240 + minutes/30, nil
	}
	return 0, fmt.Errorf("invalid standby delay %d", minutes)
}

var reSpindownSerial = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// validSpindownSerial: a serial that can go in a udev rule as it is.
func validSpindownSerial(s string) bool { return reSpindownSerial.MatchString(s) }

// renderSpindownRules: the udev rules of the disks given a delay; empty when none.
func renderSpindownRules(cfg map[string]int, hdparm string) string {
	serials := make([]string, 0, len(cfg))
	for s, m := range cfg {
		if m > 0 && validSpindownSerial(s) {
			serials = append(serials, s)
		}
	}
	if len(serials) == 0 {
		return ""
	}
	sort.Strings(serials)
	var b strings.Builder
	b.WriteString("# Managed by HSI root-worker (Storage > Disks > standby). Do not edit; regenerated on every change.\n")
	for _, s := range serials {
		v, _ := hdparmStandby(cfg[s])
		fmt.Fprintf(&b, `ACTION=="add|change", SUBSYSTEM=="block", KERNEL=="sd*", ENV{DEVTYPE}=="disk", ENV{ID_SERIAL_SHORT}==%q, RUN+="%s -S %d /dev/%%k"`+"\n", s, hdparm, v)
	}
	return b.String()
}

// parseHdparmState reads `hdparm -C`: standby, active, or unknown.
func parseHdparmState(out string) string {
	i := strings.Index(out, "drive state is:")
	if i < 0 {
		return "unknown"
	}
	state := strings.TrimSpace(strings.SplitN(out[i+len("drive state is:"):], "\n", 2)[0])
	switch {
	case strings.HasPrefix(state, "standby"), strings.HasPrefix(state, "sleeping"):
		return "standby"
	case strings.HasPrefix(state, "active"), strings.HasPrefix(state, "idle"):
		return "active"
	}
	return "unknown"
}

func loadSpindownConfig() map[string]int {
	cfg := map[string]int{}
	if b, err := os.ReadFile(spindownConfigPath()); err == nil {
		_ = json.Unmarshal(b, &cfg)
	}
	return cfg
}

type spindownDisk struct {
	Name       string `json:"name"`
	Serial     string `json:"serial"`
	Rotational bool   `json:"rotational"`
	System     bool   `json:"system"`
	Minutes    int    `json:"minutes"`
	State      string `json:"state"`
}

// spindownDisks: the whole disks, with what HSI needs to know about them.
var spindownDisks = func() ([]spindownDisk, error) {
	out, err := probe("lsblk", "-J", "-d", "-o", "NAME,TYPE,SERIAL,ROTA").Output()
	if err != nil {
		return nil, errors.New("lsblk failed: " + err.Error())
	}
	var raw struct {
		BlockDevices []struct {
			Name   string      `json:"name"`
			Type   string      `json:"type"`
			Serial interface{} `json:"serial"`
			Rota   interface{} `json:"rota"`
		} `json:"blockdevices"`
	}
	if err := json.Unmarshal(out, &raw); err != nil {
		return nil, err
	}
	sys := systemDeviceNames()
	cfg := loadSpindownConfig()
	var res []spindownDisk
	for _, d := range raw.BlockDevices {
		if d.Type != "disk" {
			continue
		}
		serial := ifaceStr(d.Serial)
		res = append(res, spindownDisk{Name: d.Name, Serial: serial, Rotational: ifaceBool(d.Rota), System: sys[d.Name], Minutes: cfg[serial]})
	}
	return res, nil
}

func hdparmPath() string {
	if p, err := exec.LookPath("hdparm"); err == nil {
		return p
	}
	for _, p := range []string{"/usr/sbin/hdparm", "/sbin/hdparm"} {
		if hostExists(p) {
			return p
		}
	}
	return ""
}

func planDiskSpindown(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Serial  string `json:"serial"`
		Minutes int    `json:"minutes"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	value, err := hdparmStandby(req.Minutes)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	if !validSpindownSerial(req.Serial) {
		return nil, &fsError{Code: "ERR", Message: "this disk has no usable serial number"}
	}
	hdparm := hdparmPath()
	if hdparm == "" {
		return nil, &fsError{Code: "ERR", Message: "hdparm is not installed (sudo apt install hdparm)"}
	}
	disks, err := spindownDisks()
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	var disk *spindownDisk
	for i := range disks {
		if disks[i].Serial == req.Serial {
			disk = &disks[i]
		}
	}
	switch {
	case disk == nil:
		return nil, &fsError{Code: "ENOENT", Message: "no disk with the serial " + req.Serial}
	case disk.System:
		return nil, &fsError{Code: "ERR", Message: "/dev/" + disk.Name + " holds the system: it is never put in standby"}
	case !disk.Rotational && req.Minutes > 0:
		return nil, &fsError{Code: "ERR", Message: "/dev/" + disk.Name + " is not a spinning disk: standby does not apply"}
	}

	cfg := loadSpindownConfig()
	if req.Minutes == 0 {
		delete(cfg, req.Serial)
	} else {
		cfg[req.Serial] = req.Minutes
	}
	cfgBefore, _ := os.ReadFile(spindownConfigPath())
	cfgNext, _ := json.MarshalIndent(cfg, "", "  ")
	cfgNext = append(cfgNext, '\n')
	rulesBefore, _ := os.ReadFile(spindownRulesPath())
	rulesNext := renderSpindownRules(cfg, hdparm)

	var steps []planStep
	steps = append(steps, planStep{Kind: "update", Target: spindownConfigPath(), Summary: "Save the standby delays",
		Diff: unifiedDiff(spindownConfigPath(), string(cfgBefore), string(cfgNext)),
		run: func() (string, error) {
			if err := os.MkdirAll(filepath.Dir(spindownConfigPath()), 0o755); err != nil {
				return "", err
			}
			return "", writeFileAtomic(spindownConfigPath(), cfgNext, 0o644)
		}})
	if string(rulesBefore) != rulesNext {
		if rulesNext == "" {
			steps = append(steps, planStep{Kind: "delete", Target: spindownRulesPath(), Summary: "Remove the udev rule: no disk has a standby delay",
				Diff: unifiedDiff(spindownRulesPath(), string(rulesBefore), ""),
				run: func() (string, error) {
					if err := os.Remove(spindownRulesPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
						return "", err
					}
					return "", nil
				}})
		} else {
			steps = append(steps, planStep{Kind: "update", Target: spindownRulesPath(), Summary: "Keep the delay in a udev rule, applied at boot and when the disk is plugged in",
				Diff: unifiedDiff(spindownRulesPath(), string(rulesBefore), rulesNext),
				run:  func() (string, error) { return "", writeFileAtomic(spindownRulesPath(), []byte(rulesNext), 0o644) }})
		}
		reload := cmdStep("udev", "Reload the udev rules", []string{"udevadm", "control", "--reload"})
		reload.OnFailure = "warn"
		steps = append(steps, reload)
	}
	apply := cmdStep("/dev/"+disk.Name, "Set the delay now: hdparm -S "+strconv.Itoa(value), []string{hdparm, "-S", strconv.Itoa(value), "/dev/" + disk.Name})
	// A USB bridge or a virtual disk may refuse: the rule is kept all the same.
	apply.OnFailure = "warn"
	steps = append(steps, apply)

	p := &opPlan{Op: "disk.spindown", Steps: steps, Observed: map[string]string{"config": string(cfgBefore), "rules": string(rulesBefore)}}
	return p, nil
}

// handleDiskPower: each whole disk, its standby delay and whether it spins now
// (hdparm -C, which never wakes a disk).
func handleDiskPower(nc *nats.Conn, msg *nats.Msg) {
	disks, err := spindownDisks()
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	hdparm := hdparmPath()
	for i := range disks {
		disks[i].State = "unknown"
		if hdparm != "" && disks[i].Rotational {
			out, _ := probe(hdparm, "-C", "/dev/"+disks[i].Name).CombinedOutput()
			disks[i].State = parseHdparmState(string(out))
		}
	}
	if disks == nil {
		disks = []spindownDisk{}
	}
	replyOk(nc, msg.Reply, map[string]any{"disks": disks, "hdparm": hdparm != "", "choices": spindownChoices})
}

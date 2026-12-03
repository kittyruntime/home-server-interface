package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// ── Network bridge (for VMs on the local network) ────────────────────────────
//
// br0 takes the default-route interface as its port and keeps its IPv4
// settings (and its MAC address, so DHCP gives the same address back). The
// change runs under a NetworkManager checkpoint, like network.ipv4: unless it
// is confirmed in time, NetworkManager puts the previous settings back and
// deletes what was added.

const vmBridge = "br0"

// Checkpoint flags: delete the connections and disconnect the devices made
// after it, on rollback.
const nmCheckpointDropNew = 0x04 | 0x08

var hostIfaceMAC = func(dev string) string {
	b, _ := os.ReadFile("/sys/class/net/" + dev + "/address")
	return strings.TrimSpace(string(b))
}

func planNetworkBridge(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Device string `json:"device"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	st := readNetworkStatus()
	if st.Unavailable != "" {
		return nil, &fsError{Code: "EUNAVAILABLE", Message: st.Unavailable}
	}
	if !reNMDevice.MatchString(req.Device) {
		return nil, &fsError{Code: "ERR", Message: "Invalid interface name"}
	}
	if hostExists("/sys/class/net/" + vmBridge) {
		return nil, &fsError{Code: "EEXIST", Message: "The bridge " + vmBridge + " already exists"}
	}
	if h := hostDefaultRoute(); h.Bridge != "" {
		return nil, &fsError{Code: "EEXIST", Message: "The bridge " + h.Bridge + " already holds the server's network"}
	}
	var iface *networkInterface
	for i := range st.Interfaces {
		if st.Interfaces[i].Device == req.Device {
			iface = &st.Interfaces[i]
		}
	}
	if iface == nil || !iface.Managed || iface.UUID == "" {
		return nil, &fsError{Code: "ERR", Message: req.Device + " has no NetworkManager connection HSI can change"}
	}

	add := []string{"nmcli", "connection", "add", "type", "bridge", "ifname", vmBridge, "con-name", vmBridge, "bridge.stp", "no"}
	if mac := hostIfaceMAC(req.Device); mac != "" {
		add = append(add, "bridge.mac-address", mac)
	}
	if iface.Method == "manual" {
		add = append(add, "ipv4.method", "manual", "ipv4.addresses", strings.Join(iface.ConfiguredAddresses, ","))
		if iface.ConfiguredGateway != "" {
			add = append(add, "ipv4.gateway", iface.ConfiguredGateway)
		}
		if len(iface.ConfiguredDNS) > 0 {
			add = append(add, "ipv4.dns", strings.Join(iface.ConfiguredDNS, ","))
		}
	} else {
		add = append(add, "ipv4.method", "auto")
		if len(iface.ConfiguredDNS) > 0 {
			add = append(add, "ipv4.dns", strings.Join(iface.ConfiguredDNS, ","))
		}
	}
	port := "br0-port-" + req.Device
	addPort := []string{"nmcli", "connection", "add", "type", "bridge-slave", "ifname", req.Device, "master", vmBridge, "con-name", port}
	// The old connection stops starting by itself (it would take the
	// interface back at boot); bringing the port up brings br0 up and moves
	// the interface into it.
	keepOff := []string{"nmcli", "connection", "modify", iface.UUID, "connection.autoconnect", "no"}
	up := []string{"nmcli", "connection", "up", port}
	create := []string{"busctl", "call", nmBus, nmPath, nmBus, "CheckpointCreate", "aouu", "0", strconv.Itoa(networkConfirmSeconds), strconv.Itoa(nmCheckpointDropNew)}

	var checkpoint string
	reply := map[string]any{"confirmSeconds": networkConfirmSeconds}
	guarded := func(argv []string) func() (string, error) {
		return func() (string, error) {
			if out, err := runArgv(argv); err != nil {
				_ = nmCheckpointCall("CheckpointRollback", checkpoint)
				return "", cmdError{cmdErrMessage(out, err) + " (previous settings restored)"}
			}
			return "", nil
		}
	}
	steps := []planStep{
		{Kind: "run", Target: "NetworkManager", Command: create,
			Summary: fmt.Sprintf("Save the current network settings; NetworkManager puts them back unless the change is confirmed within %d seconds", networkConfirmSeconds),
			run: func() (string, error) {
				out, err := runArgv(create)
				if err != nil {
					return "", cmdError{cmdErrMessage(out, err)}
				}
				checkpoint, err = parseCheckpoint(string(out))
				reply["checkpoint"] = checkpoint
				reply["expiresAt"] = time.Now().Add(networkConfirmSeconds * time.Second).Unix()
				return "", err
			}},
		{Kind: "run", Target: vmBridge, Command: add, Summary: "Create the bridge " + vmBridge + " with the network settings of " + req.Device, run: guarded(add)},
		{Kind: "run", Target: req.Device, Command: addPort, Summary: "Make " + req.Device + " a port of " + vmBridge, run: guarded(addPort)},
		{Kind: "run", Target: iface.Connection, Command: keepOff, Summary: "Stop starting " + iface.Connection + " by itself: " + req.Device + " belongs to " + vmBridge + " now", run: guarded(keepOff)},
		{Kind: "run", Target: vmBridge, Command: up, Summary: "Bring " + vmBridge + " up with " + req.Device + " (the connection drops for a moment)", run: guarded(up)},
	}
	obs := map[string]string{"method": iface.Method, "addresses": strings.Join(iface.ConfiguredAddresses, ",")}
	return &opPlan{Op: "network.bridge", Steps: steps, Observed: obs, Reply: reply}, nil
}

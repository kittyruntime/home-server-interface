package main

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
)

func bridgeHost(t *testing.T, conn string) {
	t.Helper()
	stubNetworkManager(t, "")
	prevOut, prevR, prevE, prevMAC := hostOutput, hostIPRoute, hostExists, hostIfaceMAC
	t.Cleanup(func() { hostOutput, hostIPRoute, hostExists, hostIfaceMAC = prevOut, prevR, prevE, prevMAC })
	hostOutput = func(name string, args ...string) ([]byte, error) {
		if cmd := name + " " + strings.Join(args, " "); strings.HasSuffix(cmd, "connection show 0c8f0e6a-6b55-4c38-9e1c-2a8c4a7b9f10") && conn != "" {
			return []byte(conn), nil
		}
		return prevOut(name, args...)
	}
	hostIPRoute = func() ([]byte, error) { return []byte(`[{"dev":"eth0"}]`), nil }
	hostExists = func(string) bool { return false }
	hostIfaceMAC = func(string) string { return "52:54:00:12:34:56" }
}

func TestPlanNetworkBridgeUsesCheckpoint(t *testing.T) {
	bridgeHost(t, "")
	p, fe := planNetworkBridge(json.RawMessage(`{"device":"eth0"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	first := strings.Join(p.Steps[0].Command, " ")
	if !strings.Contains(first, "CheckpointCreate aouu 0 "+strconv.Itoa(networkConfirmSeconds)+" 12") {
		t.Errorf("first step = %s", first)
	}
	if p.Reply["confirmSeconds"] != networkConfirmSeconds {
		t.Errorf("reply = %v", p.Reply)
	}
	all := stepLines(p)
	for _, want := range []string{
		"nmcli connection add type bridge ifname br0 con-name br0 bridge.stp no bridge.mac-address 52:54:00:12:34:56 ipv4.method auto",
		"nmcli connection add type bridge-slave ifname eth0 master br0 con-name br0-port-eth0",
		"nmcli connection modify 0c8f0e6a-6b55-4c38-9e1c-2a8c4a7b9f10 connection.autoconnect no",
		"nmcli connection up br0-port-eth0",
	} {
		if !strings.Contains(all, want) {
			t.Errorf("missing %q in\n%s", want, all)
		}
	}
	// The port comes up after the old connection stops starting by itself.
	if strings.Index(all, "connection.autoconnect no") > strings.Index(all, "up br0-port-eth0") {
		t.Errorf("order:\n%s", all)
	}
}

func TestPlanNetworkBridgeCopiesStaticIPv4(t *testing.T) {
	bridgeHost(t, "connection.id:Wired connection 1\nipv4.method:manual\nipv4.addresses:192.168.1.20/24\nipv4.gateway:192.168.1.1\nipv4.dns:192.168.1.1,9.9.9.9\n")
	p, fe := planNetworkBridge(json.RawMessage(`{"device":"eth0"}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if !strings.Contains(stepLines(p), "ipv4.method manual ipv4.addresses 192.168.1.20/24 ipv4.gateway 192.168.1.1 ipv4.dns 192.168.1.1,9.9.9.9") {
		t.Errorf("static settings not carried:\n%s", stepLines(p))
	}
}

func TestPlanNetworkBridgeRefusals(t *testing.T) {
	bridgeHost(t, "")
	if _, fe := planNetworkBridge(json.RawMessage(`{"device":"lo"}`)); fe == nil {
		t.Errorf("an unmanaged interface: accepted")
	}
	hostExists = func(p string) bool { return p == "/sys/class/net/br0" }
	if _, fe := planNetworkBridge(json.RawMessage(`{"device":"eth0"}`)); fe == nil || fe.Code != "EEXIST" {
		t.Errorf("br0 exists: %+v", fe)
	}
	hostExists = func(p string) bool { return p == "/sys/class/net/eth0/bridge" }
	if _, fe := planNetworkBridge(json.RawMessage(`{"device":"eth0"}`)); fe == nil || fe.Code != "EEXIST" {
		t.Errorf("the default route is already on a bridge: %+v", fe)
	}
}

var _ = errors.New

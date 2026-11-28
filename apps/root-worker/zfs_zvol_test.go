package main

import (
	"strings"
	"testing"
)

const zvolList = "tank/vm1\t2147483648\t20480\tnone\t16384\ntank/disks/db\t10737418240\t11000000000\t11000000000\t8192\n"

func TestParseZvols(t *testing.T) {
	z := parseZvols(zvolList)
	if len(z) != 2 || z[0].Name != "tank/vm1" || z[0].Pool != "tank" || z[0].Size != 2147483648 || !z[0].Sparse || z[0].Device != "/dev/zvol/tank/vm1" {
		t.Fatalf("%+v", z)
	}
	if z[1].Sparse || z[1].BlockSize != 8192 {
		t.Errorf("%+v", z[1])
	}
}

// zvolHost: tank with its datasets, the zvols above, and which are in use.
func zvolHost(t *testing.T, inUse map[string]bool, children string) {
	t.Helper()
	stubTankPool(t)
	inner := hostOutput
	hostOutput = func(name string, args ...string) ([]byte, error) {
		j := strings.Join(args, " ")
		switch {
		case name == "zfs" && strings.Contains(j, "-t volume"):
			return []byte(zvolList), nil
		case name == "zfs" && strings.Contains(j, "-t all") && strings.Contains(j, "-r"):
			return []byte(children), nil
		case name == "zfs" && args[0] == "get" && strings.Contains(j, "available"):
			return []byte("5000000000\n"), nil
		}
		return inner(name, args...)
	}
	prev := zvolInUse
	t.Cleanup(func() { zvolInUse = prev })
	zvolInUse = func(name string) string {
		if inUse[name] {
			return "mounted on /mnt/x"
		}
		return ""
	}
}

func TestPlanZvolCreate(t *testing.T) {
	zvolHost(t, nil, "")
	p, fe := planZfsZvolCreate([]byte(`{"name":"tank/vm2","size":1000000000,"sparse":true}`))
	if fe != nil {
		t.Fatal(fe.Message)
	}
	// Rounded up to whole MiB: a size zvol accepts.
	if got := commands(p); got != "zfs create -s -V 1000341504 tank/vm2" {
		t.Errorf("command: %s", got)
	}
	if _, fe := planZfsZvolCreate([]byte(`{"name":"tank/vm2","size":9000000000,"sparse":false}`)); fe == nil || !strings.Contains(fe.Message, "free") {
		t.Errorf("a thick zvol larger than the pool's free space was accepted: %v", fe)
	}
	for in, why := range map[string]string{
		`{"name":"tank/vm1","size":1000000000}`:   "an existing zvol",
		`{"name":"tank/media","size":1000000000}`: "an existing dataset",
		`{"name":"tank","size":1000000000}`:       "a pool name",
		`{"name":"tank/vm2","size":0}`:            "no size",
		`{"name":"tank/nope/vm2","size":1000}`:    "a missing parent",
		`{"name":"tank/../x","size":1000000000}`:  "an invalid name",
	} {
		if _, fe := planZfsZvolCreate([]byte(in)); fe == nil {
			t.Errorf("accepted %s (%s)", in, why)
		}
	}
}

func TestPlanZvolResize(t *testing.T) {
	zvolHost(t, nil, "")
	p, fe := planZfsZvolResize([]byte(`{"name":"tank/vm1","size":3221225472}`))
	if fe != nil || commands(p) != "zfs set volsize=3221225472 tank/vm1" {
		t.Errorf("%v %v", p, fe)
	}
	if _, fe := planZfsZvolResize([]byte(`{"name":"tank/vm1","size":1073741824}`)); fe == nil || !strings.Contains(fe.Message, "grow") {
		t.Errorf("shrinking was accepted: %v", fe)
	}
}

func TestPlanZvolDestroy(t *testing.T) {
	zvolHost(t, nil, "tank/vm1\n")
	p, fe := planZfsZvolDestroy([]byte(`{"name":"tank/vm1"}`))
	if fe != nil || commands(p) != "zfs destroy tank/vm1" || !p.Steps[0].Destructive {
		t.Errorf("%v %v", p, fe)
	}
	zvolHost(t, map[string]bool{"tank/vm1": true}, "tank/vm1\n")
	if _, fe := planZfsZvolDestroy([]byte(`{"name":"tank/vm1"}`)); fe == nil || !strings.Contains(fe.Message, "mounted") {
		t.Errorf("a zvol in use was accepted: %v", fe)
	}
	zvolHost(t, nil, "tank/vm1\ntank/vm1@before\n")
	if _, fe := planZfsZvolDestroy([]byte(`{"name":"tank/vm1"}`)); fe == nil {
		t.Error("a zvol with snapshots was accepted")
	}
	if _, fe := planZfsZvolDestroy([]byte(`{"name":"tank/media"}`)); fe == nil {
		t.Error("a dataset was destroyed as a zvol")
	}
}

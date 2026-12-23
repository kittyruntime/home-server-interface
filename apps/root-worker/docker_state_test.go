package main

import (
	"strings"
	"testing"
)

func TestParseContainersState(t *testing.T) {
	list, err := parseContainers([]byte(`[
		{"Name":"/shop-db","RestartCount":7,"Config":{"Image":"mysql:8.4","Labels":{"com.docker.compose.project":"shop"}},
		 "State":{"Status":"exited","ExitCode":1,"OOMKilled":true,"Error":"port is taken","StartedAt":"2026-12-23T10:00:00Z","Health":{"Status":"unhealthy"}},
		 "HostConfig":{"RestartPolicy":{"Name":"on-failure"}},
		 "NetworkSettings":{"Ports":{"3306/tcp":[{"HostPort":"3306"}],"33060/tcp":null},"Networks":{"shop_default":{}}},
		 "Mounts":[{"Type":"volume","Source":"/var/lib/docker/volumes/x","Destination":"/var/lib/mysql"}]},
		{"Name":"/plain","Config":{"Image":"nginx"},"State":{"Status":"running"}}]`))
	if err != nil || len(list) != 2 {
		t.Fatalf("containers = %+v %v", list, err)
	}
	c := list[0]
	if c.Name != "shop-db" || c.Health != "unhealthy" || c.ExitCode != 1 || !c.OOMKilled || c.StartError != "port is taken" ||
		c.RestartCount != 7 || c.RestartPolicy != "on-failure" || c.StartedAt != "2026-12-23T10:00:00Z" {
		t.Errorf("state = %+v", c)
	}
	if len(c.Ports) != 1 || c.Ports[0].HostPort != 3306 || c.NetworkNames[0] != "shop_default" || c.Volumes[0].Target != "/var/lib/mysql" {
		t.Errorf("ports %+v networks %v volumes %+v", c.Ports, c.NetworkNames, c.Volumes)
	}
	if p := list[1]; p.Health != "" || p.Labels == nil || p.Ports == nil {
		t.Errorf("a plain container = %+v", p)
	}
}

func TestParseDockerStats(t *testing.T) {
	got := parseDockerStats(strings.Join([]string{
		`{"Name":"web","CPUPerc":"150.00%","MemUsage":"45.5MiB / 8.656GiB"}`,
		`{"Name":"db","CPUPerc":"0.01%","MemUsage":"1.5GiB / 8.656GiB"}`,
		`{"Name":"gone","CPUPerc":"--","MemUsage":"-- / --"}`, ``}, "\n"), 4)
	if len(got) != 3 || got[0] != (containerStats{"web", 37.5, 45<<20 + 1<<19}) || got[1].Memory != 3<<29 || got[2].Memory != 0 || got[2].CPUPct != 0 {
		t.Errorf("stats = %+v", got)
	}
}

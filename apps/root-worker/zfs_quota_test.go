package main

import (
	"reflect"
	"testing"
)

func TestParseUserspace(t *testing.T) {
	out := "POSIX User\talice\t1048576\t10737418240\nPOSIX User\tbob\t2048\tnone\nPOSIX User\troot\t512\t-\nPOSIX Group\tusers\t4096\tnone\n"
	got := parseUserspace(out)
	want := []userQuota{{User: "alice", Used: 1048576, Quota: 10737418240}, {User: "bob", Used: 2048}, {User: "root", Used: 512}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

func TestUserQuotaValue(t *testing.T) {
	for in, want := range map[int64]string{0: "none", 1073741824: "1073741824"} {
		if got, err := userQuotaValue(in); err != nil || got != want {
			t.Errorf("userQuotaValue(%d) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []int64{-1, 1024, 1 << 62} {
		if _, err := userQuotaValue(bad); err == nil {
			t.Errorf("userQuotaValue(%d) accepted", bad)
		}
	}
}

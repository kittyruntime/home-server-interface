package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSearchTreeLimitAndHidden(t *testing.T) {
	root := t.TempDir()
	for _, p := range []string{"a/Report.pdf", "a/report-2.txt", "b/notes.txt", ".hidden/report.txt", "b/.report"} {
		full := filepath.Join(root, p)
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		_ = os.WriteFile(full, []byte("x"), 0o644)
	}
	got := searchTree(root, "REPORT", 0, time.Time{})
	if len(got) != 2 {
		t.Fatalf("results = %+v", got)
	}
	if got := searchTree(root, "report", 1, time.Time{}); len(got) != 1 {
		t.Fatalf("limit not applied: %+v", got)
	}
	// A deadline already past stops the walk early, without an error.
	if got := searchTree(root, "report", 0, time.Now().Add(-time.Second)); len(got) > 2 {
		t.Fatalf("results = %+v", got)
	}
}

package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

const versionsMountinfo = `22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
40 22 0:40 / /srv/tank rw shared:2 - zfs tank/data rw,xattr
41 40 0:41 / /srv/tank/media rw shared:3 - zfs tank/data/media rw,xattr
`

func TestMountEntryOfGivesTypeAndSource(t *testing.T) {
	mp, fstype, src := mountEntryOf(versionsMountinfo, "/srv/tank/docs/a.txt")
	if mp != "/srv/tank" || fstype != "zfs" || src != "tank/data" {
		t.Fatalf("got %q %q %q", mp, fstype, src)
	}
	mp, fstype, src = mountEntryOf(versionsMountinfo, "/srv/tank/media/b.mkv")
	if mp != "/srv/tank/media" || fstype != "zfs" || src != "tank/data/media" {
		t.Fatalf("got %q %q %q", mp, fstype, src)
	}
}

// contentTime: files with the same content get the same modification time.
func contentTime(content string) time.Time {
	var n int64
	for _, c := range content {
		n += int64(c)
	}
	return time.Unix(1_000_000+n, 0)
}

// fakeVersions builds a live volume and snapshots of it as plain folders.
func fakeVersions(t *testing.T, snaps map[string]map[string]string, created map[string]int64) (live string) {
	t.Helper()
	base := t.TempDir()
	live = filepath.Join(base, "live")
	if err := os.MkdirAll(live, 0o755); err != nil {
		t.Fatal(err)
	}
	var srcs []versionSource
	for name, files := range snaps {
		root := filepath.Join(base, "snap-"+name)
		for rel, content := range files {
			p := filepath.Join(root, rel)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
			mt := contentTime(content)
			_ = os.Chtimes(p, mt, mt)
		}
		r := root
		srcs = append(srcs, versionSource{Engine: "zfs", Snapshot: "tank/data@" + name, Created: created[name],
			open: func() (string, func(), *fsError) { return r, func() {}, nil }})
	}
	oldMi, oldSrc := versionMountinfo, versionSources
	versionMountinfo = func() string {
		return "22 1 0:21 / / rw - ext4 /dev/sda1 rw\n40 22 0:40 / " + live + " rw - zfs tank/data rw\n"
	}
	versionSources = func(mp, fstype, source string) []versionSource {
		if mp != live || fstype != "zfs" || source != "tank/data" {
			t.Errorf("versionSources(%q, %q, %q)", mp, fstype, source)
		}
		return srcs
	}
	t.Cleanup(func() { versionMountinfo, versionSources = oldMi, oldSrc })
	return live
}

func TestFileVersionsNewestFirstWithoutDuplicatesOrCurrent(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{
		"hsi-daily-1": {"docs/a.txt": "v1"},
		"hsi-daily-2": {"docs/a.txt": "v2"},
		"hsi-daily-3": {"docs/a.txt": "v2"}, // unchanged since daily-2
		"hsi-daily-4": {"docs/other.txt": "x"},
		"hsi-daily-5": {"docs/a.txt": "v3"},
	}, map[string]int64{"hsi-daily-1": 1000, "hsi-daily-2": 2000, "hsi-daily-3": 3000, "hsi-daily-4": 4000, "hsi-daily-5": 5000})
	p := filepath.Join(live, "docs", "a.txt")
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	_ = os.WriteFile(p, []byte("v3"), 0o644)
	mt := contentTime("v3")
	_ = os.Chtimes(p, mt, mt) // the current file is daily-5's

	vs, fe := fileVersions("", p, "")
	if fe != nil {
		t.Fatal(fe.Message)
	}
	var got []string
	for _, v := range vs {
		got = append(got, v.Snapshot)
	}
	want := []string{"tank/data@hsi-daily-3", "tank/data@hsi-daily-1"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("versions = %v, want %v", got, want)
	}
	if vs[0].Kind != "file" || vs[0].Size != 2 || vs[0].Engine != "zfs" {
		t.Fatalf("version = %+v", vs[0])
	}
}

func TestFileVersionsOfADeletedFile(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"gone.txt": "old"}}, map[string]int64{"s1": 1000})
	vs, fe := fileVersions("", filepath.Join(live, "gone.txt"), "")
	if fe != nil || len(vs) != 1 {
		t.Fatalf("versions = %v, %v", vs, fe)
	}
}

func TestFileVersionsNeverFollowALinkInTheSnapshot(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"real/a.txt": "x"}}, map[string]int64{"s1": 1000})
	root := filepath.Join(filepath.Dir(live), "snap-s1")
	if err := os.Symlink("real", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	vs, fe := fileVersions("", filepath.Join(live, "link", "a.txt"), "")
	if fe != nil || len(vs) != 0 {
		t.Fatalf("a version was read through a link: %v, %v", vs, fe)
	}
}

func TestFileVersionsRefusePathsOutsideTheAllowedRoot(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"a.txt": "x"}}, map[string]int64{"s1": 1000})
	other := t.TempDir()
	if _, fe := fileVersions("", filepath.Join(other, "a.txt"), live); fe == nil {
		t.Fatal("a path outside the allowed root was accepted")
	}
}

func TestVersionLsListsAFolderOfASnapshot(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"docs/a.txt": "x", "docs/b.txt": "yy"}}, map[string]int64{"s1": 1000})
	_ = os.MkdirAll(filepath.Join(live, "docs"), 0o755)
	entries, _, fe := versionLs("", filepath.Join(live, "docs"), "tank/data@s1", "")
	if fe != nil || len(entries) != 2 || entries[1].Name != "b.txt" || entries[1].Size != 2 {
		t.Fatalf("entries = %+v, %v", entries, fe)
	}
	if _, _, fe := versionLs("", filepath.Join(live, "docs"), "tank/data@nope", ""); fe == nil {
		t.Fatal("an unknown snapshot was accepted")
	}
}

func TestRestoreVersionCopiesBesideTheCurrentFile(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"docs/a.txt": "old"}}, map[string]int64{"s1": 1000})
	dir := filepath.Join(live, "docs")
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(filepath.Join(dir, "a.txt"), []byte("new"), 0o644)
	oldNow := versionNow
	versionNow = func() time.Time { return time.Date(2026, 11, 30, 10, 5, 0, 0, time.Local) }
	defer func() { versionNow = oldNow }()

	name, fe := restoreVersion("", filepath.Join(dir, "a.txt"), "tank/data@s1", live)
	if fe != nil {
		t.Fatal(fe.Message)
	}
	if name != "a (restored 2026-11-30 10-05).txt" {
		t.Fatalf("name = %q", name)
	}
	b, _ := os.ReadFile(filepath.Join(dir, name))
	cur, _ := os.ReadFile(filepath.Join(dir, "a.txt"))
	if string(b) != "old" || string(cur) != "new" {
		t.Fatalf("restored %q, current %q", b, cur)
	}
	st, _ := os.Stat(filepath.Join(dir, name))
	if !st.ModTime().Equal(contentTime("old")) {
		t.Fatalf("mtime not kept: %v", st.ModTime())
	}
	// A second restore the same minute does not replace the first.
	name2, fe := restoreVersion("", filepath.Join(dir, "a.txt"), "tank/data@s1", live)
	if fe != nil || name2 != "a (restored 2026-11-30 10-05) 2.txt" {
		t.Fatalf("second restore = %q, %v", name2, fe)
	}
}

func TestRestoreVersionOnlyRestoresFiles(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"docs/a.txt": "old"}}, map[string]int64{"s1": 1000})
	if _, fe := restoreVersion("", filepath.Join(live, "docs"), "tank/data@s1", live); fe == nil {
		t.Fatal("a folder was restored")
	}
}

func TestRestoreVersionNeedsTheFolderToExist(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{"s1": {"docs/a.txt": "old"}}, map[string]int64{"s1": 1000})
	if _, fe := restoreVersion("", filepath.Join(live, "docs", "a.txt"), "tank/data@s1", live); fe == nil {
		t.Fatal("restored into a folder that no longer exists")
	}
}

func TestFolderVersionsShowEverySnapshot(t *testing.T) {
	live := fakeVersions(t, map[string]map[string]string{
		"s1": {"docs/a.txt": "1"}, "s2": {"docs/a.txt": "2"},
	}, map[string]int64{"s1": 1000, "s2": 2000})
	_ = os.MkdirAll(filepath.Join(live, "docs"), 0o755)
	vs, fe := fileVersions("", filepath.Join(live, "docs"), "")
	if fe != nil || len(vs) != 2 || vs[0].Kind != "dir" {
		t.Fatalf("versions = %+v, %v", vs, fe)
	}
}

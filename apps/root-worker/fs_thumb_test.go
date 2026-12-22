package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// writePhoto makes a JPEG whose left half is red and right half blue, marked
// as to be turned.
func writePhoto(t *testing.T, path string, w, h, turn int) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := color.RGBA{200, 0, 0, 255}
			if x >= w/2 {
				c = color.RGBA{0, 0, 200, 255}
			}
			img.Set(x, y, c)
		}
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, nil); err != nil {
		t.Fatal(err)
	}
	data := out.Bytes()
	if turn > 0 {
		tiff := []byte("MM\x00\x2a\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00")
		binary.BigEndian.PutUint16(tiff[18:], uint16(turn))
		app1 := append([]byte("Exif\x00\x00"), tiff...)
		head := []byte{0xFF, 0xD8, 0xFF, 0xE1, 0, 0}
		binary.BigEndian.PutUint16(head[4:], uint16(len(app1)+2))
		data = append(append(head, app1...), data[2:]...)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func decoded(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("not a JPEG (%d bytes): %v", len(data), err)
	}
	return img
}

func isRed(c color.Color) bool { r, _, b, _ := c.RGBA(); return r > b }

func opened(t *testing.T, path string) *os.File {
	t.Helper()
	f, fsErr := openAsUser(userCtx{}, path)
	if fsErr != nil {
		t.Fatal(fsErr)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

// What replaces a file once it is opened is not what gets drawn.
func TestThumbIsOfTheOpenedFile(t *testing.T) {
	dir := t.TempDir()
	path, secret := filepath.Join(dir, "a.jpg"), filepath.Join(dir, "secret.jpg")
	writePhoto(t, path, 400, 200, 0)
	writePhoto(t, secret, 200, 400, 0)
	f := opened(t, path)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, path); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	data, _ := makeThumb(ctx, userCtx{}, f, 256)
	if b := decoded(t, data).Bounds(); b.Dx() <= b.Dy() {
		t.Fatalf("%v: the file put in its place was read", b)
	}
	if _, fe := openAsUser(userCtx{}, path); fe == nil {
		t.Fatal("a link must not be followed")
	}
}

func TestThumbWithoutFfmpeg(t *testing.T) {
	path := filepath.Join(t.TempDir(), "photo.jpg")
	writePhoto(t, path, 800, 400, 6) // to be turned a quarter clockwise
	img := decoded(t, decodeThumb(opened(t, path), 256))
	if b := img.Bounds(); b.Dx() != 128 || b.Dy() != 256 {
		t.Fatalf("size %v, want 128x256: upright", b)
	}
	if !isRed(img.At(64, 20)) || isRed(img.At(64, 236)) {
		t.Fatal("the left of the picture must end up on top")
	}
}

// A date and a size are easily copied onto another file; its version is not.
func TestReadableTellsAReplacedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "photo.jpg")
	when := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
	put := func(content string) *readableResult {
		t.Helper()
		if err := os.WriteFile(path+".new", []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path+".new", when, when); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(path+".new", path); err != nil {
			t.Fatal(err)
		}
		res, fe := readable(userCtx{}, path)
		if fe != nil {
			t.Fatal(fe)
		}
		return res
	}
	a, b := put("one"), put("two")
	if a.Mtime != b.Mtime || a.Size != b.Size {
		t.Fatal("the test needs the same date and size")
	}
	if a.Version == "" || a.Version == b.Version {
		t.Fatalf("same version %q for two files", a.Version)
	}
}

// A few kilobytes that unfold into 256 megapixels, just under what ffmpeg
// refuses by itself.
func TestThumbRefusesABomb(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bomb.png")
	const side = 16000
	var idat bytes.Buffer
	z := zlib.NewWriter(&idat)
	row := make([]byte, 1+side/8)
	for range side {
		if _, err := z.Write(row); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	out := bytes.NewBufferString("\x89PNG\r\n\x1a\n")
	chunk := func(kind string, data []byte) {
		_ = binary.Write(out, binary.BigEndian, uint32(len(data)))
		body := append([]byte(kind), data...)
		out.Write(body)
		_ = binary.Write(out, binary.BigEndian, crc32.ChecksumIEEE(body))
	}
	head := binary.BigEndian.AppendUint32(nil, side)
	head = binary.BigEndian.AppendUint32(head, side)
	chunk("IHDR", append(head, 1, 0, 0, 0, 0))
	chunk("IDAT", idat.Bytes())
	chunk("IEND", nil)
	if err := os.WriteFile(path, out.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if data := ffmpegThumb(ctx, userCtx{}, opened(t, path), thumbImage, 256, 0); data != nil {
		t.Error("ffmpeg decoded it")
	}
	if data, _ := makeThumb(ctx, userCtx{}, opened(t, path), 256); data != nil {
		t.Error("it has a thumbnail")
	}
}

func TestReadableNeedsMoreThanAStat(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "private.jpg")
	writePhoto(t, path, 10, 10, 0)
	if res, fe := readable(userCtx{}, path); fe != nil || res.Type != "file" || res.Size == 0 || res.Mtime == "" {
		t.Fatalf("%+v %v", res, fe)
	}
	if res, fe := readable(userCtx{}, dir); fe != nil || res.Type != "other" {
		t.Fatalf("a folder: %+v %v", res, fe)
	}
	if _, fe := readable(userCtx{}, path+"x"); fe == nil || fe.Code != "ENOENT" {
		t.Fatalf("a missing file: %v", fe)
	}
	// Root reads everything: there, someone else asks.
	user := userCtx{}
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() == 0 {
		user = userCtx{uid: 65534, gid: 65534, gids: []int{65534}}
		for d := dir; d != os.TempDir() && d != "/"; d = filepath.Dir(d) {
			if err := os.Chmod(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatal("stat works all the same:", err)
	}
	if res, fe := readable(user, path); fe == nil || fe.Code != "EACCES" {
		t.Fatalf("a refused file: %+v %v", res, fe)
	}
}

func TestEveryOrientation(t *testing.T) {
	// One red pixel at the top left of a 2x1 picture: where it must end up.
	want := map[int]image.Point{1: {0, 0}, 2: {1, 0}, 3: {1, 0}, 4: {0, 0}, 5: {0, 0}, 6: {0, 0}, 7: {0, 1}, 8: {0, 1}}
	for turn, at := range want {
		src := image.NewRGBA(image.Rect(0, 0, 2, 1))
		src.Set(0, 0, color.RGBA{255, 0, 0, 255})
		src.Set(1, 0, color.RGBA{0, 0, 255, 255})
		if out := upright(src, turn); !isRed(out.At(at.X, at.Y)) {
			t.Errorf("orientation %d: red is not at %v", turn, at)
		}
	}
}

func TestExifOrientationSurvivesGarbage(t *testing.T) {
	for _, data := range [][]byte{nil, {0xFF}, {0xFF, 0xD8, 0xFF, 0xE1, 0xFF, 0xFF}, []byte("\xff\xd8\xff\xe1\x00\x10Exif\x00\x00MM\x00\x2a\xff\xff\xff\xff")} {
		if got := exifOrientation(data); got != 1 {
			t.Errorf("%x: %d", data, got)
		}
	}
}

func TestThumbWithFfmpeg(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	run := func(args ...string) {
		t.Helper()
		if out, err := exec.Command("ffmpeg", append([]string{"-nostdin", "-v", "error", "-y"}, args...)...).CombinedOutput(); err != nil {
			t.Skipf("cannot make the sample: %s", out)
		}
	}
	// A name ffmpeg would read as a series of pictures.
	photo := filepath.Join(dir, "holiday%03d.jpg")
	writePhoto(t, photo, 800, 400, 6)
	data, _ := makeThumb(ctx, userCtx{}, opened(t, photo), 256)
	if b := decoded(t, data).Bounds(); b.Dx() != 128 || b.Dy() != 256 {
		t.Fatalf("photo %v, want 128x256", b)
	}
	small := filepath.Join(dir, "small.jpg")
	writePhoto(t, small, 100, 50, 0)
	data, _ = makeThumb(ctx, userCtx{}, opened(t, small), 512)
	if b := decoded(t, data).Bounds(); b.Dx() != 100 {
		t.Fatalf("a small picture is not blown up: %v", b)
	}

	// Each format, under a name that lies about it.
	for _, ext := range []string{"png", "gif", "bmp", "tiff", "webp"} {
		made := filepath.Join(dir, "made."+ext)
		if out, err := exec.Command("ffmpeg", "-nostdin", "-v", "error", "-y", "-i", small, made).CombinedOutput(); err != nil {
			t.Logf("no %s encoder here: %s", ext, out)
			continue
		}
		liar := filepath.Join(dir, ext+"-inside.jpg")
		if err := os.Rename(made, liar); err != nil {
			t.Fatal(err)
		}
		if data, _ := makeThumb(ctx, userCtx{}, opened(t, liar), 256); data == nil {
			t.Errorf("%s: no thumbnail", ext)
		}
	}

	film := filepath.Join(dir, "film.mkv")
	run("-f", "lavfi", "-i", "testsrc=d=12:s=640x360:r=5", film)
	data, duration := makeThumb(ctx, userCtx{}, opened(t, film), 512)
	if b := decoded(t, data).Bounds(); b.Dx() != 512 || duration < 11.5 || duration > 12.5 {
		t.Fatalf("film %v, %.1f s", b, duration)
	}

	song := filepath.Join(dir, "song.mp3")
	run("-f", "lavfi", "-i", "sine=d=3", song)
	if data, duration := makeThumb(ctx, userCtx{}, opened(t, song), 256); data != nil || duration < 2.5 {
		t.Fatalf("a song without a cover: %d bytes, %.1f s", len(data), duration)
	}
	covered := filepath.Join(dir, "covered.mp3")
	run("-i", song, "-i", small, "-map", "0:a", "-map", "1:v", "-c:a", "copy", "-disposition:v", "attached_pic", covered)
	if data, _ := makeThumb(ctx, userCtx{}, opened(t, covered), 256); data == nil {
		t.Fatal("the cover of a song is its thumbnail")
	}

	// A playlist dressed as a film must not make ffmpeg read other files.
	fake := filepath.Join(dir, "fake.mp4")
	if err := os.WriteFile(fake, []byte("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nfile://"+film+"\n#EXT-X-ENDLIST\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if data, _ := makeThumb(ctx, userCtx{}, opened(t, fake), 256); data != nil {
		t.Fatal("a playlist was followed")
	}
	notes := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(notes, []byte("some notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if data, _ := makeThumb(ctx, userCtx{}, opened(t, notes), 256); data != nil {
		t.Fatal("a text has no thumbnail")
	}
}

func TestFinalizeKeepsTheDate(t *testing.T) {
	dir := t.TempDir()
	taken := time.Date(2019, 7, 14, 12, 30, 0, 0, time.UTC)
	for name, ms := range map[string]int64{"dated.jpg": taken.UnixMilli(), "undated.jpg": 0} {
		temp := filepath.Join(dir, ".upload-x.part")
		if err := os.WriteFile(temp, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if fe := doFinalize(temp, filepath.Join(dir, name), dir, "", ms); fe != nil {
			t.Fatal(fe)
		}
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if ms > 0 && !info.ModTime().Equal(taken) {
			t.Errorf("%s: %v", name, info.ModTime())
		}
		if ms == 0 && time.Since(info.ModTime()) > time.Minute {
			t.Errorf("%s: %v", name, info.ModTime())
		}
	}
}

package main

// Thumbnails for the file manager: a small JPEG of a picture, a frame of a
// video, or the cover of a music file. ffmpeg reads them all and turns photos
// upright; it runs as the user asking, so it reads nothing they could not.
// Without it, the common picture formats are still handled here.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
)

const (
	thumbDeadline = 20 * time.Second
	// thumbQueue is how long a request waits for its turn before giving up.
	thumbQueue = 25 * time.Second
	// maxThumbBytes bounds what one conversion may send back.
	maxThumbBytes = 8 << 20
	// maxDecodePixels keeps a crafted or huge picture from filling the memory
	// when it is decoded here rather than by ffmpeg.
	maxDecodePixels = 80_000_000
	// maxFfmpegPixels lets the largest phone photos (200 megapixels) through.
	maxFfmpegPixels = 210_000_000
	// maxFfmpegMemory is the address space of one ffmpeg or ffprobe.
	maxFfmpegMemory = 1536 << 20
)

// thumbSizes are the only sizes served: the grid, the gallery, the viewer.
var thumbSizes = map[int]bool{256: true, 512: true, 2048: true}

// thumbSlots leaves the rest of the machine alone while a folder of photos is
// opened for the first time.
var thumbSlots = make(chan struct{}, 2)

// The containers ffmpeg may open. Playlists (hls, concat, dash) are left out:
// a file that is one would make it read other files or addresses.
const thumbFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,mpegvideo,asf,flv,ogg,mp3,flac,wav,aac,m4v,h264,hevc," +
	"jpeg_pipe,png_pipe,webp_pipe,gif,bmp_pipe,tiff_pipe,ico"

type thumbKind int

const (
	thumbNone thumbKind = iota
	thumbImage
	thumbVideo
	thumbAudio
)

func thumbKindOf(name string) thumbKind {
	switch strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".") {
	case "jpg", "jpeg", "png", "gif", "webp", "bmp", "ico", "avif", "tif", "tiff", "heic", "heif":
		return thumbImage
	case "mp4", "m4v", "mov", "mkv", "webm", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "3gp", "ogv":
		return thumbVideo
	case "mp3", "flac", "m4a", "ogg", "oga", "opus", "aac", "wma", "aiff":
		return thumbAudio
	}
	return thumbNone
}

type thumbReq struct {
	syncMsg
	Size int `json:"size"`
}

// openedFile is how a command reads the file already opened for it, its first
// extra descriptor. Given the path instead, it could be made to read another
// file, put there since the first look.
const openedFile = "file:/proc/self/fd/3"

// ffmpegArgs asks for one frame, no larger than size on either side.
// format, for a picture, is what it is by its content.
func ffmpegArgs(format string, kind thumbKind, size int, at float64) []string {
	args := []string{"-nostdin", "-v", "error", "-filter_threads", "1", "-threads", "1", "-max_pixels", strconv.Itoa(maxFfmpegPixels), "-protocol_whitelist", "file,pipe", "-format_whitelist", thumbFormats}
	if at > 0 {
		args = append(args, "-ss", strconv.FormatFloat(at, 'f', 2, 64))
	}
	if format != "" {
		args = append(args, "-f", format)
	}
	args = append(args, "-i", openedFile)
	if kind == thumbAudio {
		args = append(args, "-an", "-map", "0:v:0")
	}
	quality := "5"
	if size > 512 {
		quality = "3"
	}
	s := strconv.Itoa(size)
	return append(args, "-frames:v", "1", "-vf",
		"scale=w='min("+s+",iw)':h='min("+s+",ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuvj420p",
		"-map_metadata", "-1", "-c:v", "mjpeg", "-q:v", quality, "-f", "image2pipe", "-")
}

// userCommand prepares a command under the user's identity, at low priority and
// with bounded memory, and gives it f as descriptor 3 (prlimit comes with util-linux, on every distribution).
func userCommand(ctx context.Context, user userCtx, f *os.File, bin string, args ...string) (*exec.Cmd, bool) {
	if prlimit, err := exec.LookPath("prlimit"); err == nil {
		args = append([]string{"--as=" + strconv.Itoa(maxFfmpegMemory), bin}, args...)
		bin = prlimit
	}
	if nice, err := exec.LookPath("nice"); err == nil {
		args = append([]string{"-n", "10", bin}, args...)
		bin = nice
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.ExtraFiles = []*os.File{f}
	if user.uid != 0 {
		cred, ok := credentialOf(user)
		if !ok {
			return nil, false
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: cred}
	}
	return cmd, true
}

// limitedBuffer keeps at most max bytes; more is an error, which stops the command.
type limitedBuffer struct {
	bytes.Buffer
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.max {
		return 0, io.ErrShortWrite
	}
	return b.Buffer.Write(p)
}

func ffmpegThumb(ctx context.Context, user userCtx, f *os.File, kind thumbKind, size int, at float64) []byte {
	bin, err := exec.LookPath("ffmpeg")
	if err != nil {
		return nil
	}
	format := ""
	if kind == thumbImage {
		if format = pictureFormat(f); format == "" {
			return nil
		}
	}
	cmd, ok := userCommand(ctx, user, f, bin, ffmpegArgs(format, kind, size, at)...)
	if !ok {
		return nil
	}
	out := &limitedBuffer{max: maxThumbBytes}
	cmd.Stdout = out
	if cmd.Run() != nil || out.Len() == 0 {
		return nil
	}
	return out.Bytes()
}

// pictureFormat names ffmpeg's reader for a picture from its first bytes.
func pictureFormat(f *os.File) string {
	h := make([]byte, 12)
	if n, _ := f.ReadAt(h, 0); n < len(h) {
		return ""
	}
	switch s := string(h); {
	case s[:2] == "\xff\xd8":
		return "jpeg_pipe"
	case s[:4] == "\x89PNG":
		return "png_pipe"
	case s[:4] == "RIFF" && s[8:] == "WEBP":
		return "webp_pipe"
	case s[:4] == "GIF8":
		return "gif"
	case s[:2] == "BM":
		return "bmp_pipe"
	case s[:4] == "II*\x00" || s[:4] == "MM\x00*":
		return "tiff_pipe"
	case s[:4] == "\x00\x00\x01\x00":
		return "ico"
	case s[4:8] == "ftyp": // HEIC, AVIF
		return "mov"
	}
	return ""
}

// openAsUser opens a regular file with the user's rights.
func openAsUser(user userCtx, path string) (f *os.File, fsErr *fsError) {
	open := func() error {
		f, fsErr = openRegular(path)
		return nil
	}
	if user.uid == 0 {
		_ = open()
	} else if err := runAsUser(user, open); err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	return f, fsErr
}

// versionOf tells this very content from any other: the inode, and the change
// time, which nobody can set. A date and a size can be copied onto another
// file, to be served the thumbnail of the one it replaced.
func versionOf(f *os.File) (os.FileInfo, string, *fsError) {
	info, err := f.Stat()
	if err != nil {
		return nil, "", mapOsErr(err)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil, "", &fsError{Code: "ERR", Message: "cannot tell which file this is"}
	}
	return info, fmt.Sprintf("%d:%d:%d.%09d", st.Dev, st.Ino, st.Ctim.Sec, st.Ctim.Nsec), nil
}

// decodeThumb shrinks a JPEG, PNG or GIF without ffmpeg.
func decodeThumb(f *os.File, size int) []byte {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	cfg, _, err := image.DecodeConfig(f)
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxDecodePixels/cfg.Height {
		return nil
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	head := make([]byte, 128<<10)
	n, _ := io.ReadFull(f, head)
	turn := exifOrientation(head[:n])
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	src, _, err := image.Decode(f)
	if err != nil {
		return nil
	}
	var out bytes.Buffer
	if jpeg.Encode(&out, upright(shrink(src, size), turn), &jpeg.Options{Quality: 82}) != nil {
		return nil
	}
	return out.Bytes()
}

// shrink averages blocks of the picture down to size on its longest side, on
// white where it is transparent.
func shrink(src image.Image, size int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	flat := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(flat, flat.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(flat, flat.Bounds(), src, b.Min, draw.Over)
	longest := max(w, h)
	if longest <= size {
		return flat
	}
	tw, th := max(1, w*size/longest), max(1, h*size/longest)
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	for y := 0; y < th; y++ {
		y0, y1 := y*h/th, max(y*h/th+1, (y+1)*h/th)
		for x := 0; x < tw; x++ {
			x0, x1 := x*w/tw, max(x*w/tw+1, (x+1)*w/tw)
			var r, g, bl, count int
			for sy := y0; sy < y1; sy++ {
				row := flat.Pix[sy*flat.Stride+x0*4 : sy*flat.Stride+x1*4]
				for i := 0; i < len(row); i += 4 {
					r += int(row[i])
					g += int(row[i+1])
					bl += int(row[i+2])
				}
				count += x1 - x0
			}
			i := y*dst.Stride + x*4
			dst.Pix[i], dst.Pix[i+1], dst.Pix[i+2], dst.Pix[i+3] = byte(r/count), byte(g/count), byte(bl/count), 255
		}
	}
	return dst
}

// upright applies an EXIF orientation (1 to 8).
func upright(src *image.RGBA, turn int) *image.RGBA {
	if turn < 2 || turn > 8 {
		return src
	}
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	dw, dh := w, h
	if turn >= 5 {
		dw, dh = h, w
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			var dx, dy int
			switch turn {
			case 2:
				dx, dy = w-1-x, y
			case 3:
				dx, dy = w-1-x, h-1-y
			case 4:
				dx, dy = x, h-1-y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = h-1-y, x
			case 7:
				dx, dy = h-1-y, w-1-x
			case 8:
				dx, dy = y, w-1-x
			}
			copy(dst.Pix[dy*dst.Stride+dx*4:][:4], src.Pix[y*src.Stride+x*4:][:4])
		}
	}
	return dst
}

func durationOf(ctx context.Context, user userCtx, f *os.File) float64 {
	bin, err := exec.LookPath("ffprobe")
	if err != nil {
		return 0
	}
	cmd, ok := userCommand(ctx, user, f, bin, "-v", "error", "-threads", "1", "-max_pixels", strconv.Itoa(maxFfmpegPixels), "-protocol_whitelist", "file", "-format_whitelist", thumbFormats,
		"-show_entries", "format=duration", "-of", "default=nk=1:nw=1", "-i", openedFile)
	if !ok {
		return 0
	}
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	d, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil || d < 0 {
		return 0
	}
	return d
}

// makeThumb returns the JPEG and, for a video or a piece of music, how long
// it lasts. No picture is not an error: a cover-less song, a format nothing
// here reads.
func makeThumb(ctx context.Context, user userCtx, f *os.File, size int) (data []byte, duration float64) {
	kind := thumbKindOf(f.Name())
	switch kind {
	case thumbImage:
		if data = ffmpegThumb(ctx, user, f, kind, size, 0); data != nil {
			return data, 0
		}
		return decodeThumb(f, size), 0
	case thumbVideo:
		duration = durationOf(ctx, user, f)
		// Past the black start and the logos, never past the end.
		if at := min(duration*0.1, 60); at > 0 {
			if data = ffmpegThumb(ctx, user, f, kind, size, at); data != nil {
				return data, duration
			}
		}
		return ffmpegThumb(ctx, user, f, kind, size, 0), duration
	case thumbAudio:
		return ffmpegThumb(ctx, user, f, kind, size, 0), durationOf(ctx, user, f)
	}
	return nil, 0
}

type readableResult struct {
	Type  string `json:"type"` // "file", or "other" for what has no content to read
	Size  int64  `json:"size"`
	Mtime string `json:"mtime"`
	// Version is that of versionOf.
	Version string `json:"version"`
}

// readable opens the file as the user and says which version of it they may
// read. A stat would not do: it works on a file whose content is refused.
func readable(user userCtx, path string) (*readableResult, *fsError) {
	f, fsErr := openAsUser(user, path)
	if fsErr != nil {
		if fsErr.Code == "EACCES" || fsErr.Code == "ENOENT" {
			return nil, fsErr
		}
		return &readableResult{Type: "other"}, nil
	}
	defer f.Close()
	info, version, fsErr := versionOf(f)
	if fsErr != nil {
		return nil, fsErr
	}
	return &readableResult{Type: "file", Size: info.Size(), Mtime: info.ModTime().UTC().Format(time.RFC3339Nano), Version: version}, nil
}

func handleReadable(nc *nats.Conn, msg *nats.Msg) {
	var req syncMsg
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	user, err := resolveUserCtx(req.LinuxUsername)
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
		return
	}
	res, fsErr := readable(user, req.Path)
	if fsErr != nil {
		replyErr(nc, msg.Reply, fsErr)
		return
	}
	replyOk(nc, msg.Reply, res)
}

// handleThumb answers with the bytes of the JPEG (none when there is no
// picture) and the duration in a header, as read-chunk does with its bytes.
func handleThumb(nc *nats.Conn, msg *nats.Msg) {
	go func() {
		wait := time.NewTimer(thumbQueue)
		defer wait.Stop()
		select {
		case thumbSlots <- struct{}{}:
			defer func() { <-thumbSlots }()
		case <-wait.C:
			replyChunkErr(nc, msg.Reply, &fsError{Code: "EBUSY", Message: "too many thumbnails are being made, try again in a moment"})
			return
		}
		var req thumbReq
		if err := json.Unmarshal(msg.Data, &req); err != nil {
			replyChunkErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
			return
		}
		if fsErr := validateScoped(req.Path, req.AllowedRoot); fsErr != nil {
			replyChunkErr(nc, msg.Reply, fsErr)
			return
		}
		if !thumbSizes[req.Size] {
			replyChunkErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "unknown thumbnail size"})
			return
		}
		user, err := resolveUserCtx(req.LinuxUsername)
		if err != nil {
			replyChunkErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), thumbDeadline)
		defer cancel()
		f, fsErr := openAsUser(user, req.Path)
		if fsErr != nil {
			replyChunkErr(nc, msg.Reply, fsErr)
			return
		}
		defer f.Close()
		_, version, fsErr := versionOf(f)
		if fsErr != nil {
			replyChunkErr(nc, msg.Reply, fsErr)
			return
		}
		data, duration := makeThumb(ctx, user, f, req.Size)
		h := nats.Header{}
		h.Set("X-Version", version)
		if duration > 0 {
			h.Set("X-Duration", strconv.FormatFloat(duration, 'f', 1, 64))
		}
		// Running out of time is not "no picture": it is not to be remembered.
		if data == nil && ctx.Err() != nil {
			replyChunkErr(nc, msg.Reply, &fsError{Code: "ETIMEDOUT", Message: "the thumbnail took too long"})
			return
		}
		_ = nc.PublishMsg(&nats.Msg{Subject: msg.Reply, Data: data, Header: h})
	}()
}

package main

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"os/user"
	"strconv"
	"strings"

	"github.com/nats-io/nats.go"
)

// ── Quotas per account on an ext4 or XFS volume ──────────────────────────────
// HSI's volumes (marked fstab entries) can count each account's space and
// limit it, like userquota@ on ZFS. Turning it on remounts the volume once:
// ext4 gets the quota feature (hidden quota files, tune2fs, unmounted) and the
// usrquota option, XFS the uquota option, which XFS only reads at mount.
// Limits are set with setquota and read with repquota (the quota package).

var quotaUserExists = func(name string) bool { _, err := user.Lookup(name); return err == nil }

// quotaOption: the mount option that turns user quotas on, "" when HSI does
// not handle quotas on that filesystem.
func quotaOption(fstype string) string {
	switch fstype {
	case "ext4":
		return "usrquota"
	case "xfs":
		return "uquota"
	}
	return ""
}

// hasUserQuota: the mount options already count user quotas.
func hasUserQuota(opts string) bool {
	for _, o := range strings.Split(opts, ",") {
		k, _, _ := strings.Cut(o, "=")
		switch k {
		case "usrquota", "uquota", "usrjquota", "quota", "uqnoenforce":
			return true
		}
	}
	return false
}

func withQuotaOption(opts, fstype string) string {
	if hasUserQuota(opts) {
		return opts
	}
	return opts + "," + quotaOption(fstype)
}

// quotaKiB: setquota's block limit (KiB, rounded up) for a quota in bytes;
// 0 removes the limit.
func quotaKiB(bytes int64) (string, error) {
	if bytes == 0 {
		return "0", nil
	}
	if bytes < 1<<20 || bytes > 1<<60 {
		return "", errors.New("a quota is between 1 MiB and 1 EiB, or none")
	}
	return strconv.FormatInt((bytes+1023)/1024, 10), nil
}

// parseRepquotaCSV reads `repquota -u -O csv`: block columns in KiB. Accounts
// without a name (#uid) are left out.
func parseRepquotaCSV(out string) []userQuota {
	rows, err := csv.NewReader(strings.NewReader(out)).ReadAll()
	if err != nil || len(rows) < 2 {
		return nil
	}
	col := map[string]int{}
	for i, h := range rows[0] {
		col[strings.TrimSpace(h)] = i
	}
	iu, okU := col["User"]
	ib, okB := col["BlockUsed"]
	ih, okH := col["BlockHardLimit"]
	if !okU || !okB || !okH {
		return nil
	}
	var res []userQuota
	for _, r := range rows[1:] {
		if len(r) <= max(iu, ib, ih) || strings.HasPrefix(r[iu], "#") {
			continue
		}
		used, _ := strconv.ParseInt(r[ib], 10, 64)
		hard, _ := strconv.ParseInt(r[ih], 10, 64)
		res = append(res, userQuota{User: r[iu], Used: used * 1024, Quota: hard * 1024})
	}
	return res
}

// quotaVolume: HSI's volume mounted on mp, refused unless HSI handles quotas
// on its filesystem.
func quotaVolume(mp string) (volumeEntry, *fsError) {
	for _, v := range hsiVolumes(readFstab()) {
		if v.MountPoint == mp {
			if quotaOption(v.FSType) == "" {
				return v, &fsError{Code: "ERR", Message: "quotas per account are for ext4 and XFS volumes; " + mp + " is " + v.FSType}
			}
			return v, nil
		}
	}
	return volumeEntry{}, &fsError{Code: "ENOENT", Message: mp + " is not a volume HSI mounts"}
}

func planVolumeQuotaEnable(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountpoint"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	v, fe := quotaVolume(req.MountPoint)
	if fe != nil {
		return nil, fe
	}
	if hasUserQuota(v.Options) {
		return nil, &fsError{Code: "ERR", Message: "quotas are already on for " + v.MountPoint}
	}
	if !hostLookPath("setquota") {
		return nil, &fsError{Code: "ENOTOOL", Message: "setquota is not installed: sudo apt install quota"}
	}
	if v.FSType == "ext4" && !hostLookPath("tune2fs") {
		return nil, &fsError{Code: "ENOTOOL", Message: "tune2fs is not installed: sudo apt install e2fsprogs"}
	}
	// The volume is unmounted for a moment: nothing may hold it open.
	if busy := hostBusy(v.MountPoint); len(busy) > 0 {
		return nil, &fsError{Code: "EBUSY", Message: v.MountPoint + " is in use by " + strings.Join(busy, ", ") + ": stop them (apps, open files, SMB clients) and try again"}
	}
	mp, dev := v.MountPoint, "/dev/disk/by-uuid/"+v.UUID
	steps := []planStep{cmdStep(mp, "Unmount "+mp+" for a moment", []string{"umount", mp})}
	if v.FSType == "ext4" {
		argv := []string{"tune2fs", "-O", "quota", "-Q", "usrquota", dev}
		// A failure mounts the volume back as it was.
		steps = append(steps, planStep{Kind: "run", Target: dev, Summary: "Add quota tracking to the filesystem of " + mp, Command: argv,
			run: func() (string, error) {
				out, err := hostOutput(argv[0], argv[1:]...)
				if err != nil {
					_, _ = hostOutput("mount", mp)
					return "", cmdError{cmdErrMessage(out, err)}
				}
				return "", nil
			}})
	}
	opts := withQuotaOption(v.Options, v.FSType)
	edit := func(conf string) (string, error) {
		lines := splitConf(conf)
		for i := 0; i+1 < len(lines); i++ {
			if lines[i] != hsiMountMarker+mp {
				continue
			}
			f := strings.Fields(lines[i+1])
			if len(f) >= 4 && f[1] == mp {
				f[3] = opts
				lines[i+1] = strings.Join(f, "\t")
				return strings.Join(lines, "\n") + "\n", nil
			}
		}
		return "", fmt.Errorf("the fstab entry of %s changed", mp)
	}
	fst, err := fstabStep("Count each account's space on "+mp+" ("+quotaOption(v.FSType)+")", readFstab(), edit)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	steps = append(steps, fst, cmdStep(mp, "Mount "+mp+" again", []string{"mount", mp}))
	if v.FSType == "ext4" {
		// ext4 counts at mount; limits apply once quotaon ran (the quota
		// package's own unit runs it again at each boot). Already on: a warning.
		on := cmdStep(mp, "Enforce the limits on "+mp, []string{"quotaon", "-u", mp})
		on.OnFailure = "warn"
		steps = append(steps, on)
	}
	return &opPlan{Op: "volume.quota.enable", Steps: steps, Observed: map[string]string{"fstab": readFstab()}, Describe: []string{mp}}, nil
}

func planVolumeUserQuota(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		MountPoint string `json:"mountpoint"`
		User       string `json:"user"`
		Bytes      int64  `json:"bytes"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	kib, err := quotaKiB(req.Bytes)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	if !reLinuxUsername.MatchString(req.User) {
		return nil, &fsError{Code: "ERR", Message: "invalid account name"}
	}
	if !quotaUserExists(req.User) {
		return nil, &fsError{Code: "ENOENT", Message: req.User + " has no Linux account here"}
	}
	v, fe := quotaVolume(req.MountPoint)
	if fe != nil {
		return nil, fe
	}
	if !hasUserQuota(v.Options) {
		return nil, &fsError{Code: "ERR", Message: "quotas are not on for " + v.MountPoint + ": turn them on first"}
	}
	summary := "Limit " + req.User + " to " + fmtBytesShort(req.Bytes) + " on " + v.MountPoint
	if req.Bytes == 0 {
		summary = "Remove the quota of " + req.User + " on " + v.MountPoint
	}
	step := cmdStep(v.MountPoint, summary, []string{"setquota", "-u", req.User, "0", kib, "0", "0", v.MountPoint})
	return &opPlan{Op: "volume.userquota", Steps: []planStep{step}, Observed: map[string]string{}}, nil
}

// volumeQuotas: each account's usage and limit on a volume with quotas on.
func volumeQuotas(mp string) ([]userQuota, error) {
	out, err := hostOutput("repquota", "-u", "-O", "csv", mp)
	if err != nil {
		return nil, errors.New(cmdErrMessage(out, err))
	}
	return parseRepquotaCSV(string(out)), nil
}

// handleVolumeQuotas: whether quotas are on for a volume, and each account's
// usage and limit when they are.
func handleVolumeQuotas(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		MountPoint string `json:"mountpoint"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	v, fe := quotaVolume(req.MountPoint)
	if fe != nil {
		replyOk(nc, msg.Reply, map[string]any{"supported": false, "enabled": false, "users": []userQuota{}})
		return
	}
	res := map[string]any{"supported": true, "enabled": hasUserQuota(v.Options), "tools": hostLookPath("setquota"), "users": []userQuota{}}
	if hasUserQuota(v.Options) {
		users, err := volumeQuotas(v.MountPoint)
		if err != nil {
			replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: err.Error()})
			return
		}
		if users != nil {
			res["users"] = users
		}
	}
	replyOk(nc, msg.Reply, res)
}

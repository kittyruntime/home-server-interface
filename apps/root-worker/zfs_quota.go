package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/user"
	"strconv"
	"strings"

	"github.com/nats-io/nats.go"
)

// ── ZFS quotas per user ──────────────────────────────────────────────────────
// A dataset's quota is set with the dataset itself (zfs.dataset.set). Each
// account can also get its own limit on a dataset: userquota@<user>, which
// ZFS keeps and enforces; HSI only reads and sets it. Files written count for
// their owner, the account that wrote them through Files, SMB or SFTP.

type userQuota struct {
	User  string `json:"user"`
	Used  int64  `json:"used"`
	Quota int64  `json:"quota"` // 0: none
}

// parseUserspace reads `zfs userspace -H -p -o type,name,used,quota`.
func parseUserspace(out string) []userQuota {
	var res []userQuota
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(line, "\t")
		if len(f) < 4 || f[0] != "POSIX User" {
			continue
		}
		used, _ := strconv.ParseInt(f[2], 10, 64)
		quota, _ := strconv.ParseInt(f[3], 10, 64)
		res = append(res, userQuota{User: f[1], Used: used, Quota: quota})
	}
	return res
}

// userQuotaValue: the zfs value of a quota in bytes (0: none). Below 1 MiB a
// quota only blocks the account by surprise; above 1 EiB it is not a limit.
func userQuotaValue(bytes int64) (string, error) {
	switch {
	case bytes == 0:
		return "none", nil
	case bytes < 1<<20 || bytes > 1<<60:
		return "", errors.New("a quota is between 1 MiB and 1 EiB, or none")
	}
	return strconv.FormatInt(bytes, 10), nil
}

// mountedDataset: the ZFS dataset mounted on mp, nil when none is.
func mountedDataset(mp string) *zfsDataset {
	for _, d := range zfsSnapshot().Datasets {
		if d.Mounted && d.MountPoint == mp {
			d := d
			return &d
		}
	}
	return nil
}

func planZfsUserQuota(raw json.RawMessage) (*opPlan, *fsError) {
	var req struct {
		Dataset string `json:"dataset"`
		User    string `json:"user"`
		Bytes   int64  `json:"bytes"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, badRequest(err)
	}
	value, err := userQuotaValue(req.Bytes)
	if err != nil {
		return nil, &fsError{Code: "ERR", Message: err.Error()}
	}
	if !reLinuxUsername.MatchString(req.User) {
		return nil, &fsError{Code: "ERR", Message: "invalid account name"}
	}
	if _, err := user.Lookup(req.User); err != nil {
		return nil, &fsError{Code: "ENOENT", Message: req.User + " has no Linux account here"}
	}
	if !zfsAvailable() || findDataset(zfsSnapshot().Datasets, req.Dataset) == nil {
		return nil, &fsError{Code: "ENOENT", Message: req.Dataset + " does not exist"}
	}
	summary := "Limit " + req.User + " to " + fmtBytesShort(req.Bytes) + " on " + req.Dataset
	if req.Bytes == 0 {
		summary = "Remove the quota of " + req.User + " on " + req.Dataset
	}
	step := cmdStep(req.Dataset, summary, []string{"zfs", "set", "userquota@" + req.User + "=" + value, req.Dataset})
	return &opPlan{Op: "zfs.userquota", Steps: []planStep{step}, Observed: map[string]string{}}, nil
}

// fmtBytesShort: 10 GiB, 512 MiB, for a plan's summary.
func fmtBytesShort(b int64) string {
	units := []string{"B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"}
	f, i := float64(b), 0
	for f >= 1024 && i < len(units)-1 {
		f, i = f/1024, i+1
	}
	return strconv.FormatFloat(f, 'f', 1, 64) + " " + units[i]
}

// handleZfsUserspace: each account's usage and quota on a dataset.
func handleZfsUserspace(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Dataset string `json:"dataset"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	if _, _, _, ok := splitDataset(req.Dataset); !ok && !reZpoolName.MatchString(req.Dataset) {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: "invalid dataset"})
		return
	}
	out, err := hostOutput("zfs", "userspace", "-H", "-p", "-o", "type,name,used,quota", req.Dataset)
	if err != nil {
		replyErr(nc, msg.Reply, &fsError{Code: "ERR", Message: cmdErrMessage(out, err)})
		return
	}
	users := parseUserspace(string(out))
	if users == nil {
		users = []userQuota{}
	}
	replyOk(nc, msg.Reply, map[string]any{"users": users})
}

// handleFsQuota: the account's own quota in a folder, on a ZFS dataset
// (userquota@) or on an ext4/XFS volume with quotas on.
func handleFsQuota(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Path          string `json:"path"`
		LinuxUsername string `json:"linuxUsername"`
		AllowedRoot   string `json:"allowedRoot"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	if fe := validateScoped(req.Path, req.AllowedRoot); fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	info, _ := os.ReadFile("/proc/self/mountinfo")
	real, _ := resolveExisting(req.Path)
	mp, fstype, source := mountEntryOf(string(info), real)
	res := map[string]any{"zfs": false}
	// An ext4 or XFS volume with quotas on: the account's line of repquota.
	if quotaOption(fstype) != "" {
		if v, fe := quotaVolume(mp); fe == nil && hasUserQuota(v.Options) && reLinuxUsername.MatchString(req.LinuxUsername) {
			if users, err := volumeQuotas(mp); err == nil {
				for _, u := range users {
					if u.User == req.LinuxUsername {
						res["userUsed"], res["userQuota"] = u.Used, u.Quota
					}
				}
			}
		}
		replyOk(nc, msg.Reply, res)
		return
	}
	if fstype != "zfs" || !zfsAvailable() {
		replyOk(nc, msg.Reply, res)
		return
	}
	res["zfs"], res["dataset"] = true, source
	if req.LinuxUsername != "" && reLinuxUsername.MatchString(req.LinuxUsername) {
		out, err := hostOutput("zfs", "get", "-H", "-p", "-o", "value", "userused@"+req.LinuxUsername+",userquota@"+req.LinuxUsername, source)
		if err == nil {
			v := strings.Fields(string(out))
			if len(v) == 2 {
				used, _ := strconv.ParseInt(v[0], 10, 64)
				quota, _ := strconv.ParseInt(v[1], 10, 64)
				res["userUsed"], res["userQuota"] = used, quota
			}
		}
	}
	replyOk(nc, msg.Reply, res)
}

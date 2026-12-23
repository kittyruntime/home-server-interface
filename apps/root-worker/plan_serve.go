package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	nats "github.com/nats-io/nats.go"
)

// ── Preview and apply (#36) ──────────────────────────────────────────────────

var planBuilders = map[string]func(json.RawMessage) (*opPlan, *fsError){
	"format":                 planFormat,
	"part.init":              planPartInit,
	"part.create":            planPartCreate,
	"part.delete":            planPartDelete,
	"pv.create":              planPvCreate,
	"vg.create":              planVgCreate,
	"lv.create":              planLvCreate,
	"lv.remove":              planLvRemove,
	"vg.remove":              planVgRemove,
	"mount":                  planMount,
	"mount.remote":           planRemoteMount,
	"mount.remote.remove":    planRemoteMountRemove,
	"umount":                 planUmount,
	"raid.create":            planRaidCreate,
	"raid.stop":              planRaidStop,
	"raid.fail":              planRaidFail,
	"raid.remove":            planRaidRemove,
	"raid.add":               planRaidAdd,
	"import.assemble":        planImportAssemble,
	"import.activate":        planImportActivate,
	"zfs.import":             planZfsImport,
	"zfs.watch":              planZfsWatch,
	"zfs.unwatch":            planZfsUnwatch,
	"zfs.pool.create":        planZfsPoolCreate,
	"zfs.pool.destroy":       planZfsPoolDestroy,
	"zfs.key.load":           planZfsKeyLoad,
	"zfs.key.unload":         planZfsKeyUnload,
	"zfs.key.forget":         planZfsKeyForget,
	"zfs.dataset.create":     planZfsDatasetCreate,
	"zfs.dataset.set":        planZfsDatasetSet,
	"zfs.dataset.destroy":    planZfsDatasetDestroy,
	"zfs.scrub":              planZfsScrub,
	"zfs.replace":            planZfsReplace,
	"zfs.clear":              planZfsClear,
	"zfs.pool.add":           planZfsPoolAdd,
	"zfs.pool.expand":        planZfsPoolExpand,
	"zfs.pool.attach":        planZfsPoolAttach,
	"lvm.snapshot.create":    planLvmSnapshotCreate,
	"lvm.snapshot.destroy":   planLvmSnapshotDestroy,
	"lvm.snapshot.rollback":  planLvmSnapshotRollback,
	"lvm.snapshot.restore":   planLvmSnapshotRestore,
	"lvm.snapshot.rules":     planLvmSnapshotRules,
	"disk.spindown":          planDiskSpindown,
	"volume.unlock":          planVolumeUnlock,
	"volume.lock":            planVolumeLock,
	"volume.forgetKey":       planVolumeForgetKey,
	"volume.quota.enable":    planVolumeQuotaEnable,
	"volume.userquota":       planVolumeUserQuota,
	"zfs.userquota":          planZfsUserQuota,
	"zfs.replication.save":   planZfsReplicationSave,
	"zfs.replication.remove": planZfsReplicationRemove,
	"zfs.zvol.create":        planZfsZvolCreate,
	"zfs.zvol.resize":        planZfsZvolResize,
	"zfs.zvol.destroy":       planZfsZvolDestroy,
	"zfs.snapshot.create":    planZfsSnapshotCreate,
	"zfs.snapshot.destroy":   planZfsSnapshotDestroy,
	"zfs.snapshot.rollback":  planZfsSnapshotRollback,
	"zfs.snapshot.restore":   planZfsSnapshotRestore,
	"zfs.snapshot.rules":     planZfsSnapshotRules,
	"smb.sync":               planSmbSync,
	"user.create":            planUserCreate,
	"group.leave":            planGroupLeave,
	"volume.create":          planVolumeCreate,
	"volume.remove":          planVolumeRemove,
	"volume.expand":          planVolumeExpand,
	"storage.reapply":        planStorageReapply,
	"removable.mount":        planRemovableMount,
	"removable.eject":        planRemovableEject,
	"vm.create":              planVMCreate,
	"vm.start":               planVMStart,
	"vm.shutdown":            planVMShutdown,
	"vm.destroy":             planVMDestroy,
	"vm.reboot":              planVMReboot,
	"vm.autostart":           planVMAutostart,
	"vm.remove":              planVMRemove,
	"vm.network":             planVMNetwork,
	"vm.update":              planVMUpdate,
	"network.bridge":         planNetworkBridge,
	"storage.accept":         planStorageAccept,
	"system.identity":        planSystemIdentity,
	"firewall.apply":         planFirewallApply,
	"network.ipv4":           planNetworkIPv4,
	"tls.enable":             planTLSEnable,
	"tls.useLocal":           planTLSUseLocal,
	"tls.import":             planTLSImport,
	"tls.proxy":              planTLSProxy,
	"tls.standardPorts":      planTLSStandardPorts,
	"proxy.enable":           planProxyEnable,
	"proxy.disable":          planProxyDisable,
	"proxy.settings":         planProxySettings,

	"backup.repository.save":   planRepositorySave,
	"backup.repository.remove": planRepositoryRemove,
	"backup.plan.save":         planBackupPlanSave,
	"backup.plan.remove":       planBackupPlanRemove,
	"backup.restore":           planRestore,
}

type planPreview struct {
	Steps       []planStep `json:"steps"`
	Fingerprint string     `json:"fingerprint"`
}

type planApply struct {
	OK       bool           `json:"ok"`
	Error    string         `json:"error,omitempty"`
	Steps    []planStep     `json:"steps"`
	Results  []stepResult   `json:"results"`
	Warnings []string       `json:"warnings,omitempty"`
	Reply    map[string]any `json:"reply,omitempty"`
}

func buildPlan(op string, input json.RawMessage) (*opPlan, *fsError) {
	build, ok := planBuilders[op]
	if !ok {
		return nil, &fsError{Code: "ERR", Message: "unknown operation: " + op}
	}
	return build(input)
}

func previewPlan(op string, input json.RawMessage) (*planPreview, *fsError) {
	p, fe := buildPlan(op, input)
	if fe != nil {
		return nil, fe
	}
	return &planPreview{Steps: orEmpty(p.Steps), Fingerprint: p.fingerprint(input)}, nil
}

// orEmpty keeps a plan with nothing to do a JSON list, not null: callers
// spread steps and results (a user who never joined the share group has no
// group.leave step).
func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// applyPlan rebuilds the plan and runs it only if it is still the one that
// was previewed.
func applyPlan(op string, input json.RawMessage, fingerprint string) (*planApply, *fsError) {
	if op == "smb.sync" {
		// Held from the fingerprint check to the last step: an automatic sync
		// must not rewrite smb.conf in between.
		smbMu.Lock()
		defer smbMu.Unlock()
	}
	if strings.HasPrefix(op, "removable.") {
		// An automatic mount picks folder names too.
		usbMu.Lock()
		defer usbMu.Unlock()
	}
	if strings.HasPrefix(op, "vm.") {
		// Names, disks and networks are checked, then made, in one go.
		vmMu.Lock()
		defer vmMu.Unlock()
	}
	p, fe := buildPlan(op, input)
	if fe != nil {
		return nil, fe
	}
	if p.fingerprint(input) != fingerprint {
		return nil, &fsError{Code: "ESTALE", Message: "The server changed since this preview; review the plan again"}
	}
	results, ok, warnings := p.execute()
	if ok {
		warnings = append(warnings, refreshDescriptions(p, time.Now())...)
	}
	out := &planApply{OK: ok, Steps: orEmpty(p.Steps), Results: orEmpty(results), Warnings: warnings, Reply: p.Reply}
	for i, r := range results {
		if r.Status == "failed" {
			out.Error = r.Error
		}
		if p.Steps[i].Deferred && r.Detail != "" {
			out.Steps[i].Diff = r.Detail
		}
	}
	logger.Info("plan applied", "op", op, "ok", ok, "warnings", len(warnings))
	return out, nil
}

func handlePlanPreview(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Op    string          `json:"op"`
		Input json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	prev, fe := previewPlan(req.Op, req.Input)
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, prev)
}

func handlePlanApply(nc *nats.Conn, msg *nats.Msg) {
	var req struct {
		Op          string          `json:"op"`
		Input       json.RawMessage `json:"input"`
		Fingerprint string          `json:"fingerprint"`
	}
	if err := json.Unmarshal(msg.Data, &req); err != nil {
		replyErr(nc, msg.Reply, badRequest(err))
		return
	}
	res, fe := applyPlan(req.Op, req.Input, req.Fingerprint)
	if fe != nil {
		replyErr(nc, msg.Reply, fe)
		return
	}
	replyOk(nc, msg.Reply, res)
}

func runPlanCLI(args []string) int {
	usage := "usage: hsi-worker plan preview <op> <input-json> | apply <op> <input-json> <fingerprint>"
	if len(args) < 3 || (args[0] == "apply" && len(args) < 4) {
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	var out any
	var fe *fsError
	switch args[0] {
	case "preview":
		out, fe = previewPlan(args[1], json.RawMessage(args[2]))
	case "apply":
		out, fe = applyPlan(args[1], json.RawMessage(args[2]), args[3])
	default:
		fmt.Fprintln(os.Stderr, usage)
		return 2
	}
	if fe != nil {
		fmt.Fprintf(os.Stderr, "%s: %s\n", fe.Code, fe.Message)
		return 1
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(b))
	if res, ok := out.(*planApply); ok && !res.OK {
		return 1
	}
	return 0
}

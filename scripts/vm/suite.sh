#!/usr/bin/env bash
# Usage: VM_DIR=<scratch> scripts/vm/suite.sh <scenario> <archive> <version>
#
#   fresh   install the built archive on a blank VM, add data, reboot, then
#           refuse a broken update and check the rollback kept everything
#   update  install the latest published release, add data, update to the
#           built archive, roll back to the published release, update again
#   storage create a mirrored volume through the API, check mdadm, LVM, the
#           mount, fstab, the Place and the share on the host, then reboot
#   network hand the network to NetworkManager, change the addressing through
#           the API and keep it, then apply a wrong address without keeping it
#           and check NetworkManager restores the network by itself
#   recovery grow a mirrored volume into its free space, replace a failed disk
#           and wait for the rebuild, grow it onto larger disks (#7), then boot
#           without the volume's disks
#           (held, nothing written to the boot disk) and with them again
#   features each feature checked on the host (#38): an account (Linux and
#           Samba), the file manager as that account on a volume, SMB from a
#           client, an AI assistant over MCP with access tokens (#138), and an
#           App Store app installed, changed and removed
#   restore back up the configuration of a NAS with a mirror and an account,
#           replace the system disk, install again and restore the backup:
#           the volume comes back with its files, owners, Place and share
#   faults  the mirror read-only, then another filesystem in its place: HSI
#           holds it and writes nothing; then it fills up during an upload
#   zfs     ZFS from Debian's zfs-dkms: a mirror pool made by hand is shown
#           as volumes, watched, exported (held), imported back through
#           HSI and kept across a reboot; a pool whose dataset would mount
#           outside the data folders is refused and exported again
#   interrupted with /tmp on its own noexec filesystem: the power is cut
#           during an update (rolled back) and during a configuration restore
#           on a new system disk (which still goes through)
#
# Each run uses a disposable VM (lib.sh). Exit status 0 means every check held.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
# shellcheck source=scripts/vm/lib.sh
source "$here/lib.sh"

scenario="${1:?scenario}"; archive="${2:?archive}"; version="v${3#v}"
# The zfs scenario grows a pool with disks 5 and 6, and widens a raidz with 7.
[[ $scenario == zfs ]] && VM_DATA_DISKS=7
# The vms scenario runs VMs inside the test VM: KVM must reach it.
[[ $scenario == vms || $scenario == vms-lxc ]] && { VM_CPU=host; VM_MEMORY=4096; }
REPO="kittyruntime/home-server-interface"
DB=/opt/hsi/database/data/hsi.db
trap 'vm_ssh "journalctl -u hsi-server -n 80 --no-pager; tail -n 200 /var/log/hsi/app.log /var/log/hsi/root-worker.log" > "$VM_DIR/hsi-server.log" 2>&1 || true; vm_stop' EXIT

install_build() {
  log "Installing the built archive $version"
  vm_put "$archive" "/root/$(basename "$archive")"
  vm_put "$root/scripts/install.sh" /root/install.sh
  vm_ssh "VERSION=$version HSI_RELEASE_ARCHIVE=/root/$(basename "$archive") bash /root/install.sh" > "$VM_DIR/install-$version.log" 2>&1 \
    || { tail -40 "$VM_DIR/install-$version.log"; fail "install of $version failed"; }
}

# Health, version and services, as the installer's own gate sees them.
expect_running() {
  local want="$1" health
  # A fresh install serves HTTPS on the backend port; older installs may use 443.
  health=$(vm_ssh 'for i in $(seq 1 90); do for p in 9001 443; do curl -sfk "https://127.0.0.1:$p/health" && exit 0; done; sleep 2; done; exit 1') \
    || { vm_ssh 'systemctl --no-pager status hsi-server hsi-worker | grep -E "^. |Active:"; ss -ltnp | grep -E ":(9001|443) "; journalctl -b -u hsi-server -u hsi-worker -n 40 --no-pager; tail -n 60 /var/log/hsi/app.log /var/log/hsi/root-worker.log'; fail "health endpoint never answered (expected $want)"; }
  python3 -c 'import json,sys; h=json.loads(sys.argv[1]); assert h["status"]=="ok" and h["db"] and h.get("worker", h.get("nats")), h; assert h["version"]==sys.argv[2], (h["version"], sys.argv[2])' "$health" "$want" \
    || fail "unexpected health: $health"
  vm_ssh 'systemctl is-active --quiet hsi-server hsi-worker' || fail "a service is not active"
  log "Running $want: $health"
}

# The migration ledger lists exactly the migrations shipped with $1's source.
expect_ledger() {
  local shipped
  shipped=$(cd "$root/packages/database/prisma/schema/migrations" && find . -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | paste -sd,)
  vm_ssh "python3 -c 'import sqlite3,sys; c=sqlite3.connect(\"file:$DB?mode=ro\",uri=True); got=\",\".join(r[0] for r in c.execute(\"select migration_name from _prisma_migrations where finished_at is not null and rolled_back_at is null order by 1\")); assert got==sys.argv[1], (got, sys.argv[1])' '$shipped'" \
    || fail "migration ledger does not match the shipped migrations ($shipped)"
}

# Rows and files an administrator would have: they must survive everything.
add_data() {
  log "Adding a place, a group and files"
  vm_ssh "python3 - <<'PY'
import sqlite3
c = sqlite3.connect('$DB')
c.execute(\"INSERT INTO Place (id, name, path, createdAt, updatedAt) VALUES ('vm-place', 'VM test', '/srv/vm-test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)\")
c.execute(\"INSERT INTO \\\"Group\\\" (id, name, createdAt) VALUES ('vm-group', 'vm-testers', CURRENT_TIMESTAMP)\")
c.commit()
PY
mkdir -p /srv/vm-test/nested && for i in 1 2 3; do head -c 2M /dev/urandom > /srv/vm-test/nested/file\$i.bin; done
(cd /srv/vm-test && find . -type f -exec sha256sum {} + | sort > /root/vm-test.sha256)"
}

expect_data() {
  vm_ssh "python3 -c 'import sqlite3; c=sqlite3.connect(\"file:$DB?mode=ro\",uri=True); assert c.execute(\"select name, path from Place where id=\\\"vm-place\\\"\").fetchone()==(\"VM test\",\"/srv/vm-test\"); assert c.execute(\"select name from \\\"Group\\\" where id=\\\"vm-group\\\"\").fetchone()==(\"vm-testers\",)' && cd /srv/vm-test && find . -type f -exec sha256sum {} + | sort | cmp -s - /root/vm-test.sha256" \
    || fail "data added before was lost or changed"
  log "Data intact"
}

# seed_preferences / expect_preferences: the administrator's per-account
# preferences (legacy-valid theme and accent, which every release reads) must
# come through an update and a rollback unchanged.
seed_preferences() {
  log "Saving the administrator's preferences"
  api_setup
  api user.updatePreferences '{"locale":"fr","sidebarOrder":["files","apps","monitor"],"theme":"dark","accent":"purple"}' >/dev/null
}

expect_preferences() {
  api_query user.preferences | python3 -c 'import json,sys; p=json.load(sys.stdin); assert p.get("locale")=="fr" and p.get("sidebarOrder")==["files","apps","monitor"] and p.get("theme")=="dark" and p.get("accent")=="purple", p' \
    || fail "the preferences saved before the update were lost or changed"
  log "Preferences intact"
}

# The anonymous telemetry identifier: a new one at each update would count the
# same server several times.
telemetry_id() {
  api_query telemetry.status | python3 -c 'import json,sys; print(json.load(sys.stdin)["payload"]["installation_id"])'
}

expect_telemetry_id() {
  local now
  now=$(telemetry_id) || fail "could not read the telemetry identifier"
  [[ -n "$now" && "$now" == "$1" ]] || fail "the telemetry identifier changed: $1, then $now"
  log "Telemetry identifier unchanged"
}

# A release whose server exits at once: the installer must roll back by itself.
broken_update() {
  local bad="v99.0.0" dir="$VM_DIR/broken"
  log "Installing a broken $bad: expecting an automatic rollback"
  rm -rf "$dir" && mkdir -p "$dir" && tar -xzf "$archive" -C "$dir"
  mv "$dir/hsi-$version" "$dir/hsi-$bad"
  echo 'process.exit(1)' > "$dir/hsi-$bad/server.js"
  tar -czf "$VM_DIR/hsi-$bad-linux-amd64.tar.gz" -C "$dir" "hsi-$bad"
  vm_put "$VM_DIR/hsi-$bad-linux-amd64.tar.gz" /root/
  if vm_ssh "VERSION=$bad HSI_RELEASE_ARCHIVE=/root/hsi-$bad-linux-amd64.tar.gz bash /root/install.sh" > "$VM_DIR/install-$bad.log" 2>&1; then
    fail "the broken release was accepted"
  fi
  grep -q 'Rolled back' "$VM_DIR/install-$bad.log" || { tail -30 "$VM_DIR/install-$bad.log"; fail "no rollback reported"; }
}

# Calls the API as an administrator, from inside the VM (the health and API
# answer local callers). The session token is signed with the installation's
# JWT secret for an administrator row added for the test.
api_setup() {
  vm_ssh "python3 - <<'PY'
import sqlite3
c = sqlite3.connect('$DB')
c.execute(\"INSERT OR IGNORE INTO User (id, username, password, isAdmin, updatedAt) VALUES ('vm-admin', 'vmadmin', 'x', 1, CURRENT_TIMESTAMP)\")
c.commit()
PY"
  sign_token vm-admin true /root/token
}

# sign_token <user id> <true|false: administrator> <file>: a session token for
# that account, for API_TOKEN=<file> api ...
sign_token() {
  vm_ssh "python3 - '$1' '$2' '$3' <<'PY'
import base64, hashlib, hmac, json, sys, time, uuid
user, admin, path = sys.argv[1], sys.argv[2] == 'true', sys.argv[3]
secret = next(l.split('=', 1)[1].strip() for l in open('/opt/hsi/.env') if l.startswith('JWT_SECRET='))
b64 = lambda d: base64.urlsafe_b64encode(d).rstrip(b'=')
head = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode())
body = b64(json.dumps({'userId': user, 'isAdmin': admin, 'isUserManager': admin, 'capabilities': [], 'mustChangePassword': False,
                       'jti': str(uuid.uuid4()), 'iat': int(time.time()), 'exp': int(time.time()) + 7200}).encode())
sig = b64(hmac.new(secret.encode(), head + b'.' + body, hashlib.sha256).digest())
open(path, 'w').write((head + b'.' + body + b'.' + sig).decode())
PY"
}

# api <procedure> <json input>: the tRPC result data, or a failure.
api() {
  local out
  out=$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat ${API_TOKEN:-/root/token})\" -H 'content-type: application/json' --data-binary @- https://127.0.0.1:9001/trpc/$1" <<<"$2") \
    || fail "API $1 unreachable"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert "result" in r, r.get("error", r); print(json.dumps(r["result"]["data"]))' "$out" \
    || fail "API $1 failed: $out"
}

# api_query <procedure>: a tRPC query (GET, no input).
api_query() {
  local out
  out=$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat ${API_TOKEN:-/root/token})\" https://127.0.0.1:9001/trpc/$1") || fail "API $1 unreachable"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert "result" in r, r.get("error", r); print(json.dumps(r["result"]["data"]))' "$out" \
    || fail "API $1 failed: $out"
}

# api_get <procedure> <json input>: a tRPC query that takes an input.
api_get() {
  local out
  out=$(vm_ssh "curl -sk -G -H \"authorization: Bearer \$(cat ${API_TOKEN:-/root/token})\" --data-urlencode input@- https://127.0.0.1:9001/trpc/$1" <<<"$2") \
    || fail "API $1 unreachable"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert "result" in r, r.get("error", r); print(json.dumps(r["result"]["data"]))' "$out" \
    || fail "API $1 failed: $out"
}

# wait_job <reply with a jobId> <what>: waits for the worker job to complete,
# and fails with the job's own error otherwise.
wait_job() {
  local job status i
  job=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["jobId"])' "$1")
  for i in $(seq 1 60); do
    status=$(api_get tasks.get "{\"jobId\":\"$job\"}")
    case $(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["status"])' "$status") in
      completed) return ;;
      failed) fail "$2: $status" ;;
    esac
    sleep 1
  done
  fail "$2: the job did not end: $status"
}

# api_error <procedure> <json input>: the error message of a call that must fail.
api_error() {
  local out
  out=$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat ${API_TOKEN:-/root/token})\" -H 'content-type: application/json' --data-binary @- https://127.0.0.1:9001/trpc/$1" <<<"$2") \
    || fail "API $1 unreachable"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert "error" in r, r; print(r["error"]["message"])' "$out" \
    || fail "API $1 was accepted: $out"
}

# apply_plan <op> <json input> [router, storage by default]: previews a plan,
# applies exactly it, and prints its reply.
apply_plan() {
  local plan fp result router="${3:-storage}"
  plan=$(api "$router.plan" "{\"op\":\"$1\",\"input\":$2}")
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  result=$(api "$router.execute" "{\"op\":\"$1\",\"input\":$2,\"fingerprint\":\"$fp\"}")
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["ok"], r; print(json.dumps(r.get("reply")))' "$result" \
    || fail "$1 failed: $result"
}

# The blank data disks, by the serial QEMU gives them.
data_disk() { vm_ssh "basename \$(readlink -f /dev/disk/by-id/virtio-HSI-DATA-$1)"; }

# create_mirror [percent of the volume group the volume takes, 100 by default]
create_mirror() {
  local a b input plan fp result
  a=$(data_disk 1); b=$(data_disk 2)
  log "Creating a mirrored volume on $a and $b through the API"
  input="{\"disks\":[\"$a\",\"$b\"],\"redundancy\":\"raid1\",\"vg\":\"vmvg\",\"lv\":\"vmlv\",\"lvPercent\":${1:-100},\"label\":\"vmdata\",\"mountpoint\":\"/srv/vm-mirror\",\"access\":\"shared\"}"
  input="{\"volume\":$input,\"place\":{\"name\":\"Mirror\"},\"share\":{\"smbName\":\"mirror\"}}"
  plan=$(api storage.volumePlan "{\"input\":$input}")
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  result=$(api storage.volumeApply "{\"input\":$input,\"fingerprint\":\"$fp\"}")
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["ok"], r' "$result" || fail "volume creation failed: $result"
  fast_resync
}

# LVM snapshots on vmvg/vmlv (60 % of its group): taken, never a volume of
# its own, browsed and a deleted file restored next to where it was, rolled
# back, scheduled by the hourly maintenance, deleted.
lvm_snapshots() {
  local snap out
  log "LVM snapshots of vmvg/vmlv through HSI"
  vm_ssh 'echo keep > /srv/vm-mirror/snapfile.txt && sync'
  apply_plan lvm.snapshot.create '{"lv":"vmvg/vmlv","sizePct":10}' >/dev/null
  snap=$(vm_ssh "lvs --noheadings -o lv_name vmvg | tr -d ' ' | grep -- '-hsi-manual-'")
  [[ -n $snap ]] || fail "no manual snapshot of vmvg/vmlv"
  api_query storage.volumes.overview | python3 -c 'import json,sys; v=json.load(sys.stdin)["volumes"]; assert [x["mountPoint"] for x in v if x.get("mountPoint")]==["/srv/vm-mirror"], [(x["name"], x.get("mountPoint")) for x in v]' \
    || fail "the snapshot shows as a volume, or the volume changed"
  vm_ssh 'rm /srv/vm-mirror/snapfile.txt'
  api_get storage.zfs.lvmSnapshotLs "{\"snapshot\":\"vmvg/$snap\",\"path\":\"\"}" | grep -q '"snapfile.txt"' || fail "the snapshot does not list snapfile.txt"
  apply_plan lvm.snapshot.restore "{\"snapshot\":\"vmvg/$snap\",\"path\":\"snapfile.txt\"}" >/dev/null
  vm_ssh 'for i in $(seq 1 30); do cat /srv/vm-mirror/snapfile\ \(restored\ *\).txt 2>/dev/null | grep -q keep && exit 0; sleep 1; done; exit 1' || fail "snapfile.txt was not restored"
  vm_ssh '! findmnt -rn | grep -q /run/hsi/lvm-snap' || fail "a snapshot stayed mounted after the restore"
  vm_ssh 'touch /srv/vm-mirror/later.txt'
  apply_plan lvm.snapshot.rollback "{\"snapshot\":\"vmvg/$snap\"}" >/dev/null
  vm_ssh 'for i in $(seq 1 30); do findmnt /srv/vm-mirror >/dev/null && [ -e /srv/vm-mirror/snapfile.txt ] && [ ! -e /srv/vm-mirror/later.txt ] && exit 0; sleep 1; done; exit 1' \
    || fail "the roll back did not bring vmvg/vmlv back to its snapshot, mounted"
  apply_plan lvm.snapshot.rules '{"rules":[{"lv":"vmvg/vmlv","every":"hourly","keep":1,"sizePct":5}]}' >/dev/null
  out=$(vm_ssh 'systemctl start hsi-maintenance.service; lvs --noheadings -o lv_name vmvg')
  grep -q -- '-hsi-hourly-' <<<"$out" || fail "the hourly maintenance took no LVM snapshot: $out"
  snap=$(grep -o 'vmlv-hsi-hourly-[0-9-]*' <<<"$out" | head -1)
  apply_plan lvm.snapshot.rules '{"rules":[]}' >/dev/null
  apply_plan lvm.snapshot.destroy "{\"snapshot\":\"vmvg/$snap\"}" >/dev/null
  vm_ssh "! lvs vmvg/$snap >/dev/null 2>&1" || fail "vmvg/$snap was not deleted"
  log "LVM snapshots taken, restored, rolled back, scheduled and deleted"
}

expect_mirror() {
  # Each check names itself; a failure shows the state it looked at.
  vm_ssh 'md=$(lsblk -nro NAME,TYPE | awk "\$2==\"raid1\"{print \$1; exit}")
    check() { local what=$1; shift; if "$@" >/dev/null 2>&1; then echo "ok   $what"; else echo "FAIL $what"; failed=1; fi; }
    failed=0
    check "a RAID 1 array exists" test -n "$md"
    check "the array has 2 active devices" sh -c "mdadm --detail /dev/$md | grep -Eq \"Active Devices *: *2\""
    check "mdadm.conf lists the array" grep -q "^ARRAY " /etc/mdadm/mdadm.conf
    check "the logical volume exists" sh -c "lvs --noheadings -o lv_name vmvg | grep -qw vmlv"
    check "the volume is mounted" findmnt /srv/vm-mirror
    check "fstab mounts it by UUID with nofail" sh -c "grep -E \"^UUID=[^[:space:]]+[[:space:]]+/srv/vm-mirror[[:space:]]\" /etc/fstab | grep -q nofail"
    check "the volume is writable" sh -c "touch /srv/vm-mirror/.w && rm /srv/vm-mirror/.w"
    if [ "$failed" = 1 ]; then
      echo "--- lsblk"; lsblk -o NAME,TYPE,SIZE,MOUNTPOINTS
      echo "--- mdadm"; mdadm --detail /dev/$md 2>&1 | head -30
      echo "--- mdadm.conf"; grep -v "^#" /etc/mdadm/mdadm.conf 2>&1
      echo "--- fstab"; cat /etc/fstab
      exit 1
    fi' || fail "the mirrored volume is not as requested on the host"
  vm_ssh "python3 -c 'import sqlite3; c=sqlite3.connect(\"file:$DB?mode=ro\",uri=True); assert c.execute(\"select count(*) from Place where path=\\\"/srv/vm-mirror\\\"\").fetchone()[0]==1'" \
    || fail "no Place for the volume"
  # HSI keeps its own smb.conf and points smbd at it (systemd drop-in).
  vm_ssh 'conf=$(systemctl show -p ExecStart smbd | grep -o -- "--configfile=[^ ;]*" | cut -d= -f2)
    testparm -s "${conf:-/etc/samba/smb.conf}" 2>/dev/null | awk "/^\[/{s=\$0} s==\"[mirror]\" && /path = \/srv\/vm-mirror\$/{f=1} END{exit !f}"' \
    || { vm_ssh 'cat /etc/nasui/samba/smb.conf'; fail "no SMB share for the volume"; }
  log "Mirror, LVM, mount, fstab, Place and share in place"
}

# The cloud image's network goes to NetworkManager, as on a server where it
# manages the interface. Run detached: SSH drops while the network switches.
network_to_networkmanager() {
  log "Handing the network to NetworkManager"
  vm_apt_install network-manager || fail "could not install NetworkManager"
  vm_ssh 'cat > /root/to-nm.sh <<"SH"
set -x
nic=$(ip -o -4 route show default | awk "{print \$5; exit}")
printf "[keyfile]\nunmanaged-devices=none\n[ifupdown]\nmanaged=true\n" > /etc/NetworkManager/conf.d/99-hsi-test.conf
for f in /etc/netplan/*.yaml; do [ -e "$f" ] && mv "$f" "$f.disabled"; done
[ -f /etc/network/interfaces ] && sed -i "/$nic/d" /etc/network/interfaces
rm -f /etc/network/interfaces.d/*
systemctl disable --now systemd-networkd.service systemd-networkd.socket 2>/dev/null
systemctl restart NetworkManager
sleep 2
nmcli connection add type ethernet ifname "$nic" con-name hsi-test ipv4.method auto ipv6.method ignore
nmcli connection up hsi-test
SH
nohup bash /root/to-nm.sh >/root/to-nm.log 2>&1 &' || true
  sleep 20
  vm_wait_ssh 300
  vm_ssh 'nmcli -t -f DEVICE,STATE,CONNECTION device status' || fail "NetworkManager does not answer"
}

nic_method() { vm_ssh 'nmcli -t -f ipv4.method connection show hsi-test | cut -d: -f2'; }

network_scenario() {
  local status nic plan fp reply checkpoint input
  status=$(api_query network.status)
  nic=$(python3 -c 'import json,sys; s=json.loads(sys.argv[1]); assert not s.get("unavailable"), s; m=[i for i in s["interfaces"] if i["managed"]]; assert m, s; print(m[0]["device"])' "$status") \
    || fail "no interface HSI can manage: $status"
  log "Switching $nic to manual addressing at the same address, then keeping it"
  input="{\"op\":\"network.ipv4\",\"input\":{\"device\":\"$nic\",\"method\":\"manual\",\"address\":\"10.0.2.15/24\",\"gateway\":\"10.0.2.2\",\"dns\":[\"10.0.2.3\"]}}"
  plan=$(api storage.plan "$input")
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  reply=$(api storage.execute "${input%\}},\"fingerprint\":\"$fp\"}")
  checkpoint=$(python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["ok"], r; print(r["reply"]["checkpoint"])' "$reply") || fail "network change failed: $reply"
  [[ $(nic_method) == manual ]] || fail "the connection is not manual after the change"
  api_query network.status | python3 -c 'import json,sys; s=json.load(sys.stdin); assert sys.argv[1] in s["pending"], s["pending"]' "$checkpoint" || fail "the change is not listed as waiting"
  api network.confirm "{\"checkpoint\":\"$checkpoint\"}" >/dev/null
  sleep 5
  [[ $(nic_method) == manual ]] || fail "the kept change did not stay"
  log "Kept: $nic is manual"

  log "Applying an address that cuts SSH off, without keeping it"
  input="{\"op\":\"network.ipv4\",\"input\":{\"device\":\"$nic\",\"method\":\"manual\",\"address\":\"10.0.2.99/24\",\"gateway\":\"10.0.2.2\"}}"
  plan=$(api storage.plan "$input")
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  # The reply may never come back: the address the API answers on changes.
  vm_ssh "nohup curl -sk -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' --data-binary '${input%\}},\"fingerprint\":\"$fp\"}' https://127.0.0.1:9001/trpc/storage.execute >/root/cut.json 2>&1 &" || true
  sleep 30
  vm_ssh true 2>/dev/null && fail "SSH still answered at the old address: the wrong address was not applied"
  log "SSH cut off as expected; waiting for NetworkManager to restore the network"
  vm_wait_ssh 300
  vm_ssh 'ip -4 -o addr show' | grep -q '10.0.2.15/24' || fail "the previous address is not back"
  [[ $(nic_method) == manual ]] || fail "the previous settings are not back"
  vm_ssh "nmcli -t -f ipv4.addresses connection show hsi-test" | grep -q '10.0.2.15/24' || fail "the connection still has the wrong address"
  log "NetworkManager restored the previous settings by itself"
}

# Files on the mirror, owned by a non-root account: their content, owner and
# mode must come through every step unchanged.
add_mirror_data() {
  log "Writing files on the mirror"
  vm_ssh 'mkdir -p /srv/vm-mirror/data/nested && for i in 1 2 3 4; do head -c 8M /dev/urandom > /srv/vm-mirror/data/nested/file$i.bin; done
    chown -R 1234:1234 /srv/vm-mirror/data && chmod 0750 /srv/vm-mirror/data/nested
    cd /srv/vm-mirror/data && { find . -type f -exec sha256sum {} +; find . -printf "%p %u %g %m\n"; } | sort' > "$VM_DIR/mirror.sum"
}

expect_mirror_data() {
  # Kept on this side: the restore scenario replaces the system disk.
  vm_ssh 'cd /srv/vm-mirror/data && { find . -type f -exec sha256sum {} +; find . -printf "%p %u %g %m\n"; } | sort' | diff "$VM_DIR/mirror.sum" - \
    || fail "files on the mirror were lost or changed"
  log "Files on the mirror intact"
}

mirror_array() { vm_ssh 'lsblk -nro NAME,TYPE | awk "\$2==\"raid1\"{print \$1; exit}"'; }

# Waits for the mirror to be in sync on two disks: HSI refuses to reshape an
# array during a resync or a rebuild.
# The test disks are small and idle: let md resync them as fast as they go
# rather than at its default ceiling. Set again after each boot.
fast_resync() {
  vm_ssh 'sysctl -qw dev.raid.speed_limit_min=500000 dev.raid.speed_limit_max=5000000 2>/dev/null || true'
}

wait_clean() {
  local md
  md=$(mirror_array)
  fast_resync
  vm_ssh "for i in \$(seq 1 900); do d=\$(mdadm --detail /dev/$md); echo \"\$d\" | grep -Eq 'State : (clean|active) *\$' && echo \"\$d\" | grep -Eq 'Active Devices *: *2' && exit 0; sleep 1; done; mdadm --detail /dev/$md; exit 1" \
    || fail "$md did not get in sync"
}

# expect_hold <blocked|back|none> [reason]: the guard's view of the mirror,
# which it refreshes every minute.
expect_hold() {
  local got="" deadline=$((SECONDS + 300))
  while (( SECONDS < deadline )); do
    got=$(api_query storage.volumes.list | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin) if x["mountPoint"]=="/srv/vm-mirror"]; h=(v[0]["hold"] or {}) if v else {}; print((h.get("status") or "none") + ":" + (h.get("reason") or "") if v else "unlisted:")')
    [[ ${got%%:*} == "$1" && ( -z ${2:-} || ${got#*:} == "$2" ) ]] && { log "Hold on the mirror: $got"; return; }
    sleep 10
  done
  fail "the hold on the mirror is $got, expected $1${2:+:$2}"
}

# expect_hold_at <mount point> <status>: the volume guard's hold on a mount
# point (none, blocked or back), within five minutes.
expect_hold_at() {
  local got="" deadline=$((SECONDS + 300))
  while (( SECONDS < deadline )); do
    got=$(api_query storage.volumes.list | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin) if x["mountPoint"]==sys.argv[1]]; print(((v[0]["hold"] or {}).get("status") or "none") if v else "unlisted")' "$1")
    [[ $got == "$2" ]] && { log "Hold on $1: $got"; return; }
    sleep 5
  done
  fail "the hold on $1 is $got, expected $2"
}

# expect_held_off: the file manager is refused on the held mirror and its
# share is not offered.
expect_held_off() {
  api_error fs.mkdir '{"parentPath":"/srv/vm-mirror","name":"stray"}' | grep -q 'resume it in Storage first' \
    || fail "the file manager was not refused on the held volume"
  vm_ssh '! test -e /srv/vm-mirror/stray' || fail "the file manager wrote on the held volume"
  vm_ssh 'conf=$(systemctl show -p ExecStart smbd | grep -o -- "--configfile=[^ ;]*" | cut -d= -f2)
    testparm -s "${conf:-/etc/samba/smb.conf}" 2>/dev/null | awk "/^\[/{s=\$0} s==\"[mirror]\" && /available = No/{f=1} END{exit !f}"' \
    || fail "the share of the held volume is still offered"
}

# resume_mirror: the mirror is back as it should be; the administrator resumes it.
resume_mirror() {
  expect_hold back
  api storage.volumes.resume '{"mountPoint":"/srv/vm-mirror"}' >/dev/null
  expect_hold none
}

expand_mirror() {
  local uuid before after
  uuid=$(vm_ssh 'findmnt -no UUID /srv/vm-mirror')
  before=$(vm_ssh 'findmnt -bno SIZE /srv/vm-mirror')
  wait_clean
  log "Growing the mirror into the free space of its volume group"
  apply_plan volume.expand "{\"uuid\":\"$uuid\",\"mode\":\"vgFree\"}" >/dev/null
  after=$(vm_ssh 'findmnt -bno SIZE /srv/vm-mirror')
  (( after > before * 3 / 2 )) || fail "the filesystem did not grow: $before -> $after bytes"
  vm_ssh 'lvs --noheadings -o vg_free --units b --nosuffix vmvg' | awk '{exit !($1 < 64*1024*1024)}' \
    || fail "the volume group still has free space after the expansion"
  log "Grown from $before to $after bytes"
}

replace_disk() {
  local md old new
  md=$(mirror_array); old=$(data_disk 2); new=$(data_disk 3)
  log "Replacing $old with $new in $md"
  apply_plan raid.fail "{\"name\":\"$md\",\"device\":\"$old\"}" >/dev/null
  apply_plan raid.remove "{\"name\":\"$md\",\"device\":\"$old\"}" >/dev/null
  apply_plan raid.add "{\"name\":\"$md\",\"device\":\"$new\"}" >/dev/null
  wait_clean
  vm_ssh "mdadm --detail /dev/$md | grep -q '/dev/$new' && ! mdadm --detail /dev/$md | grep -q '/dev/$old\$'" \
    || fail "$md does not have $new in place of $old"
  log "$md rebuilt onto $new"
}

# grow_mirror_disks: the mirror's disks are replaced by larger ones (the VM
# off, its virtual disks grown from 4G to 8G), then the mirror is grown to
# their size through the API; HSI grows LVM and the filesystem once the new
# space is synchronised (#7).
grow_mirror_disks() {
  local uuid before after i
  uuid=$(vm_ssh 'findmnt -no UUID /srv/vm-mirror')
  before=$(vm_ssh 'findmnt -bno SIZE /srv/vm-mirror')
  vm_poweroff
  log "Replacing the mirror's disks by larger ones (4G to 8G)"
  for ((i = 1; i <= VM_DATA_DISKS; i++)); do qemu-img resize -q "$VM_DIR/data$i.qcow2" 8G; done
  vm_start
  expect_running "$version"; expect_mirror
  wait_clean
  log "Growing the mirror to the size of its disks"
  fast_resync
  apply_plan volume.expand "{\"uuid\":\"$uuid\",\"mode\":\"mirrorGrow\"}" >/dev/null
  vm_until 900 "the volume did not grow once its larger disks were synchronised" \
    "test \$(findmnt -bno SIZE /srv/vm-mirror) -gt $((before * 3 / 2))"
  after=$(vm_ssh 'findmnt -bno SIZE /srv/vm-mirror')
  log "Grown from $before to $after bytes on the larger disks"
}

# Booted without the mirror's disks: HSI runs, holds the volume, and nothing
# can write into the empty mount point on the boot disk.
expect_missing() {
  vm_ssh '! findmnt /srv/vm-mirror >/dev/null' || fail "something is mounted on /srv/vm-mirror"
  expect_hold blocked
  vm_ssh 'touch /srv/vm-mirror/stray 2>/dev/null' && fail "root could write into the empty mount point"
  vm_ssh '[ -z "$(ls -A /srv/vm-mirror)" ]' || fail "the empty mount point is not empty"
  expect_held_off
  log "Missing volume held; the boot disk was not written"
}

# vm_until <seconds> <what> <command>: waits for a command in the VM to succeed.
vm_until() {
  vm_ssh "for i in \$(seq 1 $1); do ($3) >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1" || fail "$2"
}

USER_PASSWORD="vm-user-password"

# An account made through HSI: a Linux account, a Samba account, and HSI's
# own list reads it back.
account_feature() {
  local id
  log "Creating the account vmuser through the API"
  id=$(apply_plan user.create "{\"username\":\"vmuser\",\"password\":\"$USER_PASSWORD\"}" user | python3 -c 'import json,sys; print(json.load(sys.stdin)["user"]["id"])')
  vm_ssh 'id vmuser && getent passwd vmuser | cut -d: -f7 | grep -q nologin' >/dev/null || fail "vmuser has no Linux account, or one with a login shell"
  vm_ssh 'pdbedit -L 2>/dev/null | grep -q "^vmuser:"' || fail "vmuser has no Samba account"
  api_query user.list | python3 -c 'import json,sys; assert any(u["username"]=="vmuser" for u in json.load(sys.stdin))' || fail "HSI does not list vmuser"
  echo "$id" > "$VM_DIR/vmuser.id"
}

# Two-step verification: vmuser turns it on with a code computed from the
# secret, after which its password alone gives a ticket, not a session; a
# wrong code is refused, a recovery code signs in once; an administrator
# resets it and the password alone signs in again.
twofactor_feature() {
  local id setup secret codes ticket out
  log "Two-step verification for vmuser"
  id=$(cat "$VM_DIR/vmuser.id")
  sign_token "$id" false /root/token-vmuser
  setup=$(API_TOKEN=/root/token-vmuser api twoFactor.setup "{\"password\":\"$USER_PASSWORD\"}")
  secret=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["secret"])' "$setup")
  totp() { python3 -c 'import base64,hmac,hashlib,struct,sys,time
k=base64.b32decode(sys.argv[1]+"="*(-len(sys.argv[1])%8)); c=int(time.time())//30+int(sys.argv[2])
h=hmac.new(k,struct.pack(">Q",c),hashlib.sha1).digest(); o=h[-1]&15
print("%06d"%((struct.unpack(">I",h[o:o+4])[0]&0x7fffffff)%1000000))' "$secret" "${1:-0}"; }
  codes=$(API_TOKEN=/root/token-vmuser api twoFactor.confirm "{\"otp\":\"$(totp)\"}")
  python3 -c 'import json,sys; assert len(json.loads(sys.argv[1])["recoveryCodes"])==10' "$codes" || fail "turning two-step verification on gave no recovery codes: $codes"
  out=$(api auth.login "{\"username\":\"vmuser\",\"password\":\"$USER_PASSWORD\"}")
  ticket=$(python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r.get("twoFactor") and "token" not in r, r; print(r["ticket"])' "$out") \
    || fail "the password alone signed vmuser in: $out"
  api_error auth.loginCode "{\"ticket\":\"$ticket\",\"otp\":\"000000\"}" | grep -q 'Invalid code' || fail "a wrong code was accepted"
  recovery=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["recoveryCodes"][0])' "$codes")
  api auth.loginCode "{\"ticket\":\"$ticket\",\"otp\":\"$recovery\"}" | python3 -c 'import json,sys; assert json.load(sys.stdin)["token"]' \
    || fail "the recovery code did not sign vmuser in"
  ticket=$(api auth.login "{\"username\":\"vmuser\",\"password\":\"$USER_PASSWORD\"}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["ticket"])')
  api_error auth.loginCode "{\"ticket\":\"$ticket\",\"otp\":\"$recovery\"}" | grep -q 'Invalid code' || fail "a recovery code worked twice"
  api twoFactor.reset "{\"userId\":\"$id\"}" >/dev/null
  api auth.login "{\"username\":\"vmuser\",\"password\":\"$USER_PASSWORD\"}" | python3 -c 'import json,sys; assert json.load(sys.stdin)["token"]' \
    || fail "after the reset, the password alone does not sign vmuser in"
  log "Two-step verification turned on, used, refused and reset"
}

# Disk standby: a delay on a data disk is kept in HSI's udev rule (by serial)
# and its config, the API reads it back, and "never" removes the rule. The
# virtual disks refuse hdparm -S itself, a warning step.
spindown_feature() {
  local disk serial
  log "Disk standby through HSI"
  vm_apt_install hdparm || fail "could not install hdparm"
  disk=$(data_disk 4)
  serial=$(vm_ssh "lsblk -dno SERIAL /dev/$disk" | tr -d '[:space:]')
  [[ -n $serial ]] || fail "/dev/$disk has no serial"
  apply_plan disk.spindown "{\"serial\":\"$serial\",\"minutes\":20}" >/dev/null
  vm_ssh "grep -q 'ENV{ID_SERIAL_SHORT}==\"$serial\", RUN+=\".*hdparm -S 240 /dev/%k\"' /etc/udev/rules.d/69-hsi-spindown.rules && grep -q '\"$serial\": 20' /etc/hsi/spindown.json" \
    || fail "the standby delay is not in the udev rule and the config"
  api_query storage.diskPower | python3 -c 'import json,sys; d=[x for x in json.load(sys.stdin)["disks"] if x["serial"]==sys.argv[1]]; assert d and d[0]["minutes"]==20, d' "$serial" \
    || fail "the API does not read the standby delay back"
  apply_plan disk.spindown "{\"serial\":\"$serial\",\"minutes\":0}" >/dev/null
  vm_ssh '! test -e /etc/udev/rules.d/69-hsi-spindown.rules' || fail "\"never\" left the udev rule"
  log "Standby delay set, read back and removed"
}

# Push notifications: the server has a VAPID key; a device subscribes with a
# push service endpoint, one elsewhere (here the server itself) is refused,
# and the device is listed, then unsubscribed.
push_feature() {
  local key ep p256 auth
  log "Push notifications"
  key=$(api_query push.key | python3 -c 'import json,sys; print(json.load(sys.stdin)["publicKey"] or "")')
  [[ ${#key} -gt 60 ]] || fail "the server has no VAPID key"
  ep="https://fcm.googleapis.com/fcm/send/vm-test-$RANDOM"
  p256=$(python3 -c 'print("B"+"A"*86)'); auth=$(python3 -c 'print("A"*22)')
  api_error push.subscribe "{\"endpoint\":\"https://127.0.0.1:9001/trpc/auth.logout\",\"keys\":{\"p256dh\":\"$p256\",\"auth\":\"$auth\"}}" | grep -q 'not supported' \
    || fail "an endpoint outside the push services was accepted"
  api push.subscribe "{\"endpoint\":\"$ep\",\"keys\":{\"p256dh\":\"$p256\",\"auth\":\"$auth\"},\"label\":\"VM\"}" >/dev/null
  api_query push.devices | grep -q "$ep" || fail "the subscribed device is not listed"
  # Another account cannot take the endpoint over without the device's keys.
  API_TOKEN=/root/token-vmuser api_error push.subscribe "{\"endpoint\":\"$ep\",\"keys\":{\"p256dh\":\"B$p256\",\"auth\":\"$auth\"}}" | grep -q 'another device' \
    || fail "another account took the push endpoint over"
  api push.unsubscribe "{\"endpoint\":\"$ep\"}" >/dev/null
  api_query push.devices | grep -q "$ep" && fail "the device is still listed after unsubscribing"
  log "Push: key, subscription, refusal and removal"
}

# luks_feature: an encrypted volume on disk 3 (LUKS2, no redundancy), locked,
# a wrong passphrase refused, unlocked with its key kept for the reboot.
luks_feature() {
  local d input plan fp result
  log "An encrypted volume through HSI"
  vm_apt_install cryptsetup-bin || fail "could not install cryptsetup"
  d=$(data_disk 3)
  input="{\"volume\":{\"disks\":[\"$d\"],\"redundancy\":\"none\",\"vg\":\"vmsec\",\"lv\":\"vmsec\",\"lvPercent\":100,\"label\":\"vmsec\",\"mountpoint\":\"/srv/vm-secret\",\"access\":\"keep\",\"passphrase\":\"vm luks phrase\"}}"
  plan=$(api storage.volumePlan "{\"input\":$input}")
  grep -q 'vm luks phrase' <<<"$plan" && fail "the passphrase shows in the plan"
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  result=$(api storage.volumeApply "{\"input\":$input,\"fingerprint\":\"$fp\"}")
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["ok"], r' "$result" || fail "the encrypted volume was not created: $result"
  vm_ssh 'cryptsetup isLuks /dev/vmsec/vmsec && [ "$(findmnt -n -o SOURCE /srv/vm-secret)" = /dev/mapper/hsicrypt-vmsec-vmsec ] && grep -q "/srv/vm-secret.*noauto" /etc/fstab && echo hidden > /srv/vm-secret/note.txt' \
    || fail "the volume is not LUKS, not mounted from its mapper, or not noauto"
  apply_plan volume.lock '{"mountpoint":"/srv/vm-secret"}' >/dev/null
  vm_ssh '! findmnt /srv/vm-secret >/dev/null && [ ! -e /dev/mapper/hsicrypt-vmsec-vmsec ]' || fail "the volume was not locked"
  plan=$(api storage.plan '{"op":"volume.unlock","input":{"mountpoint":"/srv/vm-secret","passphrase":"not the phrase"}}')
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  result=$(api storage.execute "{\"op\":\"volume.unlock\",\"input\":{\"mountpoint\":\"/srv/vm-secret\",\"passphrase\":\"not the phrase\"},\"fingerprint\":\"$fp\"}")
  python3 -c 'import json,sys; assert not json.loads(sys.argv[1])["ok"]' "$result" || fail "a wrong passphrase unlocked the volume"
  apply_plan volume.unlock '{"mountpoint":"/srv/vm-secret","passphrase":"vm luks phrase","keep":true}' >/dev/null
  [[ $(vm_ssh 'cat /srv/vm-secret/note.txt') == hidden ]] || fail "the volume was not unlocked and mounted"
  vm_ssh '[ "$(stat -c %a /etc/hsi/luks-keys/hsicrypt-vmsec-vmsec.key)" = 600 ]' || fail "the key is not kept, root only"
  api_query storage.volumes.luks | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["volumes"] if x["mountPoint"]=="/srv/vm-secret"]; assert v and v[0]["open"] and v[0]["mounted"] and v[0]["keyKept"], v' \
    || fail "the API does not list the encrypted volume as unlocked with a kept key"
  log "Encrypted volume: created, locked, wrong phrase refused, unlocked, key kept"
}

# luks_after_reboot: the worker opened the volume with its kept key; then the
# key is forgotten and the volume removed, its disk free again.
luks_after_reboot() {
  local id plan fp result
  vm_until 60 "the encrypted volume was not unlocked after the reboot" '[ "$(cat /srv/vm-secret/note.txt 2>/dev/null)" = hidden ]'
  apply_plan volume.forgetKey '{"mountpoint":"/srv/vm-secret"}' >/dev/null
  vm_ssh '[ ! -e /etc/hsi/luks-keys/hsicrypt-vmsec-vmsec.key ]' || fail "the kept key was not deleted"
  id=$(api_query storage.volumes.overview | python3 -c 'import json,sys; print(next(v["id"] for v in json.load(sys.stdin)["volumes"] if v.get("mountPoint")=="/srv/vm-secret"))')
  plan=$(api storage.volumeRemovePlan "{\"id\":\"$id\"}")
  fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
  result=$(api storage.volumeRemoveApply "{\"id\":\"$id\",\"fingerprint\":\"$fp\"}")
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["ok"], r' "$result" || fail "the encrypted volume was not removed: $result"
  vm_ssh '[ ! -e /dev/mapper/hsicrypt-vmsec-vmsec ] && ! grep -q vm-secret /etc/fstab && ! grep -q vm-secret /etc/hsi/luks.json && ! vgs vmsec >/dev/null 2>&1' \
    || fail "the encrypted volume left traces"
  log "Encrypted volume: unlocked after a reboot, key forgotten, removed"
}

# quota_feature: quotas turned on for the mirror volume (remounted once), a
# 2 MiB limit for a Linux account, read back, enforced by the kernel, then
# kept for the reboot check.
quota_feature() {
  log "Quotas per account on an ext4 volume"
  vm_apt_install quota || fail "could not install quota"
  vm_ssh 'id vmquota >/dev/null 2>&1 || useradd -M -s /usr/sbin/nologin vmquota; install -d -o vmquota /srv/vm-mirror/quota-dir'
  api_get storage.zfs.volumeQuotas '{"mountpoint":"/srv/vm-mirror"}' | python3 -c 'import json,sys; q=json.load(sys.stdin); assert q["supported"] and not q["enabled"], q' \
    || fail "the mirror volume does not offer quotas"
  apply_plan volume.quota.enable '{"mountpoint":"/srv/vm-mirror"}' >/dev/null
  vm_ssh 'findmnt -n -o OPTIONS /srv/vm-mirror | grep -q usrquota && grep -q "/srv/vm-mirror.*usrquota" /etc/fstab' || fail "the volume is not mounted with usrquota"
  apply_plan volume.userquota '{"mountpoint":"/srv/vm-mirror","user":"vmquota","bytes":2097152}' >/dev/null
  api_get storage.zfs.volumeQuotas '{"mountpoint":"/srv/vm-mirror"}' | python3 -c 'import json,sys; u=[x for x in json.load(sys.stdin)["users"] if x["user"]=="vmquota"]; assert u and u[0]["quota"]==2097152, u' \
    || fail "the quota of vmquota is not listed"
  vm_ssh 'runuser -u vmquota -- dd if=/dev/urandom of=/srv/vm-mirror/quota-dir/big bs=1M count=8 status=none conv=fsync 2>/dev/null; [ "$(stat -c %s /srv/vm-mirror/quota-dir/big)" -lt 8388608 ]' \
    || fail "the kernel did not stop vmquota at its quota"
  vm_ssh 'rm -f /srv/vm-mirror/quota-dir/big'
  log "Quotas on, a limit set, read and enforced"
}

# usb_feature: a blank image plugged in as a USB key is announced, formatted
# FAT, mounted in one click under /media/hsi and writable by an hsi-share
# member, then ejected; with automount on it mounts by itself when plugged in
# again, and pulled out without eject it is released.
usb_feature() {
  local dev drives
  log "USB drives"
  vm_apt_install dosfstools || fail "could not install dosfstools"
  truncate -s 64M "$VM_DIR/usb.img"
  vm_usb_plug usb1 "$VM_DIR/usb.img"
  if ! vm_ssh 'for i in $(seq 1 30); do lsblk -dnro TRAN | grep -qx usb && exit 0; sleep 1; done; exit 1'; then
    log "QEMU: $(vm_monitor 'info usb')"
    log "Guest: $(vm_ssh 'uname -r; lsmod | grep -E "xhci|usb_storage|uas"; modinfo -n xhci_pci usb-storage 2>&1; dmesg | grep -iE "usb|xhci" | tail -20; lsblk -o NAME,TRAN,SERIAL' 2>&1)"
    fail "the USB key did not appear"
  fi
  dev=$(vm_ssh 'lsblk -dnro NAME,TRAN | awk "\$2==\"usb\" {print \$1}" | head -1')
  [[ $dev =~ ^sd[a-z]+$ ]] || fail "the USB key is not a SCSI disk: '$dev'"
  vm_ssh "mkfs.vfat -n HSIUSB /dev/$dev >/dev/null && udevadm settle"
  drives=$(api_query storage.removable)
  python3 -c 'import json,sys; d=json.loads(sys.argv[1]); k=[x for x in d["drives"] if x["name"]==sys.argv[2]]; assert k and k[0]["parts"] and k[0]["parts"][0]["fstype"]=="vfat" and k[0]["parts"][0]["label"]=="HSIUSB" and not d["automount"], d' "$drives" "$dev" \
    || fail "the USB key is not listed: $drives"
  vm_until 15 "no notification for the USB key" "curl -sk -H \"authorization: Bearer \$(cat /root/token)\" https://127.0.0.1:9001/trpc/notifications.list | grep -q 'USB drive'"
  apply_plan removable.mount "{\"device\":\"$dev\"}" >/dev/null
  vm_ssh 'findmnt -no FSTYPE,OPTIONS /media/hsi/HSIUSB | grep -q "^vfat .*gid=$(getent group hsi-share | cut -d: -f3)"' \
    || fail "the USB key is not mounted on /media/hsi/HSIUSB for hsi-share: $(vm_ssh 'findmnt /media/hsi/HSIUSB')"
  vm_ssh 'grep -q /media/hsi /etc/fstab' && fail "a USB key must not be written to fstab"
  vm_ssh 'id usbtest >/dev/null 2>&1 || useradd -M -G hsi-share usbtest; runuser -u usbtest -- sh -c "echo hello > /media/hsi/HSIUSB/from-usbtest.txt"' \
    || fail "an hsi-share member cannot write on the USB key"
  apply_plan removable.eject "{\"disk\":\"$dev\"}" >/dev/null
  vm_ssh "! findmnt /media/hsi/HSIUSB >/dev/null && test ! -e /media/hsi/HSIUSB && test ! -e /sys/block/$dev" \
    || fail "the ejected USB key is still mounted or powered"
  vm_usb_unplug usb1
  log "USB key mounted, written and ejected"

  api storage.removableSettings '{"automount":true}' >/dev/null
  vm_usb_plug usb2 "$VM_DIR/usb.img"
  vm_until 30 "the USB key was not mounted automatically" 'test -s /media/hsi/HSIUSB/from-usbtest.txt'
  vm_usb_unplug usb2
  vm_until 30 "the pulled USB key was not released" '! findmnt /media/hsi/HSIUSB && test ! -e /media/hsi/HSIUSB'
  api storage.removableSettings '{"automount":false}' >/dev/null
  log "USB key mounted automatically, released when pulled"
}

# firewall_feature: a client in a network namespace (veth 10.77.0.2) reaches a
# test server on 8098 of this server; the firewall turned on refuses it, a
# rule lets it in, rules not kept come back by themselves after the delay,
# kept ones are saved for the boot; then turned off again.
firewall_feature() {
  local plan fp result token
  log "Firewall through HSI"
  vm_apt_install nftables || fail "could not install nftables"
  vm_ssh 'mkdir -p /etc/systemd/system/hsi-worker.service.d && printf "[Service]\nEnvironment=HSI_FIREWALL_CONFIRM_SECONDS=15\n" > /etc/systemd/system/hsi-worker.service.d/firewall-test.conf && systemctl daemon-reload && systemctl restart hsi-worker.service'
  vm_until 30 "the worker did not come back" 'curl -sk https://127.0.0.1:9001/health | grep -q "\"worker\":true"'
  vm_ssh 'ip netns add fwpeer && ip link add fwhost type veth peer name fwpeer netns fwpeer && ip addr add 10.77.0.1/24 dev fwhost && ip link set fwhost up && ip netns exec fwpeer ip addr add 10.77.0.2/24 dev fwpeer && ip netns exec fwpeer ip link set fwpeer up && ip netns exec fwpeer ip link set lo up' \
    || fail "could not set up the test client"
  vm_ssh 'mkdir -p /tmp/fwsrv && echo ok > /tmp/fwsrv/index.html && (setsid python3 -m http.server 8098 -d /tmp/fwsrv >/dev/null 2>&1 &) && sleep 1'
  fw_reach() { vm_ssh 'ip netns exec fwpeer curl -s -m 3 http://10.77.0.1:8098/index.html' | grep -q ok; }
  fw_reach || fail "the test client cannot reach the server before the firewall"
  api_query network.firewall | python3 -c 'import json,sys; s=json.load(sys.stdin); assert s["available"] and not s["conflict"] and not s["config"]["enabled"], s' \
    || fail "the firewall is not offered"
  # On, no rule: refused, HSI and SSH still answer; not kept, it reverts.
  apply_plan firewall.apply '{"enabled":true,"hsiFrom":"any","sshFrom":"any","appsFrom":"any","rules":[]}' >/dev/null
  vm_ssh 'nft list table inet hsi | grep -q "policy drop"' || fail "the HSI table is not loaded"
  fw_reach && fail "the firewall let 8098 in without a rule"
  vm_until 40 "rules not kept did not revert" '! nft list table inet hsi >/dev/null 2>&1'
  fw_reach || fail "8098 is still refused after the revert"
  # A rule for 8098, kept: reachable, saved for the boot.
  result=$(apply_plan firewall.apply '{"enabled":true,"hsiFrom":"any","sshFrom":"any","appsFrom":"any","rules":[{"id":"web","name":"Test web","proto":"tcp","ports":"8098","from":"10.77.0.0/24"}]}')
  token=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["token"])' "$result")
  fw_reach || fail "the rule did not let 8098 in"
  api network.firewallConfirm "{\"token\":\"$token\"}" >/dev/null
  sleep 20
  fw_reach || fail "kept rules reverted after the delay"
  vm_ssh 'systemctl is-enabled hsi-firewall.service >/dev/null && grep -q "tcp dport { 8098 }" /etc/hsi/firewall.nft && grep -q "\"enabled\": true" /etc/hsi/firewall.json' \
    || fail "kept rules are not saved for the boot"
  # A container calls the server's own address: let in on Docker's networks,
  # the ones made later included; refused once the admin blocks the apps.
  vm_ssh 'docker network create fwapps >/dev/null' || fail "could not make a Docker network"
  vm_until 20 "the firewall does not follow Docker's networks" \
    'nft list set inet hsi apps | grep -q "br-$(docker network inspect -f "{{.Id}}" fwapps | cut -c1-12)" && grep -q "br-$(docker network inspect -f "{{.Id}}" fwapps | cut -c1-12)" /etc/hsi/firewall.nft'
  vm_ssh 'docker image inspect busybox >/dev/null 2>&1 || docker pull -q busybox >/dev/null' || fail "could not get the busybox image"
  fw_app() { vm_ssh 'docker run --rm --network fwapps busybox wget -q -T 3 -O - http://10.77.0.1:8098/index.html 2>/dev/null' | grep -q ok; }
  fw_app || fail "an app cannot reach the server it runs on"
  result=$(apply_plan firewall.apply '{"enabled":true,"hsiFrom":"any","sshFrom":"any","appsFrom":"any","blockApps":true,"rules":[]}')
  fw_app && fail "a blocked app still reaches the server"
  token=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["token"])' "$result")
  api network.firewallRollback "{\"token\":\"$token\"}" >/dev/null
  fw_app || fail "the apps are still blocked after the undo"
  vm_ssh 'docker network rm fwapps >/dev/null'
  apply_plan firewall.apply '{"enabled":false}' >/dev/null
  vm_ssh '! nft list table inet hsi >/dev/null 2>&1 && ! systemctl is-enabled hsi-firewall.service >/dev/null 2>&1' || fail "the firewall did not turn off"
  # [h]ttp: the pattern must not match this very shell's command line.
  vm_ssh 'pkill -f "[h]ttp.server 8098"; ip netns del fwpeer; ip link del fwhost 2>/dev/null; rm -f /etc/systemd/system/hsi-worker.service.d/firewall-test.conf; systemctl daemon-reload; systemctl restart hsi-worker.service'
  vm_until 30 "the worker did not come back" 'curl -sk https://127.0.0.1:9001/health | grep -q "\"worker\":true"'
  log "Firewall: refused, reverted when not kept, a rule kept and saved, turned off"
}

# grant_vmuser: vmuser may read, write and delete in the mirror's Place, and
# /root/token-vmuser signs it in.
grant_vmuser() {
  local id place
  id=$(cat "$VM_DIR/vmuser.id")
  place=$(api_query place.list | python3 -c 'import json,sys; print(next(p["id"] for p in json.load(sys.stdin) if p["path"]=="/srv/vm-mirror"))')
  api permission.upsert "{\"placeId\":\"$place\",\"subjectType\":\"user\",\"subjectId\":\"$id\",\"canRead\":true,\"canWrite\":true,\"canDelete\":true,\"canShare\":false}" >/dev/null
  # The grant reaches Linux in the background: vmuser joins the group that
  # may write in Places.
  vm_until 60 "vmuser did not join hsi-share after getting write access" 'id -nG vmuser | grep -qw hsi-share'
  sign_token "$id" false /root/token-vmuser
}

# A cloud repository through rclone: a WebDAV server run by rclone on the VM
# stands for the cloud. The repository is made there, its settings stay
# root-only, settings that run a program are refused, and removing it removes
# its settings.
backup_cloud_feature() {
  local repo input conf
  log "Cloud backup repository through rclone"
  vm_ssh 'test -x /usr/local/lib/hsi/rclone' || fail "the installer did not install rclone"
  vm_ssh 'mkdir -p /root/webdav && systemd-run --quiet --unit=hsi-test-webdav /usr/local/lib/hsi/rclone serve webdav /root/webdav --addr 127.0.0.1:8090' \
    || fail "could not start the WebDAV server"
  vm_until 30 "the WebDAV server did not start" 'curl -s -o /dev/null http://127.0.0.1:8090/'
  repo=$(python3 -c 'import uuid; print(uuid.uuid4())')
  input="{\"repository\":{\"id\":\"$repo\",\"name\":\"Cloud\",\"type\":\"rclone\",\"provider\":\"other\",\"path\":\"hsi\",\"check\":{\"every\":\"off\",\"hour\":4,\"weekday\":0,\"day\":1,\"subset\":\"5%\"}},\"secrets\":{\"password\":\"\",\"rcloneConfig\":\"[dav]\\ntype = webdav\\nurl = http://127.0.0.1:8090\\nbearer_token_command = id\\n\"}}"
  api_error storage.plan "{\"op\":\"backup.repository.save\",\"input\":$input}" | grep -q 'runs a program' || fail "a setting that runs a program was not refused"
  input=${input/\\nbearer_token_command = id/\\nvendor = other}
  apply_plan backup.repository.save "$input" >/dev/null
  vm_ssh 'test -f /root/webdav/hsi/config' || fail "no restic repository was made in the cloud storage"
  conf=$(vm_ssh "find / -xdev -name '$repo.rclone.conf' 2>/dev/null | head -1")
  [[ -n $conf && $(vm_ssh "stat -c '%U %a' '$conf'") == "root 600" ]] || fail "the rclone settings are not a root-only file: $conf"
  vm_ssh "grep -q '^\[hsi-other\]' '$conf' && ! ls \$(dirname '$conf')/.probe-* 2>/dev/null" || fail "the rclone settings are wrong, or a probe file was left"
  api_query backup.status | python3 -c 'import json,sys; s=json.load(sys.stdin); assert s["cloud"]["installed"] and any(r["id"]==sys.argv[1] and r["provider"]=="other" for r in s["repositories"]), s' "$repo" \
    || fail "the status does not list the cloud repository"
  apply_plan backup.repository.remove "{\"id\":\"$repo\"}" >/dev/null
  vm_ssh "! test -e '$conf'" || fail "removing the repository left its rclone settings"
  vm_ssh 'systemctl stop hsi-test-webdav || true'
  log "Cloud repository made through rclone, then removed"
}

# The file manager as vmuser, in the mirror's Place: the files it makes
# are its own on the host.
files_feature() {
  grant_vmuser
  log "File manager as vmuser on the mirror"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.mkdir '{"parentPath":"/srv/vm-mirror","name":"from-ui"}')" "making a folder as vmuser"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.touch '{"parentPath":"/srv/vm-mirror/from-ui","name":"note.txt"}')" "making a file as vmuser"
  vm_ssh 'test -f /srv/vm-mirror/from-ui/note.txt' || fail "the file made through the file manager is not on the host"
  [[ $(vm_ssh 'stat -c %U /srv/vm-mirror/from-ui /srv/vm-mirror/from-ui/note.txt | sort -u') == vmuser ]] \
    || fail "files made by vmuser are not its own: $(vm_ssh 'stat -c "%n %U" /srv/vm-mirror/from-ui /srv/vm-mirror/from-ui/note.txt')"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.rename '{"path":"/srv/vm-mirror/from-ui/note.txt","newName":"renamed.txt"}')" "renaming as vmuser"
  vm_ssh 'test -f /srv/vm-mirror/from-ui/renamed.txt && ! test -e /srv/vm-mirror/from-ui/note.txt' || fail "the rename is not on the host"
  API_TOKEN=/root/token-vmuser api_get fs.list '{"path":"/srv/vm-mirror/from-ui"}' | grep -q renamed.txt || fail "the file manager does not list the renamed file"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/renamed.txt"}')" "deleting as vmuser"
  vm_ssh '! test -e /srv/vm-mirror/from-ui/renamed.txt' || fail "the delete is not on the host"
  # A search walks as vmuser: a folder only root may read, inside the Place,
  # shows no name, in the Place's search and in the command palette's.
  vm_ssh 'install -d -m 700 /srv/vm-mirror/root-only && echo x > /srv/vm-mirror/root-only/hidden-report.txt && echo y > /srv/vm-mirror/open-report.txt' \
    || fail "could not prepare the search test"
  local mirror found
  mirror=$(api_query place.list | python3 -c 'import json,sys; print(next(p["id"] for p in json.load(sys.stdin) if p["path"]=="/srv/vm-mirror"))')
  found=$(API_TOKEN=/root/token-vmuser api_get fs.search "{\"placeId\":\"$mirror\",\"query\":\"report\"}")
  grep -q open-report.txt <<<"$found" || fail "the search does not find open-report.txt: $found"
  grep -q hidden-report <<<"$found" && fail "the search shows a file vmuser cannot read: $found"
  found=$(API_TOKEN=/root/token-vmuser api_get fs.searchAll '{"query":"report"}')
  grep -q open-report.txt <<<"$found" && ! grep -q hidden-report <<<"$found" || fail "the palette search is wrong: $found"
  vm_ssh 'rm -rf /srv/vm-mirror/root-only /srv/vm-mirror/open-report.txt'
  # Outside its Places, vmuser is refused.
  API_TOKEN=/root/token-vmuser api_error fs.mkdir '{"parentPath":"/root","name":"nope"}' >/dev/null
  vm_ssh '! test -e /root/nope' || fail "vmuser wrote outside its Places"
  log "vmuser created, renamed and deleted its files"
}

# The trash of a Place (#200): on, a delete as vmuser moves the item to
# <place>/.hsi-trash, hidden from listings and the share; it comes back with
# restore, and goes for good when the trash is emptied or turned off.
trash_feature() {
  local place reply id uid name dir
  log "Trash in the mirror's Place"
  place=$(api_query place.list | python3 -c 'import json,sys; print(next(p["id"] for p in json.load(sys.stdin) if p["path"]=="/srv/vm-mirror"))')
  api place.setTrash "{\"id\":\"$place\",\"enabled\":true,\"retentionDays\":30}" >/dev/null
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.touch '{"parentPath":"/srv/vm-mirror/from-ui","name":"keep.txt"}')" "making a file to trash"
  vm_ssh 'echo kept > /srv/vm-mirror/from-ui/keep.txt'
  reply=$(API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/keep.txt"}')
  id=$(python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r["jobId"] is None, r; print(r["trashed"]["entry"]["id"])' "$reply") \
    || fail "the delete did not go to the trash: $reply"
  # vmuser's own trash, private to it: <place>/.hsi-trash/<uid>/{files,info}.
  uid=${id%%:*}; name=${id#*:}; dir=/srv/vm-mirror/.hsi-trash/$uid
  [[ $uid == "$(vm_ssh 'id -u vmuser')" ]] || fail "the trash item $id is not in vmuser's own trash"
  vm_ssh "! test -e /srv/vm-mirror/from-ui/keep.txt && test -f $dir/files/$name && test -f $dir/info/$name.trashinfo" \
    || fail "the trashed file is not in the Place's trash: $(vm_ssh 'ls -laR /srv/vm-mirror/.hsi-trash')"
  [[ $(vm_ssh "stat -c %U $dir/files/$name") == vmuser ]] || fail "the trashed file is no longer vmuser's"
  [[ $(vm_ssh "stat -c '%U %a' $dir") == "vmuser 700" ]] || fail "vmuser's trash is $(vm_ssh "stat -c '%U %a' $dir"), expected vmuser's own and private"
  [[ $(vm_ssh "stat -c '%U %a' /srv/vm-mirror/.hsi-trash") == "root 755" ]] \
    || fail "the shared trash folder is $(vm_ssh "stat -c '%U %a' /srv/vm-mirror/.hsi-trash"), expected root's and not writable by the Place's writers"
  # The trash is not reachable through the file manager, even by its path.
  API_TOKEN=/root/token-vmuser api_error fs.readText "{\"path\":\"$dir/files/$name\"}" >/dev/null
  API_TOKEN=/root/token-vmuser api_get fs.list '{"path":"/srv/vm-mirror"}' | grep -q '.hsi-trash' && fail "the file manager lists the trash folder"
  vm_ssh "smbclient //127.0.0.1/mirror -U 'vmuser%$USER_PASSWORD' -c ls" 2>/dev/null | grep -q '.hsi-trash' && fail "the share shows the trash folder"
  API_TOKEN=/root/token-vmuser api_query trash.list | grep -q '"keep.txt"' || fail "the trash does not list the file"
  API_TOKEN=/root/token-vmuser api trash.restore "{\"placeId\":\"$place\",\"id\":\"$id\"}" >/dev/null
  [[ $(vm_ssh 'cat /srv/vm-mirror/from-ui/keep.txt') == kept ]] || fail "the restored file is not back with its content"
  # Shift+Delete: permanent even with the trash on.
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/keep.txt","permanent":true}')" "deleting permanently"
  vm_ssh "! test -e /srv/vm-mirror/from-ui/keep.txt && test -z \"\$(ls -A $dir/files)\"" || fail "a permanent delete went to the trash"
  # Emptying, then turning the trash off with what is left in it.
  vm_ssh 'echo a > /srv/vm-mirror/from-ui/a.txt; echo b > /srv/vm-mirror/from-ui/b.txt; chown vmuser /srv/vm-mirror/from-ui/a.txt /srv/vm-mirror/from-ui/b.txt'
  API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/a.txt"}' >/dev/null
  API_TOKEN=/root/token-vmuser api trash.empty "{\"placeId\":\"$place\"}" >/dev/null
  vm_ssh "test -z \"\$(find $dir/files $dir/info -mindepth 1)\"" \
    || fail "emptying left items in the trash: $(vm_ssh 'find /srv/vm-mirror/.hsi-trash -mindepth 1')"
  API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/b.txt"}' >/dev/null
  api place.setTrash "{\"id\":\"$place\",\"enabled\":false,\"retentionDays\":null,\"emptyExisting\":true}" >/dev/null
  vm_ssh "test -z \"\$(ls -A $dir/files)\"" || fail "turning the trash off did not empty it"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.touch '{"parentPath":"/srv/vm-mirror/from-ui","name":"gone.txt"}')" "making a file after the trash"
  wait_job "$(API_TOKEN=/root/token-vmuser api fs.delete '{"path":"/srv/vm-mirror/from-ui/gone.txt"}')" "deleting without a trash"
  vm_ssh "! test -e /srv/vm-mirror/from-ui/gone.txt && test -z \"\$(ls -A $dir/files)\"" || fail "a delete without the trash did not remove the file"
  log "Trash: moved, hidden, restored, emptied and turned off"
}

# A client connects to the share with vmuser's password and writes in it.
smb_feature() {
  log "SMB client on the share as vmuser"
  vm_ssh "smbclient //127.0.0.1/mirror -U 'vmuser%$USER_PASSWORD' -c 'mkdir from-smb; put /etc/hostname from-smb/hello.txt; ls from-smb/*'" \
    > "$VM_DIR/smbclient.log" 2>&1 || { cat "$VM_DIR/smbclient.log"; fail "vmuser could not write on the share"; }
  [[ $(vm_ssh 'stat -c %U /srv/vm-mirror/from-smb/hello.txt') == vmuser ]] || fail "the file written over SMB is not vmuser's"
  vm_ssh 'cmp -s /etc/hostname /srv/vm-mirror/from-smb/hello.txt' || fail "the file written over SMB differs"
  vm_ssh "smbclient //127.0.0.1/mirror -U 'vmuser%wrong-password' -c ls" >/dev/null 2>&1 && fail "the share took a wrong password"
  log "SMB: vmuser writes its own files, a wrong password is refused"

  # The Sharing app's journal shows both, with the reason of the refusal.
  local events="" i
  for i in $(seq 1 15); do
    events=$(api_get sharing.events '{"user":"vmuser","limit":50}')
    python3 -c 'import json,sys; e=json.load(sys.stdin)["items"]
ok=any(x["kind"]=="connect" and x["result"]=="ok" and x["share"]=="mirror" for x in e)
bad=any(x["kind"]=="auth" and x["result"]=="refused" and x["reason"]=="wrong_password" for x in e)
sys.exit(0 if ok and bad else 1)' <<<"$events" && break
    sleep 1
  done
  [[ $i -lt 15 ]] || { echo "$events"; vm_ssh 'tail -n 40 /var/log/hsi/samba/smbd.log' || true; fail "the journal misses vmuser's connection or its refused password"; }
  log "SMB: the journal shows the connection and the wrong password"

  # Time Machine: the share gets the macOS modules and its cap, and still serves.
  local share
  share=$(api_query sharing.list | python3 -c 'import json,sys; print(next(s["id"] for s in json.load(sys.stdin) if s["effectiveName"]=="mirror"))')
  apply_plan share.update "{\"id\":\"$share\",\"timeMachine\":true,\"timeMachineMaxGb\":200}" sharing >/dev/null
  vm_ssh 'testparm -s /etc/nasui/samba/smb.conf 2>/dev/null' > "$VM_DIR/testparm-tm.log"
  for line in "fruit:time machine = yes" "fruit:time machine max size = 200G" "vfs objects = catia fruit streams_xattr" "fruit:metadata = stream"; do
    grep -qF "$line" "$VM_DIR/testparm-tm.log" || { cat "$VM_DIR/testparm-tm.log"; fail "Time Machine share misses: $line"; }
  done
  vm_ssh "smbclient //127.0.0.1/mirror -U 'vmuser%$USER_PASSWORD' -c 'ls from-smb/*'" >/dev/null 2>&1 \
    || fail "the share no longer serves as a Time Machine destination"
  apply_plan share.update "{\"id\":\"$share\",\"timeMachine\":false}" sharing >/dev/null
  vm_ssh 'grep -q fruit /etc/nasui/samba/smb.conf' && fail "Time Machine lines stayed after turning it off"
  log "SMB: a share becomes a Time Machine destination and back"
}

# NFS: the mirror exported to the VM itself. Every client user writes as the
# chosen account; with nobody chosen the export is read-only; turning NFS off
# removes HSI's exports file.
# Remote shares mounted by HSI: the mirror exported over NFS (read only),
# mounted at once; the mirror over SMB as vmuser, mounted on first access.
remote_mount_feature() {
  local share out
  vm_apt_install cifs-utils nfs-common || fail "could not install the NFS and SMB clients"
  share=$(api_query sharing.list | python3 -c 'import json,sys; print(next(s["id"] for s in json.load(sys.stdin) if s["effectiveName"]=="mirror"))')
  apply_plan share.update "{\"id\":\"$share\",\"nfs\":true,\"nfsClients\":\"127.0.0.1\"}" sharing >/dev/null
  apply_plan mount.remote '{"kind":"nfs","server":"127.0.0.1","share":"/srv/vm-mirror","mountPoint":"/mnt/remote-nfs","readOnly":true}' >/dev/null
  vm_ssh 'test -f /mnt/remote-nfs/from-smb/hello.txt && grep -q "127.0.0.1:/srv/vm-mirror	/mnt/remote-nfs	nfs" /etc/fstab' || fail "the NFS share is not mounted with its fstab line"
  apply_plan mount.remote "{\"kind\":\"smb\",\"server\":\"127.0.0.1\",\"share\":\"mirror\",\"mountPoint\":\"/mnt/remote-smb\",\"automount\":true,\"username\":\"vmuser\",\"password\":\"$USER_PASSWORD\"}" >/dev/null
  # Named like the systemd unit: mnt-remote\x2dsmb.cred.
  vm_ssh 'f=$(ls /etc/hsi/cifs/*.cred) && [ "$(stat -c %a "$f")" = 600 ] && grep -q "^password=" "$f" && ! grep -q password /etc/fstab' || fail "the SMB password is not kept apart, root only"
  vm_ssh 'systemctl is-active mnt-remote\\x2dsmb.automount >/dev/null && cmp -s /etc/hostname /mnt/remote-smb/from-smb/hello.txt' || fail "the SMB share is not mounted on access"
  out=$(api_query storage.zfs.remoteMounts)
  python3 -c 'import json,sys; m={x["mountPoint"]: x for x in json.loads(sys.argv[1])["mounts"]}; assert m["/mnt/remote-nfs"]["readOnly"] and m["/mnt/remote-smb"]["automount"] and m["/mnt/remote-smb"]["username"]=="vmuser", m' "$out" \
    || fail "the remote shares are not listed: $out"
  apply_plan mount.remote.remove '{"mountPoint":"/mnt/remote-smb"}' >/dev/null
  apply_plan mount.remote.remove '{"mountPoint":"/mnt/remote-nfs"}' >/dev/null
  vm_ssh '! grep -q /mnt/remote- /etc/fstab && ! findmnt /mnt/remote-nfs >/dev/null && [ -z "$(ls -A /etc/hsi/cifs 2>/dev/null)" ]' || fail "removing the remote shares left something behind"
  apply_plan share.update "{\"id\":\"$share\",\"nfs\":false}" sharing >/dev/null
  log "Remote shares: NFS mounted read only, SMB on access with a root-only password, both removed"
}

nfs_feature() {
  local share mount='mkdir -p /mnt/nfs && mount -t nfs -o vers=4.2 127.0.0.1:/srv/vm-mirror /mnt/nfs'
  share=$(api_query sharing.list | python3 -c 'import json,sys; print(next(s["id"] for s in json.load(sys.stdin) if s["effectiveName"]=="mirror"))')
  apply_plan share.update "{\"id\":\"$share\",\"nfs\":true,\"nfsClients\":\"127.0.0.1\",\"nfsWriteAs\":\"vmuser\"}" sharing >/dev/null
  vm_ssh 'exportfs -v' | grep -q '^/srv/vm-mirror' || { vm_ssh 'cat /etc/exports.d/hsi.exports; exportfs -v'; fail "the mirror is not exported over NFS"; }
  vm_ssh "$mount && echo nfs > /mnt/nfs/from-nfs.txt; r=\$?; umount /mnt/nfs; exit \$r" || fail "could not write over NFS"
  [[ $(vm_ssh 'stat -c %U:%G /srv/vm-mirror/from-nfs.txt') == vmuser:hsi-share ]] \
    || fail "the file written over NFS is $(vm_ssh 'stat -c %U:%G /srv/vm-mirror/from-nfs.txt'), expected vmuser's in the share group"
  api_get sharing.detail "{\"id\":\"$share\"}" | python3 -c 'import json,sys; n=json.load(sys.stdin)["nfs"]; assert n and n["writeAs"]=="vmuser", n' \
    || fail "the share's detail does not show NFS"
  apply_plan share.update "{\"id\":\"$share\",\"nfsWriteAs\":\"\"}" sharing >/dev/null
  vm_ssh "$mount && ! touch /mnt/nfs/refused.txt 2>/dev/null; r=\$?; umount /mnt/nfs; exit \$r" || fail "a read-only NFS export took a write"
  apply_plan share.update "{\"id\":\"$share\",\"nfs\":false}" sharing >/dev/null
  vm_ssh '! test -e /etc/exports.d/hsi.exports && ! exportfs -v | grep -q vm-mirror' || fail "turning NFS off left the export"
  vm_ssh 'rm -f /srv/vm-mirror/from-nfs.txt'
  log "NFS: written as the chosen account, read-only without one, removed when turned off"
}

# SFTP through the VM's OpenSSH: vmuser (made by HSI, no login shell) signs
# in with its HSI password, sees only its shares, writes as itself and gets no
# shell; root's SSH keeps working; turning SFTP off removes HSI's drop-in and views.
sftp_feature() {
  local share opts="-o BatchMode=no -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o PubkeyAuthentication=no -o PreferredAuthentications=password"
  share=$(api_query sharing.list | python3 -c 'import json,sys; print(next(s["id"] for s in json.load(sys.stdin) if s["effectiveName"]=="mirror"))')
  apply_plan share.update "{\"id\":\"$share\",\"sftp\":true}" sharing >/dev/null
  vm_ssh 'sshd -t && test -f /etc/ssh/sshd_config.d/hsi-sftp.conf && findmnt -n /var/lib/hsi-sftp/vmuser/mirror >/dev/null' \
    || { vm_ssh 'ls -la /etc/ssh/sshd_config.d /var/lib/hsi-sftp/*; findmnt -R /var/lib/hsi-sftp' || true; fail "SFTP is not set up for vmuser"; }
  vm_ssh "printf 'ls\nput /etc/hostname mirror/from-sftp.txt\n' > /tmp/sftp.batch && sshpass -p '$USER_PASSWORD' sftp $opts -b /tmp/sftp.batch vmuser@127.0.0.1" > "$VM_DIR/sftp.log" 2>&1 \
    || { cat "$VM_DIR/sftp.log"; fail "vmuser could not write over SFTP"; }
  grep -qx 'mirror' <(grep -v '^sftp>' "$VM_DIR/sftp.log" | tr -s ' ' '\n' | grep -v '^$') || { cat "$VM_DIR/sftp.log"; fail "vmuser does not see its share over SFTP"; }
  [[ $(vm_ssh 'stat -c %U /srv/vm-mirror/from-sftp.txt') == vmuser ]] || fail "the file written over SFTP is not vmuser's"
  vm_ssh "printf -- '-ls /etc\n' > /tmp/sftp.batch && sshpass -p '$USER_PASSWORD' sftp $opts -b /tmp/sftp.batch vmuser@127.0.0.1" 2>&1 | grep -q passwd \
    && fail "vmuser sees the server's /etc over SFTP"
  vm_ssh "sshpass -p '$USER_PASSWORD' ssh $opts vmuser@127.0.0.1 id" 2>&1 | grep -q 'uid=' && fail "vmuser got a shell over SSH"
  apply_plan share.update "{\"id\":\"$share\",\"sftp\":false}" sharing >/dev/null
  vm_ssh '! test -e /etc/ssh/sshd_config.d/hsi-sftp.conf && ! findmnt -n /var/lib/hsi-sftp/vmuser/mirror >/dev/null && sshd -t' \
    || fail "turning SFTP off left HSI's drop-in or a view"
  vm_ssh 'rm -f /srv/vm-mirror/from-sftp.txt /tmp/sftp.batch'
  log "SFTP: vmuser signs in, sees and writes its share only, gets no shell; turning it off removes everything"
}

stack_state() { vm_ssh "docker compose ls -a --format json" | python3 -c 'import json,sys; s=[x for x in json.load(sys.stdin) if x["Name"]==sys.argv[1]]; print(s[0]["Status"] if s else "absent")' "$1"; }

# An App Store app: installed, its port changed, removed; each step checked
# with Docker on the host and read back through HSI.
app_feature() {
  local reply raw
  log "Installing IT Tools from the App Store"
  reply=$(apply_plan app.install '{"id":"it-tools","name":"ittools","ports":[{"container":80,"host":8085}]}' apps)
  echo "$reply" > "$VM_DIR/app-install.json"
  vm_until 300 "IT Tools does not answer on port 8085" 'curl -sf http://127.0.0.1:8085/ | grep -qi "it-tools\|IT Tools"'
  [[ $(stack_state ittools) == running* ]] || fail "the ittools stack is $(stack_state ittools)"
  vm_ssh 'test -f /opt/containers/ittools/compose.yaml && docker compose -f /opt/containers/ittools/compose.yaml config -q' || fail "no valid compose.yaml for ittools"
  api_query container.app.list | python3 -c 'import json,sys; a=[x for x in json.load(sys.stdin) if x["name"]=="ittools"]; assert a and a[0]["status"]=="running", a' \
    || fail "HSI does not read ittools back as running"

  log "Moving IT Tools to port 8086 by editing its compose.yaml"
  raw=$(vm_ssh 'sed "s/8085:80/8086:80/" /opt/containers/ittools/compose.yaml')
  grep -q '8086:80' <<<"$raw" || fail "the compose.yaml does not publish 8085:80: $(vm_ssh 'cat /opt/containers/ittools/compose.yaml')"
  apply_plan app.save "$(python3 -c 'import json,sys; print(json.dumps({"name":"ittools","raw":sys.stdin.read()}))' <<<"$raw")" apps >/dev/null
  apply_plan app.apply '{"name":"ittools"}' apps >/dev/null
  vm_until 120 "IT Tools does not answer on port 8086" 'curl -sf http://127.0.0.1:8086/ >/dev/null'
  vm_ssh 'curl -sf -m 3 http://127.0.0.1:8085/' >/dev/null 2>&1 && fail "IT Tools still answers on port 8085"

  log "Removing IT Tools"
  apply_plan app.remove '{"name":"ittools"}' apps >/dev/null
  vm_until 120 "the ittools stack is still there" '! docker compose ls -a | grep -q "^ittools "'
  vm_until 30 "the ittools folder is still there" '! test -e /opt/containers/ittools'
  api_query container.app.list | python3 -c 'import json,sys; assert not [x for x in json.load(sys.stdin) if x["name"]=="ittools"]' \
    || fail "HSI still lists ittools"
  log "IT Tools installed, moved and removed"
}

# mcp <access token> <json-rpc request>: the reply of HSI's MCP endpoint (#138).
mcp() {
  vm_ssh "curl -sk -H 'authorization: Bearer $1' -H 'accept: application/json, text/event-stream' -H 'content-type: application/json' \
    --data-binary @- https://127.0.0.1:9001/mcp" <<<"$2"
}

# mcp_call <access token> <tool> <json arguments>: the tool's result, decoded.
mcp_call() {
  local out
  out=$(mcp "$1" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$2\",\"arguments\":$3}}")
  python3 -c 'import json,sys; r=json.loads(sys.argv[1])["result"]; assert not r.get("isError"), r; print(r["content"][0]["text"])' "$out" \
    || fail "MCP $2 failed: $out"
}

# An AI assistant over MCP: an admin's token reads the storage and a file and
# is audited; vmuser's token only sees what vmuser may; a token writes files,
# and its deletions wait for approval in the dashboard; a revoked token and a
# dashboard session are refused.
mcp_feature() {
  local admin user tools
  log "MCP: access tokens and tools"
  admin=$(api apiToken.create '{"name":"vm admin","scopes":["files:read","storage:read","system:read","apps:read","users:read"],"expiresInDays":7}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
  mcp "$admin" '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"vm","version":"1"}}}' \
    | grep -q '"serverInfo"' || fail "the MCP endpoint does not answer initialize"
  tools=$(mcp "$admin" '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
  grep -q '"storage_overview"' <<<"$tools" && ! grep -q '"fs_delete\|"delete_' <<<"$tools" || fail "unexpected MCP tools for a read-only admin token: $tools"
  mcp_call "$admin" storage_overview '{}' | grep -q '/srv/vm-mirror' || fail "storage_overview does not show the mirror"

  # Files as vmuser: they are read as its Linux account (the test admin has none).
  user=$(API_TOKEN=/root/token-vmuser api apiToken.create '{"name":"vm user","scopes":["files:read","storage:read","apps:read","users:read","system:read"]}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
  [[ $(mcp_call "$user" read_text_file '{"path":"/srv/vm-mirror/from-smb/hello.txt"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["content"].strip())') \
    == "$(vm_ssh 'cat /etc/hostname')" ]] || fail "read_text_file does not return the file"
  api_get audit.list '{"limit":20,"via":"mcp"}' | grep -q '"fs.readText"' || fail "the read through MCP is not in the audit log"
  tools=$(mcp "$user" '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
  grep -q '"list_files"' <<<"$tools" && ! grep -q '"storage_overview"\|"list_apps"' <<<"$tools" || fail "vmuser's token is offered tools beyond vmuser's rights: $tools"
  mcp_call "$user" list_files '{"path":"/srv/vm-mirror/from-smb"}' | grep -q 'hello.txt' || fail "vmuser's token cannot list its Place"
  mcp "$user" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_files","arguments":{"path":"/root"}}}' | grep -q '"isError":true' \
    || fail "vmuser's token listed a folder outside its Places"

  # Changes: reversible ones run, a deletion waits for a person.
  local writer req
  # vmuser's: files are written as its Linux account, which the test admin lacks.
  writer=$(API_TOKEN=/root/token-vmuser api apiToken.create '{"name":"vm writer","scopes":["files:read","files:write"],"expiresInDays":7}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
  mcp_call "$writer" create_folder '{"parentPath":"/srv/vm-mirror","name":"from-ai"}' >/dev/null
  mcp_call "$writer" write_text_file '{"path":"/srv/vm-mirror/from-ai/a.txt","content":"from the assistant"}' >/dev/null
  mcp_call "$writer" write_text_file '{"path":"/srv/vm-mirror/from-ai/b.txt","content":"keep me"}' >/dev/null
  [[ $(vm_ssh 'cat /srv/vm-mirror/from-ai/a.txt') == "from the assistant" ]] || fail "the file written over MCP is not on the host"
  mcp "$writer" '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"write_text_file","arguments":{"path":"/srv/vm-mirror/from-ai/a.txt","content":"x"}}}' \
    | grep -q '"isError":true' || fail "an existing file was replaced without asking"
  req=$(mcp_call "$writer" delete_files '{"paths":["/srv/vm-mirror/from-ai/a.txt"],"reason":"vm test"}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["requestId"])')
  sleep 2
  vm_ssh 'test -f /srv/vm-mirror/from-ai/a.txt' || fail "a deletion ran before it was approved"
  API_TOKEN=/root/token-vmuser api_query agentAction.list | grep -q "\"$req\"" || fail "the deletion does not wait in the dashboard"
  API_TOKEN=/root/token-vmuser api agentAction.approve "{\"id\":\"$req\"}" | grep -q '"status": "done"' || fail "approving the deletion failed"
  vm_until 30 "the approved deletion did not remove the file" '! test -e /srv/vm-mirror/from-ai/a.txt'
  mcp_call "$writer" check_request "{\"id\":\"$req\"}" | grep -q '"status":"done"' || fail "check_request does not report the approved deletion"
  req=$(mcp_call "$writer" delete_files '{"paths":["/srv/vm-mirror/from-ai/b.txt"]}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["requestId"])')
  API_TOKEN=/root/token-vmuser api agentAction.reject "{\"id\":\"$req\"}" >/dev/null
  mcp_call "$writer" check_request "{\"id\":\"$req\"}" | grep -q '"status":"rejected"' || fail "check_request does not report the rejection"
  vm_ssh 'test -f /srv/vm-mirror/from-ai/b.txt' || fail "a rejected deletion removed the file"
  api_get audit.list '{"limit":50,"via":"mcp"}' | grep -q '"fs.delete"' || fail "the approved deletion is not in the audit log as the assistant's"

  # Only /mcp takes tokens, and /mcp only takes tokens.
  vm_ssh "curl -sk -o /dev/null -w '%{http_code}' -H 'authorization: Bearer $admin' https://127.0.0.1:9001/trpc/user.list" | grep -qx 401 \
    || fail "an access token was accepted by the dashboard API"
  [[ $(vm_ssh "curl -sk -o /dev/null -w '%{http_code}' -X POST -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' --data '{}' https://127.0.0.1:9001/mcp") == 401 ]] \
    || fail "a dashboard session was accepted on /mcp"
  api apiToken.revoke "{\"id\":\"$(api_query apiToken.list | python3 -c 'import json,sys; print(next(t["id"] for t in json.load(sys.stdin) if t["name"]=="vm admin"))')\"}" >/dev/null
  [[ $(vm_ssh "curl -sk -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer $admin' -H 'content-type: application/json' --data '{}' https://127.0.0.1:9001/mcp") == 401 ]] \
    || fail "a revoked token still opens /mcp"
  log "MCP: tools within each token's rights, reads audited, revocation immediate"
}

# chat <json body>: one turn of the built-in assistant, as API_TOKEN's account;
# prints the server-sent events.
chat() {
  vm_ssh "curl -sNk -H \"authorization: Bearer \$(cat ${API_TOKEN:-/root/token})\" -H 'content-type: application/json' \
    --data-binary @- https://127.0.0.1:9001/assistant/chat" <<<"$1"
}

# chat_call <conversation id or ""> <tool> <json arguments>: has the test
# model call that tool; prints the events.
chat_call() {
  chat "$(python3 -c 'import json,sys; b={"message": "CALL %s %s" % (sys.argv[2], sys.argv[3])}; sys.argv[1] and b.update(conversationId=sys.argv[1]); print(json.dumps(b))' "$1" "$2" "$3")"
}

# event_field <events> <type> <field>: that field of the first event of that type.
event_field() {
  python3 -c '
import json,sys
for line in sys.argv[1].splitlines():
    if line.startswith("data: "):
        e = json.loads(line[6:])
        if e["type"] == sys.argv[2]:
            print(e[sys.argv[3]]); break' "$1" "$2" "$3"
}

# The built-in assistant, with a scripted model: it acts as the account that
# chats, its deletions wait for approval in the chat, a decision lets it go on,
# read-only mode offers no change, and the daily limit stops it.
assistant_feature() {
  local settings events conversation req place
  log "Built-in assistant: chat, approval, read-only, closed Places, daily limit"
  vm_put "$here/fake-ai-provider.py" /root/fake-ai-provider.py
  vm_ssh 'nohup python3 /root/fake-ai-provider.py 18555 >/root/fake-ai.log 2>&1 </dev/null &'
  vm_until 10 "the test AI provider did not start" 'curl -sf http://127.0.0.1:18555/v1/models'
  settings='{"enabled":true,"provider":"custom","baseUrl":"http://127.0.0.1:18555/v1","model":"test/model","access":"everyone","readOnly":false,"dailyTokenLimit":null}'
  api assistant.saveSettings "$settings" >/dev/null
  API_TOKEN=/root/token-vmuser api_query assistant.status | grep -q '"available": true' || fail "the assistant is not available to vmuser"

  # vmuser's: files are written as its Linux account.
  events=$(API_TOKEN=/root/token-vmuser chat_call "" create_folder '{"parentPath":"/srv/vm-mirror","name":"from-chat"}')
  conversation=$(event_field "$events" conversation id)
  [[ $(event_field "$events" toolResult ok) == True ]] || fail "create_folder failed in the chat: $events"
  vm_until 30 "the folder made in the chat is not on the host" 'test -d /srv/vm-mirror/from-chat'
  [[ $(vm_ssh 'stat -c %U /srv/vm-mirror/from-chat') == vmuser ]] || fail "the chat did not act as vmuser"

  events=$(API_TOKEN=/root/token-vmuser chat_call "$conversation" delete_files '{"paths":["/srv/vm-mirror/from-chat"],"reason":"vm test"}')
  req=$(event_field "$events" approval id)
  [[ -n $req ]] || fail "the deletion was not shown for approval: $events"
  sleep 2
  vm_ssh 'test -d /srv/vm-mirror/from-chat' || fail "a deletion asked in the chat ran before it was approved"
  API_TOKEN=/root/token-vmuser api agentAction.approve "{\"id\":\"$req\"}" | grep -q '"status": "done"' || fail "approving the chat's deletion failed"
  vm_until 30 "the approved deletion did not remove the folder" '! test -e /srv/vm-mirror/from-chat'
  # The server goes on with the decision by itself; following the turn shows it.
  vm_until 30 "the assistant did not go on after the approval" \
    "curl -sNk -H \"authorization: Bearer \$(cat /root/token-vmuser)\" https://127.0.0.1:9001/assistant/chat/$conversation/events | grep -q 'approved the request' \
      || curl -sk -G -H \"authorization: Bearer \$(cat /root/token-vmuser)\" --data-urlencode 'input={\"id\":\"$conversation\"}' https://127.0.0.1:9001/trpc/assistant.conversation | grep -q 'Noted.*approved the request'"
  api_get audit.list '{"limit":50,"via":"assistant"}' | grep -q '"fs.delete"' || fail "the approved deletion is not in the audit log as the assistant's"
  api_get audit.list '{"limit":50,"via":"assistant"}' | grep -q '"fs.mkdir"' || fail "the folder made in the chat is not in the audit log as the assistant's"

  # Places, as an admin: made with their folder once approved, then removed with the folder kept.
  events=$(chat_call "" request_create_place '{"name":"From the assistant","path":"/srv/agent-place","createFolder":true}')
  req=$(event_field "$events" approval id)
  [[ -n $req ]] || fail "creating a Place was not shown for approval: $events"
  api agentAction.approve "{\"id\":\"$req\"}" | grep -q '"status": "done"' || fail "approving the new Place failed"
  vm_ssh 'test -d /srv/agent-place' || fail "the approved Place has no folder"
  place=$(api_query place.list | python3 -c 'import json,sys; print(next((p["id"] for p in json.load(sys.stdin) if p["path"]=="/srv/agent-place"), ""))')
  [[ -n $place ]] || fail "the approved Place is not listed"
  events=$(chat_call "" request_remove_place "{\"placeId\":\"$place\"}")
  api agentAction.approve "{\"id\":\"$(event_field "$events" approval id)\"}" | grep -q '"status": "done"' || fail "approving the Place's removal failed"
  ! api_query place.list | grep -q '/srv/agent-place' || fail "the removed Place is still listed"
  vm_ssh 'test -d /srv/agent-place' || fail "removing the Place removed its folder"

  # Read-only: no tool that changes anything is offered.
  api assistant.saveSettings "${settings/\"readOnly\":false/\"readOnly\":true}" >/dev/null
  events=$(API_TOKEN=/root/token-vmuser chat_call "" create_folder '{"parentPath":"/srv/vm-mirror","name":"read-only"}')
  [[ $(event_field "$events" toolResult ok) == False ]] || fail "read-only mode ran create_folder: $events"
  vm_ssh '! test -e /srv/vm-mirror/read-only' || fail "read-only mode made a folder"

  # A Place closed to AI assistants: neither the chat nor an MCP token opens it.
  local mirror token
  mirror=$(api_query place.list | python3 -c 'import json,sys; print(next(p["id"] for p in json.load(sys.stdin) if p["path"]=="/srv/vm-mirror"))')
  api assistant.setExcludedPlaces "{\"placeIds\":[\"$mirror\"]}" >/dev/null
  events=$(API_TOKEN=/root/token-vmuser chat_call "" list_files '{"path":"/srv/vm-mirror/from-smb"}')
  [[ $(event_field "$events" toolResult ok) == False ]] || fail "the chat listed a Place closed to AI assistants: $events"
  token=$(API_TOKEN=/root/token-vmuser api apiToken.create '{"name":"vm closed","scopes":["files:read"],"expiresInDays":7}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])')
  mcp "$token" '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"read_text_file","arguments":{"path":"/srv/vm-mirror/from-smb/hello.txt"}}}' \
    | grep -q 'not open to AI assistants' || fail "an MCP token read a file in a Place closed to AI assistants"
  ! mcp_call "$token" list_places '{}' | grep -q '/srv/vm-mirror' || fail "a Place closed to AI assistants is listed over MCP"
  api assistant.setExcludedPlaces '{"placeIds":[]}' >/dev/null
  mcp_call "$token" list_files '{"path":"/srv/vm-mirror/from-smb"}' | grep -q 'hello.txt' || fail "the reopened Place stays closed"

  # The daily limit: the tokens used so far already exceed 1000.
  api assistant.saveSettings "${settings/\"dailyTokenLimit\":null/\"dailyTokenLimit\":1000}" >/dev/null
  [[ $(vm_ssh "curl -sk -o /dev/null -w '%{http_code}' -H \"authorization: Bearer \$(cat /root/token-vmuser)\" -H 'content-type: application/json' \
    --data '{\"message\":\"hello\"}' https://127.0.0.1:9001/assistant/chat") == 429 ]] || fail "the daily limit did not stop the assistant"
  api assistant.saveSettings '{"enabled":false,"provider":"custom","baseUrl":"http://127.0.0.1:18555/v1","model":"test/model","access":"admins"}' >/dev/null
  log "Built-in assistant: acts as the account, approvals in the chat, read-only, closed Places and daily limit hold"
}

BACKUP_PASSWORD="vm-test-config-backup-password"

# An account made through HSI (Linux and Samba), owning files on the mirror.
add_account_data() {
  log "Creating the account vmuser and giving it files on the mirror"
  apply_plan user.create '{"username":"vmuser","password":"vm-user-password"}' user >/dev/null
  vm_ssh 'id vmuser && mkdir -p /srv/vm-mirror/vmuser && head -c 4M /dev/urandom > /srv/vm-mirror/vmuser/own.bin && chown -R vmuser:vmuser /srv/vm-mirror/vmuser' >/dev/null \
    || fail "the account vmuser has no Linux account"
  vm_ssh 'stat -c "%u:%g" /srv/vm-mirror/vmuser/own.bin' > "$VM_DIR/vmuser.ids"
}

expect_account_data() {
  local ids
  ids=$(vm_ssh 'stat -c "%U %u:%g" /srv/vm-mirror/vmuser/own.bin')
  [[ $ids == "vmuser $(cat "$VM_DIR/vmuser.ids")" ]] || fail "the files of vmuser are now owned by $ids, expected vmuser $(cat "$VM_DIR/vmuser.ids")"
  log "vmuser owns its files with the same ids"
}

config_backup() {
  log "Downloading a configuration backup"
  vm_ssh "curl -sfk -X POST -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' \
    --data '{\"password\":\"$BACKUP_PASSWORD\"}' -o /root/config.hsibak https://127.0.0.1:9001/system/config-backup" \
    || fail "the configuration backup failed"
  vm_get /root/config.hsibak "$VM_DIR/config.hsibak"
  [[ -s $VM_DIR/config.hsibak ]] || fail "the configuration backup is empty"
}

# restore_preview: uploads the backup and prints the token of its preview.
restore_preview() {
  local preview
  vm_put "$VM_DIR/config.hsibak" /root/config.hsibak
  preview=$(vm_ssh "curl -sk -X POST -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/vnd.hsi.config-backup' \
    -H \"x-hsi-backup-password: $(printf %s "$BACKUP_PASSWORD" | base64 -w0)\" --data-binary @/root/config.hsibak \
    https://127.0.0.1:9001/system/config-restore/preview")
  echo "$preview" > "$VM_DIR/restore-preview.json"
  python3 -c 'import json,sys; p=json.loads(sys.argv[1]); assert not p.get("conflicts"), p; print(p["token"])' "$preview" \
    || fail "the restore preview was refused: $preview"
}

config_restore() {
  local token
  log "Restoring the configuration backup"
  token=$(restore_preview)
  vm_ssh "curl -sfk -X POST -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' \
    --data '{\"token\":\"$token\"}' https://127.0.0.1:9001/system/config-restore/apply" >/dev/null \
    || fail "the restore was refused"
  # The server restarts on the restored database.
  sleep 10
}

# The update helpers' paths on the VM.
UPDATE_STATE=/var/lib/hsi/update

# The latest published release, from where github.com/<repo>/releases/latest
# redirects (releases/tag/<tag>): the web page is not under the API's small
# anonymous limit, which a busy runner address used to hit. Retried anyway.
latest_release() {
  local attempt url
  for attempt in 1 2 3; do
    url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest") \
      && [[ $url == */releases/tag/* ]] && { echo "${url##*/}"; return 0; }
    log "looking up the latest release failed (attempt $attempt), retrying" >&2
    sleep $((attempt * 20))
  done
  return 1
}

# The published installer is only the starting point here, not what is tested: a
# download it does not try again itself (nvm, up to 1.105.1) gets another go.
install_published() {
  local attempt
  published=$(latest_release) || fail "could not look up the latest published release"
  for attempt in 1 2 3; do
    log "Installing the published $published (attempt $attempt)"
    vm_ssh "curl -fsSL https://github.com/$REPO/releases/download/$published/install.sh -o /root/published-install.sh && VERSION=$published bash /root/published-install.sh" > "$VM_DIR/install-$published.log" 2>&1 \
      && return 0
    tail -40 "$VM_DIR/install-$published.log"
    grep -qE "curl: \([0-9]+\)|Failed to download" "$VM_DIR/install-$published.log" || break
    sleep $((attempt * 20))
  done
  fail "install of $published failed"
}

# /tmp on its own filesystem, noexec as hardened servers have it: installing,
# updating and restoring must neither rename across it nor run from it.
separate_tmp() {
  vm_ssh 'grep -q "[[:space:]]/tmp[[:space:]]" /etc/fstab || echo "tmpfs /tmp tmpfs nosuid,nodev,noexec 0 0" >> /etc/fstab
    systemctl daemon-reload
    if findmnt -n /tmp >/dev/null; then mount -o remount,nosuid,nodev,noexec /tmp; else mount /tmp; fi
    [ "$(stat -c %d /tmp)" != "$(stat -c %d /)" ] && findmnt -no OPTIONS /tmp | grep -qw noexec' \
    || fail "/tmp is not a separate noexec filesystem"
  log "/tmp is a separate noexec filesystem"
}

# interrupted_update <installed version>: the power goes while an update to
# the built archive switches to the new version or waits for its health. The
# worker rolls the update back when it starts again.
interrupted_update() {
  log "Updating to $version, cutting the power at the switch"
  vm_put "$archive" "/root/$(basename "$archive")"
  vm_put "$root/scripts/install.sh" /root/install.sh
  vm_ssh "VERSION=$version HSI_RELEASE_ARCHIVE=/root/$(basename "$archive") nohup setsid bash /root/install.sh > /root/update.log 2>&1 < /dev/null &"
  vm_ssh "for i in \$(seq 1 18000); do grep -Eqs '\"step\": \"(switch|health)\"' $UPDATE_STATE/in-progress.json && exit 0; sleep 0.05; done; exit 1" \
    || { vm_ssh 'tail -30 /root/update.log'; fail "the update never reached its switch"; }
  vm_cut
  vm_start
  expect_running "$1"
  # The recovery (its own unit) writes its result once the version it went
  # back to is healthy: HSI may answer a little before.
  vm_ssh "for i in \$(seq 1 300); do test -e $UPDATE_STATE/in-progress.json || break; sleep 1; done
    ! test -e $UPDATE_STATE/in-progress.json && python3 -c 'import json,sys; sys.exit(json.load(open(\"$UPDATE_STATE/last.json\"))[\"status\"]!=\"rolled-back\")'" \
    || { vm_ssh "cat $UPDATE_STATE/last.json $UPDATE_STATE/in-progress.json; journalctl -u hsi-update-recover -u hsi-worker -b -n 60 --no-pager"; fail "the interrupted update was not rolled back"; }
  log "The interrupted update was rolled back to $1"
}

# The power goes while a restore is applied: the server is frozen as soon as
# the worker has made the accounts, before it swaps the database. HSI starts
# again, and the restore still goes through.
interrupted_restore() {
  local token
  log "Restoring the configuration backup, cutting the power halfway"
  token=$(restore_preview)
  vm_ssh "nohup curl -sk -X POST -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' \
      --data '{\"token\":\"$token\"}' https://127.0.0.1:9001/system/config-restore/apply > /root/apply.log 2>&1 < /dev/null &
    for i in \$(seq 1 200000); do getent passwd vmuser >/dev/null && break; done
    kill -STOP \$(systemctl show -p MainPID --value hsi-server)
    getent passwd vmuser" >/dev/null || fail "the restore never made the account vmuser"
  vm_cut
  vm_start
  expect_running "$version"
  vm_ssh 'id vmuser' >/dev/null || fail "the account the restore made is gone"
  if vm_ssh "python3 -c 'import sqlite3,sys; sys.exit(not sqlite3.connect(\"file:$DB?mode=ro\",uri=True).execute(\"select 1 from User where username=\\\"vmuser\\\"\").fetchone())'"; then
    log "The database was swapped before the cut"
  else
    log "The cut left the database as it was: restoring again"
    api_setup
    config_restore
    expect_running "$version"
  fi
  api_setup
}

# readonly_fault: the mirror is remounted read-only (as errors=remount-ro
# would), then writable again.
readonly_fault() {
  log "Remounting the mirror read-only"
  vm_ssh 'mount -o remount,ro /srv/vm-mirror' || fail "could not remount the mirror read-only"
  expect_hold blocked readonly
  expect_held_off
  vm_ssh 'mount -o remount,rw /srv/vm-mirror' || fail "could not remount the mirror writable"
  resume_mirror
}

# wrong_fault: another filesystem is mounted in place of the mirror. Nothing
# is written on it, then the mirror comes back.
wrong_fault() {
  local other
  other=$(data_disk 4)
  log "Mounting another filesystem ($other) in place of the mirror"
  vm_ssh "mkfs.ext4 -q -F /dev/$other && umount /srv/vm-mirror && mount /dev/$other /srv/vm-mirror" || fail "could not mount $other on /srv/vm-mirror"
  expect_hold blocked wrong
  expect_held_off
  vm_ssh '[ -z "$(ls -A /srv/vm-mirror | grep -vx lost+found)" ]' || fail "something was written on the other filesystem"
  vm_ssh 'umount /srv/vm-mirror && mount /srv/vm-mirror' || fail "could not mount the mirror again"
  resume_mirror
}

# upload_chunk <upload id> <chunk index>: sends one 1 MiB chunk of the 2 MiB
# /root/upload.bin to the mirror as vmuser, and prints the HTTP status.
upload_chunk() {
  vm_ssh "dd if=/root/upload.bin bs=1M skip=$2 count=1 status=none | curl -sk -o /root/upload.out -w '%{http_code}' \
    -H \"authorization: Bearer \$(cat /root/token-vmuser)\" -H 'content-type: application/octet-stream' \
    -H 'x-upload-id: $1' -H 'x-chunk-index: $2' -H 'x-total-chunks: 2' -H 'x-chunk-offset: $(( $2 * 1048576 ))' \
    -H 'x-total-bytes: 2097152' -H 'x-file-name: upload.bin' -H 'x-dest-dir: %2Fsrv%2Fvm-mirror' \
    --data-binary @- https://127.0.0.1:9001/files/upload/chunk"
}

# full_volume: the mirror fills up during an upload. The write is refused,
# a new upload too, HSI keeps running, and the upload ends once there is room.
full_volume() {
  local id sha status
  id=$(python3 -c 'import uuid; print(uuid.uuid4())')
  log "Uploading to the mirror as vmuser while it fills up"
  vm_ssh 'head -c 2M /dev/urandom > /root/upload.bin'
  status=$(upload_chunk "$id" 0)
  [[ $status == 200 ]] || fail "the first chunk got $status: $(vm_ssh 'cat /root/upload.out')"
  vm_ssh 'dd if=/dev/zero of=/srv/vm-mirror/filler bs=1M status=none 2>/dev/null; sync; [ "$(df -B1 --output=avail /srv/vm-mirror | tail -1)" -lt 1048576 ]' \
    || fail "could not fill the mirror"
  status=$(upload_chunk "$id" 1)
  [[ $status == 507 ]] || fail "a chunk written on the full mirror got $status, expected 507: $(vm_ssh 'cat /root/upload.out')"
  status=$(upload_chunk "$(python3 -c 'import uuid; print(uuid.uuid4())')" 0)
  [[ $status == 507 ]] || fail "a new upload to the full mirror got $status, expected 507: $(vm_ssh 'cat /root/upload.out')"
  expect_running "$version"
  expect_hold none
  log "Making room, then sending the refused chunk again"
  vm_ssh 'rm /srv/vm-mirror/filler'
  status=$(upload_chunk "$id" 1)
  [[ $status == 200 ]] || fail "the chunk got $status after making room: $(vm_ssh 'cat /root/upload.out')"
  sha=$(vm_ssh 'sha256sum /root/upload.bin | cut -d" " -f1')
  wait_job "$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat /root/token-vmuser)\" -H 'content-type: application/json' \
    --data '{\"uploadId\":\"$id\",\"sha256\":\"$sha\"}' https://127.0.0.1:9001/files/upload/complete")" "finishing the upload"
  vm_ssh 'cmp -s /root/upload.bin /srv/vm-mirror/upload.bin && [ "$(stat -c %U /srv/vm-mirror/upload.bin)" = vmuser ] && ! ls -A /srv/vm-mirror | grep -q "^\.upload-"' \
    || fail "the upload did not end as vmuser's file, or left a partial file: $(vm_ssh 'ls -la /srv/vm-mirror')"
  log "A full mirror refused the upload; it ended once there was room"
}

vm_boot
# vm_state <name>: the VM's state as HSI lists it.
vm_state() {
  api_query vm.list | python3 -c 'import json,sys; d=json.load(sys.stdin); print(next((v["state"] for v in d["vms"] if v["name"]==sys.argv[1]), "missing"))' "$1"
}

# plan_refused <op> <input> <text>: the preview of a plan fails with that text.
plan_refused() {
  local out
  out=$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' --data-binary @- https://127.0.0.1:9001/trpc/storage.plan" <<<"{\"op\":\"$1\",\"input\":$2}")
  grep -q "$3" <<<"$out" || fail "$1 was not refused with \"$3\": $out"
}

# write_ws_client: a tiny WebSocket client that prints the first bytes the
# screen relay sends (the VNC banner).
write_ws_client() {
  cat > "$VM_DIR/ws.py" <<'PY'
import base64, json, os, socket, ssl, sys
ticket = json.loads(sys.argv[1])["ticket"]
s = ssl._create_unverified_context().wrap_socket(socket.create_connection(("127.0.0.1", 9001), timeout=10), server_hostname="127.0.0.1")
key = base64.b64encode(os.urandom(16)).decode()
s.sendall(("GET /vm-console?ticket=%s HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: binary\r\n\r\n" % (ticket, key)).encode())
data = b""
while b"\r\n\r\n" not in data:
    data += s.recv(4096)
head, rest = data.split(b"\r\n\r\n", 1)
assert b" 101 " in head.split(b"\r\n")[0], head
while len(rest) < 14:
    more = s.recv(4096)
    if not more:
        break
    rest += more
print(rest[2:14].decode(errors="replace"))
PY
}

vms_scenario() {
  local list iface reply checkpoint out
  log "Virtual machines"
  vm_ssh 'test -e /dev/kvm' || fail "no /dev/kvm in the test VM: nested virtualization is off on this runner"
  list=$(api_query vm.list)
  python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["availability"]["available"], d["availability"]' "$list" \
    || fail "VMs are not available: $list"

  # A data volume holds the disks and an ISO (blank: the VMs boot to their
  # firmware, which is enough to run and show a screen).
  vm_ssh 'mkfs.ext4 -q -F /dev/disk/by-id/virtio-HSI-DATA-1 && mkdir -p /srv/vmdata && mount /dev/disk/by-id/virtio-HSI-DATA-1 /srv/vmdata && mkdir -p /srv/vmdata/iso && head -c 4194304 /dev/zero > /srv/vmdata/iso/tiny.iso' \
    || fail "could not prepare /srv/vmdata"
  out=$(api_query vm.isos)
  grep -q '/srv/vmdata/iso/tiny.iso' <<<"$out" || fail "the ISO on the data volume is not listed: $out"
  plan_refused vm.create '{"name":"bad","iso":"/etc/hostname","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/srv/vmdata","network":"nat"}' "iso"

  apply_plan vm.create '{"name":"alpha","iso":"/srv/vmdata/iso/tiny.iso","cpus":1,"memoryMiB":512,"diskGiB":2,"mountPoint":"/srv/vmdata","network":"nat","internal":true}' >/dev/null
  apply_plan vm.create '{"name":"beta","iso":"/srv/vmdata/iso/tiny.iso","cpus":1,"memoryMiB":512,"diskGiB":2,"mountPoint":"/srv/vmdata","network":"local","internal":true,"desktop":true}' >/dev/null
  vm_ssh 'test -s /srv/vmdata/vms/alpha.qcow2 && test -s /srv/vmdata/vms/beta.qcow2' || fail "the VM disks were not created"
  plan_refused vm.create '{"name":"alpha","iso":"/srv/vmdata/iso/tiny.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/srv/vmdata","network":"nat"}' "already exists"
  vm_ssh 'virsh -c qemu:///system net-info hsi-internal | grep -q "Active: *yes"' || fail "the internal network is not active"
  log "Two VMs defined, on the internal network"

  apply_plan vm.start '{"name":"alpha"}' >/dev/null
  apply_plan vm.start '{"name":"beta"}' >/dev/null
  [[ $(vm_state alpha) == running && $(vm_state beta) == running ]] || fail "the VMs do not run: $(api_query vm.list)"
  out=$(vm_ssh 'virsh -c qemu:///system domiflist alpha; virsh -c qemu:///system domiflist beta')
  [[ $(grep -c hsi-internal <<<"$out") == 2 ]] || fail "the VMs are not both on hsi-internal: $out"
  plan_refused vm.remove '{"name":"alpha","deleteDisk":false}' "shut it down first"

  # The screen: a ticket, then the WebSocket relays the VNC banner.
  reply=$(api vm.consoleTicket '{"name":"alpha"}')
  write_ws_client
  vm_put "$VM_DIR/ws.py" /root/ws.py
  out=$(vm_ssh "python3 /root/ws.py '$reply'")
  grep -q 'RFB 003.00' <<<"$out" || fail "the screen relay did not bring the VNC banner: $out"
  out=$(vm_ssh "python3 /root/ws.py '$reply'" 2>&1 || true)
  grep -q 'RFB' <<<"$out" && fail "a screen ticket worked twice"
  log "Screen relayed through the WebSocket; a ticket works once"

  apply_plan vm.autostart '{"name":"beta","on":true}' >/dev/null
  out=$(vm_ssh 'virsh -c qemu:///system dominfo beta')
  grep -q 'Autostart: *enable' <<<"$out" || fail "beta does not start with the server: $out"
  apply_plan vm.network '{"name":"alpha","internal":false}' >/dev/null
  # Saved for its next start: a guest with no system takes no card out live.
  out=$(vm_ssh 'virsh -c qemu:///system domiflist --inactive alpha')
  grep -q hsi-internal <<<"$out" && fail "alpha is still on the internal network: $out"
  api_query vm.list | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["vms"] if x["name"]=="alpha"][0]; assert not v["internal"], v' \
    || fail "HSI still shows alpha on the internal network"
  apply_plan vm.destroy '{"name":"alpha"}' >/dev/null
  apply_plan vm.destroy '{"name":"beta"}' >/dev/null
  [[ $(vm_state alpha) == "shut off" ]] || fail "alpha is not off"

  # Changed while off: more of everything, and no disc left in the drive.
  apply_plan vm.update '{"name":"alpha","cpus":2,"memoryMiB":768,"disk":{"target":"vda","gib":3},"iso":""}' >/dev/null
  api_query vm.list | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["vms"] if x["name"]=="alpha"][0]; assert (v["cpus"],v["memoryMiB"],v["nextCpus"],v["nextMemoryMiB"])==(2,768,2,768), v; assert [d["path"] for d in v["disks"] if d["target"]==v["cdrom"]]==[""], v' \
    || fail "alpha was not changed: $(api_query vm.list)"
  api_query vm.stats | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["vms"] if x["name"]=="alpha"][0]; assert v["disks"][0]["capacity"]==3*2**30 and v["cpuPct"] is None, v' \
    || fail "alpha's disk did not grow: $(api_query vm.stats)"
  plan_refused vm.update '{"name":"alpha","disk":{"target":"vda","gib":1}}' "only grows"
  # Changed while it runs: the disk at once, the memory at its next start.
  apply_plan vm.start '{"name":"alpha"}' >/dev/null
  apply_plan vm.update '{"name":"alpha","memoryMiB":1024,"disk":{"target":"vda","gib":4}}' >/dev/null
  api_query vm.list | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["vms"] if x["name"]=="alpha"][0]; assert (v["memoryMiB"],v["nextMemoryMiB"])==(768,1024), v' \
    || fail "the memory change does not wait for the next start: $(api_query vm.list)"
  api_query vm.stats | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["vms"] if x["name"]=="alpha"][0]; assert v["cpuPct"] is not None and v["memory"]>0, v' \
    || fail "a running VM reports no consumption: $(api_query vm.stats)"
  apply_plan vm.destroy '{"name":"alpha"}' >/dev/null
  log "A VM changed off and running, its consumption read"

  apply_plan vm.remove '{"name":"alpha","deleteDisk":false}' >/dev/null
  apply_plan vm.remove '{"name":"beta","deleteDisk":true}' >/dev/null
  vm_ssh 'test -s /srv/vmdata/vms/alpha.qcow2 && ! test -e /srv/vmdata/vms/beta.qcow2' || fail "remove did not keep alpha's disk and delete beta's"
  [[ $(vm_state alpha) == missing && $(vm_state beta) == missing ]] || fail "the VMs are still listed"
  log "Started, forced off and removed, disks kept or deleted as asked"

  # A server with no data volume: an ISO in a folder of the system disk, the
  # VM disk in libvirt's images folder.
  vm_ssh 'mkdir -p /mnt/isos && cp /srv/vmdata/iso/tiny.iso /mnt/isos/sys.iso' || fail "could not put an ISO on the system disk"
  out=$(api_query vm.isos)
  grep -q '/mnt/isos/sys.iso' <<<"$out" || fail "an ISO in /mnt is not listed: $out"
  apply_plan vm.create '{"name":"gamma","iso":"/mnt/isos/sys.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat"}' >/dev/null
  vm_ssh 'test -s /var/lib/libvirt/images/gamma.qcow2' || fail "gamma's disk is not on the system disk"
  apply_plan vm.remove '{"name":"gamma","deleteDisk":true}' >/dev/null
  vm_ssh '! test -e /var/lib/libvirt/images/gamma.qcow2' || fail "gamma's disk was not deleted"
  log "A VM on the system disk, from an ISO in a system disk folder"

  vms_degraded
  # The bridge: not confirmed, NetworkManager takes it back; then kept.
  list=$(api_query vm.list)
  iface=$(python3 -c 'import json,sys; n=json.loads(sys.argv[1])["network"]; assert n["canBridge"] and not n["bridge"], n; print(n["iface"])' "$list") \
    || fail "HSI cannot make the bridge: $list"
  apply_plan network.bridge "{\"device\":\"$iface\"}" >/dev/null
  # DHCP answers on br0 within a few seconds (same MAC, same address).
  out=$(vm_ssh 'for i in $(seq 1 30); do ip -4 -o addr show br0 | grep -q "10.0.2.15/" && break; sleep 2; done; ip -4 -o addr show br0; nmcli -t -f DEVICE,STATE,CONNECTION device status' || true)
  grep -q 'br0 .*10.0.2.15/' <<<"$out" || fail "br0 does not hold the address: $out"
  log "br0 made, not confirmed: waiting for NetworkManager to take it back"
  sleep 130
  vm_wait_ssh 300
  vm_ssh 'test -e /sys/class/net/br0' && fail "br0 is still there after the timeout"
  out=$(vm_ssh "for i in \$(seq 1 30); do ip -4 -o addr show $iface | grep -q 10.0.2.15/ && break; sleep 2; done; ip -4 -o addr show $iface" || true)
  grep -q '10.0.2.15/' <<<"$out" || fail "$iface did not get its address back: $out"
  reply=$(apply_plan network.bridge "{\"device\":\"$iface\"}")
  checkpoint=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["checkpoint"])' "$reply")
  api network.confirm "{\"checkpoint\":\"$checkpoint\"}" >/dev/null
  sleep 5
  api_query vm.list | python3 -c 'import json,sys; n=json.load(sys.stdin)["network"]; assert n["bridge"]=="br0", n' || fail "VMs do not see the bridge"
  log "Bridge rolled back when not confirmed, kept when confirmed"
}

# restart_libvirt: the daemon, or its QEMU part on modular installs. Retried:
# right after its install, under a loaded runner, the first restart can fail.
restart_libvirt() {
  local attempt unit
  unit=$(vm_ssh 'systemctl cat libvirtd.service >/dev/null 2>&1 && echo libvirtd || echo virtqemud')
  for attempt in 1 2 3; do
    vm_ssh "systemctl reset-failed $unit 2>/dev/null; systemctl restart $unit" && break
    if [ "$attempt" -eq 3 ]; then
      vm_ssh "systemctl status $unit --no-pager -l; journalctl -u $unit --no-pager -n 40" || true
      fail "could not restart libvirt ($unit)"
    fi
    log "restarting $unit failed (attempt $attempt), retrying"
    sleep $((attempt * 5))
  done
  sleep 2
}

# caps_field <python expression on d>: reads vm.caps.
caps_field() {
  api_query vm.caps | python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"
}

# vms_degraded: without ovmf, then without swtpm, what HSI offers and refuses.
vms_degraded() {
  local out
  vm_ssh 'mkdir -p /mnt/isos && test -s /mnt/isos/deg.iso || head -c 4194304 /dev/zero > /mnt/isos/deg.iso'
  vm_ssh 'DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq ovmf >/dev/null' || fail "could not remove ovmf"
  restart_libvirt
  [[ $(caps_field 'd["caps"]["uefi"]') == False ]] || fail "vm.caps still reports UEFI without ovmf: $(api_query vm.caps)"
  plan_refused vm.create '{"name":"deskless","iso":"/mnt/isos/deg.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat","desktop":true}' "ovmf"
  apply_plan vm.create '{"name":"biosvm","iso":"/mnt/isos/deg.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat"}' >/dev/null
  out=$(vm_ssh 'virsh -c qemu:///system dumpxml biosvm')
  grep -q "firmware='efi'" <<<"$out" && fail "a VM was defined for UEFI on a host without ovmf"
  apply_plan vm.start '{"name":"biosvm"}' >/dev/null
  [[ $(vm_state biosvm) == running ]] || fail "the BIOS VM does not run"
  apply_plan vm.destroy '{"name":"biosvm"}' >/dev/null
  apply_plan vm.remove '{"name":"biosvm","deleteDisk":true}' >/dev/null
  log "Without ovmf: UEFI reported missing, a desktop VM refused, an ordinary VM runs with BIOS"
  vm_apt_install ovmf || fail "could not reinstall ovmf"
  vm_ssh 'DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq swtpm >/dev/null' || fail "could not remove swtpm"
  restart_libvirt
  [[ $(caps_field 'd["caps"]["tpm"]') == False ]] || fail "vm.caps still reports a TPM without swtpm"
  plan_refused vm.create '{"name":"deskless","iso":"/mnt/isos/deg.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat","desktop":true}' "swtpm"
  vm_apt_install swtpm || fail "could not reinstall swtpm"
  restart_libvirt
  log "Without swtpm: a desktop VM refused at preview"
}

# vms_lxc_host: a privileged Debian 13 LXC container in the VM, with KVM and
# TUN passed and SSH reached through the VM, like an install on a container
# host. Prints the container's address.
vms_lxc_host() {
  vm_apt_install lxc debootstrap rsync || fail "could not install LXC"
  vm_ssh 'set -e
chmod 666 /dev/kvm
echo "USE_LXC_BRIDGE=\"true\"" > /etc/default/lxc-net
systemctl restart lxc-net
lxc-create -q -n hsi -t download -- -d debian -r trixie -a amd64 >/dev/null
cfg=/var/lib/lxc/hsi/config
sed -i "/^lxc.net/d; /^lxc.apparmor/d" $cfg
cat >> $cfg <<CFG
lxc.net.0.type = veth
lxc.net.0.link = lxcbr0
lxc.net.0.flags = up
lxc.apparmor.profile = unconfined
lxc.cgroup2.devices.allow = c 10:232 rwm
lxc.cgroup2.devices.allow = c 10:200 rwm
lxc.mount.entry = /dev/kvm dev/kvm none bind,optional,create=file
lxc.mount.entry = /dev/net/tun dev/net/tun none bind,optional,create=file
lxc.mount.auto = proc:rw sys:rw cgroup:rw
CFG
mkdir -p /var/lib/lxc/hsi/rootfs/root/.ssh
cp /root/.ssh/authorized_keys /var/lib/lxc/hsi/rootfs/root/.ssh/authorized_keys
lxc-start -n hsi
for i in $(seq 1 60); do ip=$(lxc-info -n hsi -iH | grep -m1 "^10\.") && [ -n "$ip" ] && break; sleep 2; done
lxc-attach -n hsi -- bash -c "for i in \$(seq 1 30); do getent hosts deb.debian.org >/dev/null && break; sleep 2; done; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server python3 curl ca-certificates >/dev/null && systemctl enable --now ssh >/dev/null 2>&1"' \
    || fail "could not set up the LXC container"
  vm_ssh 'lxc-info -n hsi -iH | grep -m1 "^10\."'
}

vms_lxc_scenario() {
  local out reply
  [[ $(vm_ssh 'systemd-detect-virt --container') == lxc ]] || fail "not inside the LXC container"
  # As on the user's container host: libvirt and QEMU, no ovmf, no swtpm.
  vm_apt_install libvirt-daemon-system libvirt-clients qemu-system-x86 qemu-utils || fail "could not install libvirt in the container"
  vm_ssh 'DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq ovmf swtpm >/dev/null 2>&1; true'
  restart_libvirt
  out=$(api_query vm.caps)
  python3 -c 'import json,sys; d=json.loads(sys.argv[1]); assert d["container"]=="lxc" and d["caps"]["kvm"] and not d["caps"]["uefi"] and not d["caps"]["tpm"] and not d["network"]["canBridge"], d' "$out" \
    || fail "vm.caps in the container: $out"
  vm_ssh 'mkdir -p /mnt/isos && head -c 4194304 /dev/zero > /mnt/isos/lxc.iso'
  plan_refused vm.create '{"name":"deskless","iso":"/mnt/isos/lxc.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat","desktop":true}' "ovmf"
  apply_plan vm.create '{"name":"inlxc","iso":"/mnt/isos/lxc.iso","cpus":1,"memoryMiB":512,"diskGiB":1,"mountPoint":"/var/lib/libvirt/images","network":"nat"}' >/dev/null
  apply_plan vm.start '{"name":"inlxc"}' >/dev/null
  [[ $(vm_state inlxc) == running ]] || fail "the VM does not run in the container: $(api_query vm.list)"
  reply=$(api vm.consoleTicket '{"name":"inlxc"}')
  vm_put "$VM_DIR/ws.py" /root/ws.py
  out=$(vm_ssh "python3 /root/ws.py '$reply'")
  grep -q 'RFB 003.00' <<<"$out" || fail "the screen relay did not bring the VNC banner in the container: $out"
  apply_plan vm.destroy '{"name":"inlxc"}' >/dev/null
  apply_plan vm.remove '{"name":"inlxc","deleteDisk":true}' >/dev/null
  vm_ssh '! test -e /var/lib/libvirt/images/inlxc.qcow2' || fail "the disk was not deleted"
  log "In a privileged LXC container without ovmf: caps right, desktop refused, a BIOS VM created, run, shown and removed"
}

# The built-in reverse proxy: Caddy downloaded by the installer, turned on
# while HSI holds 443 and 80, an app served at a local name with a certificate
# from the local authority, the route gone with the name, the dashboard still
# on its own port when Caddy stops, and everything let go when it is off.
proxy_scenario() {
  local ip raw ca=/var/lib/hsi/tls/ca.crt
  vm_ssh '/usr/local/lib/hsi/caddy version | grep -q "^v2\."' || fail "the installer did not download Caddy"
  vm_ssh '! systemctl is-enabled --quiet hsi-caddy.service' || fail "hsi-caddy is enabled before the proxy is turned on"
  ip=$(vm_ssh "hostname -I | awk '{print \$1}'")

  log "HSI on 443 and 80, then the proxy takes them"
  apply_plan tls.standardPorts '{"enabled":true}' >/dev/null
  vm_until 60 "HSI does not answer on 443" "curl -sf --cacert $ca https://$ip/health >/dev/null"
  apply_plan proxy.enable '{}' >/dev/null
  vm_until 60 "Caddy does not hold 443" "ss -ltnpH 'sport = :443' | grep -q caddy"
  vm_until 60 "the dashboard does not answer through Caddy" "curl -sf --cacert $ca https://$ip/health | grep -q '\"status\":\"ok\"'"
  vm_ssh "curl -sf --cacert $ca https://127.0.0.1:9001/health >/dev/null" || fail "the dashboard does not answer on its own port"
  vm_ssh 'test "$(stat -c "%a %G" /var/lib/hsi/caddy/local.key)" = "640 hsi-caddy"' || fail "the local names' key is not readable by the proxy's group only"
  vm_ssh '! grep -q "ca.key" /var/lib/hsi/caddy/caddy.json' || fail "Caddy's configuration names the authority's key"

  log "An app at ittools.lan"
  apply_plan app.install '{"id":"it-tools","name":"ittools","ports":[{"container":80,"host":8085}]}' apps >/dev/null
  vm_until 300 "IT Tools does not answer on port 8085" 'curl -sf http://127.0.0.1:8085/ >/dev/null'
  raw=$(vm_ssh 'cat /opt/containers/ittools/compose.yaml' | python3 -c '
import sys
y = sys.stdin.read().rstrip("\n")
print(y + "\n    x-hsi:\n      ports:\n        - { containerPort: 80, domain: ittools.lan, tls: true, publicPort: null }")')
  apply_plan app.save "$(python3 -c 'import json,sys; print(json.dumps({"name":"ittools","raw":sys.stdin.read()}))' <<<"$raw")" apps >/dev/null
  vm_until 60 "ittools.lan is not served by the proxy" \
    "curl -sf --cacert $ca --resolve ittools.lan:443:127.0.0.1 https://ittools.lan/ | grep -qi 'it-tools\\|IT Tools'"
  vm_ssh "curl -s -o /dev/null -w '%{http_code}' --resolve ittools.lan:80:127.0.0.1 http://ittools.lan/" | grep -q 308 \
    || fail "http://ittools.lan does not redirect to HTTPS"
  api_query tls.proxyStatus | python3 -c '
import json, sys
s = json.load(sys.stdin)
assert s["enabled"] and s["active"] and not s["lastError"], s
assert [r for r in s["routes"] if r["domain"] == "ittools.lan" and r["port"] == 8085], s' || fail "the proxy status does not show the route"

  log "The name removed: the route goes"
  raw=$(python3 -c '
import sys
lines = sys.stdin.read().splitlines()
out, skip = [], False
for l in lines:
    if l.strip() == "x-hsi:":
        skip = True
        continue
    if skip and (l.startswith("      ") or not l.strip()):
        continue
    skip = False
    out.append(l)
print("\n".join(out))' <<<"$(vm_ssh 'cat /opt/containers/ittools/compose.yaml')")
  grep -q ittools.lan <<<"$raw" && fail "could not remove the name from the compose.yaml"
  apply_plan app.save "$(python3 -c 'import json,sys; print(json.dumps({"name":"ittools","raw":sys.stdin.read()}))' <<<"$raw")" apps >/dev/null
  vm_until 60 "ittools.lan is still served" \
    "! curl -sf -m 5 --cacert $ca --resolve ittools.lan:443:127.0.0.1 https://ittools.lan/ >/dev/null"

  log "Caddy stopped: the dashboard still answers on its own port"
  vm_ssh 'systemctl stop hsi-caddy.service'
  vm_ssh "curl -sf --cacert $ca https://127.0.0.1:9001/health >/dev/null" || fail "the dashboard went down with Caddy"
  vm_ssh 'systemctl start hsi-caddy.service'

  log "The proxy turned off"
  apply_plan proxy.disable '{}' >/dev/null
  vm_ssh '! systemctl is-enabled --quiet hsi-caddy.service && ! systemctl is-active --quiet hsi-caddy.service' || fail "hsi-caddy still runs or starts at boot"
  vm_until 30 "443 or 80 is still held" "! ss -ltnH '( sport = :443 or sport = :80 )' | grep -q ."
  apply_plan app.remove '{"name":"ittools"}' apps >/dev/null
  log "Proxy: on over HSI's own ports, an app served and unserved, the dashboard kept, off"
}

case "$scenario" in
  fresh)
    install_build
    expect_running "$version"; expect_ledger
    [[ $(vm_ssh 'getent passwd hsi | cut -d: -f6; stat -c "%U %a" /opt/hsi/home; if test -e /home/hsi; then echo home-exists; fi') == $'/opt/hsi/home\nhsi 700' ]] \
      || fail "the hsi account's home is not /opt/hsi/home (hsi's, 0700), or /home/hsi exists"
    [[ $(vm_ssh 'stat -c "%U %a %F" /run/hsi-worker.sock') == "hsi 600 socket" ]] \
      || fail "the worker's socket is not hsi's alone"
    vm_ssh 'useradd -m prober; ! runuser -u prober -- curl -s --unix-socket /run/hsi-worker.sock http://worker/jobs; rc=$?; userdel -r prober 2>/dev/null; exit $rc' \
      || fail "another account can talk to the worker"
    vm_ssh '! systemctl cat hsi-nats.service >/dev/null 2>&1 && ! command -v nats-server >/dev/null' || fail "NATS is installed"
    vm_ssh 'getent hosts hsi-telemetry.theo-labs.dev | grep -q "^0\.0\.0\.0 "' \
      || fail "the test VM can reach the telemetry service"
    add_data
    vm_reboot
    expect_running "$version"; expect_data
    broken_update
    expect_running "$version"; expect_ledger; expect_data
    ;;
  update)
    install_published
    expect_running "$published"
    add_data
    seed_preferences
    installation=$(telemetry_id) || fail "could not read the telemetry identifier"
    # The releases before the worker's socket ran NATS: gone, and back with a rollback.
    with_nats=$(vm_ssh 'systemctl is-active hsi-nats.service' || true)
    install_build
    vm_ssh '! systemctl is-active --quiet hsi-nats.service && ! systemctl cat hsi-nats.service >/dev/null 2>&1' || fail "NATS still runs after the update"
    expect_running "$version"; expect_ledger; expect_data; expect_preferences; expect_telemetry_id "$installation"
    api user.updatePreferences '{"appearance":{"theme":"dracula","accent":"red","radius":0,"density":"roomy"}}' >/dev/null
    log "Rolling back to $published"
    vm_ssh "echo $published | hsi-worker update rollback" > "$VM_DIR/rollback.log" 2>&1 || { tail -30 "$VM_DIR/rollback.log"; fail "rollback failed"; }
    expect_running "$published"; expect_data; expect_preferences; expect_telemetry_id "$installation"
    [[ $with_nats != active ]] || vm_ssh 'systemctl is-active --quiet hsi-nats.service' || fail "NATS did not come back with the rollback"
    install_build
    expect_running "$version"; expect_ledger; expect_data; expect_preferences; expect_telemetry_id "$installation"
    ;;
  storage)
    # Samba is optional for the installer; the volume's share needs it.
    vm_apt_install samba || fail "could not install Samba"
    install_build
    expect_running "$version"
    api_setup
    create_mirror
    expect_mirror
    quota_feature
    luks_feature
    vm_reboot
    expect_running "$version"; expect_mirror
    luks_after_reboot
    # The quota option and its enforcement survive the reboot.
    vm_ssh 'findmnt -n -o OPTIONS /srv/vm-mirror | grep -q usrquota && runuser -u vmquota -- dd if=/dev/urandom of=/srv/vm-mirror/quota-dir/after-boot bs=1M count=8 status=none conv=fsync 2>/dev/null; [ ! -s /srv/vm-mirror/quota-dir/after-boot ] || [ "$(stat -c %s /srv/vm-mirror/quota-dir/after-boot)" -lt 8388608 ]' \
      || fail "the quota of vmquota is not enforced after a reboot"
    ;;
  vms-lxc)
    VM_TARGET="$(vms_lxc_host | tail -1):22"
    [[ $VM_TARGET == 10.* ]] || fail "the LXC container has no address"
    vm_wait_ssh 120
    log "HSI goes into the LXC container at ${VM_TARGET%:*}"
    install_build
    expect_running "$version"
    api_setup
    write_ws_client
    vms_lxc_scenario
    expect_running "$version"
    ;;
  vms)
    network_to_networkmanager
    vm_apt_install libvirt-daemon-system libvirt-clients qemu-system-x86 qemu-utils ovmf swtpm || fail "could not install libvirt and QEMU"
    install_build
    expect_running "$version"
    api_setup
    vms_scenario
    expect_running "$version"
    ;;
  network)
    network_to_networkmanager
    install_build
    expect_running "$version"
    api_setup
    network_scenario
    expect_running "$version"
    ;;
  recovery)
    vm_apt_install samba || fail "could not install Samba"
    install_build
    expect_running "$version"
    api_setup
    create_mirror 60
    expect_mirror
    add_mirror_data
    lvm_snapshots
    expect_mirror; expect_mirror_data
    expand_mirror
    expect_mirror; expect_mirror_data
    replace_disk
    expect_mirror; expect_mirror_data
    vm_reboot
    expect_running "$version"; expect_mirror; expect_mirror_data
    grow_mirror_disks
    expect_mirror; expect_mirror_data
    vm_reboot
    expect_running "$version"; expect_mirror; expect_mirror_data
    (( $(vm_ssh 'findmnt -bno SIZE /srv/vm-mirror') > 6 * 1024 * 1024 * 1024 )) || fail "the grown volume lost its size after a reboot"
    # Disk 4 alone: the mirror's disks are unplugged.
    vm_poweroff
    vm_start 4
    expect_running "$version"
    expect_missing
    vm_poweroff
    vm_start 1 3 4
    expect_running "$version"
    resume_mirror
    expect_mirror; expect_mirror_data
    ;;
  proxy)
    { vm_apt_install docker.io docker-compose && vm_ssh 'docker compose version'; } || fail "could not install Docker"
    install_build
    expect_running "$version"
    api_setup
    proxy_scenario
    vm_reboot
    expect_running "$version"
    ;;
  features)
    { vm_apt_install samba smbclient nfs-kernel-server sshpass docker.io docker-compose && vm_ssh 'docker compose version'; } \
      || fail "could not install Samba, the NFS server and Docker"
    install_build
    expect_running "$version"
    api_setup
    create_mirror
    expect_mirror
    # A Place made on a new folder is the share group's from the start.
    api place.mkdir '{"path":"/srv/vm-mirror/new-place"}' >/dev/null
    api place.create '{"name":"New place","path":"/srv/vm-mirror/new-place"}' >/dev/null
    [[ $(vm_ssh 'stat -c "%G %a" /srv/vm-mirror/new-place') == "hsi-share 2775" ]] \
      || fail "the new Place's folder is $(vm_ssh 'stat -c "%U:%G %a" /srv/vm-mirror/new-place'), expected the share group, setgid and group-writable"
    spindown_feature
    account_feature
    twofactor_feature
    push_feature
    firewall_feature
    files_feature
    smb_feature
    nfs_feature
    remote_mount_feature
    sftp_feature
    backup_cloud_feature
    trash_feature
    mcp_feature
    assistant_feature
    app_feature
    vm_reboot
    expect_running "$version"; expect_mirror
    vm_ssh 'id vmuser >/dev/null && test -f /srv/vm-mirror/from-smb/hello.txt' || fail "vmuser or its files are gone after a reboot"
    ;;
  restore)
    vm_apt_install samba || fail "could not install Samba"
    install_build
    expect_running "$version"
    api_setup
    create_mirror
    expect_mirror
    add_mirror_data
    add_account_data
    config_backup
    vm_poweroff
    vm_new_system
    vm_start
    # An unrelated account first: ids the new system hands out by default no
    # longer match the old ones, so only a restore that keeps them passes.
    vm_ssh 'useradd -M -u 1500 squatter' || fail "could not add an account"
    vm_apt_install samba smbclient || fail "could not install Samba"
    install_build
    expect_running "$version"
    api_setup
    config_restore
    expect_running "$version"
    api_setup
    apply_plan storage.reapply '{"mountPoint":"/srv/vm-mirror"}' >/dev/null
    expect_mirror; expect_mirror_data; expect_account_data
    # Samba passwords are not in the backup (documented): the account sets a
    # new password in its profile, which gives it its Samba account back.
    vmuser_id=$(vm_ssh "python3 -c 'import sqlite3; print(sqlite3.connect(\"file:$DB?mode=ro\",uri=True).execute(\"select id from User where username=\\\"vmuser\\\"\").fetchone()[0])'")
    sign_token "$vmuser_id" false /root/token-vmuser
    API_TOKEN=/root/token-vmuser api user.changePassword '{"currentPassword":"vm-user-password","newPassword":"vm-user-password-2"}' >/dev/null
    # The Samba account is updated in the background, after the reply.
    vm_until 30 "vmuser has no Samba account after setting a new password" 'pdbedit -L 2>/dev/null | grep -q "^vmuser:"'
    # It has no access to the mirror's Place here: signing in to Samba is
    # what the new password must allow.
    vm_ssh "smbclient -L //127.0.0.1 -U 'vmuser%vm-user-password-2'" > "$VM_DIR/smb-signin.log" 2>&1 \
      || { cat "$VM_DIR/smb-signin.log"; vm_ssh 'pdbedit -v vmuser; systemctl is-active smbd; journalctl -u hsi-worker -n 30 --no-pager | grep -i -E "samba|smb|vmuser"'; fail "Samba refuses vmuser's new password"; }
    vm_reboot
    expect_running "$version"; expect_mirror; expect_mirror_data; expect_account_data
    ;;
  faults)
    vm_apt_install samba || fail "could not install Samba"
    install_build
    # The volume guard checks every 5 s instead of every minute: the holds
    # below are awaited, not slept through.
    vm_ssh 'mkdir -p /etc/systemd/system/hsi-server.service.d && printf "[Service]\nEnvironment=HSI_VOLUME_GUARD_INTERVAL_MS=5000\n" > /etc/systemd/system/hsi-server.service.d/vm-tests.conf && systemctl daemon-reload && systemctl restart hsi-server' \
      || fail "could not shorten the volume guard's interval"
    expect_running "$version"
    api_setup
    # A quarter of the disks: filling it up stays quick.
    create_mirror 25
    expect_mirror
    add_mirror_data
    readonly_fault
    wrong_fault
    expect_mirror; expect_mirror_data
    account_feature
    grant_vmuser
    full_volume
    vm_reboot
    expect_running "$version"; expect_mirror; expect_mirror_data
    ;;
  interrupted)
    vm_apt_install samba || fail "could not install Samba"
    install_published
    expect_running "$published"
    # Installers before 1.73.1 neither flushed what they wrote nor ran their
    # stage outside /tmp: the cuts below test the built installer.
    vm_ssh sync
    separate_tmp
    add_data
    interrupted_update "$published"
    expect_data
    install_build
    expect_running "$version"; expect_ledger; expect_data
    api_setup
    create_mirror
    expect_mirror
    add_mirror_data
    add_account_data
    config_backup
    vm_poweroff
    vm_new_system
    vm_start
    separate_tmp
    vm_apt_install samba || fail "could not install Samba"
    install_build
    expect_running "$version"
    api_setup
    interrupted_restore
    apply_plan storage.reapply '{"mountPoint":"/srv/vm-mirror"}' >/dev/null
    expect_mirror; expect_mirror_data; expect_account_data
    vm_reboot
    expect_running "$version"; expect_mirror; expect_mirror_data
    ;;
  usb)
    # Debian's cloud kernel has no USB drivers: the standard one replaces it.
    log "Switching to Debian's standard kernel"
    vm_apt_install linux-image-amd64 || fail "could not install the standard kernel"
    vm_ssh 'echo "linux-base linux-base/removing-running-kernel boolean false" | debconf-set-selections && DEBIAN_FRONTEND=noninteractive apt-get purge -y -qq $(dpkg-query -W -f="\${Package}\n" "linux-image-*cloud*") >/dev/null && update-grub >/dev/null 2>&1' \
      || fail "could not remove the cloud kernel"
    vm_reboot
    [[ $(vm_ssh 'uname -r') != *cloud* ]] || fail "the VM still runs the cloud kernel"
    install_build
    expect_running "$version"
    api_setup
    usb_feature
    ;;
  zfs)
    log "Installing ZFS (zfs-dkms builds the module for this kernel)"
    vm_ssh 'sed -i "s/^Components: main\$/Components: main contrib/" /etc/apt/sources.list.d/debian.sources && apt-get update -qq >/dev/null' \
      || fail "could not enable contrib"
    vm_apt_install "linux-headers-\$(uname -r)" zfs-dkms zfsutils-linux || fail "could not install ZFS"
    vm_ssh 'modprobe zfs' || fail "the zfs module did not load"
    vm_ssh 'zpool create -f -o ashift=12 -m /srv/tank tank mirror /dev/disk/by-id/virtio-HSI-DATA-1 /dev/disk/by-id/virtio-HSI-DATA-2 && zfs create tank/media && echo hello > /srv/tank/media/hello.txt' \
      || fail "could not create the pool"
    guid=$(vm_ssh 'zpool get -Hp -o value guid tank')
    install_build
    vm_ssh 'mkdir -p /etc/systemd/system/hsi-server.service.d && printf "[Service]\nEnvironment=HSI_VOLUME_GUARD_INTERVAL_MS=5000\n" > /etc/systemd/system/hsi-server.service.d/vm-tests.conf && systemctl daemon-reload && systemctl restart hsi-server' \
      || fail "could not shorten the volume guard's interval"
    expect_running "$version"
    api_setup
    api_query storage.volumes.overview | python3 -c 'import json,sys; v=[x for x in json.load(sys.stdin)["volumes"] if x["id"]==sys.argv[1]]; assert v and v[0]["engine"]=="zfs" and v[0]["redundancy"]=="raid1" and v[0]["mountPoint"]=="/srv/tank/media", v' "zfs:$guid:tank/media" \
      || fail "tank/media is not a ZFS mirror volume"
    log "tank/media is a volume"
    # Not watched yet: exporting and importing it by hand holds nothing.
    vm_ssh 'zpool export tank && zpool import -d /dev/disk/by-id tank' || fail "could not export and import tank by hand"
    sleep 15
    expect_hold_at /srv/tank/media unlisted
    apply_plan zfs.watch '{"name":"tank"}' >/dev/null
    vm_ssh 'grep -q "\"name\": \"tank\"" /etc/hsi/zfs-pools.json' || fail "tank is not in the watched pools"
    expect_hold_at /srv/tank/media none
    vm_ssh 'zpool export tank' || fail "could not export tank"
    expect_hold_at /srv/tank/media blocked
    api_query storage.zfs.importScan | python3 -c 'import json,sys; p=[x for x in json.load(sys.stdin)["pools"] if x["name"]=="tank"]; assert p and p[0]["state"]=="ONLINE", p' \
      || fail "tank is not offered for import"
    apply_plan zfs.import "{\"guid\":\"$guid\",\"name\":\"tank\"}" >/dev/null
    [[ $(vm_ssh 'cat /srv/tank/media/hello.txt; zfs get -H -o value setuid,devices,sharenfs,sharesmb tank/media | paste -sd,') == $'hello\noff,off,off,off' ]] \
      || fail "tank/media is not back with its file, setuid, devices and sharing off"
    expect_hold_at /srv/tank/media back
    api storage.volumes.resume '{"mountPoint":"/srv/tank/media"}' >/dev/null
    api storage.volumes.resume '{"mountPoint":"/srv/tank"}' >/dev/null
    expect_hold_at /srv/tank/media none
    vm_reboot
    expect_running "$version"
    vm_ssh 'findmnt -n /srv/tank/media >/dev/null && test -f /srv/tank/media/hello.txt' || fail "tank/media is not mounted after a reboot"
    expect_hold_at /srv/tank/media none
    # Lot 2: a mirror made through HSI on disks 3 and 4, a dataset with a
    # quota, then both deleted: the disks come back free.
    d3=$(data_disk 3); d4=$(data_disk 4)
    apply_plan zfs.pool.create "{\"name\":\"made\",\"layout\":\"mirror\",\"disks\":[\"$d3\",\"$d4\"],\"compression\":\"lz4\"}" >/dev/null
    vm_ssh 'zpool status made | grep -q mirror-0 && findmnt -n /srv/made >/dev/null && grep -q "\"name\": \"made\"" /etc/hsi/zfs-pools.json' \
      || fail "the pool made through HSI is not a watched mirror mounted on /srv/made"
    apply_plan zfs.dataset.create '{"name":"made/photos","quota":1000000000,"compression":"zstd"}' >/dev/null
    [[ $(vm_ssh 'findmnt -n -o SOURCE /srv/made/photos; zfs get -Hp -o value quota,compression made/photos | paste -sd,') == $'made/photos\n1000000000,zstd' ]] \
      || fail "made/photos is not mounted with its quota and compression"
    apply_plan zfs.dataset.set '{"name":"made/photos","quota":0,"compression":"lz4"}' >/dev/null
    [[ $(vm_ssh 'zfs get -Hp -o value quota,compression made/photos | paste -sd,') == "0,lz4" ]] || fail "the quota and compression of made/photos did not change"
    apply_plan zfs.dataset.destroy '{"name":"made/photos"}' >/dev/null
    vm_ssh '! zfs list made/photos >/dev/null 2>&1' || fail "made/photos is still there"
    apply_plan zfs.pool.destroy '{"name":"made"}' >/dev/null
    vm_ssh "! zpool list made >/dev/null 2>&1 && [ -z \"\$(lsblk -nro FSTYPE /dev/$d3 /dev/$d4 | tr -d '[:space:]')\" ] && [ \$(lsblk -nr /dev/$d3 /dev/$d4 | wc -l) -eq 2 ] && ! grep -q '\"name\": \"made\"' /etc/hsi/zfs-pools.json" \
      || fail "the disks of the deleted pool are not free"
    log "A pool and a dataset made and deleted through HSI"
    # Lot 3: a scrub started by hand finishes; tank's second disk is replaced
    # by disk 4 and resilvered; errors are cleared; the scheduled task starts.
    apply_plan zfs.scrub '{"pool":"tank"}' >/dev/null
    vm_ssh 'for i in $(seq 1 60); do zpool status tank | grep -q "scrub repaired" && exit 0; sleep 2; done; exit 1' || fail "the scrub of tank did not finish"
    apply_plan zfs.replace "{\"pool\":\"tank\",\"leaf\":\"/dev/disk/by-id/virtio-HSI-DATA-2-part1\",\"disk\":\"$d4\"}" >/dev/null
    vm_ssh 'for i in $(seq 1 90); do s=$(zpool status -P tank); echo "$s" | grep -q "in progress" || { echo "$s" | grep -q "virtio-HSI-DATA-4" && exit 0; }; sleep 2; done; zpool status -P tank; exit 1' \
      || fail "tank did not resilver onto disk 4"
    vm_ssh 'cat /srv/tank/media/hello.txt' | grep -q hello || fail "tank/media lost its file in the replacement"
    apply_plan zfs.clear '{"pool":"tank"}' >/dev/null
    api storage.runMaintenanceNow '{"task":"zfsScrub"}' | python3 -c 'import json,sys; r=json.load(sys.stdin)["state"]["results"]; assert any(x["device"]=="tank" and x["status"] in ("started","skipped") for x in r), r' \
      || fail "the scheduled scrub task did not start on tank"
    log "Scrub, disk replacement and clear through HSI"
    # TRIM: started in the background from Run now; its results come back
    # with each filesystem (trimmed, or not supported on these virtual disks)
    # and the ZFS pools, never an error.
    api storage.runMaintenanceNow '{"task":"trim"}' | python3 -c 'import json,sys; assert json.load(sys.stdin)["background"]' || fail "TRIM did not start in the background"
    for i in $(seq 1 30); do
      out=$(api_query storage.maintenance)
      python3 -c 'import json,sys; r=json.loads(sys.argv[1])["tasks"]["trim"]["results"] or []; sys.exit(0 if r else 1)' "$out" && break
      sleep 2
    done
    python3 -c 'import json,sys; r=json.loads(sys.argv[1])["tasks"]["trim"]["results"]; assert r and any(x["device"]=="tank" for x in r) and all(x["status"]!="error" for x in r), r' "$out" \
      || fail "the TRIM results are wrong: $out"
    log "TRIM run through HSI"
    # Where the space goes: a deleted file a snapshot still holds counts on
    # the dataset's snapshots, as zfs itself says.
    vm_ssh 'zfs create tank/spacet && head -c 16777216 /dev/urandom > /srv/tank/spacet/big && zfs snapshot tank/spacet@s && rm /srv/tank/spacet/big && sync && zpool sync tank' \
      || fail "could not prepare tank/spacet"
    want=$(vm_ssh 'zfs get -Hp -o value usedbysnapshots tank/spacet')
    api_query storage.zfs.list | python3 -c 'import json,sys; w=int(sys.argv[1]); d=[x for x in json.load(sys.stdin)["datasets"] if x["name"]=="tank/spacet"]; assert d and d[0]["space"]["snapshots"]==w and w>=16*2**20, (d, w)' "$want" \
      || fail "the space breakdown of tank/spacet does not show what its snapshot holds"
    vm_ssh 'zfs destroy -r tank/spacet'
    log "Space breakdown read"
    # Lot 4: a snapshot taken by hand; a deleted file found in it and restored
    # next to where it was; a later change undone by a roll back; a schedule
    # taken by the hourly maintenance, which never deletes the manual one.
    apply_plan zfs.snapshot.create '{"dataset":"tank/media"}' >/dev/null
    snap=$(vm_ssh 'zfs list -H -o name -t snapshot tank/media | grep "@hsi-manual-" | head -1')
    [[ -n $snap ]] || fail "the manual snapshot of tank/media was not taken"
    vm_ssh 'rm /srv/tank/media/hello.txt'
    api_get storage.zfs.snapshotLs "{\"snapshot\":\"$snap\",\"path\":\"\"}" | grep -q '"hello.txt"' || fail "the snapshot does not list hello.txt"
    apply_plan zfs.snapshot.restore "{\"snapshot\":\"$snap\",\"path\":\"hello.txt\"}" >/dev/null
    vm_ssh 'cat /srv/tank/media/hello\ \(restored\ *\).txt' | grep -q hello || fail "hello.txt was not restored next to where it was"
    vm_ssh 'ls -A /srv/tank/media' | grep -q '^\.hsi-restore-' && fail "the restore left its temporary folder"
    vm_ssh 'touch /srv/tank/media/later.txt'
    apply_plan zfs.snapshot.rollback "{\"snapshot\":\"$snap\"}" >/dev/null
    vm_ssh '[ ! -e /srv/tank/media/later.txt ] && [ -e /srv/tank/media/hello.txt ]' || fail "the roll back did not bring tank/media back to the snapshot"
    apply_plan zfs.snapshot.rules '{"rules":[{"dataset":"tank/media","every":"hourly","keep":1}]}' >/dev/null
    vm_ssh 'systemctl start hsi-maintenance.service; zfs list -H -o name -t snapshot tank/media' > /tmp/hsi-snaps.txt || true
    grep -q '@hsi-hourly-' /tmp/hsi-snaps.txt || fail "the hourly maintenance took no scheduled snapshot: $(cat /tmp/hsi-snaps.txt)"
    grep -qF "$snap" /tmp/hsi-snaps.txt || fail "the scheduled pruning deleted the manual snapshot"
    # Previous versions: the file manager, as the account of the caller (a
    # Linux account, as every HSI account has), lists the version a snapshot
    # holds once the file changed, restores it beside the current file, and
    # lists the folder as the snapshot holds it.
    vm_ssh 'id vmadmin >/dev/null 2>&1 || useradd -M -s /usr/sbin/nologin vmadmin; install -d -o vmadmin /srv/tank/media/mine && echo first > /srv/tank/media/mine/note.txt && chown vmadmin /srv/tank/media/mine/note.txt' \
      || fail "could not prepare vmadmin's folder"
    # The menu offers previous versions only where a snapshot holds some.
    vm_ssh 'zfs create tank/nosnap'
    api_get fs.versionsAvailable '{"path":"/srv/tank/nosnap"}' | grep -q '"available": false' || fail "a dataset without snapshots offers previous versions"
    vm_ssh 'zfs destroy tank/nosnap'
    apply_plan zfs.snapshot.create '{"dataset":"tank/media"}' >/dev/null
    api_get fs.versionsAvailable '{"path":"/srv/tank/media/mine"}' | grep -q '"available": true' || fail "a dataset with a snapshot does not offer previous versions"
    vm_ssh 'echo second > /srv/tank/media/mine/note.txt'
    versions=$(api_get fs.versions '{"path":"/srv/tank/media/mine/note.txt"}')
    python3 -c 'import json,sys; v=json.loads(sys.argv[1])["versions"]; assert len(v)==1 and v[0]["engine"]=="zfs" and v[0]["kind"]=="file" and v[0]["size"]==6, v' "$versions" \
      || fail "the file manager does not list the one previous version of note.txt: $versions"
    snapv=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["versions"][0]["snapshot"])' "$versions")
    restored=$(api fs.versionRestore "{\"path\":\"/srv/tank/media/mine/note.txt\",\"snapshot\":\"$snapv\"}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')
    [[ $(vm_ssh "cat '/srv/tank/media/mine/$restored' /srv/tank/media/mine/note.txt; stat -c %U '/srv/tank/media/mine/$restored'") == $'first\nsecond\nvmadmin' ]] \
      || fail "the previous version was not restored beside note.txt as vmadmin's $restored"
    api_get fs.versionLs "{\"path\":\"/srv/tank/media/mine\",\"snapshot\":\"$snapv\"}" | grep -q '"note.txt"' || fail "the folder version does not list note.txt"
    # A quota for vmadmin on tank/media: listed, read back by the file
    # manager, enforced by ZFS (writing stops well before 50 MiB), then removed.
    # ZFS counts an account's space when a transaction group is written:
    # zpool sync after each file, so the next write sees the count.
    apply_plan zfs.userquota '{"dataset":"tank/media","user":"vmadmin","bytes":2097152}' >/dev/null
    api_get storage.zfs.userspace '{"dataset":"tank/media"}' | python3 -c 'import json,sys; u=[x for x in json.load(sys.stdin)["users"] if x["user"]=="vmadmin"]; assert u and u[0]["quota"]==2097152, u' \
      || fail "the quota of vmadmin is not listed"
    api_get fs.quota '{"path":"/srv/tank/media/mine"}' | python3 -c 'import json,sys; q=json.load(sys.stdin); assert q["zfs"] and q["userQuota"]==2097152, q' \
      || fail "the file manager does not read the quota"
    vm_ssh 'for i in $(seq 1 50); do runuser -u vmadmin -- dd if=/dev/urandom of=/srv/tank/media/mine/fill-$i bs=1M count=1 status=none conv=fsync 2>/dev/null || exit 0; zpool sync tank; done; exit 1' \
      || fail "ZFS did not stop vmadmin at its quota"
    apply_plan zfs.userquota '{"dataset":"tank/media","user":"vmadmin","bytes":0}' >/dev/null
    vm_ssh 'rm -f /srv/tank/media/mine/fill-* && [ "$(zfs get -H -p -o value userquota@vmadmin tank/media)" = 0 ]' || fail "the quota was not removed"
    log "A user quota set, read, enforced and removed"
    # Over SMB, a guest share on the dataset shows the snapshots holding
    # hello.txt (the manual ones and the hourly one) as previous versions.
    vm_apt_install samba smbclient || fail "could not install Samba"
    place=$(api place.create '{"name":"Media","path":"/srv/tank/media"}' | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("id") or d["place"]["id"])')
    apply_plan share.create "{\"placeId\":\"$place\",\"smbName\":\"media\",\"guestOk\":true,\"readOnly\":true}" sharing >/dev/null
    vm_ssh 'testparm -s /etc/nasui/samba/smb.conf 2>/dev/null' > "$VM_DIR/testparm-shadow.log"
    for line in "vfs objects = shadow_copy2" "shadow:mountpoint = /srv/tank/media" "shadow:delimiter = -20"; do
      grep -qF "$line" "$VM_DIR/testparm-shadow.log" || { cat "$VM_DIR/testparm-shadow.log"; fail "the share on tank/media misses: $line"; }
    done
    vm_ssh "smbclient //127.0.0.1/media -N -c 'allinfo hello.txt'" > "$VM_DIR/allinfo.log" 2>&1 || true
    [[ $(grep -c '@GMT-' "$VM_DIR/allinfo.log") -ge 2 ]] || { cat "$VM_DIR/allinfo.log"; fail "SMB shows fewer than two previous versions of hello.txt (manual and hourly)"; }
    log "Previous versions listed and restored in the file manager, and shown over SMB"
    apply_plan zfs.snapshot.destroy "{\"snapshot\":\"$snapv\"}" >/dev/null
    apply_plan zfs.snapshot.destroy "{\"snapshot\":\"$snap\"}" >/dev/null
    vm_ssh "! zfs list -t snapshot '$snap' >/dev/null 2>&1" || fail "$snap was not deleted"
    log "Snapshots taken, browsed, restored, rolled back and scheduled through HSI"
    # Encryption: tank/secret created with a passphrase, locked (unmounted,
    # key unloaded), a wrong passphrase refused, unlocked with its key kept,
    # unlocked by the worker after a restart, its key forgotten, deleted.
    apply_plan zfs.dataset.create '{"name":"tank/secret","passphrase":"vm secret phrase"}' >/dev/null
    [[ $(vm_ssh 'zfs get -H -o value encryption,keystatus,mounted tank/secret | tr "\n" " "') == "aes-256-gcm available yes " ]] \
      || fail "tank/secret is not encrypted and mounted"
    vm_ssh 'echo hidden > /srv/tank/secret/note.txt'
    apply_plan zfs.key.unload '{"name":"tank/secret"}' >/dev/null
    [[ $(vm_ssh 'zfs get -H -o value keystatus,mounted tank/secret | tr "\n" " "') == "unavailable no " ]] || fail "tank/secret was not locked"
    plan=$(api storage.plan '{"op":"zfs.key.load","input":{"name":"tank/secret","passphrase":"not the phrase"}}')
    fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
    wrong=$(api storage.execute "{\"op\":\"zfs.key.load\",\"input\":{\"name\":\"tank/secret\",\"passphrase\":\"not the phrase\"},\"fingerprint\":\"$fp\"}")
    python3 -c 'import json,sys; assert not json.loads(sys.argv[1])["ok"]' "$wrong" || fail "a wrong passphrase unlocked tank/secret"
    apply_plan zfs.key.load '{"name":"tank/secret","passphrase":"vm secret phrase","keep":true}' >/dev/null
    [[ $(vm_ssh 'cat /srv/tank/secret/note.txt') == hidden ]] || fail "tank/secret was not unlocked and mounted"
    vm_ssh 'f=/etc/hsi/zfs-keys/tank%2Fsecret.key; [ "$(stat -c %a "$f")" = 600 ] && [ "$(zfs get -H -o value keylocation tank/secret)" = "file://$f" ]' \
      || fail "the key of tank/secret is not kept"
    vm_ssh 'zfs unmount tank/secret && zfs unload-key tank/secret && systemctl restart hsi-worker.service'
    vm_until 60 "the worker did not unlock tank/secret with its kept key" '[ "$(zfs get -H -o value mounted tank/secret)" = yes ]'
    # The server connects to the worker again on its own time after the restart.
    for i in $(seq 1 30); do
      api_query storage.zfs.list 2>/dev/null | python3 -c 'import json,sys; d=[x for x in json.load(sys.stdin)["datasets"] if x["name"]=="tank/secret"]; assert d and d[0]["encrypted"] and d[0]["keyKept"] and d[0]["keyStatus"]=="available", d' 2>/dev/null && break
      [[ $i == 30 ]] && fail "the dataset list does not show tank/secret as encrypted with a kept key"
      sleep 1
    done
    apply_plan zfs.key.forget '{"name":"tank/secret"}' >/dev/null
    vm_ssh '[ ! -e "/etc/hsi/zfs-keys/tank%2Fsecret.key" ] && [ "$(zfs get -H -o value keylocation tank/secret)" = prompt ]' || fail "the key of tank/secret was not forgotten"
    apply_plan zfs.dataset.destroy '{"name":"tank/secret"}' >/dev/null
    log "Encryption: created, locked, wrong phrase refused, unlocked, kept key loaded at start, forgotten"
    # Replication: tank/media copied to tank/replica, in full then as an
    # increment; a target that shares no copy is refused untouched; then over
    # SSH to this same server. Removing the rules keeps the copies.
    repl_wait() {
      local i st
      for i in $(seq 1 120); do
        st=$(api_query storage.zfs.replication | python3 -c 'import json,sys; print(json.load(sys.stdin)["state"].get(sys.argv[1],{}).get("status",""))' "$1")
        [[ $st == ok || $st == error ]] && { echo "$st"; return; }
        sleep 1
      done
      echo timeout
    }
    repl1=$(python3 -c 'import uuid; print(uuid.uuid4())'); repl2=$(python3 -c 'import uuid; print(uuid.uuid4())'); repl3=$(python3 -c 'import uuid; print(uuid.uuid4())')
    apply_plan zfs.replication.save "{\"id\":\"$repl1\",\"source\":\"tank/media\",\"every\":\"daily\",\"keep\":3,\"target\":{\"kind\":\"local\",\"dataset\":\"tank/replica\"}}" >/dev/null
    api storage.zfs.replicationRun "{\"id\":\"$repl1\"}" >/dev/null
    [[ $(repl_wait "$repl1") == ok ]] || fail "the first replication failed: $(api_query storage.zfs.replication)"
    vm_ssh 'echo more > /srv/tank/media/later-repl.txt'
    api storage.zfs.replicationRun "{\"id\":\"$repl1\"}" >/dev/null
    [[ $(repl_wait "$repl1") == ok ]] || fail "the incremental replication failed: $(api_query storage.zfs.replication)"
    [[ $(vm_ssh 'zfs list -H -t snapshot -o name -d 1 tank/replica | grep -c "@hsi-repl-"') == 2 ]] || fail "tank/replica does not hold two copies"
    [[ $(vm_ssh 'zfs get -H -o value mounted tank/replica') == no ]] || fail "the copy is mounted"
    vm_ssh 'zfs create -o mountpoint=none tank/foreign'
    apply_plan zfs.replication.save "{\"id\":\"$repl2\",\"source\":\"tank/media\",\"every\":\"daily\",\"keep\":3,\"target\":{\"kind\":\"local\",\"dataset\":\"tank/foreign\"}}" >/dev/null
    api storage.zfs.replicationRun "{\"id\":\"$repl2\"}" >/dev/null
    [[ $(repl_wait "$repl2") == error ]] || fail "a target that shares no copy was not refused"
    [[ -z $(vm_ssh 'zfs list -H -t snapshot -o name -d 1 tank/foreign') ]] || fail "the refused target was written to"
    vm_ssh 'mkdir -p /root/.ssh && chmod 700 /root/.ssh && ssh-keygen -q -t ed25519 -N "" -f /root/.ssh/hsi_replication && cat /root/.ssh/hsi_replication.pub >> /root/.ssh/authorized_keys && ssh-keyscan -H 127.0.0.1 >> /root/.ssh/known_hosts 2>/dev/null' \
      || fail "could not set up the SSH key"
    apply_plan zfs.replication.save "{\"id\":\"$repl3\",\"source\":\"tank/media\",\"every\":\"daily\",\"keep\":2,\"target\":{\"kind\":\"ssh\",\"dataset\":\"tank/replica-ssh\",\"host\":\"127.0.0.1\",\"port\":22,\"user\":\"root\",\"keyPath\":\"/root/.ssh/hsi_replication\"}}" >/dev/null
    api storage.zfs.replicationRun "{\"id\":\"$repl3\"}" >/dev/null
    [[ $(repl_wait "$repl3") == ok ]] || fail "the replication over SSH failed: $(api_query storage.zfs.replication)"
    vm_ssh 'zfs list -H -t snapshot -o name -d 1 tank/replica-ssh | grep -q "@hsi-repl-"' || fail "tank/replica-ssh holds no copy"
    for id in "$repl1" "$repl2" "$repl3"; do apply_plan zfs.replication.remove "{\"id\":\"$id\"}" >/dev/null; done
    vm_ssh 'zfs list tank/replica >/dev/null && zfs destroy -r tank/replica && zfs destroy -r tank/replica-ssh && zfs destroy tank/foreign && rm -f /srv/tank/media/later-repl.txt' || fail "the copies were not kept after removing the rules"
    log "Replication: full, incremental, refused, over SSH, removed"
    # zvols: a sparse one is created as a block device, grown (never shrunk:
    # refused), and deleted.
    apply_plan zfs.zvol.create '{"name":"tank/vm1","size":1073741824,"sparse":true}' >/dev/null
    vm_ssh 'for i in $(seq 1 20); do [ -b /dev/zvol/tank/vm1 ] && exit 0; sleep 1; done; exit 1' || fail "tank/vm1 has no block device"
    api_query storage.zfs.list | python3 -c 'import json,sys; z=[x for x in json.load(sys.stdin)["zvols"] if x["name"]=="tank/vm1"][0]; assert z["sparse"] and z["size"]==1073741824 and z["device"]=="/dev/zvol/tank/vm1", z' \
      || fail "tank/vm1 is not listed as a sparse 1 GiB zvol"
    apply_plan zfs.zvol.resize '{"name":"tank/vm1","size":2147483648}' >/dev/null
    [[ $(vm_ssh 'zfs get -Hp -o value volsize tank/vm1') == 2147483648 ]] || fail "tank/vm1 did not grow to 2 GiB"
    plan=$(vm_ssh "curl -sk -H \"authorization: Bearer \$(cat /root/token)\" -H 'content-type: application/json' --data-binary @- https://127.0.0.1:9001/trpc/storage.plan" <<<'{"op":"zfs.zvol.resize","input":{"name":"tank/vm1","size":1073741824}}')
    grep -q 'only grow' <<<"$plan" || fail "shrinking a zvol was not refused: $plan"
    apply_plan zfs.zvol.destroy '{"name":"tank/vm1"}' >/dev/null
    vm_ssh '! zfs list tank/vm1 >/dev/null 2>&1' || fail "tank/vm1 was not deleted"
    log "A zvol created, grown and deleted through HSI"
    # Lot 5: tank (a mirror) gets a second mirror group of disks 5 and 6, then
    # disk 3 as one more copy in that group; its file survives both. Disk 3 is
    # detached again for the next check.
    d5=$(data_disk 5); d6=$(data_disk 6)
    apply_plan zfs.pool.add "{\"pool\":\"tank\",\"disks\":[\"$d5\",\"$d6\"]}" >/dev/null
    vm_ssh 'zpool status -P tank | grep -q "mirror-1" && zpool status -P tank | grep -q virtio-HSI-DATA-6' || fail "tank did not get a second mirror group"
    apply_plan zfs.pool.attach "{\"pool\":\"tank\",\"vdev\":\"mirror-1\",\"disk\":\"$d3\"}" >/dev/null
    vm_ssh 'for i in $(seq 1 90); do s=$(zpool status -P tank); echo "$s" | grep -q "in progress" || { echo "$s" | grep -q "virtio-HSI-DATA-3" && exit 0; }; sleep 2; done; zpool status -P tank; exit 1' \
      || fail "disk 3 was not added to mirror-1"
    vm_ssh 'cat /srv/tank/media/hello.txt' | grep -q hello || fail "tank/media lost its file while growing"
    vm_ssh 'zpool detach tank $(zpool status -P tank | awk "/virtio-HSI-DATA-3/ {print \$1}")' || fail "could not detach disk 3 again"
    log "A pool grown through HSI"
    # A raidz1 on three loop devices: the files behind them grow and HSI uses
    # the new space; then disk 7 widens the group (OpenZFS 2.3+), its progress
    # read back from zpool status through the API.
    zver=$(vm_ssh 'zfs version | head -1'); log "ZFS on the VM: $zver"
    loops=$(vm_ssh 'for i in 1 2 3; do truncate -s 1G /var/tmp/hsi-l$i.img; losetup -f --show /var/tmp/hsi-l$i.img; done | tr "\n" " "')
    vm_ssh "zpool create -f -o ashift=12 -m /srv/grow grow raidz1 $loops && echo widen > /srv/grow/w.txt" || fail "could not create the loop raidz pool"
    vm_ssh "for i in 1 2 3; do truncate -s 2G /var/tmp/hsi-l\$i.img; done; for l in $loops; do losetup -c \$l; done; zpool reopen grow; sleep 2"
    api_query storage.zfs.list | python3 -c 'import json,sys; p=[x for x in json.load(sys.stdin)["pools"] if x["name"]=="grow"][0]; assert p["expandSize"]>0, p' \
      || fail "the grown loop devices show no space to gain"
    before=$(vm_ssh 'zpool list -Hp -o size grow')
    apply_plan zfs.pool.expand '{"pool":"grow"}' >/dev/null
    vm_ssh "for i in \$(seq 1 30); do [ \$(zpool list -Hp -o size grow) -gt $before ] && exit 0; sleep 1; done; exit 1" || fail "Use the full size did not grow the pool"
    if python3 -c 'import sys; v=sys.argv[1].split("-")[1].split("."); sys.exit(0 if (int(v[0]),int(v[1]))>=(2,3) else 1)' "$zver"; then
      d7=$(data_disk 7)
      apply_plan zfs.pool.attach "{\"pool\":\"grow\",\"vdev\":\"raidz1-0\",\"disk\":\"$d7\"}" >/dev/null
      vm_ssh 'for i in $(seq 1 120); do zpool status grow | grep -q "^ *expand:.*expanded" && exit 0; sleep 2; done; zpool status grow; exit 1' \
        || fail "the raidz of grow was not widened"
      vm_ssh 'zpool status grow | sed -n "/expand:/,/config:/p"'
      api_query storage.zfs.list | python3 -c 'import json,sys; p=[x for x in json.load(sys.stdin)["pools"] if x["name"]=="grow"][0]; e=p["expand"]; assert e["state"]=="finished" and e.get("vdev")=="raidz1-0", e' \
        || fail "the finished widening is not read back as raidz1-0: $(api_query storage.zfs.list)"
      vm_ssh 'cat /srv/grow/w.txt' | grep -q widen || fail "grow lost its file while widened"
      log "A raidz widened through HSI, its progress read back"
    else
      log "OpenZFS before 2.3: raidz widening not checked"
    fi
    vm_ssh "zpool destroy grow; for l in $loops; do losetup -d \$l; done; rm -f /var/tmp/hsi-l*.img"
    log "Use the full size of bigger disks through HSI"
    # A pool whose dataset would mount outside the data folders: refused, and
    # exported again so that it does not mount there at the next boot.
    vm_ssh 'zpool create -f -m /opt/evil evil /dev/disk/by-id/virtio-HSI-DATA-3 && zpool export evil' || fail "could not create the evil pool"
    eguid=$(api_query storage.zfs.importScan | python3 -c 'import json,sys; print([x["guid"] for x in json.load(sys.stdin)["pools"] if x["name"]=="evil"][0])')
    plan=$(api storage.plan "{\"op\":\"zfs.import\",\"input\":{\"guid\":\"$eguid\",\"name\":\"evil\"}}")
    fp=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["fingerprint"])' "$plan")
    result=$(api storage.execute "{\"op\":\"zfs.import\",\"input\":{\"guid\":\"$eguid\",\"name\":\"evil\"},\"fingerprint\":\"$fp\"}")
    python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert not r["ok"] and "outside" in (r.get("error") or ""), r' "$result" \
      || fail "the evil pool was not refused: $result"
    # (zpool create made /opt/evil when it created the pool: only a mount there counts.)
    vm_ssh '! zpool list evil >/dev/null 2>&1 && ! findmnt -n /opt/evil >/dev/null' \
      || { vm_ssh 'zpool list; findmnt -n /opt/evil; ls -la /opt/evil' || true; fail "the evil pool stayed imported or mounted"; }
    log "A pool mounting outside the data folders is refused"
    ;;
  *) fail "unknown scenario $scenario" ;;
esac
log "Scenario $scenario passed"

#!/usr/bin/env bash
# Disposable QEMU/KVM virtual machine for the VM tests (#17). Boots the Debian
# 13 cloud image with an overlay system disk and blank data disks, reachable
# over SSH on a forwarded local port. Everything lives in $VM_DIR and is
# thrown away with it: nothing touches the host's own disks.
set -euo pipefail

VM_IMAGE_URL="${VM_IMAGE_URL:-https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2}"
VM_CACHE="${VM_CACHE:-$HOME/.cache/hsi-vm}"
VM_DIR="${VM_DIR:?VM_DIR must point to a scratch directory}"
VM_SSH_PORT="${VM_SSH_PORT:-2222}"
VM_MEMORY="${VM_MEMORY:-3072}"
VM_CPUS="${VM_CPUS:-2}"
VM_DATA_DISKS="${VM_DATA_DISKS:-4}"
VM_DATA_DISK_SIZE="${VM_DATA_DISK_SIZE:-4G}"

log() { printf '\n\033[1m[vm] %s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m[vm] FAIL: %s\033[0m\n' "$*" >&2; exit 1; }

# VM_TARGET=host:port reaches a machine inside the VM (an LXC container)
# through the VM: every helper below then works on it unchanged.
vm_target() {
  if [[ -n ${VM_TARGET:-} ]]; then
    ssh_opts=(-o "ProxyCommand=ssh -q -i $VM_DIR/id_ed25519 -p $VM_SSH_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -W %h:%p root@127.0.0.1")
    ssh_host=${VM_TARGET%:*}; ssh_port=${VM_TARGET##*:}
  else
    ssh_opts=(); ssh_host=127.0.0.1; ssh_port=$VM_SSH_PORT
  fi
}

vm_ssh() {
  local ssh_opts ssh_host ssh_port
  vm_target
  ssh -q -i "$VM_DIR/id_ed25519" -p "$ssh_port" "${ssh_opts[@]}" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR \
    "root@$ssh_host" "$@"
}

# Installs packages in the VM. Debian mirrors sometimes drop a download
# (TLS "unexpected eof"), which used to fail a whole scenario before HSI was
# even installed: apt retries each file, and the install itself is retried
# after refreshing the package index.
vm_apt_install() {
  local attempt
  for attempt in 1 2 3; do
    vm_ssh "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o Acquire::Retries=5 $* >/dev/null" && return 0
    [ "$attempt" -lt 3 ] || break
    log "apt-get install $* failed (attempt $attempt), retrying"
    sleep $((attempt * 10))
    vm_ssh 'apt-get update -qq >/dev/null' || true
  done
  return 1
}

vm_put() {
  local ssh_opts ssh_host ssh_port
  vm_target
  scp -q -i "$VM_DIR/id_ed25519" -P "$ssh_port" "${ssh_opts[@]}" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$1" "root@$ssh_host:$2"
}

vm_get() {
  local ssh_opts ssh_host ssh_port
  vm_target
  scp -q -i "$VM_DIR/id_ed25519" -P "$ssh_port" "${ssh_opts[@]}" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "root@$ssh_host:$1" "$2"
}

vm_wait_ssh() {
  local deadline=$((SECONDS + ${1:-300}))
  local next=$((SECONDS + 60))
  until vm_ssh true 2>/dev/null; do
    if (( SECONDS >= next )); then
      echo "[vm] waiting for SSH: console $(wc -c < "$VM_DIR/console.log" 2>/dev/null || echo 0) bytes"
      next=$((SECONDS + 60))
    fi
    if (( SECONDS >= deadline )); then
      tail -c 4000 "$VM_DIR/console.log" 2>/dev/null || true
      fail "SSH did not come up"
    fi
    sleep 3
  done
  # cloud-init installs the test packages after SSH is up.
  vm_ssh 'cloud-init status --wait >/dev/null 2>&1 || true'
}

vm_boot() {
  mkdir -p "$VM_DIR" "$VM_CACHE"
  local base="$VM_CACHE/debian-13.qcow2"
  if [[ ! -s "$base" ]]; then
    log "Downloading the Debian 13 cloud image"
    curl -fsSL "$VM_IMAGE_URL" -o "$base.part" && mv "$base.part" "$base"
  fi
  qemu-img info "$base" | grep -E "file format|virtual size|disk size" || fail "the cloud image is unreadable"
  ssh-keygen -q -t ed25519 -N '' -f "$VM_DIR/id_ed25519" <<<y >/dev/null
  qemu-img create -q -f qcow2 -b "$base" -F qcow2 "$VM_DIR/system.qcow2" 20G
  cat > "$VM_DIR/user-data" <<USERDATA
#cloud-config
hostname: hsi-vm
disable_root: false
ssh_pwauth: false
users:
  - name: root
    ssh_authorized_keys: ["$(cat "$VM_DIR/id_ed25519.pub")"]
package_update: true
packages: [curl, ca-certificates, python3, openssl]
# Test installations never report to the telemetry service: every release,
# including the published ones the update scenarios start from.
bootcmd:
  - grep -q hsi-telemetry /etc/hosts || echo '0.0.0.0 hsi-telemetry.theo-labs.dev' >> /etc/hosts
USERDATA
  vm_seed hsi-vm
  local i
  for ((i = 1; i <= VM_DATA_DISKS; i++)); do
    qemu-img create -q -f qcow2 "$VM_DIR/data$i.qcow2" "$VM_DATA_DISK_SIZE"
  done
  log "Booting the VM (${VM_DATA_DISKS} data disks of ${VM_DATA_DISK_SIZE})"
  vm_start
}

# The cloud-init seed: a new instance id makes cloud-init set a new system
# disk up again (SSH key, packages).
vm_seed() {
  printf 'instance-id: %s\nlocal-hostname: hsi-vm\n' "$1" > "$VM_DIR/meta-data"
  cloud-localds "$VM_DIR/seed.iso" "$VM_DIR/user-data" "$VM_DIR/meta-data"
}

# Replaces the system disk by a blank one, as after a boot drive failure; the
# data disks stay as they are. The VM must be off.
vm_new_system() {
  log "Replacing the system disk"
  rm -f "$VM_DIR/system.qcow2"
  qemu-img create -q -f qcow2 -b "$VM_CACHE/debian-13.qcow2" -F qcow2 "$VM_DIR/system.qcow2" 20G
  vm_seed "hsi-vm-$RANDOM"
}

# vm_start [disk number...]: starts QEMU on the existing system disk with the
# given data disks (all of them by default), as if the others were unplugged.
# A disk keeps its serial, so /dev/disk/by-id/virtio-HSI-DATA-<n> names it
# whatever else is connected.
vm_start() {
  local disks=() i
  (($#)) || set -- $(seq 1 "$VM_DATA_DISKS")
  for i in "$@"; do
    # Data disks are blank: the system disk must be the one the BIOS boots
    # (bootindex), or it stops on the first data disk.
    disks+=(-drive "file=$VM_DIR/data$i.qcow2,if=none,id=data$i,format=qcow2"
            -device "virtio-blk-pci,drive=data$i,serial=HSI-DATA-$i")
  done
  [[ -w /dev/kvm ]] || fail "/dev/kvm is not usable: the VM tests need hardware virtualization"
  # VM_CPU=host passes the CPU features through, nested virtualization included.
  qemu-system-x86_64 -enable-kvm ${VM_CPU:+-cpu "$VM_CPU"} -m "$VM_MEMORY" -smp "$VM_CPUS" \
    -drive "file=$VM_DIR/system.qcow2,if=none,id=system,format=qcow2" \
    -device virtio-blk-pci,drive=system,bootindex=0 \
    -drive "file=$VM_DIR/seed.iso,if=virtio,format=raw,readonly=on" \
    "${disks[@]}" \
    -device qemu-xhci,id=xhci -monitor "unix:$VM_DIR/monitor.sock,server,nowait" \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${VM_SSH_PORT}-:22" \
    -display none -serial "file:$VM_DIR/console.log" \
    >>"$VM_DIR/qemu.log" 2>&1 &
  echo $! > "$VM_DIR/qemu.pid"
  sleep 5
  kill -0 "$(cat "$VM_DIR/qemu.pid")" 2>/dev/null || { cat "$VM_DIR/qemu.log"; fail "QEMU exited"; }
  vm_wait_ssh 600
}

# vm_monitor <command>: runs a QEMU monitor (HMP) command and prints its output.
vm_monitor() {
  python3 - "$VM_DIR/monitor.sock" "$1" <<'PY'
import socket, sys, time
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
s.settimeout(2)
def drain():
    out = b""
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk:
                break
            out += chunk
            if out.endswith(b"(qemu) "):
                break
    except socket.timeout:
        pass
    return out
drain()
s.sendall(sys.argv[2].encode() + b"\n")
time.sleep(0.5)
print(drain().decode(errors="replace"))
PY
}

# vm_usb_plug <id> <image>: plugs a raw image in as a USB drive (serial
# HSI-<id>); vm_usb_unplug <id> pulls it out.
vm_usb_plug() {
  local out
  out=$(vm_monitor "drive_add 0 if=none,id=$1,format=raw,file=$2"; vm_monitor "device_add usb-storage,bus=xhci.0,drive=$1,id=dev-$1,serial=HSI-$1,removable=on")
  grep -qiE "error|could not|failed" <<<"$out" && fail "QEMU refused the USB drive: $out"
  return 0
}
vm_usb_unplug() { vm_monitor "device_del dev-$1" >/dev/null; }

# Shuts the guest down and waits for QEMU to exit, so its disks can change.
vm_poweroff() {
  local pid deadline=$((SECONDS + 180))
  pid=$(cat "$VM_DIR/qemu.pid")
  log "Powering the VM off"
  vm_ssh 'systemctl poweroff' || true
  while kill -0 "$pid" 2>/dev/null; do
    (( SECONDS < deadline )) || { kill "$pid"; sleep 2; break; }
    sleep 2
  done
}

# A power cut: QEMU is killed, whatever the guest had not written is lost.
vm_cut() {
  local pid
  pid=$(cat "$VM_DIR/qemu.pid")
  log "Cutting the VM's power"
  kill -9 "$pid" 2>/dev/null || true
  while kill -0 "$pid" 2>/dev/null; do sleep 1; done
}

vm_reboot() {
  log "Rebooting the VM"
  vm_ssh 'systemctl reboot' || true
  sleep 10
  vm_wait_ssh 300
}

vm_stop() {
  [[ -f "$VM_DIR/qemu.pid" ]] && kill "$(cat "$VM_DIR/qemu.pid")" 2>/dev/null || true
}

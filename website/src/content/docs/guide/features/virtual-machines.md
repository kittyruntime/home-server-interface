---
title: Virtual machines
description: Run virtual machines on the server, on the local network or a private one, and use their screen in the browser.
sidebar:
  order: 3.5
  badge: Beta
---

The **VMs** app runs virtual machines on the server, for daily use: a Linux
server that hosts apps, or a desktop system kept at hand and used from the
browser. HSI drives [libvirt](https://libvirt.org/) and QEMU/KVM; each VM's
configuration stays a standard libvirt file you can change yourself. Admins
only: a VM reaches the whole server.

![The VMs app with three virtual machines](../../../../assets/vms.png)

## What it needs

- The packages `libvirt-daemon-system`, `libvirt-clients`, `qemu-system-x86`,
  `qemu-utils`, `ovmf` and `swtpm`. The installer offers them with the other
  optional packages.
- Hardware virtualization (KVM): VT-x or AMD-V turned on in the firmware. On a
  server that is itself a VM, nested virtualization.

Without them, the app says what is missing and offers nothing else.

## Create a VM

**New VM** (in the app's header) asks:

- a **name**: letters, digits, dots, dashes and underscores;
- the **ISO image** to install from: **Browse** opens the server's folders and
  shows only `.iso` files; the images found on the data volumes and in `/mnt`,
  `/srv`, `/media`, `/home` and `/var/lib/libvirt/images` are offered at once.
  Put one there with Files. System folders (`/etc`, `/root`, `/usr`...) are
  refused;
- **Recent desktop OS**: UEFI with Secure Boot and a TPM 2.0, as recent desktop
  systems require. It needs the `ovmf` package; without it, VMs start with
  BIOS and this switch says to install it. The VirtIO drivers ISO is attached as a second CD when it is
  at `/usr/share/virtio-win/virtio-win.iso`, for installers that need drivers
  to see the disk;
- the **CPUs**, the **memory** and the **disk** size. The disk takes room only
  as the VM writes: a `qcow2` file in a `vms` folder of the chosen volume, a
  sparse zvol on a ZFS volume, or, on the **system disk**, a file in
  `/var/lib/libvirt/images` (the choice on a server with no data volume);
- the **network** (below).

The review shows each step (networks, disk, definition) before anything is
made. A name already used, or a disk already there, is refused before any step
runs: an existing disk is never overwritten.

## Networks

- **Local network**: the VM gets an address from your router, like another
  device. Through the server's bridge when it has one; otherwise through
  macvtap, which needs no change to the server's network but has one limit: the
  server itself cannot reach the VM (other devices can). It does not work on
  Wi-Fi.
- **Private network (NAT)**: libvirt's `default` network. The VM reaches the
  internet through the server; devices on the local network cannot reach it.
- **Internal network between VMs**: a second network card on `hsi-internal`,
  an isolated network only VMs share (no internet, no local network), for an
  app and its database for instance. It can be added or removed later from the
  VM's menu.

### The network bridge

When no bridge holds the server's network, the app offers **Create the
bridge**: the interface becomes the port of a bridge `br0` that keeps its
address. NetworkManager must manage the interface. The connection drops for a
moment; unless you **Keep** the change in time, NetworkManager puts the previous
settings back and removes the bridge, as for an
[network change](/home-server-interface/guide/network/). VMs on the
local network use the bridge from then on.

HSI's firewall filters what reaches the server: bridged and macvtap VMs are
reached directly, and the private and internal networks use libvirt's own
rules.

## Daily use

Each VM shows its state, its CPUs and memory, its network and its addresses
(from the guest agent when it runs in the VM, else from the DHCP leases libvirt
knows). The buttons follow the state: **Start**; **Screen**, **Shut down**
(the system shuts down cleanly), **Restart** and **Force off** while it runs.
The menu edits the VM, sets **Start with the server** and the internal network.

While a VM runs, its row shows how busy its CPUs are and the memory it uses: what
its system says when it reports it (VMs created by HSI from this version on do,
once Linux or the VirtIO drivers run in them), else what the VM holds on the
server. The disk figure is the room it really takes, also when the VM is off.

**Screen** opens the VM's display in the browser, for the installation and
daily use: full screen, Ctrl+Alt+Del. The display listens on the server only
and reaches the browser through HSI, for the admin who opened it. Closing it
leaves the VM running.

HSI notifies when a VM starts, stops, or stops unexpectedly.

## Edit a VM

Click a VM's name, or **Edit** in its menu:

- **CPUs** and **memory**: on a running VM, the change waits until you shut it down
  and start it again (a restart is not enough), and the list shows **Change
  pending**;
- **disk**: larger only, at once, even while the VM runs. Then extend the partition
  inside the VM. HSI only resizes disks it created;
- **ISO in the CD drive**: change it, or take it out once the system is installed,
  as the VM starts from it first.

The review shows the commands before anything changes. A VM edited by hand keeps
the rest of its configuration.

## Change a VM by hand

Everything HSI shows is read from libvirt, so a change made with
`virsh edit <name>` shows as it is: another disk, a passed-through device, another network
card. Editing the file in `/etc/libvirt/qemu/` directly is not seen until the
VM is defined again (`virsh define`). When a VM has no VNC display, HSI says so
instead of offering **Screen**.

## Remove a VM

**Remove** (on a VM that is off) takes the VM out of libvirt with its UEFI and
TPM state. Its disk is kept unless you choose to delete it too.

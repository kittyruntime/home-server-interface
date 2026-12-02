---
title: Storage
description: Disks, RAID arrays, LVM and volumes, from free disks to a mounted, shared folder.
sidebar:
  order: 1
  badge: Beta
---

The Storage app manages the server's real disks: S.M.A.R.T. health, `mdadm` RAID,
LVM, ZFS and mounts. Its menus follow what you do, not the technology: `mdadm`,
LVM and ZFS are types, shown as a badge on each pool and volume, and their own
actions are on the page of each object.

disks -> partitions (optional) -> pools (optional) -> volumes -> filesystems -> mount points

- **Overview**: usable capacity, disk health, what is in progress, counts from
  the disks to the mounts, capacity by pool and what needs attention.
- **Disks**: every disk, drawn as the bays of a chassis and colored by what uses
  it, then partitioning and formatting of the disks nothing uses. See
  [Disks](/home-server-interface/guide/features/storage-disks/).
- **Pools**: `mdadm` arrays, LVM volume groups and ZFS pools in one list, with
  what each sits on and holds (a volume group can sit on an array). **Create a
  pool** starts with the type; **Import** gathers the pools found on the disks.
  See [LVM volumes](/home-server-interface/guide/features/storage-lvm/) and
  [ZFS](/home-server-interface/guide/features/storage-zfs/).
- **Volumes**: every volume with its type, and the ZFS dataset settings.
- **Mounts**: where each filesystem appears, and whether it comes back at boot.
  **Mount a remote share** mounts an NFS export or an SMB share of another
  machine in a folder of /mnt or /srv (admins only): read only if wanted, at
  boot or on first access (unmounted after 10 minutes unused). Its fstab line
  carries `_netdev,nofail`, so a server that is down never holds the boot; the
  SMB password is in a root-only file under /etc/hsi/cifs, never in fstab. The
  `nfs-common` or `cifs-utils` package must be installed.
- **Snapshots**, on a server with ZFS.
- **Maintenance**: what is in progress, then the scheduled SMART self-tests, RAID
  checks and ZFS scrubs. See [Maintenance](/home-server-interface/guide/features/maintenance/).

Storage opens on the Overview. A single disk can hold a volume with no pool.
Technical terms have a help icon that leads to the
[glossary](/home-server-interface/guide/features/storage-glossary/).

![Storage, with its volumes, arrays and disks](../../../../assets/storage.png)

## Encrypted volumes

A new volume can be **encrypted** (step Filesystem of the wizard): LUKS2 on its
logical volume, the filesystem inside, with a passphrase. It needs
`cryptsetup` (`sudo apt install cryptsetup-bin`).

- HSI opens it, not the boot: after each start it stays **locked**, its folder
  empty and protected, until its passphrase is typed on its page (**Unlock**).
- **Keep the key on this server** (when creating or unlocking) writes the
  passphrase to `/etc/hsi/luks-keys/`, readable by root only, and HSI unlocks
  and mounts the volume by itself as it starts. This protects disks taken out
  of the server, not a stolen server. **Forget the key** deletes that file.
- **Lock** unmounts it (refused while something uses it) and closes it.
- Removing it erases its encryption header with the rest: the data cannot be
  read again. A lost passphrase cannot be recovered either.
- An encrypted volume cannot be expanded from HSI yet.

ZFS datasets have their own encryption: see
[ZFS](/home-server-interface/guide/features/storage-zfs/#encryption).

## Quotas per account

On an ext4 or XFS volume, the volume's page has **Quotas per account**. They
are off at first; **Turn on** unmounts the volume for a moment (nothing may use
it: apps, open files, SMB clients) and mounts it again counting each account's
space (ext4 gets the quota feature and `usrquota`, XFS `uquota`). Then
**Quotas** lists the accounts with what each uses and sets the most each may
use (`setquota`); the kernel refuses a write past the limit, whether it comes
through Files, SMB or SFTP, and Files shows the account's quota under the
listing. It needs the `quota` package (`sudo apt install quota`). On ZFS, see
[ZFS](/home-server-interface/guide/features/storage-zfs/#quotas-per-account).

## Descriptions and drift

Each volume is described in `/etc/hsi/storage/`, readable without HSI: its disks by
serial number, its array, LVM, filesystem and mount. When the server no longer
matches it (a disk swapped by hand, an fstab line removed, an array stopped), the
volume's page says what differs, with **Reapply** to put the server back in line
and **Accept current state** to keep the change. See
[Storage descriptions](/home-server-interface/guide/storage-descriptions/).

## Every change is a plan

Formatting, partitions, arrays, LVM and mounts are shown as a plan before
anything runs: every command, every file change as a diff, and the disks that
will be erased with their model and serial number. See
[Plans and missing volumes](/home-server-interface/reference/storage-plans/).

## Without HSI

Arrays, volume groups and mounts are standard `mdadm`, LVM and `/etc/fstab`
configuration: see [RAID](/home-server-interface/guide/manage-without-hsi/#raid-mdadm) and
[Mounts](/home-server-interface/guide/manage-without-hsi/#mounts).

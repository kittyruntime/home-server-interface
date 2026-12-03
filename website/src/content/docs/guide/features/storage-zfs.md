---
title: ZFS
description: ZFS pools and datasets in Storage, when the server has ZFS.
sidebar:
  label: 'Storage: ZFS'
  order: 1.25
---

HSI uses ZFS when the server already has it. It never installs it: ZFS pools
appear in Pools (with the type badge `ZFS`), and Snapshots in the menu, once the
`zfs` kernel module is loaded and the `zpool` and `zfs` commands are installed.

To install ZFS, follow the [OpenZFS getting started guide](https://openzfs.github.io/openzfs-docs/Getting%20Started/index.html)
for your distribution. On Ubuntu the module comes with the kernel (`zfsutils-linux`);
on Debian and Raspberry Pi OS it is built for your kernel (`zfs-dkms`, from
`contrib`), which takes a few minutes. Reboot or load the module, then open
Storage again.

## Pools

The **Pools** section lists the pools imported on the server: their state,
capacity,
layout drawn as a tree (the pool, its [vdevs](/home-server-interface/guide/features/storage-glossary/#vdev),
their disks, with read, write and checksum errors), and the last
[scrub](/home-server-interface/guide/features/storage-glossary/#scrub) or
[resilver](/home-server-interface/guide/features/storage-glossary/#resilver).
The Disks section colors the disks of a pool with their own color.

## Create a pool

**Pools > Create a pool** builds a pool from free whole disks: its name (it is
mounted on `/srv/<name>`), its layout, its disks and its compression (lz4 by
default). The dialog says how much space the pool holds and how many failed disks
it survives: a **stripe** uses every disk with no redundancy, a **mirror** keeps a
full copy on each disk, **RAID-Z1**, **Z2** and **Z3** survive one, two or three
failed disks (3, 4 and 5 disks or more). The plan lists every disk it erases. HSI
watches the pools it creates.

A pool's page has **New dataset** (inside the pool or another dataset, with an
optional quota and its compression) and **Delete the pool**: every dataset and
file is destroyed and its disks are erased, so they show as free again. Under
**Datasets**, **Edit** changes a dataset's quota and compression and **Delete**
destroys it (delete the datasets inside it first). A pool or a dataset used by a
Place, a share or an app cannot be deleted until nothing uses it; deleting asks
you to type its name.

## Datasets are volumes

A dataset ZFS mounts on a folder of its own is a volume like any other: Places,
shares, apps and data backups use it. Its redundancy comes from its pool (a
mirror, [raidz](/home-server-interface/guide/features/storage-glossary/#raidz)1,
2 or 3, or no redundancy for disks striped together). Datasets with the mount
point `none` or `legacy`, and container datasets (`canmount=off` or `noauto`),
are listed under **Datasets** but are not volumes.

### Where the space goes

The page of a dataset volume splits what it uses into one bar: the dataset's
own data, what its snapshots still hold, its child datasets and its
reservation (`usedbydataset`, `usedbysnapshots`, `usedbychildren`,
`usedbyrefreservation`). The available space and the quota are shown beside
it. Deleted files free nothing while a snapshot still holds their blocks: that
space is counted on the snapshots. It is the total of all of them; deleting a
single snapshot may free less.

## Watched pools

HSI watches the pools it imported, and the pools you choose to watch (**Watch
this pool**). The datasets of a watched pool are guarded like any HSI volume: if
the pool is missing at boot, or a dataset is not mounted, the apps using it stop,
its shares become unavailable and writes are refused until it is back and you
resume. A pool you import or export by hand is never held unless you watch it.
A dataset is held on the second check that finds it missing, so a pool slow to
import at boot does not stop anything. The list is kept in
`/etc/hsi/zfs-pools.json`.

A watched pool that is gone (destroyed, or its disks removed for good) stays
listed under **Pools** as missing, with **Stop watching** to release its holds.
A watched pool stays listed in Pools, even when the ZFS module did not load
after a kernel update. If the units that import and mount pools at boot
(`zfs-import-cache`, `zfs-mount`) are disabled, Pools says so.

## Import a pool

**Import** lists the pools found on the disks but not imported: disks moved from
another machine, or after a reinstall. Importing changes no data. HSI imports the
pool without mounting anything, then mounts its datasets only in the data
folders (`/srv`, `/mnt`, `/media`, or `/<pool name>`), through folders owned by
root, never over or inside a folder already in use (another volume), with setuid
programs, device files and the pool's own NFS and SMB sharing turned off. Every
dataset is checked, including those mounted only by hand (`canmount=noauto`). If
one would mount elsewhere, or anything cannot be checked, the pool is exported
again and nothing is mounted: import it by hand with `zpool import -N`, change
its mount points with `zfs set mountpoint=...`, export it, then import it in HSI.
A child dataset whose parent folder belongs to a user is refused for the same
reason.

A pool last used by another system is marked as such: **Import anyway** imports
it (`zpool import -f`). Do it only when that system no longer uses the disks.

On a server with less than 2 GB of memory, the import warns that ZFS keeps a
cache in memory ([ARC](/home-server-interface/guide/features/storage-glossary/#arc))
that competes with HSI and the apps.

## Scrub, replace a disk, clear errors

A pool's page has **Scrub now** (and **Stop the scrub** while one runs): ZFS reads
every block and checks it against its checksum, repairing what the redundancy
allows. Storage > Maintenance can also schedule a **ZFS scrub** every week or
month (off by default: the zfsutils package of Debian and Ubuntu already scrubs
monthly from `/etc/cron.d/zfsutils-linux`); each pool's last result shows there.

Each disk of the layout has **Replace**: pick a free whole disk at least as large,
review the plan (the new disk is erased), and ZFS rebuilds the data onto it
(resilver) while the pool stays usable. The page follows a scrub or a resilver
every 5 seconds. Once the cause of read, write or checksum errors is fixed,
**Clear errors** resets their counts.

## Zvols

Storage > Volumes lists the pool's **zvols**: block devices at
`/dev/zvol/<pool>/<name>`, for virtual machines or iSCSI, that something else
formats. **New zvol** creates one inside a dataset, sparse (it takes only what is
written) or with its whole size reserved. **Grow** makes it larger; HSI never
shrinks one, as that would cut what lies beyond. **Delete** is refused while it
is mounted, used as swap, held by another device or open by a program (a running
virtual machine), or while it has snapshots. Deleting a pool is refused likewise
while one of its zvols is in use, and the review names the zvols that go with it.

## Snapshots

Storage > Snapshots lists the snapshots of each dataset, with when it was taken and
the space it alone holds (the data changed or deleted since).

- **Take a snapshot** freezes a dataset now (`hsi-manual-<date>`).
- **Scheduled snapshots**: a rule per dataset takes one every hour, day, week
  or month and keeps the latest N (`hsi-<period>-<date>`). The hourly
  maintenance timer runs them; only that rule's snapshots are ever deleted,
  never one taken by hand or by another tool.
- **Browse** opens a snapshot read-only. **Restore** copies a file or a folder
  back next to the original, as `name (restored <date>).ext`: nothing in place
  is overwritten. Browsing is for admins, as it shows every user's file names.
- **Roll back** returns the whole dataset to a snapshot: every change since is
  lost and newer snapshots and bookmarks are deleted (the review lists them,
  and you type the dataset's name to confirm). A newer snapshot with clones or a
  hold is refused at the review: delete or promote the clones, or release the
  hold, first.
- **Delete** removes a snapshot and frees what it alone held.

Users find the versions of their own files in the file manager (**Previous
versions**), and an SMB share on a dataset shows the HSI snapshots of that
dataset as previous versions to its clients (Samba's `vfs_shadow_copy2`, when
the module is installed). A snapshot named by another tool does not show there.

## Encryption

A new dataset can be **encrypted** (ZFS native encryption, aes-256-gcm, with a
passphrase): its files, its child datasets and its snapshots are encrypted on
the disks. Encryption is chosen at creation; an existing dataset is encrypted
by creating an encrypted one and moving the files into it.

- After each start, an encrypted dataset stays **locked** (its folders
  unmounted) until its passphrase is typed in Storage > Volumes, **Unlock**,
  which mounts it and its children.
- **Keep the key on this server** (at creation or when unlocking) writes the
  passphrase to `/etc/hsi/zfs-keys/`, readable by root only, and the dataset is
  unlocked by itself at each start. This protects disks taken out of the
  server, not a stolen server. **Forget the key** deletes that file.
- **Lock** unmounts the dataset (refused while a file there is open) and
  unloads its key: the Places, shares and apps on it see nothing until it is
  unlocked again.
- A lost passphrase cannot be recovered, and neither can the data.
- A replication sends an encrypted dataset raw: the copy stays encrypted with
  the same passphrase, and the target never needs it.

## Quotas per account

A dataset's **Quotas** (Storage > Volumes) lists the accounts with what each
uses on it, and sets the most each may use (`zfs set userquota@<user>`).
Files count for the account that owns them, whether they came through Files,
SMB or SFTP, and ZFS refuses a write past the limit. In Files, a folder on that
dataset shows the account's quota under the listing. The dataset's own quota
(for everyone together) is set in its settings.

## Replication

Storage > Snapshots has a **Replication** card: a rule copies a dataset, on a
schedule (every hour, day or week), to another dataset, either on a pool of
this server (a USB disk, a second pool) or on another ZFS server over SSH.

- Each run takes a snapshot `hsi-repl-<rule>-<date>` and sends it with
  `zfs send`: in full the first time, then only what changed since the last
  copy both sides share. The copy is received with `zfs receive -u`, never
  mounted. An encrypted dataset is sent raw and stays encrypted with its key.
- The target keeps the latest copies you choose; the source keeps only its
  latest, the base of the next run.
- A target that already exists and shares no copy with the source is refused,
  never overwritten: rename or delete it to start over. A copy that was changed
  on the target is set back to the source at the next run.
- Over SSH, the key lives on this server (its public half in the other
  server's `authorized_keys`), the server must already be in
  `/root/.ssh/known_hosts`, and its user must be able to run `zfs receive`
  (root, or a delegation with `zfs allow`). The connection is checked when you
  save the rule.
- **Run now** starts a copy at once. A failed copy, or one that has not
  succeeded for three periods, raises an alert. Removing a rule keeps the
  copies made.

## Growing a pool

A pool's page has a **Grow the pool** section:

- **Add disks** adds a group of the same layout and width as the pool's
  (a mirror of 2 takes 2 more disks, a raidz1 of 3 takes 3). A group added to a
  pool can never be removed from it: the review asks you to confirm that. A pool
  mixing layouts, or on dRAID, is grown from the command line.
- **Add a disk to mirror-N** makes one more copy of that group (more safety, no
  more space). **Add a disk to raidzN-M** widens the group (OpenZFS 2.3 or
  later): the data is spread over the new disk in the background, with its
  progress on the page, and the pool stays usable.
- **Use the full size** appears once every disk of a group was replaced by a
  bigger one: it turns `autoexpand` on and lets ZFS use the new space.

## Alerts

Monitor raises an alert when a pool is degraded (warning) or faulted or
unavailable (critical), when a disk of a pool reports read, write or checksum
errors, and when the last scrub found errors. Each alert closes once the pool is
healthy again or no longer imported.

## Coming next


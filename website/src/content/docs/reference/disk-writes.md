---
title: How HSI writes to your disks
description: Which process writes files, under which Linux account, with which owner and permissions, and what runs as root.
---

In short: **the web server never writes to your files. A separate worker does, and in
the file manager it takes your own Linux account before it touches one.** Linux then allows or
refuses, exactly as if you were working on the server yourself.

## Two processes

| Process | Runs as | Can it write to your files? |
|---|---|---|
| `hsi-server`, the web interface and API | an unprivileged user (`hsi`) | Not directly. systemd makes the disk read-only for it, except its own data, `/tmp`, its backup staging folder and the apps folder (`/opt/containers`), where it writes the Compose files. |
| `hsi-worker` | `root` | Yes, on request from `hsi-server`. |

The server reaches the worker through `/run/hsi-worker.sock`, a Unix socket that only
the `hsi` user can open. The worker does not listen on the network, and it runs only
the operations it knows.

## What happens when you save a file

Each HSI user has a Linux account of the same name. When HSI creates it, it has no home
folder and no shell; an account that already exists is used as it is. When you upload, copy, move, rename, delete, compress or extract:

1. **The server checks your rights in HSI**: Read, Write or Delete on the Place.
   Administrators skip this step.
2. **The worker checks the path.** Unless you are an administrator, it must really be
   inside the Place, once symbolic links are followed.
3. **The worker takes your identity.** The thread doing the work switches to your user,
   your group and your other groups, and is thrown away afterwards.
4. **Linux decides.** If your account cannot write in that folder, you get "Permission
   denied", even if HSI allowed it. This applies to administrators too.

So two locks have to open: the permission in HSI, and the one on the disk.

## Owner and permissions of what is written

| What | Owner | Group | Mode |
|---|---|---|---|
| New or uploaded file | you | yours, or the folder's in a shared folder | `0664` (`rw-rw-r--`) |
| New folder | you | same | `0775` (`rwxrwxr-x`) |
| Copy | you | same | those of the original, minus writing for "others" |
| File or folder extracted from an archive | you | same | files: those of the archive, minus writing for "others"; folders: those of the archive, or `0755` |
| Rename, or move on the same disk | unchanged | unchanged | unchanged |
| Move to another disk | you (it is a copy, then a deletion) | as for a copy | as for a copy |
| Item in the trash | unchanged | unchanged | unchanged, in a folder only you can open (`0700`) |

Files are readable by the server's other Linux accounts unless the folder above them
says otherwise. HSI's own permissions still apply in the web interface.

### Shared folders

When a folder is shared with people who may write, HSI gives the folder to the
`hsi-share` group with mode `2775`. The `2` makes everything created inside keep that
group, so several people can work on the same files. HSI changes the folder itself
only: the owner stays, and the files already in it are not touched.

A volume you have just created is prepared the same way, and belongs to the person
picked when it is mounted. A volume that already holds data is left as it is unless
an administrator asks for the change.

## Uploads

An upload is written to a hidden file next to its destination,
`.upload-<id>.part`, with your account. When every piece has arrived, the worker
computes the file's SHA-256 and compares it with the one from your browser:

- they match: the file takes its final name in a single step. You never see half a file;
- they differ: the partial file is deleted and the upload reports an error.

## What runs as root

Some operations cannot be done by a normal account, so the worker keeps its root
rights for them:

- disks, partitions, RAID, LVM, ZFS and mounts;
- Samba, NFS, SFTP, network and firewall configuration;
- Linux accounts and groups;
- backups and their restores, updates and virtual machines;
- changing the owner or mode of a file from the file manager, for administrators only.

Apps are a case apart: a container writes with the account set in its image or its
Compose file, whatever HSI's permissions say.

Storage changes are [shown as a plan](/home-server-interface/reference/storage-plans/)
before they run, and privileged actions are recorded in the audit log.

:::caution
The worker is root and is not confined by systemd: it has to reach every disk. An
administrator of HSI is therefore as powerful as root on the server. Give that role to
people you would give the root password to.
:::

## "Permission denied" on an existing folder

It usually means the folder belongs to another Linux account, often `root` for a disk
prepared outside HSI. See who owns it:

```bash
ls -ld /path/to/folder
```

An administrator can change the owner or the mode from the file manager, in
**Permissions**. From a shell, this gives a folder and its content to one person:

```bash
sudo chown -R <username>: /path/to/folder
```

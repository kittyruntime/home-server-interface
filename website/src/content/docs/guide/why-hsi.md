---
title: Why HSI
description: Why Home Server Interface exists, who it is for, how it compares with CasaOS, openmediavault, Unraid and TrueNAS, and why Ubuntu is recommended.
---

HSI started from a simple need: a NAS interface that someone who has never run a
server can use every day, on hardware they already own, without giving up a normal
Linux system. Nothing available brought all of that together.

## Who it is for

HSI is for people who want to store files, share them with the family, run a few
apps and know that their disks are fine, from a browser. You should not need to
know what `smb.conf` or `mdadm` is to do that.

It is probably not for you if:

- you like writing your Samba, RAID or network configuration yourself. Your tools
  already do the job, and HSI would be one more layer;
- you want a setting for every technical detail. HSI picks sensible defaults and
  shows few options on purpose.

You are not locked in either: HSI writes the standard files of standard tools, so
you can [work without it](/home-server-interface/guide/manage-without-hsi/) at any time.

## The alternatives

These are good projects, and one of them may suit you better. This is why they did
not answer this need. Facts checked in December 2026; tell us if one has changed.

| Project | What it does well | Why HSI exists anyway |
|---|---|---|
| **CasaOS** | Very easy to approach, on top of an existing Linux. | Its [last stable release](https://github.com/IceWhaleTech/CasaOS/releases) dates from December 2024. Its feature list covers apps, files and drives, not RAID, permissions per person or virtual machines. |
| **openmediavault** | Complete, light, actively maintained, with a large community. | It is an administration interface first: you configure services, and it feels dated for everyday use. Browsing files takes an [optional plugin](https://github.com/openmediavault/openmediavault/tree/master/deb/openmediavault-filebrowser). |
| **Unraid** | Mixes disks of different sizes, large app catalog and community, [file manager included](https://docs.unraid.net/unraid-os/release-notes/7.0.0/) since version 7. | It needs a [paid license](https://unraid.net/pricing) after the trial, and it is a system of its own rather than an addition to your Linux. |
| **TrueNAS** | The reference for ZFS, built for reliability. | It asks for [at least 8 GB of memory](https://www.truenas.com/docs/scale/26/gettingstarted/tnhardwareguide/) and takes over the machine. Its browser file access, [WebShare](https://www.truenas.com/docs/scale/27/gettingstarted/versionnotes/), arrived recently and has to be set up through TrueNAS Connect. |

"Dated" and "easy" are opinions, of course. Try them and judge for yourself.

### Where the others are ahead

HSI is younger. It is in beta, its community is small, and it has not had a formal
security audit. If you manage many disks for a business, or if you want years of
track record behind your storage, TrueNAS, openmediavault or Unraid are safer
choices today.

## Why Ubuntu is recommended

HSI installs on a normal Linux, so you have to pick one. Ubuntu LTS is the
recommendation because it is the easiest for a first server:

- its installer is simple, and it recognizes most hardware;
- its community is large: when something goes wrong, somebody has usually asked the
  question already;
- an LTS version gets five years of standard security updates;
- the packages HSI relies on (Docker, Samba, `mdadm`, LVM, ZFS, libvirt) are easy
  to install on it.

If you already know Debian, Debian 13 works too. See the
[requirements](/home-server-interface/guide/install/#requirements).

## Next

- [Install HSI](/home-server-interface/guide/install/)
- [How HSI writes to your disks](/home-server-interface/reference/disk-writes/), and with
  which permissions

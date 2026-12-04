# VM tests

`scripts/vm/suite.sh` installs and updates HSI on a disposable QEMU/KVM virtual
machine: the Debian 13 cloud image with an overlay system disk and four blank
data disks, reached over SSH on a forwarded port. Nothing touches the host's own
disks; the VM and its disks are deleted with `$VM_DIR`.

| Scenario | What it checks |
| --- | --- |
| `fresh` | Install of the built archive, services and health, migration ledger, data kept across a reboot, a broken update (a server that exits at once) refused and rolled back with the data intact |
| `storage` | A mirrored volume (RAID 1, LVM, filesystem, Place, SMB share) created through the API as an administrator, then checked on the host (`mdadm`, `mdadm.conf`, `lvs`, `findmnt`, `/etc/fstab`, `testparm`) before and after a reboot |
| `network` | NetworkManager takes over the VM's interface; manual addressing applied through the API and kept; then a wrong address applied without keeping it: SSH drops and NetworkManager restores the previous settings by itself |
| `recovery` | A mirror on 60% of its volume group grown into the free space (`volume.expand`), a member failed, removed and replaced by a blank disk through the API with the rebuild awaited, a reboot, the mirror's disks replaced by larger ones (4 to 8 GB) and the mirror grown to their size (`mirrorGrow`, LVM and the filesystem grown by HSI once synchronised), a reboot, then a boot without the mirror's disks (HSI up, volume held, empty mount point unwritable, file manager refused, share unavailable) and a boot with them again (hold back, Resume). Files, owners and modes are checked at each step |
| `features` | Each feature checked on the host (#38): an account created through the API (Linux account without a shell, Samba account, listed by HSI); the file manager as that account, with write access to the mirror's Place, makes, renames and deletes files that are its own on the host and is refused outside its Places; `smbclient` writes on the share with its password and a wrong one is refused; with the Place's trash on, a delete moves the file to `.hsi-trash` (still its own, hidden from the listing and the share), restore brings it back, a permanent delete skips the trash, and emptying or turning the trash off removes what is in it; IT Tools installed from the App Store (answers on its port, `docker compose ls`, valid `compose.yaml`, read back as running), moved to another port by editing its `compose.yaml`, then removed; a reboot keeps the account and its files |
| `restore` | A configuration backup of a NAS with a mirror and an account owning files on it, then a new system disk with an unrelated account already using the old uid: HSI installed again, the backup restored (no conflict), the volume reapplied; files, owners, modes, Place and share come back, and the account gets its Samba sign-in back by setting a new password (Samba passwords are not in backups); checked again after a reboot |
| `faults` | A mirror remounted read-only, then another filesystem mounted in its place: each time HSI holds it (`readonly`, `wrong`), refuses the file manager, takes the share offline and writes nothing, until it is back and resumed. Then the mirror fills up during an upload: the chunk and a new upload get 507, HSI keeps running, and the upload ends once there is room, as the account's file with no partial file left |
| `interrupted` | `/tmp` on its own `noexec` filesystem throughout. The power is cut during an update from the published release once the new version is switched in: the worker rolls it back at boot, data intact, and the update then goes through. On a new system disk, the power is cut during a configuration restore after the accounts are made and before the database swap: HSI starts again and the restore still goes through, files and owners intact |
| `update` | Install of the latest published release, data and per-account preferences (locale, sidebar order, theme, accent) added, update to the built archive, `hsi-worker update rollback` back to the published release, update again; data, preferences and ledger checked at each step (an appearance saved after the update must not disturb them on rollback) |
| `usb` | Debian's standard kernel replaces the cloud one (which has no USB drivers). A blank image hot-plugged as a USB key through the QEMU monitor is listed and announced, formatted FAT, mounted in one click on `/media/hsi/HSIUSB` for the `hsi-share` group without an fstab entry, written by a member of that group, and ejected (unmounted and powered off); with automount on it is mounted again when plugged back in, and released when pulled out without eject |
| `vms` | Also: without ovmf, UEFI is reported missing, a recent desktop OS is refused at preview and an ordinary VM runs with BIOS; without swtpm, a recent desktop OS is refused. The test VM boots with its CPU passed through, so KVM reaches it; NetworkManager, libvirt, QEMU, OVMF and swtpm are installed. Two VMs are created from a blank ISO on a data volume (one on the private network, one on the local network with a TPM and Secure Boot, both on the internal network); an ISO from a system folder and a name already used are refused. Both start; removing a running VM is refused; the screen relay brings the VNC banner and its ticket works once; autostart and the internal network are toggled; both are forced off and removed, one keeping its disk, the other deleting it. The bridge br0 is made and, not confirmed, taken back by NetworkManager after its timeout; made again and confirmed, VMs see it |
| `vms-lxc` | A privileged Debian 13 LXC container in the test VM, with /dev/kvm and /dev/net/tun passed, reached over SSH through the VM; HSI and libvirt are installed in it without ovmf and swtpm. `vm.caps` reports the container, KVM, no UEFI, no TPM and no bridge to make; a recent desktop OS is refused at preview; a VM is created with BIOS on the system disk, started, its screen relayed, and removed with its disk |

The release workflow runs every scenario on a pushed tag first and publishes
only when they all pass (a manual republish of an existing tag skips them).
The `VM tests` workflow builds a pre-release archive (`<next patch>-vmtest.<run>`)
and runs the scenarios in parallel: on demand and on pull requests that touch
the installer, the database package, the root worker or the runtime. Package
installs inside the VM retry when a Debian mirror drops a download.
Logs (install, rollback, console, `hsi-server` journal) are kept as artifacts.

Run it locally on a Linux host with KVM, QEMU and `cloud-image-utils`:

```sh
scripts/package-release.sh 1.71.1-dev   # after building like the workflow does
VM_DIR=$(mktemp -d) scripts/vm/suite.sh fresh hsi-v1.71.1-dev-linux-amd64.tar.gz 1.71.1-dev
```

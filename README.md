<h1 align="center">Home Server Interface</h1>

<p align="center">
  <strong>Your Linux home server, managed from one dashboard.</strong>
</p>

<p align="center">
  <a href="https://github.com/kittyruntime/home-server-interface/releases/latest"><img src="https://img.shields.io/github/v/release/kittyruntime/home-server-interface" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MPL--2.0-blue.svg" alt="License: MPL-2.0"></a>
  <a href="https://kittyruntime.github.io/home-server-interface/"><img src="https://img.shields.io/badge/docs-kittyruntime.github.io-2563eb?logo=readthedocs&logoColor=white" alt="Documentation"></a>
  <a href="#requirements"><img src="https://img.shields.io/badge/platform-Linux%20x86--64%20%7C%20arm64-fcc624?logo=linux&logoColor=black" alt="Platform"></a>
</p>

<p align="center">
  <a href="#quick-install">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="https://kittyruntime.github.io/home-server-interface/">Documentation</a> ·
  <a href="https://github.com/kittyruntime/home-server-interface/releases">Releases</a>
</p>

<p align="center">
  <img src="website/src/assets/dashboard.png" alt="Home Server Interface dashboard showing server health and resources" width="880">
</p>

Home Server Interface (HSI) brings file management, storage, Docker apps, virtual
machines, backups, and server monitoring into a web interface for your own
hardware. It runs on a single Linux host and works with standard tools including
Docker Compose, Samba, mdadm, LVM, ZFS, libvirt, and systemd. You keep shell
access and control of the machine.

## Why HSI

HSI exists because no NAS interface was at once simple enough for a beginner,
complete enough for every day, and installed on a normal Linux. It is made for
people who want their files, apps and backups to work without learning Samba or
`mdadm` first. If you prefer to write those configurations yourself, or want a
setting for every technical detail, it is probably not for you.

[Why HSI, and how it compares with the alternatives](https://kittyruntime.github.io/home-server-interface/guide/why-hsi/)

## Features

| Area | What you can do |
| --- | --- |
| **Files** | Browse, preview, and edit files; view photos and videos in a gallery; upload with pause/resume support; create expiring share links. |
| **Apps and containers** | Install apps from the App Store, add other catalogs, manage any container, and import Compose settings. App definitions remain accessible in `/opt/containers`. |
| **Virtual machines** | Create and edit VMs with libvirt and KVM, and use their screen in the browser. |
| **Storage** | Inspect S.M.A.R.T. health, manage partitions and mounts, and configure mdadm RAID, LVM, and ZFS. Changes are shown as a plan before they run. |
| **Monitoring** | Track CPU, memory, network, storage, and temperatures; set alert thresholds; get notified by email, push, or webhook; review the audit log. |
| **Users and sharing** | Manage users, groups, access per place, two-step verification, and network shares. |
| **Backups** | Schedule rsync copies or encrypted restic snapshots to a disk, another server, or cloud storage; export an encrypted backup of HSI's configuration. |
| **Network and access** | Set IP addresses and DNS, serve HTTPS from a local certificate authority, and give apps their own names with the built-in reverse proxy. |
| **AI assistant (optional)** | Chat with the provider of your choice, or connect an MCP client. It never gets more rights than your account. |

Use the dashboard or the desktop-style windowed interface, on a computer, tablet,
or phone, in English or French. See the
[feature documentation](https://kittyruntime.github.io/home-server-interface/guide/features/interface/)
for capabilities and configuration details.

## Quick install

### Requirements

- **Ubuntu 26.04 LTS on x86-64** is recommended, for its simple setup and large
  community; Ubuntu 24.04 LTS and Debian 13 work too. 64-bit ARM machines such as a Raspberry Pi 4 or 5 are supported with a 64-bit
  OS. Other distributions are not officially supported.
- Root access or `sudo`, and `curl`.
- Network access to download the installer, release, and dependencies.
- Port **9001** reachable from the devices that will access HSI.
- Optional: Docker for containers and the App Store, Samba for SMB sharing, libvirt
  and KVM for virtual machines. The installer offers to install what is missing.
  ZFS is used when the server already has it.

The installer checks and installs required host packages, creates the system
user, and configures the backend and the privileged worker as systemd services.

Run on the server:

```bash
curl -fsSL https://raw.githubusercontent.com/kittyruntime/home-server-interface/main/scripts/install.sh | sudo bash
```

You can [read the installer](scripts/install.sh) before running it. For installation
options and version pinning, see the [installation guide](https://kittyruntime.github.io/home-server-interface/guide/install/).

### First login

1. Open the **one-time setup link** printed by the installer.
2. Follow the [secure access guide](https://kittyruntime.github.io/home-server-interface/guide/secure-access/) to verify and trust the local certificate authority. HSI serves HTTPS on port `9001`; your browser initially shows a certificate warning.
3. Create your administrator account, then use the setup assistant to configure the server.

There is no default username or password. If you lose the setup link before
creating an administrator, generate another on the server:

```bash
sudo hsi-worker setup-token
```

## Screenshots

| Desktop mode | App Store |
| --- | --- |
| ![Desktop interface with movable windows](website/src/assets/desktop.png) | ![App Store](website/src/assets/app-store.png) |

| Storage | File manager |
| --- | --- |
| ![Storage management](website/src/assets/storage.png) | ![File manager](website/src/assets/files.png) |

| Virtual machines | Monitoring |
| --- | --- |
| ![Virtual machines](website/src/assets/vms.png) | ![Server monitoring](website/src/assets/monitoring.png) |

[Watch the animated demo](website/src/assets/demo.gif).

## Updates and maintenance

Update from the administrator dashboard, or rerun the installation command.
The installer preserves the existing database and secrets.

Release installations verify signatures and checksums, keep previous versions,
and snapshot configuration and database state before switching versions. A failed
health check triggers an automatic rollback. See the
[update and rollback guide](https://kittyruntime.github.io/home-server-interface/guide/install/#update)
for details and recovery commands.

Check the services on the host:

```bash
systemctl status hsi-server hsi-worker
```

Review [release notes](https://github.com/kittyruntime/home-server-interface/releases)
before updating, and keep backups of your configuration and data.

## Project status

HSI is published and actively developed. Features and interfaces may change
between releases. Each release is tested on Debian 13 x86-64 virtual machines
before it ships; the arm64 build is checked in CI but does not go through the full
install tests.

HSI has not undergone a formal security audit. Keep it updated and avoid exposing
it directly to the internet. Storage operations affect real disks; maintain
backups of important data.

The web backend runs as an unprivileged user. A separate Go worker handles
privileged host operations, reached through a Unix socket that only the backend's
user can open. The file manager writes under your own Linux account, not as root: see
[how HSI writes to your disks](https://kittyruntime.github.io/home-server-interface/reference/disk-writes/). Read the
[architecture documentation](https://kittyruntime.github.io/home-server-interface/development/architecture/)
for the process model and privilege boundaries.

## Documentation

The [documentation site](https://kittyruntime.github.io/home-server-interface/)
covers installation, everyday administration, and development.

| Guide | Contents |
| --- | --- |
| [Installation](https://kittyruntime.github.io/home-server-interface/guide/install/) | Requirements, setup, updates, rollback, and services |
| [Secure access](https://kittyruntime.github.io/home-server-interface/guide/secure-access/) | HTTPS and trusting your server's certificate authority |
| [Data backups](https://kittyruntime.github.io/home-server-interface/guide/data-backups/) | Backup plans, repositories, retention, and restoring files |
| [AI assistant](https://kittyruntime.github.io/home-server-interface/guide/assistant/) | Setting up the built-in assistant or connecting an MCP client |
| [Configuration](https://kittyruntime.github.io/home-server-interface/reference/configuration/) | Environment variables, host packages, ports, and logs |
| [Manage without HSI](https://kittyruntime.github.io/home-server-interface/guide/manage-without-hsi/) | Work directly with the underlying Linux tools and configuration |
| [Development](https://kittyruntime.github.io/home-server-interface/development/setup/) | Local environment, builds, checks, and releases |

## Contributing

Bug reports, documentation improvements, translations, and code contributions
are welcome. Read the [Code of Conduct](CODE_OF_CONDUCT.md) before participating.

- **Report a bug:** [open an issue](https://github.com/kittyruntime/home-server-interface/issues) with your HSI version, operating system, reproduction steps, and relevant logs. Remove credentials and private information from logs.
- **Suggest a feature:** describe the problem you want to solve and how it fits your server workflow.
- **Submit a change:** follow the [development setup](https://kittyruntime.github.io/home-server-interface/development/setup/), keep the pull request focused, and explain how you verified it. Discuss substantial changes in an issue first.

### Work on the source

```bash
git clone https://github.com/kittyruntime/home-server-interface.git
cd home-server-interface
pnpm install
```

Development requires Node.js `>=24` (releases run on 26), pnpm `>=10.18.0` and Go
`>=1.26.12`. Follow the development guide for the database, environment, and three
application processes. Use a disposable VM: the privileged
worker performs real operations on its host.

Run the repository checks after setting up the development environment:

```bash
pnpm verify
```

To install from a source checkout instead of a published release:

```bash
sudo bash scripts/install.sh --from-source
```

Source installations use a different layout and do not include the signed-release
update and health-gated rollback workflow. See the installation guide before
choosing this route.

## License

Home Server Interface is released under the [Mozilla Public License 2.0](LICENSE).

© 2025–2026 kittyruntime

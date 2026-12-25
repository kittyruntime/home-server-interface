---
title: Network settings
description: How HSI shows the network interfaces, changes an IPv4 address and DNS through NetworkManager, keeps or undoes a change, and how to recover from the console.
---

Settings > **Network** (administrators only) lists the server's interfaces and lets you
switch a wired or wireless interface between DHCP and a fixed address, and set its DNS
servers. HSI handles IPv4 only.

![Settings > Network, with two managed interfaces and the Docker bridge](../../../assets/network.png)

## Reading the page

Each interface is one line: its **name** (`enp3s0`, `wlan0`...), its current
**address** with its prefix, and how it gets it, **DHCP** (from the router) or
**Manual** (fixed). The one the server reaches the internet through comes first, and
**You are here** marks the one this page was opened at. Click a line to see its
**gateway**, its **DNS** servers and the NetworkManager connection behind it.

Interfaces without a network (a port with no cable, a spare card) are gathered under
the list. With more than six interfaces, a search finds one by name or address.

Only interfaces that NetworkManager manages through a connection have a **Change...**
button. The others, such as the bridges Docker creates for its containers, are shown for
reference with a note saying HSI cannot change them.

HSI changes the network through **NetworkManager**. When NetworkManager is not running,
or does not list any interface, the page shows what it can read and says why it cannot
change anything. Inside a container (LXC, for example) the network belongs to the
container host: set it there.

## Changing an interface

![Giving enp3s0 a fixed address](../../../assets/network-edit.png)

Click **Change...** on the interface, then choose:

- **DHCP**: the router gives the address, the gateway and, unless you set them here, the
  DNS servers. Leave **DNS servers** empty to keep the router's.
- **Manual**: enter the **address with its prefix** (`192.168.1.50/24`), the **gateway**
  (usually your router, `192.168.1.1`; optional for a link without internet access, such
  as a direct cable to another machine) and the **DNS servers**.

DNS servers are separated by commas or spaces (`1.1.1.1, 9.9.9.9`). Pick a fixed address
outside the range your router hands out by DHCP, so no other device receives it.

When the interface you change is the one the dashboard is open on, and its address
changes, the form says where the dashboard moves to before you go further.

## Reviewing and applying

**Review...** shows exactly what HSI will run on the server, like every other operation
that changes the system. Open **Command** under a step to see the command itself.

![The review of a network change](../../../assets/network-review.png)

The change is applied under a NetworkManager *checkpoint*:

1. NetworkManager saves the current settings.
2. HSI applies the new ones; the connection drops for a moment.
3. The change has to be **kept within two minutes**. If nobody keeps it, NetworkManager
   puts the previous settings back by itself. This does not depend on HSI: it works even
   if the new settings cut the dashboard off, or if HSI's server stopped.

## Keeping the change

Once applied, the page asks whether to keep the new settings, with the time left:

![Keeping the new network settings](../../../assets/network-keep.png)

- **Keep** makes the change permanent.
- **Undo now** puts the previous settings back at once, without waiting.

If you can read the question, the dashboard still answers on the new settings: keep them.
When the change moved the dashboard to another address, the review says which one. Open
it (`https://<new address>:9001`) and go to Settings > Network: the change still waiting
is listed there with **Keep** and **Undo now**. If the new address does not answer, wait
two minutes: the previous address comes back by itself.

Every change, kept or undone, is recorded in Monitor > Audit log.

## Recovering from the console

On the server itself (keyboard and screen, or a serial console):

```sh
# The interfaces and what NetworkManager does with them
nmcli device status
nmcli connection show

# A change still waiting: undo it now (or wait two minutes)
busctl get-property org.freedesktop.NetworkManager /org/freedesktop/NetworkManager \
  org.freedesktop.NetworkManager Checkpoints
busctl call org.freedesktop.NetworkManager /org/freedesktop/NetworkManager \
  org.freedesktop.NetworkManager CheckpointRollback o /org/freedesktop/NetworkManager/Checkpoint/<n>

# Back to DHCP on a connection
nmcli connection modify "<connection>" ipv4.method auto ipv4.addresses "" ipv4.gateway "" ipv4.dns ""
nmcli connection up "<connection>"
```

Changes made with `nmcli` are seen by HSI as they are: Settings > Network always reads
the server's current state.

## Firewall

Settings > Firewall turns on HSI's firewall: incoming connections are refused
unless a rule lets them in. It is HSI's own nftables table (`inet hsi`), so it
needs `nft` (`sudo apt install nftables`) and works the same on any
distribution. If ufw or firewalld already manage the firewall, HSI says so and
leaves them alone.

- **Always reachable**: HSI's port (and 80/443 when it uses them) and SSH, from
  anywhere or from the private networks only (10/8, 172.16/12, 192.168/16,
  169.254/16, 100.64/10, fc00::/7, fe80::/10: the local network and VPNs such as
  Tailscale). Apps' published ports, which go through Docker's forwarding, are
  reachable from anywhere or from the private networks.
- **Apps of this server** reach its ports, whatever Docker network they are on: an
  app can use another one by the server's address, such as a DNS server. HSI
  follows Docker's networks as they come and go. Networks marked internal are
  left out, and so is one whose bridge holds anything but containers (a network
  card, a VM), since the local network may come through it. Turn this off to hold apps to the rules like any other computer.
- **Rules** let more in: a name, TCP, UDP or both, ports (`445`, `137-139`),
  and from where (anywhere, the private networks, or addresses and networks).
  HSI offers rules for the services installed here (SMB, NetBIOS, NFS, mDNS).
- New rules apply at once, but are kept only once you confirm them on the page:
  otherwise the previous ones come back by themselves after the delay (two
  minutes), even if HSI stopped. A mistake cannot lock you out.
- Kept rules are in `/etc/hsi/firewall.nft` and load at boot, before the
  network, from `hsi-firewall.service`. Turning the firewall off removes them.
- Without HSI: `sudo nft delete table inet hsi` opens everything again, and
  `sudo systemctl disable hsi-firewall.service` keeps it so after a reboot.

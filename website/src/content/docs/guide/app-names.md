---
title: App names and local DNS
description: Give each app its own HTTPS name at home, with Pi-hole or your router answering the names, and let apps such as Nextcloud and an office server reach each other.
---

This guide gives each app a name such as `https://nc.home.arpa` that works on every
device at home. Two parts work together:

- a **DNS server** on your network answers the names with the address of the server:
  your router if it can, or Pi-hole, as below;
- HSI's [built-in reverse proxy](/home-server-interface/guide/secure-access/#built-in-reverse-proxy)
  receives the connections, provides HTTPS and passes them to the right app.

The examples use `192.168.1.10` for the server: replace it with yours, and make it a
[fixed address](/home-server-interface/guide/network/).

## Choose the names

Prefer names ending in `.home.arpa`, which is reserved for home networks. Names ending
in `.local` belong to mDNS, and some devices never ask your DNS server for them.

## Run Pi-hole as an app

In **Apps**, choose **Add an app**, then **Several services**, name it `pihole` and
paste:

```yaml
services:
  pihole:
    image: pihole/pihole:latest
    restart: unless-stopped
    ports:
      - "192.168.1.10:53:53/tcp"
      - "192.168.1.10:53:53/udp"
      - "8053:80/tcp"
    environment:
      TZ: Europe/Berlin
      FTLCONF_webserver_api_password: "change-me"
      FTLCONF_dns_listeningMode: "ALL"
    volumes:
      - pihole-data:/etc/pihole

volumes:
  pihole-data:
```

- **The address before port 53** is needed. Without it Docker asks for port 53 on every
  address, and fails with `address already in use` when a service of the system, such as
  `systemd-resolved` or the network of virtual machines, already uses it on one of them.
- **`FTLCONF_dns_listeningMode: "ALL"`** lets Pi-hole answer your devices. In a container
  they are on another network than its own, and by default it ignores them. Never forward
  port 53 from your router to the server.
- **Ports 80 and 443** stay free for HSI's proxy: Pi-hole's own pages are at
  `http://192.168.1.10:8053/admin`.

## Add the names

In Pi-hole's settings, under the local DNS records, add one record per app, all with the
address of the server:

| Domain | IP |
|---|---|
| `nc.home.arpa` | `192.168.1.10` |
| `office.home.arpa` | `192.168.1.10` |

Check one from a computer:

```bash
nslookup nc.home.arpa 192.168.1.10
```

## Point your devices to Pi-hole

In your router's DHCP settings, set `192.168.1.10` as the DNS server it gives to devices.
On a FritzBox, this is the local DNS server in the IPv4 settings of the home network.

- Devices take the new setting when they reconnect.
- With IPv6, the router may also announce itself as a DNS server, and devices then
  bypass Pi-hole. Turn that announcement off if names work only some of the time.
- When the server is off, these devices have no DNS. To get back online, set the
  router's own address as the DNS server again.

## Turn on HTTPS

1. In Settings > Secure access, turn on **Built-in reverse proxy**. HTTPS for the
   dashboard alone does not serve app names.
2. In each app's **Ports**, give the web port its domain, for example `nc.home.arpa`,
   and tick HTTPS.
3. [Trust HSI's authority](/home-server-interface/guide/secure-access/#check-the-fingerprint-then-trust-the-authority)
   on each device.

Open the app at `https://nc.home.arpa`, without a port. The app's own port
(`http://192.168.1.10:8080`, for example) still speaks plain HTTP: `https://` on it fails
with `wrong version number`.

In a Compose file with several services, only the service named like the app can have a
name. Add the others as separate apps when they need one.

## Apps that talk to each other

An app that opens another one from the server, such as Nextcloud and its office server,
should not use the HTTPS name: containers may not resolve it, and they do not trust
HSI's authority. Use Docker's network instead, where each container answers to its
service name, on its own port.

1. Create a network on the server, once:

   ```bash
   docker network create apps-shared
   ```

2. Add it to both Compose files. Keep `default`, so that an app still reaches its own
   database:

   ```yaml
   services:
     nextcloud:
       # the rest of the service stays the same
       networks: [default, apps-shared]

   networks:
     apps-shared:
       external: true
   ```

3. Apply both apps. `http://nextcloud/` now works from the other one.

Many apps then ask for two addresses: the **public** one, opened by your browser
(`https://office.home.arpa/`), and the **internal** one, opened by the other app
(`http://office/`). The app may also have to accept its internal name: Nextcloud lists
the names it answers to in `trusted_domains`, and needs `OVERWRITEPROTOCOL: https` behind
a proxy that provides HTTPS.

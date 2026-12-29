---
title: App names and local DNS
description: Open each app at its own HTTPS name at home, with your router or a DNS server answering the names, and let apps reach each other.
---

Without names, each app opens at the server's address and a port to remember
(`http://192.168.1.10:8080`). With them, it opens at `https://photos.home.arpa` from
every device at home. Two parts work together:

- a **DNS server** on your network answers each name with the address of the server;
- HSI's [built-in reverse proxy](/home-server-interface/guide/secure-access/#built-in-reverse-proxy)
  receives the connection, provides HTTPS and passes it to the right app.

The examples use `192.168.1.10` for the server and `photos` for an app: replace them
with yours. Give the server a [fixed address](/home-server-interface/guide/network/) first.

## 1. Choose the names

Prefer names ending in `.home.arpa`, which is reserved for home networks. Names ending
in `.local` belong to mDNS, and some devices never ask your DNS server for them.

With a domain of your own, you can use its names (`photos.example.com`) instead.

## 2. Make the names resolve

Every name points to the **server's** address, whatever the app or its port:

| Name | Address |
|---|---|
| `photos.home.arpa` | `192.168.1.10` |
| `notes.home.arpa` | `192.168.1.10` |

Add these records in one of these places:

- **Your router**, when it lets you add local DNS records or host names. This is the
  simplest: devices already use it.
- **A DNS server on your network**, which can run as an app on this server: see
  [below](#run-a-dns-server-as-an-app).
- **Your domain's DNS**, for names of a domain you own. Some routers drop public names that
  point to a private address (DNS rebinding protection): allow your domain there.

Then check a name from a computer:

```bash
nslookup photos.home.arpa
```

## 3. Turn on HTTPS

1. In Settings > Secure access, turn on **Built-in reverse proxy**. HTTPS for the
   dashboard alone does not serve app names.
2. In the app's **Ports**, give its web port the domain `photos.home.arpa` and tick
   HTTPS.
3. [Trust HSI's authority](/home-server-interface/guide/secure-access/#check-the-fingerprint-then-trust-the-authority)
   on each device.

Open `https://photos.home.arpa`, without a port. The app's own port still speaks plain
HTTP: `https://192.168.1.10:8080` fails, often with `wrong version number`.

In a Compose file with several services, only the service named like the app can have a
name. Add the others as separate apps when they need one.

## Run a DNS server as an app

Any DNS server with a Docker image works, such as Pi-hole or AdGuard Home. Three settings
matter, whichever you pick:

```yaml
    ports:
      - "192.168.1.10:53:53/tcp"
      - "192.168.1.10:53:53/udp"
      - "8053:80/tcp"
```

- **Publish port 53 on the server's address**, in TCP and UDP. Without the address, Docker
  asks for port 53 everywhere and fails with `address already in use` when the system
  already uses it on one address, as `systemd-resolved` and the network of virtual machines
  do.
- **Leave ports 80 and 443** to HSI's proxy: publish the DNS server's own pages on another
  port, 8053 here.
- **Let it answer your whole network.** In a container, your devices are on another network
  than its own, and some DNS servers ignore those by default. In Pi-hole, set
  `FTLCONF_dns_listeningMode: "ALL"`.

Never forward port 53 from your router to the server: a DNS server open to the internet is
abused quickly.

Then, in your router's DHCP settings, give the server's address as the DNS server of your
devices. They take it when they reconnect.

- With IPv6, the router may also announce itself as a DNS server, and devices then skip
  yours. Turn that off if names work only some of the time.
- When the server is off, your devices have no DNS. To get back online, set the router as
  the DNS server again.

## Apps that talk to each other

Some apps open another one from the server: an app and its document editor, a media
manager and its download client. The HTTPS name often fails there, because a container may
not resolve it and does not trust HSI's authority. Use Docker's network instead, where each
container answers to its service name, on its own port.

1. Create a network on the server, once:

   ```bash
   docker network create apps-shared
   ```

2. Add it to the Compose file of both apps. Keep `default`, so that an app still reaches
   its own database:

   ```yaml
   services:
     photos:
       # the rest of the service stays the same
       networks: [default, apps-shared]

   networks:
     apps-shared:
       external: true
   ```

3. Apply both apps. The other one now reaches this one at `http://photos/`, or
   `http://photos:3000/` when it listens on port 3000 inside its container.

When an app asks for two addresses, the **public** one is opened by your browser
(`https://photos.home.arpa`) and the **internal** one by the other app (`http://photos/`).
An app that checks the names it is opened with may need the internal one in its list of
allowed hosts.

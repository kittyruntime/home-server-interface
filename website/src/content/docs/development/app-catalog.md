---
title: Add an app to the App Store
description: The rules of the catalog, the manifest format, and the checks an app must pass.
---

The App Store is a free, curated catalog of open-source self-hosted apps.
Installing an app writes a `compose.yaml` in `/opt/containers/<name>/` that
works without HSI.

## Where the catalog lives

Apps are added and updated in the public repository
[kittyruntime/home-server-interface-apps](https://github.com/kittyruntime/home-server-interface-apps):
every change there publishes a signed `catalog.json`, which every HSI fetches
within 12 hours (or at once with **Check for new apps** in the App Store). Its
[CONTRIBUTING.md](https://github.com/kittyruntime/home-server-interface-apps/blob/main/CONTRIBUTING.md)
is the guide for adding an app.

HSI ships no apps and keeps none on disk: the published catalog is the only
authority. It is applied only when its signature checks against the key HSI ships,
and an older version never replaces a newer one. Until HSI has fetched it, the store
is empty; installing an app needs the network for its image anyway. An app that
needs a newer HSI (`minHsiVersion`) or that this HSI cannot read is left out on its
own.

## A catalog of your own

An administrator can add other catalogs in the App Store. A catalog is one file,
`catalog.json`, in the format of the public one:

```json
{
  "schema": 1,
  "version": 202612231200,
  "generatedAt": "2026-12-23T12:00:00Z",
  "apps": [{ "id": "wiki", "name": "Wiki", "icon": "<svg ...>", "...": "the manifest below" }],
  "widgets": {}
}
```

- `version` is a number that grows with each publication: HSI remembers the newest it
  read, and refuses an older index even after a restart.
- Each app is its manifest with its logo in `icon`, an SVG of 64 KB at most.
- To sign it, publish `catalog.json.sig` beside it: the raw ed25519 signature of the
  file, in base64. Give the public key (PEM, or its base64 alone) when adding the
  catalog. Without a signature, the catalog must be served over HTTPS.

```sh
openssl genpkey -algorithm ed25519 -out catalog.key
openssl pkey -in catalog.key -pubout                      # the key to give to HSI
openssl pkeyutl -sign -rawin -inkey catalog.key -in catalog.json | base64 -w0 > catalog.json.sig
```

The address can be the file, the folder that holds it, or a GitHub repository, whose
latest release must carry `catalog.json` (and `catalog.json.sig`). The simplest way
to start is a fork of the public repository, whose workflow builds and signs both.
An app keeps the catalog's name in its id (`hsi.catalog.id: my-team/wiki` in its
compose file), so it never passes for an app of the public catalog.

The manifest format belongs to HSI (`packages/app-catalog/src/manifest.ts`),
with the index parser and the signing key; that package holds no app. After
changing the format, export it again with `pnpm --filter @app/app-catalog schema`
and copy `schema/` to the catalog repository; `pnpm test` fails until the export
is up to date. The rest of this page describes the format.

## Rules

These are permanent; a pull request that breaks one is not merged.

- The app is open source and self-hosted, and its image is published by its
  own project (or a well-known packager such as linuxserver.io).
- Nothing is sold: no paid apps, tiers, subscriptions, sponsored placement or
  affiliate links, and no account needed to browse or install.
- HSI never tracks what is browsed or installed, and never hosts or
  redistributes images: a manifest points to the upstream image.

## Files

In the catalog repository, an app is two files named after its `id`: its
manifest in `apps/` and its logo in `icons/` (square, with a `viewBox` and no
script). Its CONTRIBUTING.md has the details.

## Manifest

```json
{
  "id": "it-tools",
  "name": "IT Tools",
  "category": "Developer",
  "tagline": "Collection of handy online tools for developers.",
  "description": "What it does, in two or three sentences.",
  "website": "https://it-tools.tech",
  "changelog": "https://github.com/CorentinTh/it-tools/releases",
  "image": "corentinth/it-tools:2024.10.22-7ca5933",
  "webUiPort": 80,
  "ports": [{ "container": 80, "protocol": "tcp", "label": "Web UI", "hostDefault": 8085 }],
  "env": [{ "key": "ADMIN_TOKEN", "prompt": "Admin token", "secret": true, "required": true }],
  "volumes": [{ "target": "/data", "label": "Data", "suggest": "place" }]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and `-`; the file names use it |
| `category` | `Media`, `Productivity`, `Network`, `Downloads`, `Developer` or `Utilities` |
| `tagline` | One line, 120 characters at most |
| `image` | Pinned to a version tag or a `@sha256:` digest, never `latest` |
| `changelog` | HTTPS link to the release notes, shown when an update is offered |
| `webUiPort` | The container port of the web interface, for the Open button |
| `ports[].hostDefault` | The host port suggested at install; HSI offers a free one if it is taken |
| `env[].secret` | Masked everywhere; HSI offers to generate a value |
| `env[].required` | The install asks for it |
| `volumes[].suggest` | `place` (a folder of a Place, the default), `named` (a Docker volume) or `bind` |
| `volumes[].readOnlyDefault` | Mounted read-only unless changed |
| `restartPolicy` | `unless-stopped` by default |

### Services beside the app

An app that needs a database or a cache lists it in `services`. A service is
reached by its name on the app's network, never publishes a port, and keeps
its data in a named volume. An env value can quote one of the app's settings
as `{{KEY}}`, so both sides share a generated password:

```json
"services": [{
  "name": "db",
  "label": "MariaDB (database)",
  "image": "mariadb:11.4",
  "env": { "MARIADB_PASSWORD": "{{MYSQL_PASSWORD}}" },
  "volumes": [{ "name": "db", "target": "/var/lib/mysql" }]
}]
```

## Dashboard widgets

An app may come with ready-made dashboard widgets for its own API, in
`apps/<id>/widgets.json` of the catalog repository (format:
`schema/app-widgets.schema.json`, exported from
`packages/app-catalog/src/widgets.ts`). They are published beside the apps, at
the top of `catalog.json`, so an HSI release that does not know them still
reads every app. HSI lists them in a dashboard source's templates, with the
port the installed app publishes; the server's own commands (space per file
system, failed services...) stay templates of HSI.

## Checks

The catalog repository checks every manifest against the schema and every
pinned image (apps and services) against its registry on each pull request,
then signs and publishes `catalog.json`. Before proposing an app, install it
from the store on a test server, open it, then remove it.

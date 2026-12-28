<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- Copyright (C) 2026 OpenMasjid-Solutions -->

# Signal Gateway for OpenMasjidOS

Gives a masjid a Signal number of its own, so OpenMasjidOS can send alerts and answer commands
on Signal.

```
OpenMasjidOS ──key──▶ gateway (proxy/, port 8093) ──▶ signal-cli (no published port)
```

| | |
|---|---|
| Catalog app id | `signal-gateway` |
| Upstream | [`bbernhard/signal-cli-rest-api`](https://github.com/bbernhard/signal-cli-rest-api), unmodified, pinned by digest |
| Our image | `ghcr.io/openmasjid-solutions/signal-gateway`, built from `proxy/`, tagged with the version in `manifest.yaml` |
| Key | `OPENMASJID_APP_SECRET`, made by OpenMasjidOS at install |
| Data | the `signal-data` volume |

## It is the primary account: use a dedicated number

The number is **registered** here, as a new phone would be. It is not added to an existing
account. **Registering takes the number off any phone or Signal app using it**, so it must be
one kept only for this. Setup is in OpenMasjidOS → Settings → Messaging → Signal.

## The proxy

signal-cli-rest-api has no sign-in: whoever can reach it can read every message and send as the
masjid. So it publishes no port, and `proxy/server.mjs` (Node, no dependencies) stands in front:

- Every request, and the opening request of the WebSocket, needs `Authorization: Bearer <key>`.
  Without it the answer is an empty `401`, whatever the address. With no key set it will not start.
- Only these are passed on. Everything else is `404`, and so is any of them with a query added.

  | Request | Used for |
  |---|---|
  | `GET /v1/about` | Is it ready, and is the key right |
  | `GET /v1/accounts` | Which accounts it holds |
  | `POST /v1/register/{number}` | Start registering |
  | `POST /v1/register/{number}/verify/{token}` | Enter the code Signal sent |
  | `POST`, `DELETE /v1/accounts/{number}/pin` | Set or remove the registration PIN |
  | `PUT /v1/profiles/{number}` | Set the display name |
  | `POST /v1/unregister/{number}` | Unregister from Signal |
  | `DELETE /v1/devices/{number}/local-data` | Delete the account's data here |
  | `GET /v1/identities/{number}` | The keys and safety numbers of people it knows |
  | `PUT /v1/identities/{number}/trust/{recipient}` | Trust somebody again after they move to a new phone |
  | `POST /v2/send` | Send a message |
  | `GET /v1/receive/{number}` | WebSocket: messages arriving |
  | `GET`, `DELETE /v1/attachments/{id}` | Fetch or delete a file somebody sent |

  `{number}` is `+` or `%2B` and the digits. Except when registering, it may also be the account
  id, which is how `/v1/accounts` lists an account that has no number. `{recipient}` takes
  either form too. Bodies stop at 1 MB.
- WebSocket bytes are passed on untouched, pings included. When one side closes, so does the other.
- Every hour it deletes the files that were already there an hour before. signal-cli would
  otherwise keep everything anybody ever sent.
- It logs no key, number, address or message. **signal-cli-rest-api does log the address of each
  request**, which includes the phone number, the one-time verification code and the account id
  of anybody trusted again. That log stays on the server, and upstream has no setting to turn it off.

## Backups

`signal-data` holds the account's own keys. OpenMasjidOS backs it up as
`omos-signal-gateway_signal-data`, because the compose file gives it no fixed name. Restoring it
brings the number back without registering again. Never run one account on two servers at once,
and treat a backup as you would the phone itself.

## Trying it on your own machine

```bash
npm ci --ignore-scripts && npm run check && npm test   # from the repository root

docker build -t ghcr.io/openmasjid-solutions/signal-gateway:<version in manifest.yaml> signal/proxy
OPENMASJID_APP_SECRET=choose-a-key docker compose -f signal/docker-compose.yml up -d
curl -i http://localhost:8093/v1/about                                        # 401
curl -i -H 'Authorization: Bearer choose-a-key' http://localhost:8093/v1/about # 200, once started
```

Do not register a number you use.

## Versions and releases

- The daily `track-upstream.yml` moves `dev` to each new signal-cli-rest-api release, raises the
  version here and builds the matching image. It never touches `main`.
- A change to `proxy/` needs a new version in **both** `manifest.yaml` and the gateway's tag in
  `docker-compose.yml`. A published version is never replaced.
- To release: put the plain version (no `-dev`) on `main`, run **Build Signal proxy** there, pin
  the digest it prints in `docker-compose.yml`, and tag that commit `signal-vX.Y.Z`.

## Licence

This package and the proxy are **AGPL-3.0-only**. signal-cli-rest-api is MIT and signal-cli is
GPL-3.0; neither is changed here. Not affiliated with Signal.

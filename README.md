# Screenshare

Share your screen with a link. No extensions, no sign-up. Live at **https://thescreenshare.com** (screen.vujson.com redirects there).

The host clicks **Start sharing**, picks a screen, window or tab, and sends the link (or QR code). Viewers open it on any device, phones included. Video goes peer-to-peer over WebRTC; the server only relays signalling messages and never sees the stream.

## Features

- Share link `/?id=<shareId>` with copy button and QR code
- Optional audio (tab / system sound where the browser supports it)
- Live viewer count, Stop sharing (also reacts to the browser's own "Stop sharing" bar)
- Viewers: full-window player, fullscreen, unmute; "Waiting for the host…" before the share starts and "ended" afterwards
- Host reconnects keep the same link
- Optional Cloudflare TURN relay with a monthly usage guard (see below)
- Viewer **Report** button + operator takedown API (see Moderation)
- Light and dark theme

Sharing needs a desktop browser with `getDisplayMedia` (Chrome, Edge, Firefox, Safari). Watching works everywhere.

## Layout

| Path | What |
|---|---|
| `screen.js` | HTTP + socket.io signalling server, serves an allowlist of static files, `/ice`, `/turn-status` |
| `turn.js` | Cloudflare TURN credentials + monthly usage guard |
| `static/app.js`, `static/root.html` | client (Ractive 1.4, simple-peer, qrcode) |
| `static/index.html` | page + styles |
| `static/js/bundle.js` | built client (committed, served as is) |

## Develop

```sh
npm install                      # server deps (socket.io)
cd static && npm install && npx webpack --mode production && cd ..
PORT=3300 node screen.js         # http://127.0.0.1:3300
```

`getDisplayMedia` needs a secure context: use `localhost` or HTTPS.

## Deploy (current server)

- Code in `/opt/screenshare` (root-owned): `screen.js`, `turn.js`, `node_modules`, `static/{index.html,js/bundle.js,favicons}`
- systemd unit `screenshare.service`, user `screenshare`, listens on `127.0.0.1:3300`
- Caddy terminates TLS for `thescreenshare.com` and proxies to it (websockets included); `www.thescreenshare.com` and `screen.vujson.com` redirect (308) to it
- Settings in `/etc/screenshare/env`

```sh
cd static && npx webpack --mode production && cd ..
sudo cp screen.js turn.js /opt/screenshare/ && sudo cp static/index.html /opt/screenshare/static/ && sudo cp static/js/bundle.js /opt/screenshare/static/js/
sudo systemctl restart screenshare
```

## Session logs

`journalctl -u screenshare` gets one line per share and per viewer (no IP addresses):

```
share-end <id> dur=1234s reason=stopped|host-gone|server-stop viewers=3 peak=2 reconnects=0 site=example.com
viewer-left <id> stayed=600s live-at-join=yes live-now=yes site=example.com
conntype <id> path=direct|relay role=host|viewer pair=srflx/srflx
stats active-shares=2 active-viewers=3 total-shares=120 total-viewers=310 share-min=900 view-min=1800
```

`reason=host-gone` means the host's connection dropped and didn't come back within 2 minutes (the grace period isn't counted in `dur`). `server-stop` is logged for shares still running when the service stops. `site` is the host of the page's `Origin`/`Referer` header (no IP, no path, `-` when the browser sent neither). A `stats` summary (active sessions plus totals since the process started) is logged hourly and at shutdown.

`conntype` is logged once per peer when it connects: whether the media went **direct** or through the **TURN relay**, which side reported it, and the ICE candidate types (`host`/`srflx`/`relay`, no addresses). Both ends report, so count `role=viewer` for a per-viewer direct-vs-relay ratio, e.g.:

```sh
journalctl -u screenshare | grep '^conntype' | grep 'role=viewer' | grep -o 'path=[a-z]*' | sort | uniq -c
```

## Moderation

Video is peer-to-peer and the server never sees it, so moderation works from reports and metadata, not recordings.

- **Report** — viewers get a Report button. It sends the share id and an optional note (no video, nothing about the stream) to the server, which logs `REPORT <id> live=.. site=.. reason=..` and keeps the most recent reports in memory. One report per viewer per 30 s.
- **Admin panel** — an unlinked, `noindex` page at `/admin`. Set `SCREENSHARE_ADMIN_PASSWORD` in `/etc/screenshare/env` to enable it; log in with that password (a session cookie lasts 8 h) to see live shares, blocked ids and recent reports, and to stop/block a share from the browser — no SSH needed.
- **Takedown API** — the same actions over HTTP, enabled when `SCREENSHARE_ADMIN_TOKEN` is set. Calls need `Authorization: Bearer <token>`; served on `127.0.0.1:3300`, so reach it over an SSH tunnel.

```sh
TOKEN=...   # the value of SCREENSHARE_ADMIN_TOKEN

# what's live right now (id, source site, viewers, how long)
curl -H "Authorization: Bearer $TOKEN" localhost:3300/admin/shares
# recent reports
curl -H "Authorization: Bearer $TOKEN" localhost:3300/admin/reports
# end a share and block its id from being hosted again (block defaults to true)
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"id":"<shareId>","block":true}' localhost:3300/admin/kill
# lift a block
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"id":"<shareId>"}' localhost:3300/admin/unblock
```

Killing a share tells its viewers it ended, disconnects the host, and (with `block`) refuses the id if the host tries to resume. The blocklist is in memory and clears on restart.

## TURN and the usage guard

Without TURN, viewers behind strict NATs or firewalls (some mobile networks, offices) can't connect. The server can hand out [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/) credentials via `/ice`.

Cloudflare includes 1,000 GB of egress per month for free (shared by all TURN keys and the SFU on the account), then bills per GB. `turn.js` keeps usage under that:

- every 10 minutes it reads this month's TURN egress for the whole account from the GraphQL analytics API
- at `TURN_MONTHLY_LIMIT_GB` (default 900) browsers get STUN only, and every credential issued in the last 6 hours is revoked so running sessions stop relaying too
- if usage can't be verified for an hour (bad token, API down) TURN is switched off as well
- the counter resets with the calendar month (UTC)

`/etc/screenshare/env`:

```sh
CF_TURN_KEY_ID=          # dashboard: Realtime -> TURN Server -> create key
CF_TURN_API_TOKEN=       # shown when the key is created
CF_ACCOUNT_ID=           # 32-character account id
CF_ANALYTICS_TOKEN=      # API token, permission Account > Account Analytics > Read
TURN_MONTHLY_LIMIT_GB=900
```

TURN only switches on when all four values are set. Check it at `/turn-status` or with `journalctl -u screenshare`.

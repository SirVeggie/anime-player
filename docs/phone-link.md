# Phone link, version 1

How a phone or tablet reaches the desktop app, on the same network or through a
relay. The desktop app, the Android app and the server all follow this contract.

```text
phone ── TLS, pinned ─────────────── desktop app      same network
phone ── TLS, pinned ── [ relay ] ── desktop app      anywhere
```

The TLS session is always between the phone and the desktop app. The relay copies
bytes and can't read them. The desktop service runs inside the desktop app process,
so there is nothing else to install.

`SITE` is the public HTTPS origin of the server, one constant in each app.
Hex values are lowercase. Secrets come from the system's secure random source,
are compared in constant time, never appear in logs or URLs sent to a server, and
are stored as SHA-256 digests by the side that only has to check them.

## Relay

Plain HTTP/1.1 behind the server's TLS. `Upgrade` requests send `Connection: Upgrade`
and `Upgrade: kinokoi-link`. After `101` both directions carry raw bytes without framing.

| Request | Meaning |
|---|---|
| `POST /link/v1/hosts` with JSON `{"invite": string}` | Uses up a single-use invite. Returns `{"hostId": 32 hex, "hostKey": 64 hex}`. `403` for a bad invite. |
| `GET /link/v1/control` + upgrade + host auth | The desktop's standing connection. A new one replaces the old one. |
| `GET /link/v1/connect/<hostId>` + upgrade | From a phone. Answers `101` only after the desktop accepts, within 10 s. `404` when the host is unknown or offline, without telling which. |
| `GET /link/v1/accept/<stream>` + upgrade + host auth | The desktop's side of one phone connection. |

Host auth is `Authorization: Bearer <hostId>.<hostKey>`. Failure is `401`.
`429` and `503` mean try later. Hosts reconnect with jittered backoff, 1 s to 60 s.

The control connection carries one JSON object per line. The relay sends
`{"type":"open","stream":"<32 hex>"}` and `{"type":"ping"}` every 25 s. The desktop
answers `{"type":"pong"}`. Either side closes after 60 s of silence. Ignore unknown types.

When one side of a stream ends, the relay flushes, then closes the other. It applies
backpressure, closes streams after 120 s without bytes, and limits streams per host
(16), attempts per address and pending accepts. A `hostId` is an unguessable address,
not a credential: access is decided by the desktop inside TLS.

The owner makes invites on `SITE/admin` or with the server's CLI and sends them as
`SITE/invite#<code>`. That page opens `kinokoi://invite#<code>`, and the desktop
app asks before it uses the invite. It also accepts the pasted link or code.

## Desktop service

HTTP/1.1 with keep-alive over TLS 1.2 or later, the same on the LAN port and on relay
streams. The certificate is self-signed and kept in the app's data folder. Clients
accept exactly the certificate whose DER SHA-256 they were paired with, and ignore
its name and dates.

`POST /pc/pair` with `{"code": 32 hex, "name": string}` returns `{"device": string,
"token": 64 hex, "name": string}`. Codes last 10 minutes, work once, and all outstanding
codes are dropped after 5 failures. Failure is `403`. The returned `name` is the PC's.

Every other request needs `Authorization: Bearer <token>`. Failure is `401`, which means
the device was removed and has to pair again.

| Request | Meaning |
|---|---|
| `GET /pc/hello` | `{"name": string, "addresses": ["ip:port"], "relay": {"url", "host"} or null, "manage": bool}`. Phones refresh their saved addresses and relay from it. A missing `relay` changes nothing. `manage` is always true now, and `false` came from older desktop apps. |
| `GET /pc/browse`, `/pc/poster/…`, `/pc/episode/…`, `/pc/library` | As in `android/pc-library.mjs`, with the same payloads, ids, headers and status codes. In `browse`, a series can also have `displayTitle`, the AniList title when the PC is set to show those, `anilist`, its AniList ID when linked, and `added`, when its newest episode came in, in milliseconds. `series` stays the name that identifies it. |
| `GET /pc/stream/<id>/duration` | FFprobe duration in seconds as `{"seconds": 1440.0}`. |
| `GET /pc/stream/<id>/<height>/<index>` | One eight-second MPEG-TS segment (the last may be shorter). Height is 480 or 720, index starts at zero. H.264 and the first audio track as stereo 48 kHz AAC. Segments share one clock and join without a gap in the audio frames. |
| `GET /pc/stream/<id>/subtitles` | First subtitle track as ASS when convertible. Segments and subtitles use the original file version ID, the same SHA-256 response header as downloads and an 8 MiB cap. A changed video returns 409. An unavailable track or failed conversion returns 422. |
| `GET /pc/progress` | `{"library", "episodes", "categories"}`: every episode that was ever played or reset and every series whose category was changed, keyed and shaped as in [the drive file](portable-format.md#offline-progress). `library` is the part of the ids before the first colon. `GET /pc/progress/<16 hex>` with the start of the SHA-256 of an earlier answer returns 204 if nothing changed. |
| `POST /pc/progress` | With `X-Anime-Action: sync` and `{"episodes", "categories"}`, at most 256 KiB. The newest change of each entry wins. Returns what the PC has afterwards for every entry it knows. A time in the future counts as now. 422 if an entry is invalid. Older desktop apps return 404 for the `GET`. |
| `GET /pc/score/<id>` | The AniList score of the episode's series, asked with the PC's own login: `{"state": "ready", "score": 85}`, with null for no score, or a `state` of `signedOut`, `unlinked` or `failed` with a `message`. 409 if the file changed. Older desktop apps return 404. |
| `POST /pc/score/<id>` | With `X-Anime-Action: score` and `{"score": 85}`, 0 to 100, saves it first. 0 removes the score. The same answers, and 422 for an invalid score. |
| `GET` and `POST /pc/op-ed/…`, `/pc/removal/…` | The same. Every paired device may use them. |

Addresses are numeric, `ipv4:port` or `[ipv6]:port` without a zone, at most 16, and never
loopback. The service ignores the `Host` header, since clients may send any value.
Unpairing on the phone only forgets the PC. The PC's list still shows the device until
someone removes it there.

Reject requests with an `Origin` header. Bound request heads (16 KiB), bodies (4 KiB
except for `/pc/progress`),
connections and time to first byte.

## Pairing

The desktop shows a QR code and a copyable link:

```text
SITE/pair#<payload>            opens the install page, which offers the app and "Open in Kinokoi"
kinokoi://pair#<payload>       opens the app
```

`payload` is unpadded base64url of UTF-8 JSON:

```json
{"v":1,"name":"My PC","cert":"<64 hex>","addresses":["192.168.1.5:47630"],
 "relay":{"url":"https://…","host":"<32 hex>"},"code":"<32 hex>"}
```

`relay` is absent without one. The part after `#` never reaches the server. The app shows
the PC's name and asks before pairing. It accepts only an `https` relay, and only links from
its own `SITE`.
A new pairing replaces the old PC.

Phones try the saved addresses first, all at once with a 1.5 s limit, then the relay.
They keep using what worked until it fails.

## Releases

`GET SITE/android/latest.json` returns `{"version","code","size","sha256"}` and
`GET SITE/android/latest.apk` the matching file. Both use normal certificate validation.
Android also requires the update to have the installed app's signing key.

`GET SITE/desktop/windows.json` and `linux.json` return the desktop release: `version`,
`notes`, `files` with `name`, `sha256`, `size` and `url`, and for Windows `setup`, the
installer. The app reads all of that from `signed`, the exact manifest as base64url, after
checking `signature`: Ed25519 over the line `kinokoi desktop` and the manifest. The key is
in `updater.rs`. `linux.txt` is the same list for `install.sh`: the version, then
`sha256 name url` lines. Files are at `SITE/desktop/files/<sha256>/<name>`.

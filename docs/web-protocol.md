# VK web API protocol (verified 01.01.2027)

Reference for Path B of the dumper. Everything below was checked on a live account; the
spike scripts named in each section reproduce it. Secrets in logs are redacted.

## 1. Session (one time, user-assisted)

`https://vk.ru/login` renders the VK ID landing page with a QR code. The user scans it with the
VK mobile app and confirms. The browser profile then holds `remixsid` (domain `.vk.ru`, httpOnly,
~1 year). `user_id` is readable as `window.vk.id` on any vk.ru page.

Reproduce: `npm run spike:auth -- --qr` (`spike/auth.ts`).

## 2. Web token (per run, headless)

```
POST https://login.vk.ru/?act=web_token
Content-Type: application/x-www-form-urlencoded
Cookie: <session cookies>

version=1&app_id=6287487
→ {"type":"okay","data":{"access_token":"…","expires":1798…,"user_id":…,"logout_hash":"…"}}
```

- TTL ≈ 15 min. Issuing takes ~1.4 s in headless Chrome.
- **Browser-only.** Non-browser clients (impit chrome110/151/155/okhttp4) get
  `{"type":"error","error_info":"too much tries"}` even with the complete cookie set
  (`remixsid`, `remixstlid`, `httoken`, `p`, …). Issue it with `fetch` from a page on `vk.ru`.
- OAuth (`oauth.vk.ru/authorize`) is closed for app `2274003`: `incorrect app. Unavailable for apps with direct auth`.

Reproduce: `issueWebToken()` in `spike/lib.ts`.

## 3. API

```
POST https://web.api.vk.ru/method/<method>?v=5.163&client_id=6287487&vk_platform=web2
Content-Type: application/x-www-form-urlencoded
Origin: https://vk.ru
Referer: https://vk.ru/

access_token=<web token>&<params>
→ {"response": …} | {"error":{"error_code":…,"error_msg":…,"request_params":[…]}}   (HTTP 200 either way)
```

Works from impit (any TLS profile) with or without cookies. 50–150 ms per call.

| Method                  | Params                                  | Result                                                                                                                                                                                                                   |
| ----------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `audio.get`             | `owner_id`, `count=100`, `offset`       | `{count, items[]}`. Unavailable tracks are dropped from pages while still counted → page by `offset += 100` until an empty page. With `album_id` + `access_key` instead of `offset`: tracks of a playlist/album in order |
| `audio.getById`         | `audios=owner_id_id,…`                  | array of tracks (+`permissions`)                                                                                                                                                                                         |
| `audio.getPlaylists`    | `owner_id`, `count`, `offset`           | `{count, items[], next_from}`; `offset` pagination works                                                                                                                                                                 |
| `audio.getPlaylistById` | `owner_id`, `playlist_id`, `access_key` | playlist object (no tracks)                                                                                                                                                                                              |
| `audio.search`          | `q`, `count`, `offset`                  | `{count, items[]}`                                                                                                                                                                                                       |
| `catalog.getAudio`      | `url=https://vk.ru/audios<id>`          | `{catalog{default_section, sections[{id,title,url}]}, catalog_banners}`                                                                                                                                                  |
| `catalog.getSection`    | `section_id`, `need_blocks=1`, `url`    | dashboard blocks (`music_audios`, `music_playlists`, …) + normalized `audios`/`playlists`; not needed for the dumper                                                                                                     |
| `users.get`             | `user_ids`                              | profile                                                                                                                                                                                                                  |

Unknown on this host: `audio.getCount`, `catalog.getCatalog`.

Track fields: `id, owner_id, artist, title, duration, url, access_key, track_code, file_id, date,
is_licensed, is_explicit, is_official, like, ads`; optional `audio_streams[], album{id,title,owner_id,
access_key,thumb{photo_34…photo_1200}}, main_artists[{name,id}], genre_id, has_lyrics, subtitle,
release_audio_id, track_id, content_restricted`. `extended=1` adds nothing.

Playlist fields: `id, owner_id, type (0 playlist / 1 album), title, description, count, photo{photo_34…},
access_key, original{playlist_id,owner_id,access_key}, followed, is_following, album_type, permissions,
main_color`; albums also `year, genres[{id,name}], main_artists`.

Reproduce: `spike/web-probe2.ts`, `spike/web-probe.ts`.

## 4. Media

| Source                          | Container / codec                             | Bitrate      | Notes                          |
| ------------------------------- | --------------------------------------------- | ------------ | ------------------------------ |
| `url`                           | MP3 (`…mp3?siren=1`, `cs*.vkuseraudio.ru`)    | 192 kbps     | only tag: `encoderSettings`    |
| `audio_streams[type=mp3]`       | MP3                                           | 192 kbps     | same content as `url`          |
| `audio_streams[type=aac]`       | M4A (ISO-BMFF, DASH brand) AAC-LC             | 192 kbps     | single file                    |
| `audio_streams[type=aac_low]`   | M4A AAC-LC                                    | 128 kbps     |                                |
| `audio_streams[type=hls_ts]`    | MPEG-TS → AAC-LC                              | 192 kbps     | 31 segments, no encryption     |
| `audio_streams[type=hls_range]` | fMP4 (`EXT-X-MAP` + `EXT-X-BYTERANGE`) AAC-LC | **384 kbps** | master → media playlist        |
| `audio_streams[type=dash]`      | MPD (isoff-on-demand)                         | —            | describes the `aac` file       |
| `audio_streams[type=flac]`      | FLAC                                          | lossless     | rare (a small share of tracks) |

- Stream URLs are signed (`sig`), bound to client IP (`srcIp`) and UA family (`srcAg=CHROME`), valid ~3 weeks.
  Each has a `fallback_url`. Hosts: `vd*.okcdn.ru`, `ok*.vkuser.net`, `oklive*.vkuser.net`.
- No TLS fingerprint filtering observed: native `fetch` and impit get byte-identical files.
- Never pass API responses through log redaction before using URLs — it destroys `sig=`.

Reproduce: `spike/web-session.ts`.

## 5. Web UI (not used by the dumper)

The audio page (`/audios<id>`) is rendered client-side from data that does not show up in page-level
network events (worker/OOPIF). Rows link to `/audio<owner>_<id>_<hash>`; the UI shows covers for more
tracks than `album.thumb` covers. Left as an open question (PROJECT.md 9.12/9.15).

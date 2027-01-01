# vk-music-dumper

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/NikolaiChirkov/vk-music-dumper/actions/workflows/ci.yml/badge.svg)](https://github.com/NikolaiChirkov/vk-music-dumper/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-brightgreen)](.node-version)
[![Code style: Biome](https://img.shields.io/badge/code%20style-Biome-60a5fa?logo=biome)](biome.json)

**English** | [Русский](README.ru.md)

Dump all music from your VK profile — saved tracks and your own playlists — into a local
library with tags and embedded covers, in the best quality VK serves (up to FLAC and
AAC 384 kbps), without re-encoding. Sign in by scanning a QR code with the VK mobile app:
no password, no captcha.

```
  [████████████████░░░░░░░░] 58% | 348/600 | ✓ 346  ✗ 0  – 2  | 3.9 GB  7.1 MB/s  ETA 4m12s  Artist — Track Title

Done in 604.2s: downloaded 600 (6.4 GB), skipped 0, failed 0, unavailable 4
State: {"done":596,"failed":0,"unavailable":4}; playlist folders: 6
```

## Features

- **QR-code or password login** — `login` opens `vk.ru/login` in Chrome: scan the QR code with the VK app (default), or pass `--password` to sign in with a phone number/email and a password. 2FA and captcha are completed in the same window; the session lives for about a year.
- **Best available quality** — FLAC > AAC 384 kbps > AAC 192 kbps > MP3 320 kbps, chosen per track, stream-copied into `.flac` / `.m4a` / `.mp3`.
- **Tags and covers** — artist, title, album, genre, track number; album art embedded.
- **Saved tracks and playlists** — «Моя музыка» as a flat library; playlists and albums as numbered folders with `.m3u8` (hardlinks, no duplicate disk usage).
- **Incremental and resumable** — re-running downloads only what is missing; Ctrl+C never leaves broken files.
- **Catalog, state and report** — `catalog.json`, `state.json`, `report.md` listing everything that was downloaded, failed or is unavailable.
- **Progress bar** with speed and ETA in a terminal; plain lines when piped or in the background.
- TypeScript with no build step, 95 tests.

## Requirements

| Dependency                        | Why                             | Notes                                                                                                     |
| --------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [Node.js](https://nodejs.org) 24+ | runs the TypeScript directly    | version pinned in `.node-version`                                                                         |
| Google Chrome or Chromium         | QR login and web token issuance | set `CHROME_PATH` if it is not auto-detected                                                              |
| `ffmpeg` and `ffprobe`            | stream copy, tags, validation   | bundled static builds (`ffmpeg-static`, `ffprobe-static`) are used automatically when the system has none |

Tested on Linux (x86_64). The code also has Chrome paths for macOS and Windows; those platforms are untested.

## Install

```bash
git clone git@github.com:NikolaiChirkov/vk-music-dumper.git
cd vk-music-dumper
npm install
```

## Usage

```bash
npm run login                 # opens Chrome: scan the QR code with the VK app and confirm (once)
# or: phone/email + password (the password is prompted with hidden input, never stored or logged)
npm run vk-music-dumper -- login --password [--login <phone-or-email>]
npm run whoami                # checks the session and shows the profile and library sizes
npm run vk-music-dumper -- list           # build the catalog without downloading
npm run vk-music-dumper -- sync           # list → download missing → tags/covers → playlists → report
npm run vk-music-dumper -- retry-failed   # retry only the tracks that failed last time
npm run vk-music-dumper -- status         # catalog and download state summary
npm run vk-music-dumper -- report         # regenerate report.md
```

`sync` options:

| Option                           | Meaning                                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--quality best\|high\|balanced` | `best` (default): FLAC > AAC 384k > AAC 192k > MP3 320k · `high`: same without FLAC · `balanced`: AAC 192k > MP3 |
| `--concurrency <n>`              | tracks downloaded in parallel (default 3)                                                                        |
| `--sources my-music,playlists`   | what to list (default both)                                                                                      |
| `--skip-list`                    | reuse the existing catalog instead of listing                                                                    |
| `--failed`                       | retry only tracks that failed last time                                                                          |
| `--max <n>`                      | download at most n tracks in this run                                                                            |
| `--overwrite`                    | re-download tracks already done                                                                                  |
| `--headed`                       | issue the web token in a visible Chrome window                                                                   |
| `-o, --out <dir>`                | output directory (default `downloads`); a global option, put it before the command                               |
| `-v, --verbose`                  | verbose logging, plain lines instead of the progress bar                                                         |

`retry-failed` accepts `--quality`, `--concurrency`, `--max`, `--headed` and `--all`
(also retry tracks VK reported as unavailable).

`login --password` types the credentials into VK's own sign-in page in Chrome. If VK asks for a 2FA code, a captcha or a
confirmation on your phone, finish it in the window — the script waits for the session cookie. For non-interactive use the
password can come from the `VK_PASSWORD` environment variable instead of the prompt. If VK answers "Too many attempts",
it is rate-limiting sign-ins from your network: wait a few hours (each attempt extends the block). `VKMD_LOGIN_DEBUG=<file>`
writes what the script sees on the login page to a file for troubleshooting.

Interrupted runs are simply re-run: `sync` skips everything already marked as done. For a long
background run on Linux detach it from the shell:

```bash
setsid nohup npm run vk-music-dumper -- sync > sync.log 2>&1 < /dev/null &
```

## Output

```
downloads/
  Artist - Title.m4a                       # flat library, one file per track
  Artist - Title [owner_id_audio_id].mp3   # only when two different tracks share a name
  playlists/
    04 Example Album/
      01 - Artist - Title.m4a                       # hardlink into the library
      playlist.m3u8
  _vk-music-dumper/
    catalog.json    # every track with its VK metadata and source membership
    state.json      # per-track status, file, checksum, bitrate, warnings
    report.md       # summary, per-source table, failed / unavailable / warnings
    logs/
```

## How it works

VK's web client talks to a JSON API (`web.api.vk.ru`) using a short-lived web token bound to the
browser session. `vk-music-dumper` does the same:

1. `login` opens `vk.ru/login` (the VK ID landing page with a QR code) in a persistent Chrome profile.
2. On every run a headless Chrome with that profile fetches a fresh web token (`login.vk.ru`, ~15 min TTL).
   The token endpoint rejects non-browser clients, so this one step needs Chrome.
3. [`impit`](https://github.com/apify/impit) (Chrome TLS fingerprint) calls `audio.get`,
   `audio.getPlaylists` and `audio.getById`, then downloads the streams: direct MP3, or HLS
   (fMP4 / MPEG-TS) assembled segment by segment with AES-128 decryption when needed.
4. `ffmpeg -c copy` wraps the stream into `.m4a` / `.mp3` / `.flac` with tags and the cover;
   `ffprobe` validates the result.

The verified protocol is documented in [docs/web-protocol.md](docs/web-protocol.md); the project
plan, research notes and decisions are in [PROJECT.md](PROJECT.md).

## Limitations

- Tracks VK hides (deleted or restricted) are reported, not downloaded: the report shows `listed / reported` per source.
- VK's `duration` is approximate; files that differ a lot get a warning in `report.md` but are kept.
- Covers come from VK's album data; tracks without an album get no cover (a playlist cover is used inside playlists).
- Download speed was around 0.7 tracks/s at the default concurrency of 3; VK's limits for mass downloading are unknown.
- The password is used only to fill VK's sign-in form and is never written anywhere; the session lives in `~/.config/vk-music-dumper/` (Chrome profile + marker).
- VK rate-limits password sign-ins: after a few failed attempts the network is blocked for hours ("Too many attempts"). Use the QR code meanwhile.

## Disclaimer

This project is not affiliated with VK. Use it only for your own content and for content you have
the right to download. Mass downloading may violate VK's terms of service.

## Development

```bash
npm run check   # tsc --noEmit, Biome lint/format, vitest
npm test
```

```
src/
  auth/        QR login, web token (headless Chrome + TTL cache)
  vk/          web client (web.api.vk.ru), models, sources (my music, playlists)
  download/    stream selection, HLS downloader, AES-128
  media/       container detection, ffmpeg/ffprobe wrappers with static fallback
  list.ts      catalog building        sync.ts   orchestration, playlist layout
  progress.ts  progress bar            report.ts report.md
  cli.ts       commands
spike/         research scripts that verified the protocol on a live account
tests/         unit and integration tests (real ffmpeg fixtures, mocked HTTP)
```

Contributions are welcome: open an issue or a pull request. Run `npm run check` before pushing.

## License

[MIT](LICENSE) © 2027 Nikolai Chirkov

# vk-music-dumper

> План проекта и точка возврата. Статус на **01.01.2027**: все фазы завершены, проект опубликован на GitHub как [`NikolaiChirkov/vk-music-dumper`](https://github.com/NikolaiChirkov/vk-music-dumper) (MIT).
> При возврате к работе: прочитать §15 («Где мы»), затем §3.B (проверенные факты) и §9 (открытые вопросы).

CLI-утилита на Node 24 / TypeScript, которая выкачивает всю музыку профиля VK
(сохранённые треки + свои плейлисты) в локальную библиотеку с тегами и
обложками. Инкрементально, возобновляемо, с каталогом треков и отчётом.

---

## 1. Цель

Одна команда `sync` делает: токен → список треков → каталог → скачивание
нового → теги/обложки → отчёт. Повторный запуск докачивает только новое и
не трогает уже скачанное. Вход — по QR-коду, без пароля.

Решённые развилки:

| Вопрос        | Решение                                                                                                                                                                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Стратегия     | **Путь Б — веб-сессия**: вход по QR (Puppeteer, один раз) → короткоживущий веб-токен (Puppeteer headless) → JSON API `web.api.vk.ru` + CDN через impit. Путь А (password grant приложения `2274003`) остаётся опциональным — требует пароль и новую капчу |
| Объём         | **Моя музыка + мои плейлисты/альбомы**                                                                                                                                                                                                                    |
| Формат файлов | **Без перекодирования**: лучший доступный поток (`flac` > AAC 384k > AAC 192k > MP3 192k), stream copy                                                                                                                                                    |
| Язык          | **TypeScript**, ESM, без шага сборки (Node 24 type stripping)                                                                                                                                                                                             |
| Теги          | **Из данных VK + обложка из VK** (`album.thumb` / `photo` плейлиста), без внешних сервисов                                                                                                                                                                |

## 2. Вне скоупа v1

- Чужие профили, поиск по каталогу, рекомендации (интерфейс `Source` оставляет дверь открытой).
- Веб-интерфейс / TUI.
- Перекодирование аудио.
- Обход лицензионных / региональных ограничений: недоступные треки только фиксируются в отчёте.
- Публикация в npm.

---

## 3. Результаты исследования

### 3.A Из открытых источников (январь 2027)

| #   | Факт                                                                                                                                                           | Источник                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 3.1 | Официальный audio-scope в API закрыт с 2017. Готовых JS/Node-парсеров нет.                                                                                     | поиск GitHub API                                     |
| 3.2 | Путь А: токен официального Android-клиента (`2274003`) через password grant → `audio.get` и т.п. на `api.vk.com`.                                              | `issamansur/vkpymusic`, `loloka/vk-music-downloader` |
| 3.3 | Старый веб: кука `remixsid` + `al_audio.php` (`al=1`).                                                                                                         | `paveltessman/vkdl`, yt-dlp                          |
| 3.4 | Медиа может быть HLS с AES-128 (у пути А); IV = media sequence.                                                                                                | `vkdl`, `vkpymusic`                                  |
| 3.5 | CDN может резать по TLS-отпечатку (у пути А, заглушка 200 вместо файла).                                                                                       | `loloka/CLAUDE.md`                                   |
| 3.6 | Новая капча VK (2025+): `captcha_img` — заглушка, реальная капча в `redirect_uri` (`id.vk.ru/not_robot_captcha`), ответ — `success_token` + кука `remixstlid`. | `python273/vk_api#536`, `negezor/vk-io#581`          |
| 3.7 | Node: `impit` — нативный `fetch` с имперсонацией Chrome; Puppeteer 26 (`page.waitForEvent` убран).                                                             | npm                                                  |

### 3.B Проверено на живом аккаунте (01.01.2027) — протокол пути Б

**Авторизация и токен**

| #    | Факт                                                                                                                                                                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 3.8  | `vk.ru/login` — лендинг VK ID с QR-кодом («Sign in to VK — Scan the QR code»). Подтверждение в мобильном приложении → сессия `remixsid` (домен `.vk.ru`, httpOnly, **1 год**) в профиле Chrome. `user_id` читается из `window.vk.id`.                                                                        |
| 3.9  | OAuth в браузере для приложения `2274003` **закрыт**: `oauth.vk.ru/authorize` → `incorrect app. Unavailable for apps with direct auth`. Токен пути А — только по паролю.                                                                                                                                     |
| 3.10 | Новый веб-клиент VK — JSON API: `POST https://web.api.vk.ru/method/<method>` (form-encoded: `access_token`, `v=5.163`, `client_id=6287487`, `vk_platform=web2`).                                                                                                                                             |
| 3.11 | Веб-токен: `POST https://login.vk.ru/?act=web_token` (`version=1&app_id=6287487`, куки сессии) → `{type:"okay", data:{access_token(220), expires, user_id}}`. **Живёт ~15 мин**, выдача в headless Chrome — 1.4 с (жду `domcontentloaded`, не `networkidle`: главная никогда не «затишает» из-за long-poll). |
| 3.12 | `web_token` **отклоняет не-браузер** (`too much tries` для impit chrome110/151/155/okhttp4 даже с полным набором кук, включая `httoken` и `p`). Работает только `fetch` из контекста страницы — Puppeteer **headless** с профилем справляется (`navigator.webdriver` скрыт, `--enable-automation` убран).    |
| 3.13 | Сам API (`web.api.vk.ru`) через impit с этим токеном работает **с куками и без**, на любом профиле TLS. Задержки 50–150 мс.                                                                                                                                                                                  |

**Данные**

| #    | Факт                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.14 | `audio.get?owner_id&count=100&offset` → `{count, items[]}`. У тестового аккаунта `count=422`; VK выкидывает недоступные из выдачи, поэтому страница по 100 содержит 98 → идти `offset += 100` до пустой страницы: **413 уникальных**, 6 запросов, 4.2 с.                                                                                                                                                                            |
| 3.15 | Поля трека: `id, owner_id, artist, title, duration, url, access_key, track_code, file_id, date, is_licensed, is_explicit, is_official, like, ads`; опционально `audio_streams, album{id,title,owner_id,access_key,thumb{photo_34…photo_1200}}, main_artists[{name,id}], genre_id, has_lyrics, subtitle, release_audio_id, track_id, content_restricted`. `extended=1` ничего не добавляет; `audio.getById` добавляет `permissions`. |
| 3.16 | `url` — прямой **MP3 192 kbps / 44.1 кГц** (`cs*.vkuseraudio.ru/…mp3?siren=1`, «siren» ничего не шифрует; из тегов только `encoderSettings=Lavf58.20.100`). У части треков `url` пуст (`content_restricted`).                                                                                                                                                                                                                       |
| 3.17 | `audio_streams[]` (у большинства треков): `{type, url, fallback_url}` типов `aac` (M4A AAC-LC 192k), `aac_low` (128k), `dash` (MPD), `hls_range` (**fMP4 MAP+BYTERANGE, AAC-LC 384 kbps**), `hls_ts` (MPEG-TS AAC 192k), `mp3` (192k); у небольшого числа треков ещё **`flac`**. CDN `okcdn.ru`, `ok8-8.vkuser.net` и т.п.; ссылки подписаны (`sig`), привязаны к IP (`srcIp`) и семейству UA (`srcAg=CHROME`), живут ~3 недели.    |
| 3.18 | HLS без шифрования (`encrypted=0`), `hls_range` — двухуровневый (master → media), `hls_ts` — одноуровневый. Родной `fetch` и impit получают байт-в-байт одинаковые файлы (TLS-фильтра нет).                                                                                                                                                                                                                                         |
| 3.19 | `audio.getPlaylists?owner_id&count&offset` → `{count, items[], next_from}`; отдаётся меньше, чем `count` (часть скрыта); `type=0` — плейлисты, `type=1` — альбомы с `year, genres, main_artists`. Поля: `id, owner_id, type, title, description, count, photo{photo_34…}, access_key, original{playlist_id,owner_id,access_key} (для сохранённых чужих), followed, album_type, permissions, main_color`.                            |
| 3.20 | Треки плейлиста/альбома по порядку: `audio.get?owner_id&album_id=<id>&access_key&count=100`. У треков альбомов есть `album.thumb` (обложка) и `main_artists`.                                                                                                                                                                                                                                                                       |
| 3.21 | Обложки треков «Моей музыки»: только `album.thumb` — примерно у трети треков. Каталог (`catalog.getSection`) обложек не добавляет; веб-UI показывает обложки для большего числа треков, но источник данных UI в сеть страницы не виден (воркер/OOPIF).                                                                                                                                                                              |
| 3.22 | `audio.getCount`, `catalog.getCatalog` — unknown method; `catalog.getAudio?url=` даёт секции («Моя музыка» id `PUldVA8FR0RzSVNUWE1JSmRSS0wEGEleZFFYRQAFW15zXlgL`); `catalog.getSection?section_id&need_blocks=1` — дашборд с блоками, для дампера не нужен.                                                                                                                                                                         |
| 3.23 | Оценка места: ≈135 МБ на час аудио в 384k, ≈68 МБ/ч в 192k.                                                                                                                                                                                                                                                                                                                                                                         |

---

## 4. Архитектура

```
login (QR, Puppeteer headed, один раз) → профиль Chrome с remixsid (1 год)
                 │
sync ─→ webToken (Puppeteer headless, ~20 мин TTL, авто-обновление)
                 │
        [Source: MyMusic | Playlist] ── impit → web.api.vk.ru ──→ catalog.json
                 │
        downloader ── impit → CDN (flac / hls_range / aac / hls_ts / mp3)
                 │         └─ HLS: сегменты → (AES-128 при наличии) → сборка
        validate ─→ remux/mux (ffmpeg -c copy) ─→ tags + cover (ffmpeg -c copy) ─→ state.json ─→ report.md
```

### Модули (`src/`)

| Модуль                    | Ответственность                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`                  | commander: `login`, `whoami`, `sync`, `list`, `download`, `status`, `report`, `retry-failed`                                          |
| `config.ts`               | `config.json` + флаги: `outDir`, `template`, `quality`, `concurrency`, `segments`, `sources`                                          |
| `auth/qr-login.ts`        | Puppeteer headed: `vk.ru/login` → QR → `remixsid`; `~/.config/vk-music-dumper/web-session.json` (маркер)                              |
| `auth/web-token.ts`       | Puppeteer headless → `login.vk.ru/?act=web_token`; кэш в памяти; обновление по TTL/ошибке; fallback headed                            |
| `vk/web-client.ts`        | impit → `POST web.api.vk.ru/method/*`; `call(method, params)`; парсинг `{response                                                     | error{error_code,error_msg}}`; backoff; лимит 3–4 req/s |
| `vk/sources/types.ts`     | `Source { kind; id; title; tracks(): AsyncIterable<Track> }`                                                                          |
| `vk/sources/my-music.ts`  | `audio.get` по `owner_id`, `count=100`, `offset += 100` до пустой страницы, дедуп по id                                               |
| `vk/sources/playlist.ts`  | `audio.getPlaylists` (offset до пустой) → на каждый `audio.get?album_id&access_key`                                                   |
| `download/streams.ts`     | выбор потока по приоритету качества, `fallback_url`, обновление ссылок через `audio.getById`                                          |
| `download/hls.ts`         | m3u8 (master → max BANDWIDTH; KEY/MEDIA-SEQUENCE/BYTERANGE/MAP), сегменты параллельно, AES-128-CBC, сборка по порядку                 |
| `download/direct.ts`      | прямые ссылки (mp3/m4a/flac) → `.part` → rename                                                                                       |
| `media/ffmpeg.ts`         | remux в `.m4a` (`-c copy`): ADTS/TS/fMP4; теги + обложка (`-map 1:v -disposition:v:0 attached_pic -c copy`; mp3 → `-id3v2_version 3`) |
| `media/codec.ts`          | определение контейнера по заголовку: ID3/`0xFFEx` → mp3; ADTS `FF Fx` → aac; `ftyp` → mp4; `0x47`×188 → ts; `fLaC` → flac             |
| `media/validate.ts`       | min size, не `#EXTM3U`, `music-metadata`/ffprobe: кодек + длительность ±3 с                                                           |
| `catalog.ts` / `state.ts` | `catalog.json`, `state.json`, атомарная запись                                                                                        |
| `report.ts`               | `report.md`: скачано / пропущено / ошибки / недоступные                                                                               |
| `util/*`                  | fs (sanitize, collisions), retry, ratelimit, log (redact)                                                                             |

Порт `spike/m3u8.ts` (парсер, AES, детектор кодека) переезжает в `src/download/hls.ts` и `src/media/codec.ts` с тестами.

---

## 5. Ключевые технические решения

### 5.1 Авторизация

- **Вход:** `npm run login` → headed Chrome (`~/.config/vk-music-dumper/chrome-profile`), `https://vk.ru/login`, пользователь сканирует QR приложением VK; скрипт ждёт куку `remixsid`, читает `window.vk.id`, пишет маркер. Без пароля, без капчи.
- **Токен:** перед серией API-запросов — `issueWebToken()` (headless Chrome с тем же профилем, `fetch` из контекста `vk.ru`). TTL ~20 мин → обновлять при `expires - now < 60 s` или при ошибке API. impit для `web_token` не использовать (3.12).
- Путь А (пароль) — не реализуется в v1; `spike/auth.ts` сохранён как справочник по прямой авторизации и новой капче.

### 5.2 API

- `POST https://web.api.vk.ru/method/<m>?v=5.163&client_id=6287487&vk_platform=web2`, тело `application/x-www-form-urlencoded`: `access_token` + параметры. Заголовки: Chrome UA, `Origin: https://vk.ru`, `Referer: https://vk.ru/`. Куки не нужны.
- Ответ: `{response: …}` либо `{error: {error_code, error_msg, request_params}}`. HTTP всегда 200.
- Пагинация: `offset += 100` до пустой страницы (VK фильтрует выдачу); у плейлистов — так же.
- **Никогда не пропускать ответ API через `redact()`** — он портит `sig=` в подписанных ссылках (поймали в спайке). Маскировать только логи/дампы.
- Лимит: ≥350 мс между запросами листинга, backoff на ошибках.

### 5.3 Медиа

- Приоритет потока (настраивается `quality`): `flac` → `hls_range` (AAC 384k) → `aac` (M4A 192k) → `hls_ts` → `mp3` → основной `url`. Для каждого — `fallback_url`.
- Ссылки привязаны к IP и UA: качать с той же машины, Chrome UA (`srcAg=CHROME`), impit-профиль `chrome110` достаточно.
- Ссылки протухают (~3 недели) и могут быть отозваны → перед скачиванием пакета обновлять через `audio.getById`.
- HLS: IV = media sequence при отсутствии атрибута; `EXT-X-MAP` (init) + `EXT-X-BYTERANGE` для `hls_range`; порядок строго сохраняется.
- Контейнеры: `hls_range`/`aac` — ISO-BMFF (fMP4/DASH-бренд) → remux `ffmpeg -c copy -movflags +faststart` в обычный `.m4a`; `hls_ts` — `-f mpegts`; `mp3`/`flac` — как есть.

### 5.4 Теги и обложки

- Источник — только данные VK: `artist` (`main_artists[0].name` при наличии), `title`, альбом `album.title`, год — `album.year`/год плейлиста-альбома, `genre_id` → название жанла (таблица VK), `date` (дата добавления — не в теги).
- Обложка: `album.thumb.photo_600` (→ `photo_1200` по флагу); для треков без `album` — обложка плейлиста, если трек качается из плейлиста; иначе без обложки. Встраивание — ffmpeg `-c copy`.
- MP3 от VK содержит только `encoderSettings` — теги пишем полностью.

### 5.5 Плейлисты

Единый пул файлов + папка плейлиста с **hardlink** (fallback copy) + `playlist.m3u8`. Плейлисты типа «сохранённый чужой» (`original`) помечаются в каталоге.

### 5.6 Без сборки

Node 24 запускает `.ts` нативно (type stripping): только erasable syntax, импорты с `.ts`. `tsconfig`: `module/moduleResolution: nodenext`, `allowImportingTsExtensions`, `noEmit`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `strict`, `noUncheckedIndexedAccess`. Проверки: `tsc --noEmit`, Biome, vitest (`npm run check`).

---

## 6. Модели данных

```ts
interface Track {
  id: string // `${owner_id}_${id}`
  ownerId: number
  audioId: number
  artist: string
  title: string
  duration: number
  url?: string // основной mp3 (пуст при content_restricted)
  streams?: Stream[] // audio_streams
  album?: { id: number; title: string; ownerId: number; accessKey?: string; thumb?: Record<string, string> }
  mainArtists?: Array<{ name: string; id: string }>
  genreId?: number
  hasLyrics?: boolean
  subtitle?: string
  isLicensed?: boolean
  isExplicit?: boolean
  contentRestricted?: boolean
  dateAdded?: number // date
  raw?: unknown
}
interface Stream {
  type: 'flac' | 'aac' | 'aac_low' | 'dash' | 'hls_range' | 'hls_ts' | 'mp3' | string
  url: string
  fallbackUrl?: string
}
interface Playlist {
  id: string // `${ownerId}_${id}`
  ownerId: number
  playlistId: number
  accessKey: string
  type: 0 | 1 // 0 — плейлист, 1 — альбом
  title: string
  description?: string
  count: number
  year?: number
  genres?: Array<{ id: number; name: string }>
  mainArtists?: Array<{ name: string; id: string }>
  photo?: Record<string, string>
  original?: { playlistId: number; ownerId: number; accessKey?: string }
  isFollowing?: boolean
}
interface Source {
  kind: 'my-music' | 'playlist'
  id: string
  title: string
  tracks(): AsyncIterable<Track>
}
```

`catalog.json` (v1): `{ version, generatedAt, owner{id}, sources[{kind,id,title,count,trackIds[]}], tracks{<id>: Track} }`.
`state.json` (v1): `{ version, tracks{<id>: {status: done|failed|skipped|unavailable, file, bytes, checksum, attempts, lastError, updatedAt}} }`.

---

## 7. Структура выходных данных

```
downloads/                                   # config: outDir
  Artist - Title.m4a|.mp3|.flac              # моя музыка, плоско
  playlists/01 Playlist Title/
    01 - Artist - Title.ext                  # hardlink на файл из пула
    playlist.m3u8
  _vk-music-dumper/{catalog.json, state.json, report.md, logs/, tmp/}
```

Sanitize имён: убрать `/`, NUL, control-символы; схлопнуть пробелы; stem ≤ 180; коллизии → суффикс `[owner_id_audio_id]`.
Шаблон имени по умолчанию `{artist} - {title}`; для плейлистов `{index} - {artist} - {title}`.

---

## 8. CLI

```
vk-music-dumper login            # QR в Chrome (один раз; повторять при протухании сессии ~1 год)
vk-music-dumper whoami           # проверить сессию/токен: профиль + счётчики
vk-music-dumper sync             # полный цикл: token → list → catalog → download → report
vk-music-dumper list             # только список → catalog.json
vk-music-dumper download         # качать из существующего catalog (свежие ссылки через getById)
vk-music-dumper status           # сводка state
vk-music-dumper report           # перегенерировать report.md
vk-music-dumper retry-failed     # повторить failed

--out <dir>  --quality best|high|balanced  --concurrency N  --limit N  --sources my-music,playlists  --dry-run  --overwrite  -v
```

Дефолты: `quality=best` (flac > 384k > 192k > mp3), `concurrency=3` трека, `segments=8` на трек, jitter 0–300 мс между стартами, API min-interval 350 мс.

---

## 9. Открытые вопросы

| #    | Вопрос                                                         | Статус                                                                                                               |
| ---- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 9.1  | Капча password-grant (путь А)                                  | **Закрыт** (не нужен в v1): новая капча `not_robot_captcha`, ответ — `success_token`; см. `spike/auth.ts`, §3.A.6    |
| 9.2  | Влияет ли `extended=1`                                         | **Закрыт**: нет (3.15)                                                                                               |
| 9.3  | Поля для тегов/обложек                                         | **Закрыт**: `album.thumb` примерно у трети треков, `main_artists` и `genre_id` у части; обложки плейлистов — `photo` |
| 9.4  | Битрейт / HLS-структура                                        | **Закрыт**: до AAC 384k и flac у части треков; HLS без шифрования (3.17–3.18)                                        |
| 9.5  | Нужен ли impit для CDN                                         | **Закрыт**: TLS-фильтры нет (родной fetch = impit); impit оставляем для единообразия и скорости                      |
| 9.6  | Глубина пагинации                                              | **Закрыт**: `offset += 100` до пустой страницы; уникальных меньше, чем `count` (3.14)                                |
| 9.7  | Время жизни токена                                             | **Закрыт**: веб-токен ~20 мин (обновлять), сессия `remixsid` ~1 год                                                  |
| 9.8  | OAuth в браузере для `2274003`                                 | **Закрыт — нельзя** (3.9)                                                                                            |
| 9.9  | Веб-эндпоинты                                                  | **Закрыт**: не нужны — JSON API `web.api.vk.ru` (3.10)                                                               |
| 9.10 | AAC/MP3                                                        | **Закрыт**: MP3 как `url`, AAC в `audio_streams`; выбор — по приоритету качества                                     |
| 9.11 | Стриминг body у impit                                          | **Закрыт**: `ReadableStream<Uint8Array>`                                                                             |
| 9.12 | Обложки для треков без `album`                                 | **Закрыт — не делаем** (решение владельца): в плейлистах используется обложка плейлиста, иначе без обложки           |
| 9.13 | Лимиты CDN/API при массовой выкачке (сотни треков, ~10 ГБ)     | **Закрыт**: на полном `sync` тестового аккаунта — 0 ошибок; backoff на 429/5xx оставлен                              |
| 9.14 | Часть плейлистов и треков не отдаётся VK (меньше, чем `count`) | **Закрыт**: предположительно удалённые/приватные; в отчёте показывается `listed / reported`                          |
| 9.15 | Источник данных веб-UI (не виден в сети страницы)              | **Открыт, низкий приоритет**: нужен только для 9.12                                                                  |

---

## 10. Фазы

### Phase 0 — Spike ✅ (01.01.2027)

0.1 init · 0.2 auth (password+капча, QR) · 0.3 probe API · 0.4 HLS/потоки · 0.5 TLS · 0.6 recon веб-клиента · 0.7 веб-токен + web API + медиа-потоки + плейлисты + обложки. Результаты — §3.B. Скрипты: `spike/*.ts`, npm-алиасы `spike:*`.

### Phase 1 — Core без сети

util (fs, retry, ratelimit, log), m3u8-парсер, AES, детектор контейнера, sanitize, модели catalog/state, атомарная запись. Тесты (фикстуры m3u8: master, AES-чередование, BYTERANGE+MAP, `?siren=1`; NIST AES; sanitize).

### Phase 2 — Auth + web client

`auth/qr-login.ts`, `auth/web-token.ts` (headless → headed fallback, TTL-кэш), `vk/web-client.ts`; CLI `login`/`whoami`. Тесты с mock-транспортом; live-проверка `whoami`.

### Phase 3 — Sources + catalog

Live: `count − unique` объяснимо (VK скрывает часть).

### Phase 4 — Downloader + media

выбор потока, HLS/direct, remux, теги/обложки, validate, state, `sync`/`download`/`status`. Integration: локальный HLS-сервер (ffmpeg генерирует媒体) → сравнение длительности. Live: `sync --limit 5`, затем полный `sync` (413 треков).

### Phase 5 — Report, плейлисты, docs

`report.md`, раскладка плейлистов (hardlink + `.m3u8`), `retry-failed`, README, решение по 9.12.

---

## 11. Риски и митигация

| Риск                                      | Митигация                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| VK меняет веб-API / веб-токен             | тонкий `vk/web-client.ts`; версии методов в одном месте; спайки `spike/web-*.ts` как эталон проверки          |
| `web_token` перестаёт работать в headless | fallback headed; в крайнем случае — `page.evaluate` API-вызовы из контекста страницы (медленнее, но работает) |
| Протухание/отзыв ссылок на потоки         | обновление через `audio.getById` перед пакетом; `fallback_url`; повтор позже                                  |
| 9 треков и 2 плейлиста недоступны         | фиксировать в `report.md` как `unavailable` (`count − unique`)                                                |
| Флаг аккаунта за массовую выкачку         | консервативные лимиты (3 трека параллельно, паузы), backoff на 429/5xx, возобновляемость                      |
| `redact()` портит данные                  | маскировать только логи; тест на отсутствие `<redacted>` в данных, уходящих в сеть                            |
| Утечка сессии                             | профиль и `session.json` в XDG config (0600), gitignore, redact в логах                                       |
| Коллизии/длинные имена                    | sanitize + суффикс id; `.part` → rename; один трек не ронит батч                                              |
| Место на диске                            | pre-flight оценка по `Σduration × bitrate` (384k: ~135 МБ/ч)                                                  |
| Chrome/профиль недоступен на машине       | путь А (пароль) как резерв — код спайка сохранён                                                              |

---

## 12. Зависимости

**Runtime:** `impit`, `commander`, `p-limit`, `picocolors`, `cli-progress`, `puppeteer-core` (системный Chrome через `executablePath`).
**Optional (fallback при отсутствии системного ffmpeg):** `ffmpeg-static` (ffmpeg 7.0.2), `ffprobe-static` (ffprobe 4.0.2) — ставятся как `optionalDependencies`, их отсутствие не ломает установку; подхватываются в `resolveFfmpeg()`.
**Dev:** `typescript`, `vitest`, `@types/node`, `@types/cli-progress`, `@biomejs/biome`, `music-metadata` (только для спайков).

---

## 13. Безопасность

- Пароль не используется вовсе. Сессия живёт в профиле Chrome (`~/.config/vk-music-dumper/chrome-profile`) и `session.json` (0600).
- Веб-токен — только в памяти процесса, в логах редачится.
- `.gitignore`: `downloads/`, `_secrets/`, `spike/out/`, `*.part`, `node_modules/`, `_vk-music-dumper/`.
- Утилита — только для своего контента; массовая выкачка чужих библиотек может нарушать ToS VK.

---

## 14. Критерии успеха

- `sync` выкачивает ≥ 95 % треков с доступным потоком; каждый недоступный — в `report.md` с причиной.
- Повторный `sync` инкрементален; Ctrl+C не оставляет битых файлов; каждый файл проходит валидацию (контейнер, длительность ±3 с).
- Качество: по умолчанию берётся лучший поток (AAC 384k / flac), без перекодирования.
- `npm run check` зелёный.

---

## 15. Где мы (обновлять при каждом переходе)

- **Текущая фаза:** Phase 5 завершена (01.01.2027). Все запланированные функции реализованы; проект готов к использованию.
- **Публикация (01.01.2027):** репозиторий `git@github.com:NikolaiChirkov/vk-music-dumper.git`, ветка `master`, лицензия **MIT** (© 2027 Nikolai Chirkov, файл `LICENSE` из инициализирующего коммита GitHub). История сжата в один коммит поверх LICENSE: из публичной истории убраны `user_id` владельца в старых тестах, константа `client_secret` приложения VK и личные детали. Полная пошаговая история (7 фазных коммитов) сохранена только локально в ветке `archive/full-history` и не пушится.
- **Переименование под репозиторий:** пакет, CLI (`vk-music-dumper`), папки конфига (`~/.config/vk-music-dumper`) и состояния (`downloads/_vk-music-dumper`), префикс переменных окружения `VKMD_*`. Старые каталоги `vk-audio-dump` переносятся автоматически при первом запуске любой команды (`migrateLegacyPaths`). Константа `client_secret` для пути А (спайк) теперь берётся из `VK_CLIENT_SECRET`, в коде её нет.
- **Вход по паролю (01.01.2027):** `login --password [--login <phone|email>]` — пароль через скрытый ввод или `VK_PASSWORD`; скрипт открывает форму входа VK в headed Chrome (лендинг → «Other sign-in options» → форма → переход на `id.vk.ru/auth`, где логин спрашивается повторно → пароль), дальше ждёт куку `remixsid`; 2FA/капча/подтверждение — вручную в окне. Отказы VK распознаются по тексту страницы (`Too many attempts [9]`, `Incorrect password`, RU/EN, общий шаблон `Error … [code]`). Реализация: `src/auth/login.ts` (QR и пароль — один модуль), `src/util/prompt.ts` (TTY raw-mode / piping). Ограничение: форма у VK меняется без предупреждения — селекторы по `name`/`type`/тексту, поиск по всем фреймам; при расхождении поток деградирует до «завершите в окне». Успешный путь с реальным паролем не проверялся (нет тестовых учётных данных) — проверены механика формы и обработка отказов.
- **Инфраструктура репозитория:** CI (GitHub Actions: `npm ci` + `npm run check`), Dependabot (npm + actions, еженедельно), `.node-version` (24), двуязычный README (`README.md` en, `README.ru.md` ru), метаданные `package.json` (repository, license, author, keywords).
- **Открытые вопросы по репозиторию:** ветка по умолчанию на GitHub — `master`; при желании переименовать в `main` в настройках репозитория (`gh` не установлен). CI ещё не запускался на GitHub — проверить первый прогон после push.
- **Коммиты:** `38833aa` Phase 0 spike · `0056ddb` Phase 1 core · `a3d851b` Phase 2 auth + web client + CLI · `5f484a5` Phase 3 sources + list · `773f038` Phase 4 downloader/sync/report · `8af630c` README + первый полный sync · последний — Phase 5: `retry-failed`, прогресс-бар, ffmpeg-static fallback.
- **Реализовано (`src/`):** `auth/` (QR-login, headless веб-токен с TTL-кэшем и headed-fallback), `vk/web-client` (+ пагинатор), `vk/sources`, `list.ts` (каталог), `download/` (streams/hls/aes), `media/` (codec, ffmpeg + `resolveFfmpeg` со статическим fallback), `downloader.ts`, `sync.ts` (очередь, состояние, обновление ссылок через `getById`, раскладка плейлистов hardlink'ами + `.m3u8`, колбэк прогресса), `progress.ts` (cli-progress: %, ✓/✗/–, размер, скорость, ETA; только TTY, `VKMD_NO_BAR`/`-v` отключают), `report.ts`, CLI: `login`, `whoami`, `logout`, `list`, `sync`, `retry-failed` (`--all` — и недоступные), `status`, `report`. `npm run check` — зелёный (95 тестов, включая интеграцию с реальным ffmpeg и fallback на статические сборки).
- **Живые результаты (тестовый аккаунт, ≈840 треков в 14 источниках):** полный `sync` скачал ≈820 треков (≈10 ГБ) с 0 ошибок; ≈15 треков недоступны (VK не отдаёт ссылки); папки плейлистов и отчёт на месте; файлы — в основном `.m4a` (AAC VBR 259–530k), часть `.mp3` (320k) и `.flac`. Скорость ~0.7 трека/с при `concurrency=3`.
- **Решения:**
  - Путь Б основной; путь А отложен; веб-токен только через Puppeteer (headless); API/CDN через impit.
  - Приоритет качества `flac > hls_range > aac > hls_ts > mp3 > url`; FLAC у VK в контейнере MP4 → расширение по кодеку из ffprobe.
  - `duration` у VK приблизительный: ошибка только при явной обрыванности (< 50%), иначе warning в state/report.
  - Обложки для треков без `album` — **не делаем** (решение пользователя, 9.12 закрыт).
  - Логгер в режиме бара пишет только в файл (`console: false`); прогресс-бар только в TTY.
- **Открытые вопросы:** 9.14 — почему VK не отдаёт часть треков/плейлистов (только фиксируется в отчёте); 9.15 — источник данных веб-UI (не нужен).
- **Заметки для продолжения:**
  - Фоновый запуск: `setsid nohup node src/cli.ts sync --skip-list > downloads/_vk-music-dumper/sync-full.out 2>&1 < /dev/null &` — обычный `nohup &` убивается вместе с командой оболочки.
  - Puppeteer 26: `page.waitForEvent` убран; DOM-типов в tsconfig нет → `page.evaluate` строкой; `erasableSyntaxOnly` запрещает parameter properties и `enum`.
  - `redact()` только для логов; `url.includes('/audio.get')` матчит и `audio.getPlaylists` — в тестах использовать `/method/audio.get?`.
  - `cli-progress` рендерит обновления с троттлингом — в тестах ждать ~80 мс между `update`/`stop`.

## OpenSwells web app

A single Go binary ([gin](https://github.com/gin-gonic/gin)) that serves
server-rendered pages, JSON APIs, generated images and the forecast files the
[pipeline](../pipeline/README.md) publishes. One page, the interactive map and
favorites view, is a SolidJS app compiled by Vite and embedded in the binary.

For the repository overview, the shared config and data layout, and release
deploys, see the [root README](../README.md),
[Data and config layout](../ops/README.md#data-and-config-layout) and
[DEPLOYING.md](../DEPLOYING.md).

### Running locally

1. Once, from the repository root: `sudo ops/setup-dirs.sh`.
2. Fill `/var/lib/open-swells/forecast`: run `pipeline/run.sh --local`
   (add `--limit 6` for a quick run), or copy production's with
   `app/ops/sync-forecast.sh`.
3. `cd app && go run ./server`, then open <http://localhost:8081>.

Without Firebase credentials, forecasts, the map, spot and buoy pages all
work, and favorites are kept in the browser (localStorage); sign-in and the
per-user APIs are disabled (they return 503). To enable them, put a service account key at
`/etc/open-swells/firebase.json` or point `FIREBASE_CREDENTIALS` at one.

Tests: `go test ./...` and `npm --prefix web/frontend test`.

### Layout

`data/spots.json` and `../pipeline/spots.json` must stay identical: when
spots change, update both.

| Path | What it is |
| --- | --- |
| `server/` | `package main`: everything server-side (see below) |
| `web/templates/pages/` | One Go `html/template` per page |
| `web/templates/components/` | Shared partials (`{{template "name"}}`) used by the pages |
| `web/frontend/` | SolidJS + TypeScript + Tailwind source for the map/favorites app |
| `web/static/` | Go package `webstatic`: embeds `theme.css`, `units.js`, `firebase-auth.js`, the compiled `pages.css` and the built frontend in `dist/` |
| `data/spots.json` | ~6k surf spots (copied to `pipeline/spots.json`) |
| `data/land_10m.bin.gz` | Natural Earth land polygons for share cards (built by `ops/build-land.py`) |
| `ops/` | `deploy.sh`, `sync-forecast.sh`, the systemd unit, and the SQLite schema (`migrations/001_initial.sql`) |

### Server

`server/main.go` calls `run()` in `server/server.go`, which loads config,
opens SQLite, starts the background workers, parses all templates, and
registers every route. `server.go` is the place to start reading; most
other files are one feature each:

| Files | Responsibility |
| --- | --- |
| `paths.go` | Config/data directory resolution and the env file loader |
| `bundle.go`, `spot_forecasts.go`, `spots.go`, `models.go` | Reading pipeline output and building a spot's hourly forecast |
| `conditions.go`, `nearshore.go`, `exposure.go` | Surf height and score per hour, NWPS calibration, the exposure wedge |
| `tides.go`, `wind.go` | Spot tides and per-station wind from published files |
| `spot_history.go`, `spot_snapshots.go`, `forecast_cache.go`, `landing.go` | Background caches: hours before the current run, per-spot "now and this week", decoded grids, the landing page's featured spot |
| `stations.go`, `buoy_report.go` | NDBC buoy discovery and realtime reports |
| `surfzone.go` | NWS Surf Zone Forecast fetching and parsing (`/beach/...`) |
| `regions.go`, `region_pages.go`, `spot_text.go`, `seo.go` | Region hub pages, generated spot prose, robots.txt and sitemaps |
| `heatmap_frames.go`, `land.go`, `share_card.go`, `share_routes.go` | Server-drawn heatmap crops, Open Graph cards and the spot exposure map |
| `enso.go`, `enso_page.go`, `enso_card.go` | The `/el-nino` page and its NOAA data loop |
| `detail_api.go`, `embed.go` | JSON for the map's detail panel; the embeddable spot widget |
| `firebase_proxy.go`, `rate_limit.go` | `/__/auth/` proxy; per-client rate and concurrency limits |

Main routes:

- Server-rendered pages: `/` (landing), `/surf-spots/:slug`,
  `/forecast/:stationId` (buoy), `/beach/:zoneId`, `/surf-forecasts/...`
  (regions), `/el-nino`, `/research`, `/about`, the developers page,
  `/embed/spot/:slug`.
- App shell: `/map`, `/favorites`, `/favorites/search` render
  `app_shell.html`, which loads the Vite bundle. The map keeps its view in
  the URL (`?lat=&lng=&z=`, `&t=` for an hour other than now, `&model=`) and
  remembers the last one in localStorage. A first visit opens on the
  region of the browser's time zone (no location prompt, nothing sent);
  `web/frontend/scripts/gen-tz-locations.mjs` regenerates that table.
- JSON: `/api/spots`, `/api/buoys`, `/api/beaches`, `/api/models`,
  `/api/wind/:stationId`, `/api/detail/{spot,buoy}/...`, `/api/realtime/...`,
  and the authenticated `/api/favorites` (`POST` with `{buoys, spots}` merges
  a signed-out visitor's device favorites at sign-in), `/api/spot-favorites`,
  `/forecast-summary`. `/forecast-summary/guest?buoys=..&spots=..` renders
  the same outlook for signed-out visitors (public, per-IP rate-limited).
  The public `/api/v1` endpoints are documented at `/developers`;
  `/api/v1/spots/forecasts?region=spain,portugal&days=3` returns whole
  regions at once from the hourly spot snapshots, and `/api/v1/regions`
  lists the region ids it takes.
- PWA: `/manifest.webmanifest`, `/icons/icon-{192,512}.png`,
  `/apple-touch-icon.png`, `/sw.js` (service worker, versioned per deploy
  from the Vite manifest) and `/assets/pwa.js` (registration and install
  prompt), linked from every page through `components/pwameta.html`.
- Files: `/static/*` (forecast directory), `/assets/*` (embedded assets),
  `/surf-spots/:slug/{card.jpg,heatmap.png,exposure.png}` (`card.jpg?day=`
  shows a forecast day instead of now).
- `/healthz`: 200 when the database is reachable and `metadata.json` is
  under 24h old, 503 otherwise.

### Templates and frontend

Most pages are plain Go templates: the handler builds a data struct and
`renderTemplate` executes a page from `web/templates/pages/`. Template
functions (`json`, `themecss`, `unitsjs`, ...) are registered in
`loadTemplates` in `server.go`. Pages load the shared `/assets/theme.css`
and `/assets/units.js` plus CDN scripts (D3, MapLibre) and inline scripts
for their charts. The landing, spot, buoy and beach pages also use Tailwind
utility classes, compiled from the templates into the embedded
`/assets/pages.css` by `npm --prefix web/frontend run build:pages` (Tailwind
3, matching the Play CDN they were written for; see
`web/frontend/tailwind.pages.config.cjs`). Rebuild it after changing classes
in a template.

The map and favorites view is the SolidJS app in `web/frontend/src/`:
`main.tsx` mounts `App.tsx`; `store/` holds app state and routing,
`components/` the views, and `lib/` the map engine (`mapEngine.js`),
forecast bundle reader, and charts. `app_shell.html` passes it initial
settings in `window.__OPENSWELLS_CONFIG__`. The spot and buoy detail panels
fetch `/api/detail/...`; "full forecast" opens the server-rendered page in an
iframe.

`npm --prefix web/frontend run build` writes to `web/static/dist/` and
`web/static/pages.css` (the output is committed), and the Go binary embeds it via `go:embed`, so
production needs no Node.js. Rebuild after any frontend change.
`webstatic.FrontendAssets` reads Vite's `manifest.json` to find the hashed
entry files. For frontend work, `npm --prefix web/frontend run dev` serves on
port 5173 and proxies API and data paths to the Go server on 8081.

### How forecast data reaches the browser

The pipeline publishes each run into `FORECAST_DIR`
(`/var/lib/open-swells/forecast`). Additional models such as SFNO live in
`FORECAST_DIR/models/<id>/` with the same file format and are selected with
`?model=<id>`. The app never computes forecasts itself. It uses the files in
two ways:

- **Served directly** under `/static/`. The map reads `metadata.json`, then
  fetches swell, wind and NWPS bundles (`*.bin`) an hour at a time with HTTP
  Range requests, heatmap images and `tides.json`. Bundle names include the
  run, so their URLs can be cached.
- **Read by the server.** Spot pages, the landing page, region pages,
  `/api/spots/:slug` and `/api/detail/spot/...` sample a spot's series from
  `spot_forecasts.json.gz`, falling back to the coarse swell bundle. The
  server then classifies conditions, adds tides from `spot_tides.json.gz`, and
  renders HTML or JSON.

Some data comes from upstream instead: buoy observations from NDBC
`realtime2`, buoy forecasts from the NOMADS GFS-Wave station bulletins
(cached for 3h), NWS surf zone forecasts, and NOAA ENSO indices.

The app writes `spot_forecast_history.json.gz` beside the forecast directory
(not inside it, so it isn't served or overwritten by a publish). It keeps
about a day on each side of the latest run's start, so day views can show
today's hours from before the current run. Deleting it is safe; day views are
partial until the next run or two arrive.

### Configuration

Config is read from the process environment, then
`$OPENSWELLS_CONFIG_DIR/open-swells-app.env`; the environment wins. All are
optional.

| Env var | Default | Purpose |
| --- | --- | --- |
| `OPENSWELLS_CONFIG_DIR` | `/etc/open-swells` | Holds `open-swells-app.env` and `firebase.json` |
| `OPENSWELLS_DATA_DIR` | `/var/lib/open-swells` | Holds the database, `forecast/` and the spot forecast history |
| `FIREBASE_CREDENTIALS` | `$OPENSWELLS_CONFIG_DIR/firebase.json` if present | Firebase service account key |
| `PORT` | `8081` | Listen port |
| `DB_PATH` | `$OPENSWELLS_DATA_DIR/main.db` | SQLite database (created automatically) |
| `ANALYTICS` | off | `on` records first-party product analytics (cookieless, no device storage, random per-session ids, so no consent banner is needed; query with `ops/metrics.sql`). Off by default: nothing is recorded and pages do not load the beacon script |
| `ANALYTICS_DB_PATH` | `$OPENSWELLS_DATA_DIR/analytics.db` | Where analytics are stored when `ANALYTICS=on`; always a separate file from `main.db` |
| `ANALYTICS_RETENTION_DAYS` | `400` | Analytics events older than this are deleted daily |
| `EVENTS_RATE_LIMIT_RPM` / `EVENTS_RATE_LIMIT_BURST` | `60` / `30` | Per-IP limit on analytics beacons (`POST /api/e`) |
| `FORECAST_DIR` | `$OPENSWELLS_DATA_DIR/forecast` | Published forecast products |
| `SPOTS_PATH` | `./data/spots.json` | Surf spot reference data |
| `LAND_PATH` | `./data/land_10m.bin.gz` | Land polygons for share cards; without them cards have no land |
| `TEMPLATE_DIR` | `./web/templates` | Page and component templates |
| `SURF_ZONE_STATES` | `ca` | Comma-separated states to fetch NWS surf zone forecasts for |
| `SITE_URL` | `https://openswells.com` | Origin for canonical URLs, Open Graph, robots.txt and sitemaps |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Comma-separated reverse proxy IPs |
| `GIN_MODE` | `release` | Set `debug` for verbose gin output |
| `RATE_LIMIT_RPM` / `_BURST` | `120` / `30` | Per-client limit for dynamic pages and APIs |
| `STATIC_RATE_LIMIT_RPM` / `_BURST` | `600` / `100` | Per-client limit for static data |
| `EXPENSIVE_RATE_LIMIT_RPM` / `_BURST` | `12` / `4` | Per-client limit for forecast and upstream-backed routes |
| `SUMMARY_RATE_LIMIT_RPM` / `_BURST` | `6` / `2` | Per-client limit for forecast summaries |
| `USER_RATE_LIMIT_RPM` / `_BURST` | `30` / `10` | Per-user limit for authenticated routes |
| `RATE_LIMIT_MAX_CLIENTS` | `10000` | Maximum in-memory client buckets |
| `EXPENSIVE_MAX_CONCURRENT` | `16` | Maximum simultaneous forecast/upstream requests |
| `SUMMARY_MAX_CONCURRENT` | `4` | Maximum simultaneous forecast-summary builds |
| `GUEST_SUMMARY_MAX_CONCURRENT` | `2` | Maximum simultaneous signed-out (`/forecast-summary/guest`) builds |

`app/.env` holds only `SERVER_IP` for deploys.

### Authentication

The browser signs in with Firebase (`web/static/firebase-auth.js`) and sends
the ID token as `Authorization: Bearer`. The server verifies it and takes the
uid only from the token. Google sign-in uses the site's own origin as
Firebase's `authDomain`, and the app proxies `/__/auth/` to Firebase Hosting,
which keeps redirect state first-party on mobile browsers. For a new
hostname:

1. Add it under Firebase Console → Authentication → Settings → Authorized
   domains.
2. Add `https://YOUR_DOMAIN/__/auth/handler` as an authorized redirect URI
   for the web client's Google OAuth credentials.
3. Route `/__/auth/` to this app in the reverse proxy, without rewriting it.

### Mobile app API

The mobile app ([`../mobile`](../mobile/README.md)) uses the map's own
routes plus JSON versions of what the pages render
(`server/mobile_api.go`): `/api/spot-report/<spot>` and
`/api/buoy-report/<station>` (a place's current report, for the map
cards) and `/api/favorites/summary?tz=<zone>` (the favorites page's data;
same auth and rate limits as `/forecast-summary`). It shows the spot,
buoy and beach pages in a WebView in their embedded mode by setting
`window.OpenSwellsApp` before the page loads.

### Server setup

Routine deploys are covered in [DEPLOYING.md](../DEPLOYING.md).
`ops/deploy.sh` runs the frontend and Go tests, builds the frontend, rsyncs
`app/` to `/opt/open-swells-app`, builds there (the server needs Go and
`curl`), restarts `open-swells-app`, and waits for `/healthz`. It does not
install or modify the systemd unit. The module pins `toolchain go1.27.4`, so
an older Go on the server may need outbound access to download it.

One-time setup, as root:

```sh
useradd --system --home-dir /var/lib/open-swells --shell /usr/sbin/nologin openswells
install -d -o root -g openswells -m 0750 /etc/open-swells
install -d -o openswells -g openswells -m 0750 /var/lib/open-swells /var/lib/open-swells/forecast
install -o root -g openswells -m 0640 /path/to/firebase.json /etc/open-swells/firebase.json
install -o root -g root -m 0644 ops/systemd/open-swells-app.service /etc/systemd/system/open-swells-app.service
```

Create `/etc/open-swells/open-swells-app.env` (mode `0640`,
`root:openswells`) with at least:

```sh
PORT=8081
TRUSTED_PROXIES=127.0.0.1,::1
```

Then `systemctl daemon-reload` and deploy. The app's user needs write access
to the forecast directory (it writes cached `.gz` siblings) and to
`/var/lib/open-swells`. Deploy overrides: `DEPLOY_USER`, `DEPLOY_DIR`,
`APP_NAME`, `APP_USER`.

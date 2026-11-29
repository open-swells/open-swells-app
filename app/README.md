<!-- <p align="center">
  <img src="https://github.com/evancoons22/go-mb-surf/blob/main/surf4.png?raw=true" width="300"/>
</p>
-->
## OpenSwells

### Overview

**[OpenSwells](https://go-surf-app-438594f906bc.herokuapp.com/)** is a free, open-source **surf report** and **16 day swell forecast from 5,800+ locations**. Reports and forecasts are from the [The Environmental Modeling Center Operational Wave Models](https://polar.ncep.noaa.gov/waves/index.php).
New forecasts are received every 6 hours. 

### Previously

This project was previously a 3 day forecast for my local beach using an LSTM network, and later graph neural networks ([site](https://go-ml-surf-forecast.onrender.com/), [github](https://github.com/evancoons22/nbdc-buoy-data)). I have since expanded it to include a 16 days forecast for 5,800+ locations thanks to Environmental Modeling Center and NOAA.

### Running the App

You can run this app locally from the `app/` directory of the monorepo.

1. clone repo, then once: `sudo ops/setup-dirs.sh` (creates
   `/etc/open-swells` and `/var/lib/open-swells`; see
   [Data and config layout](../README.md#data-and-config-layout))
2. fill `/var/lib/open-swells/forecast`: `pipeline/run.sh --local`
   (after `uv sync` in `pipeline/`; add `--limit 6` for a quick run), or
   copy production's with `app/ops/sync-forecast.sh`
3. `cd app && go run ./server`
4. go to localhost:8081

The app uses the same paths as in production: its database is
`/var/lib/open-swells/main.db` and its config is
`/etc/open-swells/open-swells-app.env` (optional; the process environment
wins over it). `app/.env` only holds `SERVER_IP` for deploys.

This runs without Firebase credentials: forecasts, the map, spot and buoy
pages all work, but sign-in and favorites are disabled (`/favorites` and the
per-user APIs return 503). To enable them, put a Firebase service account
key at `/etc/open-swells/firebase.json` (or point `FIREBASE_CREDENTIALS` at
one).

Configuration (all optional):

| Env var | Default | Purpose |
| --- | --- | --- |
| `OPENSWELLS_CONFIG_DIR` | `/etc/open-swells` | Holds `open-swells-app.env` (read at startup) and `firebase.json` |
| `OPENSWELLS_DATA_DIR` | `/var/lib/open-swells` | Holds the database, `forecast/` and the spot forecast history |
| `FIREBASE_CREDENTIALS` | `$OPENSWELLS_CONFIG_DIR/firebase.json` if it exists | Path to the Firebase service account key; with none, the app runs without sign-in and favorites |
| `PORT` | `8081` | Listen port |
| `DB_PATH` | `$OPENSWELLS_DATA_DIR/main.db` | SQLite database path (created automatically; see `ops/migrations/001_initial.sql`) |
| `FORECAST_DIR` | `$OPENSWELLS_DATA_DIR/forecast` | Generated forecast bundles, heatmap images, tide, and metadata files |
| `SPOTS_PATH` | `./data/spots.json` | Tracked surf-spot reference data |
| `LAND_PATH` | `./data/land_10m.bin.gz` | Natural Earth 1:10m land polygons drawn on the share cards (built by `ops/build-land.py`); without it cards have no land |
| `TEMPLATE_DIR` | `./web/templates` | Go HTML page and component templates |
| `SITE_URL` | `https://openswells.com` | Public origin used for canonical URLs, Open Graph metadata, robots.txt, and sitemaps |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Comma-separated reverse proxy IPs |
| `GIN_MODE` | `release` | Set `debug` for verbose gin output |
| `RATE_LIMIT_RPM` / `RATE_LIMIT_BURST` | `120` / `30` | Per-client limit for dynamic pages and APIs |
| `STATIC_RATE_LIMIT_RPM` / `STATIC_RATE_LIMIT_BURST` | `600` / `100` | Per-client limit for generated static data |
| `EXPENSIVE_RATE_LIMIT_RPM` / `EXPENSIVE_RATE_LIMIT_BURST` | `12` / `4` | Per-client limit for forecast and upstream-backed routes |
| `SUMMARY_RATE_LIMIT_RPM` / `SUMMARY_RATE_LIMIT_BURST` | `6` / `2` | Per-client limit for forecast-summary generation |
| `USER_RATE_LIMIT_RPM` / `USER_RATE_LIMIT_BURST` | `30` / `10` | Per-user limit for authenticated routes |
| `RATE_LIMIT_MAX_CLIENTS` | `10000` | Maximum in-memory client buckets |
| `EXPENSIVE_MAX_CONCURRENT` | `16` | Maximum simultaneous upstream/forecast requests |
| `SUMMARY_MAX_CONCURRENT` | `4` | Maximum simultaneous forecast-summary builds |

Pages for search and sharing:

- `/surf-forecasts` and `/surf-forecasts/<country>/<region>/...` are hub
  pages built from each spot's `region`, listing sub-regions and spots
  with the current conditions. Regions with fewer than 3 spots render but
  are `noindex` and left out of the sitemap.
- Spot pages carry generated text (`server/spot_text.go`) written from the
  spot's exposure and forecast.
- `/surf-spots/<id>/card.jpg` and `/surf-forecasts/.../card.jpg` are
  1200x630 Open Graph images: the current swell heatmap around the place,
  with land drawn over it. A spot's card has no text, just the swells
  arriving at the beach drawn as the exposure map draws them; a region's
  adds a panel with its name. `/surf-spots/<id>/heatmap.png` serves a crop
  of the current swell heatmap around a spot.
- Sitemap entries carry `lastmod`: the current run's publish time.

The region pages read a snapshot of every spot's current hour and week,
rebuilt in the background on each new run and each hour (about 10 s of one
core).

`GET /healthz` returns 200 when the database is reachable and the contour
data is fresh (<24h), 503 otherwise — point uptime monitoring at it.

`/var/lib/open-swells/forecast` contains generated forecast products. For
local development it is populated by `../pipeline/run.sh --local`; in
production, the pipeline on the forecast host delivers those files to the
same path over rsync. They are served to the browser under the `/static/`
URL path.

The app writes `spot_forecast_history.json.gz` beside (not inside) the
forecast directory, in `/var/lib/open-swells/`, so it isn't served or
touched by the pipeline's publish. It holds a day either side of the latest
run's start, and fills in today's hours before the current run began. The
app's user needs write access there; deleting it is safe (day views are
then partial until the next run or two arrive).

Per-user endpoints (`/api/favorites`, `/api/favorites/summary`,
`/forecast-summary`) require a Firebase ID token in the
`Authorization: Bearer` header; the uid is always derived from the verified
token.

The mobile app ([`../mobile`](../mobile/README.md)) uses the map's own
routes plus JSON versions of what the pages render
(`server/mobile_api.go`): `/api/spot-report/<spot>` and
`/api/buoy-report/<station>` (a place's current report, for the map
cards) and `/api/favorites/summary?tz=<zone>` (the favorites page's data;
same limits as `/forecast-summary`). It shows the spot, buoy and beach
pages in a WebView in their embedded mode: it sets `window.OpenSwellsApp`
before the page loads, as the map's iframe is detected by
`window.self !== window.top`.

Google sign-in uses the current site origin as Firebase's `authDomain`. The
app transparently proxies `/__/auth/` to the project's Firebase Hosting auth
helper, which keeps mobile redirect state first-party in browsers that block
third-party storage. Before deploying a new hostname:

1. Add the exact hostname under Firebase Console → Authentication → Settings
   → Authorized domains.
2. Add `https://YOUR_DOMAIN/__/auth/handler` as an authorized redirect URI for
   the web client's Google OAuth credentials in Google Cloud Console.
3. Keep `/__/auth/` routed to this Go application in the reverse proxy; do not
   redirect or rewrite that path.

### Deploying to Linux

`ops/deploy.sh` (or `./deploy.sh app` from the repository root) deploys
the contents of `app/` to `/opt/open-swells-app` over SSH, builds it on
the server, and restarts the existing `open-swells-app` systemd service. The
tracked `ops/systemd/open-swells-app.service` file is provided for initial
server setup;
routine deployments do not install or modify the service definition.
The server must have `curl` installed. After restarting, deployment pauses for
one second, then waits for
`/healthz` to return HTTP 200 before checking the embedded Firebase asset.
It makes up to 60 health requests, with a five-second timeout per request and
a one-second pause between attempts. Failed checks exit with an error and
print systemd status and recent service logs.

One-time server setup (run as root):

```sh
useradd --system --home-dir /var/lib/open-swells --shell /usr/sbin/nologin openswells
install -d -o root -g openswells -m 0750 /etc/open-swells
install -d -o openswells -g openswells -m 0750 /var/lib/open-swells /var/lib/open-swells/forecast
install -o root -g openswells -m 0640 /path/to/firebase.json /etc/open-swells/firebase.json
install -o root -g root -m 0644 ops/systemd/open-swells-app.service /etc/systemd/system/open-swells-app.service
```

Create `/etc/open-swells/open-swells-app.env` with mode `0640`, owned by
`root:openswells`:

```sh
PORT=8081
TRUSTED_PROXIES=127.0.0.1,::1
```

The database, forecasts and Firebase key are found at their standard paths
(`/var/lib/open-swells/main.db`, `/var/lib/open-swells/forecast`,
`/etc/open-swells/firebase.json`) without being listed; existing files that
still set `DB_PATH`, `FORECAST_DIR` or `FIREBASE_CREDENTIALS` to those paths
keep working.

Then run `systemctl daemon-reload` and deploy. The forecast producer should
write to `/var/lib/open-swells/forecast`; the application account needs write
access there because it creates cached `.gz` siblings.

Add the server IP to `app/.env`:

```sh
SERVER_IP=203.0.113.10
```

Then run:

```sh
./ops/deploy.sh
```

Optional overrides:

```sh
DEPLOY_USER=root DEPLOY_DIR=/opt/open-swells-app APP_NAME=open-swells-app APP_USER=openswells ./ops/deploy.sh
```

The server must have Go installed. The module pins `toolchain go1.27.4` (and
`ops/deploy.sh` enforces it at build time) to pick up a net/http security fix;
Go's automatic toolchain download may need outbound access if the installed
Go is older. Server configuration, Firebase credentials, SQLite state, and
forecast data live outside the deploy directory and remain unchanged.

### Resources and Tools
- [htmx](https://htmx.org/)
- [tailwindcss](https://tailwindcss.com/)
- [golang](https://golang.org/)
- [gin-gonic](https://github.com/gin-gonic/gin)
- [leafletjs](https://leafletjs.com/) (maps)
- [d3js](https://d3js.org/) (charts)
- [EMC Operational Wave Models](https://polar.ncep.noaa.gov/waves/index.php)

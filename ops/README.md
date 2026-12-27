## ops

Machine setup scripts shared by the app and the pipeline, and the directory
layout they create.

### Data and config layout

Config and data live outside the git checkout. The checkout holds only code
and tracked reference data like `spots.json`.

```
/etc/open-swells/                     $OPENSWELLS_CONFIG_DIR
  open-swells-app.env                 app runtime config (PORT, SITE_URL, ...)
  open-swells-pipeline.env            pipeline runtime config (TIDE_STATIONS, ...)
  firebase.json                       Firebase service account key (app; optional)
/var/lib/open-swells/                 $OPENSWELLS_DATA_DIR
  main.db                             app: SQLite (users, favorites, stations, surf zones)
  analytics.db                        app: SQLite, first-party analytics events only (ANALYTICS=on)
                                      (kept apart from main.db; see app/ops/metrics.sql)
  spot_forecast_history.json.gz       app: recent spot forecasts for day views
  forecast/                           published forecast products: the app serves them,
                                      the pipeline publishes into them
  forecast/models/sfno/               OpenSwells SFNO published forecast products
  pipeline/work/                      pipeline: GRIBs and products before publish (emptied each run)
  pipeline/logs/                      pipeline: grib-run.log, gfs_wave_contours.log
  pipeline/tide-cache/                pipeline: same-day NOAA/FES tide predictions
  reference/fes2022/                  FES2022 tide atlas (licensed; never published)
  reference/gshhg/                    GSHHG shoreline for spot_facing.py
  reference/sfno/                     SFNO checkpoint + static tensors (best.pt, static.npy,
                                      ocean_mask.npy, lat.npy, lon.npy; never published)
```

The app reads `/var/lib/open-swells/forecast` without any configuration.

Set `OPENSWELLS_DATA_DIR` or `OPENSWELLS_CONFIG_DIR` to move a whole tree
(for example to a bigger disk); single-path overrides such as `DB_PATH`,
`FORECAST_DIR` and `FIREBASE_CREDENTIALS` still work but are rarely needed.

### `setup-dirs.sh`

Creates `/etc/open-swells` and `/var/lib/open-swells`, owned by you. Run it
once per machine:

```sh
sudo ops/setup-dirs.sh            # dev machine
ssh <pipeline-host> 'sudo bash -s <user>' < ops/setup-dirs.sh
```

### `migrate-legacy-layout.sh`

Moves a checkout from the old layout (`app/main.db`, `app/data/forecast`,
`pipeline/.env`, `pipeline/files`, `pipeline/logs`, `~/.cache/openswells-*`)
into the current one. It moves everything it finds into place without
overwriting anything, writes the env files to `/etc/open-swells` with the
now-derived path settings dropped, and repoints the FES2022 config at the
moved atlas.

The user database is the exception: it is copied, never moved or modified,
only while nothing has it open (stop the app first), and the copy is checked
by SHA-256. Delete the original yourself once the app runs well. The app also
refuses to start if it would create a new, empty database while an old
`./main.db` is still beside it.

```sh
# dev machine, from the repository root
sudo ops/migrate-legacy-layout.sh --app app --pipeline pipeline
# pipeline host (pipeline deploys refuse to run until this is done)
scp ops/setup-dirs.sh ops/migrate-legacy-layout.sh <pipeline-host>:/tmp/
ssh -t <pipeline-host> 'sudo bash /tmp/migrate-legacy-layout.sh --pipeline <pipeline-dir>'
```

The app server already keeps its data in `/var/lib/open-swells` and its
config in `/etc/open-swells`, so it needs no migration.

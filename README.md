<h2 align="center">
  <a href="https://openswells.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="brand/readme/openswells-white.svg">
      <img src="brand/readme/openswells-black.svg" alt="OpenSwells" height="57">
    </picture>
  </a>
</h2>

Free, open-source surf reports and 16-day swell forecasts at
[openswells.com](https://openswells.com).

| Directory | What it is |
| --- | --- |
| [`app/`](app/README.md) | Go web app (server, templates, spot data) |
| [`mobile/`](mobile/README.md) | iOS/Android app (Expo + MapLibre) on the same server |
| [`pipeline/`](pipeline/README.md) | Python GFS-Wave/NWPS forecast pipeline |
| [`brand/`](brand/README.md) | Logos, patterns and style sheet |
| [`research/`](research/README.md) | Training and evaluation for our own wave forecast model, live on the site as OpenSwells SFNO |
| [`ops/`](ops/README.md) | Machine setup and layout migration scripts |

## Setup

You need Go, [uv](https://docs.astral.sh/uv/) and `rsync`. From the
repository root:

```sh
# Create the config and data directories (once)
sudo ops/setup-dirs.sh
# Build the first 6 forecast hours
uv sync --project pipeline && pipeline/run.sh --local --limit 6
# Serve http://localhost:8081
cd app && go run ./server
```

Drop `--limit 6` for the full 16-day forecast. See the
[app](app/README.md) and [pipeline](pipeline/README.md) READMEs for
configuration and development, and
[Data and config layout](ops/README.md#data-and-config-layout) for where
files live.

## License

Copyright 2023-2026 Evan Coons. Licensed under the
[Apache License 2.0](LICENSE); keep the [NOTICE](NOTICE) file with the code.
The OpenSwells name and logos aren't covered, so forks need their own
branding ([TRADEMARKS.md](TRADEMARKS.md)). Bundled fonts and external
datasets keep their own licenses.

## Screenshots

The [swell map](https://openswells.com/map):

![OpenSwells map of swell height off California, with surf spots and buoys](brand/readme/map.webp)

A [spot forecast](https://openswells.com/surf-spots/ocean-beach-usa-california-sf-marin):

![16-day surf forecast for Ocean Beach, San Francisco](brand/readme/spot-forecast.webp)

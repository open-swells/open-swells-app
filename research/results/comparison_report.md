# OpenSwells SFNO Evaluation Report

## 1. Operational NDBC Buoy Benchmark (GFS Forecast Winds vs NOAA GFS-Wave)

4 spring 2024 cycles (`2024-03-15`, `04-01`, `04-15`, `05-01` 00Z) across 40 nearshore NDBC wave buoys; zero ERA5 inputs at inference (GFS `f000` init + GFS 10 m forecast winds, 6–168h leads).

| Model | Resolution | Hs RMSE (m) | Hs Bias (m) | Hs Corr (r) | Tp RMSE (s) | Dp MAE (°) | <1m Bias (m) | <1m RMSE (m) | Pairs |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **NOAA GFS-Wave (0.5° baseline)** | 0.5° | **0.274** | **-0.020** | **0.788** | 3.03 | **28.7** | +0.047 | **0.225** | 2882 |
| NOAA GFS-Wave (1° baseline) | 1.0° | 0.305 | +0.047 | 0.758 | **2.93** | 32.2 | +0.111 | 0.253 | 2771 |
| **SFNO v3 (6yr 20ch 0.5°, s1→r4→r8)** | **0.5°** | **0.352** | **-0.040** | **0.732** | 3.10 | **36.6** | **+0.011** | **0.268** | 2620 |
| SFNO v2 (13yr 20ch 1°) | 1.0° | 0.459 | +0.208 | 0.679 | 2.95 | 44.6 | +0.267 | 0.421 | 2357 |
| SFNO v1 (2yr 8ch 1°) | 1.0° | 0.491 | +0.261 | 0.660 | 3.02 | 43.1 | +0.338 | 0.484 | 2357 |

### Operational NDBC Buoy Hs RMSE by Lead Time

| Lead | NOAA GFS-Wave 0.5° (m) | SFNO v3 0.5° (m) | SFNO v2 1° (m) | SFNO v1 1° (m) |
| ---: | ---: | ---: | ---: | ---: |
| 6h | 0.238 | 0.301 | 0.330 | 0.315 |
| 24h | 0.201 | **0.217** | 0.371 | 0.326 |
| 48h | 0.172 | **0.238** | 0.303 | 0.327 |
| 72h | 0.320 | **0.453** | 0.603 | 0.676 |
| 96h | 0.273 | **0.366** | 0.536 | 0.594 |
| 120h | 0.236 | **0.309** | 0.450 | 0.466 |
| 144h | 0.228 | **0.321** | 0.376 | 0.427 |
| 168h | 0.377 | **0.487** | 0.502 | 0.519 |

![NDBC Buoy Hs RMSE by Lead Time](buoy_hs_rmse_by_lead.svg)

## 2. Held-Out 2024 ERA5 Multi-Day Rollout Skill (Global vs Coastal)

| Run | 24h Global Hs | 24h Coastal Hs | 168h (7d) Global Hs | 168h (7d) Coastal Hs | 240h (10d) Coastal Hs | 384h (16d) Coastal Hs | 168h Coastal Tp | 168h Coastal Dp MAE |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SFNO v1 (2yr 8ch 1°, Stage 1) | 0.132m | 0.132m | 0.359m | 0.361m | — | — | 2.05s | 19.9° |
| SFNO v1 (2yr 8ch 1°, Stage 2) | 0.122m | 0.122m | 0.188m | 0.201m | — | — | 1.33s | 11.2° |
| SFNO v2 (13yr 20ch 1°, Stage 1) | 0.138m | 0.152m | 0.762m | 0.683m | — | — | 2.86s | 18.1° |
| SFNO v2 (13yr 20ch 1°, Stage 2) | 0.101m | 0.104m | 0.195m | 0.193m | — | — | 1.37s | 9.6° |
| SFNO v3 (6yr 20ch 0.5°, Stage 1) | 0.165m | 0.161m | 0.720m | 0.598m | 0.746m | — | 2.91s | 21.6° |
| SFNO v3 (6yr 20ch 0.5°, Stage 2 r4) | 0.106m | 0.115m | 0.194m | 0.193m | 0.228m | — | 1.49s | 12.8° |
| **SFNO v3 (6yr 20ch 0.5°, Stage 3 r8)** | **0.108m** | **0.116m** | **0.180m** | **0.181m** | **0.214m** | **0.260m** | **1.49s** | **12.8°** |

Raw JSON metrics and training histories are archived in `research/results/run3_sfno_0p5deg_v3/`.

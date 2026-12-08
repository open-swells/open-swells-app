# OpenSwells SFNO Evaluation Report

## 1. Operational NDBC Buoy Benchmark (GFS Forecast Winds vs NOAA GFS-Wave)

| Model | Hs RMSE (m) | Hs Bias (m) | Hs Corr (r) | Tp RMSE (s) | Dp MAE (°) | Pairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **NOAA GFS-Wave (1° baseline)** | 0.305 | +0.047 | 0.758 | 2.93 | 32.2 | 2771 |
| SFNO v1 (2yr 8ch) | 0.491 | +0.261 | 0.660 | 3.02 | 43.1 | 2357 |
| SFNO v2 (13yr 20ch) | 0.459 | +0.208 | 0.679 | 2.95 | 44.6 | 2357 |

| Lead | NOAA GFS-Wave (m) | SFNO v1 (2yr 8ch) (m) | SFNO v2 (13yr 20ch) (m) |
| ---: | ---: | ---: | ---: |
| 6h | 0.276 | 0.315 | 0.330 |
| 24h | 0.232 | 0.326 | 0.371 |
| 48h | 0.210 | 0.327 | 0.303 |
| 72h | 0.336 | 0.676 | 0.603 |
| 96h | 0.301 | 0.594 | 0.536 |
| 120h | 0.268 | 0.466 | 0.450 |
| 144h | 0.266 | 0.427 | 0.376 |
| 168h | 0.407 | 0.519 | 0.502 |

![NDBC Buoy Hs RMSE by Lead Time](buoy_hs_rmse_by_lead.svg)

## 2. Held-Out ERA5 7-Day Rollout Skill (Global vs Coastal)

| Run | 24h Global Hs | 24h Coastal Hs | 168h Global Hs | 168h Coastal Hs | 168h Coastal Tp | 168h Coastal Dp MAE |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SFNO v1 (2yr 8ch) (Stage 1) | 0.132m | 0.132m | 0.359m | 0.361m | 2.05s | 19.9° |
| **SFNO v1 (2yr 8ch) (Stage 2)** | 0.122m | 0.122m | 0.188m | 0.201m | 1.33s | 11.2° |
| SFNO v2 (13yr 20ch) (Stage 1) | 0.138m | 0.152m | 0.762m | 0.683m | 2.86s | 18.1° |
| **SFNO v2 (13yr 20ch) (Stage 2)** | 0.101m | 0.104m | 0.195m | 0.193m | 1.37s | 9.6° |


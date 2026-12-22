# OpenSwells SFNO v3 Plan & Log

Plan, design rationale, compute budget, and experiment log for **OpenSwells SFNO v3** — upgrading from v2's 1.0° 20-channel multi-swell model to a **0.5° native-wave-resolution**, nearshore-aware, 10–16 day forecast model.

---

## 1. Motivation: Diagnosing SFNO v2

SFNO v2 (`sfno_1deg_v2_parts_r4`, 18.3M params, 1.0°, 20-ch multi-swell, 13 yrs train) showed strong ERA5-wind 7-day rollout skill (`0.195m` global / `0.193m` coastal Hs RMSE at 168h, `9.6°` coastal Dp MAE), but still trailed NOAA GFS-Wave in the operational NDBC buoy benchmark (`0.459m` vs `0.305m` Hs RMSE; see [comparison_report.md](../results/comparison_report.md)):

1. **Spatial granularity (1.0° ≈ 111 km):** Coastlines, islands, headlands, and continental shelves are severely blurred at 1°, leaving many surf spots 30–100 km from the nearest wet cell.
2. **Nearshore `<1m` positive bias (+0.27m in v2):**
   - Static coastal context in v2 used an isotropic 5×5 `open_water_frac`, which cannot distinguish *which* swell directions are shadowed by land.
   - `CoastalRefinementHead` only saw `(delta, static)` — not the incoming wave state or target wind.
   - ERA5 populates weak wind-sea (`hw`/`pw`) and secondary swell partitions (`h2`/`h3`) almost everywhere, while GFS-Wave f000 leaves calm ocean cells `NaN` (encoded as `0.0` operationally), creating a domain shift at initialization.
3. **Forecast length (7 days → 10–16 days):** v2 was only fine-tuned with 4-step (24h) rollouts and constant wind noise, leaving a Day-3 RMSE bump and unverified skill past 168h.

---

## 2. v3 Design Upgrades

### A. Spatial & Temporal Granularity
- **0.5° global grid (`360×720`, ~55 km):** Matches ERA5's native ECWAM wave resolution (ARCO-ERA5 interpolates the native 0.5° wave model onto the 0.25° atmospheric grid). Delivers 4× more cells than 1.0°, cuts spot-to-cell distance in half, and avoids 0.25°'s 16× storage / 25–35× SHT compute blow-up.
- **6-hourly step (`--step 6`):** Keeps 10-day (`240h`) rollouts at 40 steps and 16-day (`384h`) rollouts at 64 steps, avoiding the 2× error accumulation of 3-hourly rollouts over long leads.
- **0.25° (`720×1440`)** is supported by the same streaming prep, per-block checkpointing, and multi-resolution benchmark pipeline as a future v4 step if 0.5° beats GFS-Wave at buoys.

### B. Nearshore Handling
- **17-channel static coastal geometry (`--directional-sheltering --coastal-km 200`):**
  - Keeps v2's 8 base static channels (`lsm`, `log_depth`, `dist_to_coast`, `open_water_frac`, `grad_depth_lon`, `grad_depth_lat`, `cos_lat`, `sin_lat`).
  - Adds **8-compass directional open-water sheltering** (`shelter_n`, `shelter_ne`, `shelter_e`, `shelter_se`, `shelter_s`, `shelter_sw`, `shelter_w`, `shelter_nw`) integrated along ~250 km rays (periodic in longitude) so the model knows which swell bearings are blocked by islands or headlands.
  - Adds a smooth **shallow-shelf indicator** (`exp(-depth / 200m)` on ocean cells) highlighting shoaling/refraction zones.
  - Replaces the fixed 3-cell coastal loss band with a resolution-invariant **200 km** coastal mask.
- **State- & wind-conditioned `CoastalRefinementHeadV3` (`--coastal-head-v3`):**
  - 3-layer multi-scale dilated residual conv block (dilations `1, 2, 4` with GroupNorm + GELU, zero-initialized output projection) conditioned on `(delta_n, s_curr_n, f_next_n, static_n)`.
- **Bias & domain-shift mitigation:**
  - **Coastal-weighted Hs L1 term (`--hs-l1-weight 0.1`):** Suppresses calm-sea MSE over-prediction while preserving sharp swell peaks.
  - **GFS calm-sea dropout (`--calm-dropout-prob 0.35`):** Randomly zeros weak wind-sea (`hw < 0.30m`) and weak secondary/tertiary swell partitions (`h2, h3 < 0.25m`) in `state_prev`/`state_curr` during training to match GFS-Wave f000 initialization.

### C. Long-Range Forecast Length (10–16 Days / 240h–384h)
- **3-stage rollout curriculum:**
  1. **Stage 1 (`s1`):** 1-step (6h) pretraining (`12 epochs`, `lr=5e-4`, effective batch `8`).
  2. **Stage 2 (`r4`):** 4-step (24h) rollout fine-tuning (`6 epochs`, `train_stride=4`, `lr=1e-4`).
  3. **Stage 3 (`r8`):** 8-step (48h) gradient-checkpointed rollout fine-tuning (`4 epochs`, `train_stride=8`, `lr=5e-5`).
- **Lead-growing wind noise (`--wind-noise-growth 0.15`):** Scales wind forcing noise linearly with rollout step `k` so the model learns to damp unphysical wind-driven spikes as forecast wind uncertainty grows from Day 1 to Day 10+.
- **Extended verification:** Evaluate on held-out 2024 ERA5 out to `240h` (10d) and `384h` (16d), and benchmark operationally against NOAA GFS-Wave at NDBC buoys at matching 0.5° resolution.

### D. Training & Colab Efficiency
- **TF32 enabled on Ampere/Hopper (L4/A100/H100):** 2–4× faster fp32 `RealSHT`/`InverseRealSHT` and einsum layers with no accuracy loss.
- **Per-block gradient checkpointing (`--block-checkpoint`):** Cuts activation VRAM ~3× on 0.5°/0.25° grids.
- **Gradient accumulation (`--grad-accum`):** Keeps effective batch size `8` on smaller physical micro-batches (`batch_size=1..4`).
- **Safe SSD staging:** Automatically checks `/content` free space before copying packed `.npy` shards from Drive, falling back cleanly to Drive mmap if space is tight.

---

## 3. Dataset & Compute Budget (0.5° v3, 6-Year Train)

- **Splits:** Train `2017-01..2022-12` (6 yrs, ~8,760 steps), Val `2023-01..2023-12` (1 yr), Test `2024-01..2024-12` (1 yr).
- **Drive storage:** `~17.4 GB/yr` (20-ch wave + 3-ch forcing in `float16`) → **`~139 GB`** total under `/content/drive/MyDrive/openswells/data/packed/0.5deg_6h_parts_v3/`.

| Phase | Runtime | Est. Wall Time | Est. Compute Units |
| --- | --- | --- | --- |
| Data prep (`prep-yearly`, 2017–2024, 0.5°) | Colab CPU high-mem | ~4–5 hr | ~1–2 CU |
| Stage 1 (`s1`, 1-step, 12 ep) | L4 / A100 | ~7–10 hr / ~3.5–5 hr | ~30–45 CU / ~40–60 CU |
| Stage 2 (`r4`, 4-step, 6 ep) | L4 / A100 | ~3–4 hr / ~1.5–2 hr | ~12–18 CU / ~18–25 CU |
| Stage 3 (`r8`, 8-step, 4 ep) | L4 / A100 | ~2–3 hr / ~1–1.5 hr | ~8–14 CU / ~12–18 CU |
| 10d–16d ERA5 eval + NDBC buoy benchmark | L4 / A100 | 5–15 min | ~0.5–2 CU |
| **Total** | **L4 / A100** | **~13–18 hr / ~6.5–9 hr (+ prep)** | **~55–80 CU / ~75–110 CU** |

*(Available balance at kickoff on 2026-12-15: `165.66 CU`.)*

---

## 4. Success Criteria (vs v2 & NOAA GFS-Wave)

Target gates before porting v3 (`CoastalRefinementHeadV3` + 0.5° grid) into `pipeline/sfno_model.py` and `pipeline/sfno_forecast.py`:

- **Operational NDBC buoy Hs RMSE:** Cut v2's `0.459m` significantly toward/below NOAA GFS-Wave (`0.305m`), and reduce `<1m` coastal bias from `+0.267m` to `< +0.10m`.
- **Nearshore direction & period:** Improve operational Dp MAE below v2's `44.6°` and keep Tp RMSE `≤ 2.95s`.
- **Long-lead stability (240h / 384h):** Smooth error growth on 2024 held-out ERA5 rollouts with no coastal ringing or energy blow-up past Day 7.

---

## 5. Runbook & Experiment Log

Full CLI commands live in Section 5 of [colab-sfno.md](colab-sfno.md).

| Date | Stage / Run | Config | Status / Result |
| --- | --- | --- | --- |
| 2026-12-15 | v3 Infrastructure | 17-ch coastal static, `CoastalRefinementHeadV3`, Hs L1, calm dropout, lead-growing wind noise, TF32, block ckpt, grad accum | Implemented & unit-tested in `research/` |
| 2026-12-17 | `prep-yearly` (`0.5deg_6h_parts_v3`) | 0.5° 6h, 2017–2024 (8 yrs, 20-ch + 17-ch static, 200 km coastal band), Colab CPU | **Complete** (`130 GB` in Drive, `360×720`, `170,689` ocean / `21,722` coastal cells, `norm_stats.json` + `meta.json` verified; `prep-v3` stopped). |
| 2026-12-20 | `sfno_0p5deg_v3_s1` | Stage 1: 0.5° 1-step, 8 ep (Ep 0–7), L4 (`2.73 CU/hr`), `batch=2x4`, `--v3` | **Complete.** `val_loss 0.641→0.4445` (Ep 6 `0.4450`, Ep 7 `0.4445` plateau), `val_hs 0.149→0.110m`, `coastal_hs 0.162→0.122m` (beats v2 final S1 `0.115m / 0.123m` at 4× res). |
| 2026-12-21 | `sfno_0p5deg_v3_r4` | Stage 2: 0.5° 4-step (24h) rollout, 4 ep, `train_stride=4`, `lr=1e-4`, `batch=2x4`, L4 | **Complete.** 2024 test (240h): `24h 0.109m` (coastal `0.117m`), `72h 0.159m`, `168h 0.271m` (coastal `0.235m`, **−52.5%** vs S1), `240h 0.336m` (coastal `0.273m`). |
| 2026-12-21 | `sfno_0p5deg_v3_r8` | Stage 3: 0.5° 8-step (48h) rollout, 3 ep, `train_stride=8`, `lr=5e-5`, `batch=2x4`, L4 | **Complete.** `val_loss 0.4187→0.4169`, `val_hs 0.103m`, `coastal_hs 0.112m`. 2024 16-day ERA5 test: **168h `0.180m` global / `0.181m` coastal** (beats v2 `0.195/0.193m` at 4× res), **240h (10d) `0.214m` coastal**, **384h (16d) `0.260m` coastal** (`1.89s` Tp, `18.1°` Dp). |
| 2026-12-21 | Operational NDBC Buoy Benchmark (`sfno_0p5deg_v3_r8`) | 0.5°, GFS f000 init + GFS forecast winds vs NOAA GFS-Wave (0.5°), 4 spring 2024 cycles × 40 NDBC buoys (2,620 pairs) | **Complete (`sfno-v3` stopped, `4.29 CU` left).** Overall Hs RMSE **`0.352m`** (vs v2 `0.459m`, **−23.3%**; GFS-Wave 0.5° `0.274m`), bias **`−0.040m`** (vs v2 `+0.208m`), **`<1m` coastal bias `+0.011m`** (vs v2 `+0.267m`, beats GFS-Wave `+0.047m`!), corr **`0.732`** (vs v2 `0.679`), Dp MAE **`36.6°`** (vs v2 `44.6°`, **−8.0°**), 24h Hs **`0.217m`** (vs v2 `0.371m`, **−41.4%**). Saved to `results/run3_sfno_0p5deg_v3/`. |

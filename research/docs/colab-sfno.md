# Training SFNO on Google Colab

End-to-end runbook for training and evaluating the PyTorch SFNO wave forecast
model (`openswells_research.sfno`) on Google Colab via `google-colab-cli`.

All persistent data and checkpoints live in Google Drive under
`/content/drive/MyDrive/openswells/`. Training runs stage packed `.npy` tensors
onto the Colab VM's local `/content/` SSD before starting so the GPU isn't
bottlenecked on Drive FUSE I/O.

## Prerequisites (one-time)

Install `google-colab-cli` with `keyrings.alt` (so OAuth tokens persist on
headless/SSH Linux machines) and sign in:

```sh
uv tool install --force --with keyrings.alt google-colab-cli
mkdir -p ~/.config/python_keyring && chmod 700 ~/.config/python_keyring
cat > ~/.config/python_keyring/keyringrc.cfg <<'EOF'
[backend]
default-keyring=keyrings.alt.file.PlaintextKeyring
EOF
chmod 600 ~/.config/python_keyring/keyringrc.cfg

colab usage   # authorizes once and prints your compute-unit balance
```

Push any local changes before launching a Colab session so the VM clones the
latest code:

```sh
git push -u origin <branch>
```

*(If the repository is private, replace `https://github.com/open-swells/open-swells-app.git`
below with `https://<GITHUB_TOKEN>@github.com/open-swells/open-swells-app.git`.)*

---

## 1. Data Prep (CPU Runtime, ~0.3 CU)

Pulls 1° 6-hourly ERA5 directly from Google Cloud Storage (`gs://gcp-public-data-arco-era5`),
coarsens in low-memory 8-step batches (<1 GB peak RAM on a 12 GB Colab CPU VM),
packs fast memory-mapped `.npy` arrays + coastal static features + normalization
stats, and fetches NDBC buoy observations.

By default `--mode prep` fetches only the 9 variables SFNO uses (`hs`, `tp`,
`dp`, `hw`, `pw`, `dw`, `u10`, `v10`, `siconc`). Pass `--all-vars` if you also
want the 9 swell partition fields. Already-fetched months are skipped on re-run.

```sh
colab new -s prep
colab drivemount -s prep

colab exec -s prep --timeout 0 <<'EOF'
!git clone --depth 1 -b forecast-training-deployment https://github.com/open-swells/open-swells-app.git /content/open-swells-app
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode prep \
  --train-range 2022-01:2023-12 \
  --val-range 2024-01:2024-06 \
  --test-range 2024-07:2024-12 \
  --ndbc-years 2024
EOF

colab stop -s prep
```

---

## 2. Training (L4 or A100 GPU, ~1.5–2.5 CU for 2022–2024)

Training has two stages:
1. **Stage 1 (`--rollout-steps 1`)**: fast single-step (6h) pretraining.
2. **Stage 2 (`--rollout-steps 4`)**: 24h autoregressive rollout fine-tuning from
   Stage 1's `best.pt`, stabilizing multi-day forecasts.

Both stages use `--coastal-weight 2.5` (upweighting nearshore ocean cells within
3 grid cells of land) and log both global `hs_rmse` and nearshore `coastal_hs`
every epoch. Checkpoints (`latest.pt`, `best.pt`, `history.jsonl`) are written
to Drive every epoch — if Colab disconnects, re-running the same command resumes
automatically from `latest.pt`.

```sh
colab new -s sfno --gpu L4     # or --gpu A100
colab drivemount -s sfno

# Stage 1: 1-step pretraining
colab exec -s sfno --timeout 0 <<'EOF'
!git clone --depth 1 -b forecast-training-deployment https://github.com/open-swells/open-swells-app.git /content/open-swells-app
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train \
  --run-name sfno_1deg_v1 \
  --epochs 20 \
  --batch-size 8 \
  --rollout-steps 1 \
  --coastal-weight 2.5
EOF

# Stage 2: 4-step (24h) autoregressive rollout fine-tuning
colab exec -s sfno --timeout 0 <<'EOF'
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train \
  --skip-install \
  --run-name sfno_1deg_v1_r4 \
  --rollout-steps 4 \
  --batch-size 4 \
  --lr 1e-4 \
  --epochs 10 \
  --coastal-weight 2.5 \
  --init-from /content/drive/MyDrive/openswells/runs/sfno_1deg_v1/best.pt
EOF
```

---

## 3. 7-Day Evaluation & Cleanup (<0.2 CU)

Evaluates global and coastal (`coastal_hs_rmse_m`, `coastal_tp_rmse_s`,
`coastal_dp_mae_deg`) error at every 6h lead time up to 168h on the held-out
`test` split, downloads the JSON report locally, and stops the VM:

```sh
colab exec -s sfno --timeout 0 <<'EOF'
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode eval \
  --skip-install \
  --run-name sfno_1deg_v1_r4 \
  --max-lead-hours 168
EOF

colab download sfno /content/drive/MyDrive/openswells/runs/sfno_1deg_v1_r4/eval_test.json ./eval_test.json
colab stop -s sfno
colab usage
```

---

## 4. Scaling to v2 Multi-Swell Partitions (`2010–2024`, ~12–20 CU)

v2 adds 3 swell partitions (`h1..3`, `p1..3`, `d1..3` → 20 wave channels) with
exact GPU-vectorized Hungarian matching loss (`partition_hungarian_mse`),
init-state & wind-forcing noise augmentation (`--init-noise-std 0.05`,
`--wind-noise-std 0.05`) for GFS-init robustness, and gradient-checkpointed
8-step (48h) rollout fine-tuning.

Pass `--local-era5` during `--mode prep` so raw monthly zarrs stay on `/content/`
SSD (avoiding Drive FUSE small-file bottlenecks) and only the compact packed
`.npy` files are copied to Drive (~55 GB for `2010–2024`, or ~30 GB for
`2016–2024` if Drive space is tighter):

```sh
# 1. Prep multi-swell 20-ch dataset on a CPU runtime:
python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode prep --partitions --local-era5 \
  --train-range 2010-01:2022-12 \
  --val-range 2023-01:2023-12 \
  --test-range 2024-01:2024-12

# 2. Stage 1 (1-step pretraining, 25 epochs) on L4/A100:
python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train --partitions \
  --run-name sfno_1deg_v2_parts \
  --epochs 25 --batch-size 8 --rollout-steps 1 \
  --coastal-weight 2.5 --init-noise-std 0.05 --wind-noise-std 0.05

# 3. Stage 2 (8-step / 48h gradient-checkpointed rollout fine-tuning):
python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train --skip-install --partitions \
  --run-name sfno_1deg_v2_parts_r8 \
  --rollout-steps 8 --batch-size 4 --lr 1e-4 --epochs 6 \
  --coastal-weight 2.5 --init-noise-std 0.05 --wind-noise-std 0.05 \
  --init-from /content/drive/MyDrive/openswells/runs/sfno_1deg_v2_parts/best.pt
```

### Generating Write-Up Comparison Reports
After downloading a run's `benchmark_gfs_vs_sfno_2024.json` and `stage*_eval.json`
into `research/results/<run>/`:

```sh
cd research
uv run python scripts/generate_writeup_report.py \
  --run "SFNO v1 (2yr)" results/run1_sfno_1deg \
  --run "SFNO v2 (13yr multi-swell)" results/run2_sfno_v2 \
  --out results/comparison_report.md
```

---

## 5. SFNO v3: 0.5° Native Wave Grid, Nearshore Sheltering & 10–16 Day Curriculum

`--v3` enables the v3 training preset on top of v2's 20-channel multi-swell partitions:
- **0.5° spatial grid (`360×720`, ~55 km)**: matches ERA5's native ECWAM wave resolution (4× more cells than 1°, cutting spot-to-cell distance in half without 0.25°'s 16× cost). `--resolution 0.25` is also supported.
- **17-channel nearshore static context (`--directional-sheltering --coastal-km 200`)**: adds 8-compass directional open-water sheltering (`N..NW`), a smooth shallow-shelf shoaling mask (`depth < 200 m`), and a physical 200 km coastal loss band.
- **State- & wind-conditioned `CoastalRefinementHeadV3` (`--coastal-head-v3`)**: multi-scale dilated residual head (dilations 1/2/4) that sees incoming swells, target wind, and directional sheltering.
- **Bias & long-lead stabilization**: coastal-weighted Hs L1 term (`--hs-l1-weight 0.1`), GFS calm-sea dropout (`--calm-dropout-prob 0.35`), lead-growing wind noise (`--wind-noise-growth 0.15`), TF32 acceleration on L4/A100, per-block gradient checkpointing (`--block-checkpoint`), and `--grad-accum`.

```sh
# 1. Resumable year-by-year 0.5° prep on CPU high-mem (~17.4 GB/yr -> ~139 GB for 2017–2024):
colab new -s prep-v3 --high-mem
colab drivemount -s prep-v3
colab exec -s prep-v3 --timeout 0 <<'EOF'
!git clone --depth 1 https://github.com/open-swells/open-swells-app.git /content/open-swells-app
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode prep-yearly --v3 --resolution 0.5 --step 6 --local-era5 \
  --train-range 2017-01:2022-12 \
  --val-range 2023-01:2023-12 \
  --test-range 2024-01:2024-12
EOF
colab stop -s prep-v3

# 2. 3-stage curriculum training on A100 (or L4 with --batch-size 2 --grad-accum 4):
colab new -s sfno-v3 --gpu A100
colab drivemount -s sfno-v3

# Stage 1: 1-step (6h) pretraining
colab exec -s sfno-v3 --timeout 0 <<'EOF'
!git clone --depth 1 https://github.com/open-swells/open-swells-app.git /content/open-swells-app
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train --v3 --resolution 0.5 \
  --run-name sfno_0p5deg_v3_s1 \
  --embed-dim 128 --num-layers 6 \
  --epochs 12 --batch-size 4 --grad-accum 2 --rollout-steps 1 --lr 5e-4
EOF

# Stage 2: 4-step (24h) rollout fine-tuning
colab exec -s sfno-v3 --timeout 0 <<'EOF'
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train --skip-install --v3 --resolution 0.5 \
  --run-name sfno_0p5deg_v3_r4 \
  --embed-dim 128 --num-layers 6 \
  --epochs 6 --batch-size 2 --grad-accum 4 --rollout-steps 4 --train-stride 4 --lr 1e-4 \
  --init-from /content/drive/MyDrive/openswells/runs/sfno_0p5deg_v3_s1/best.pt
EOF

# Stage 3: 8-step (48h) long-lead rollout fine-tuning (for 10–16 day stability)
colab exec -s sfno-v3 --timeout 0 <<'EOF'
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train --skip-install --v3 --resolution 0.5 \
  --run-name sfno_0p5deg_v3_r8 \
  --embed-dim 128 --num-layers 6 \
  --epochs 4 --batch-size 1 --grad-accum 8 --rollout-steps 8 --train-stride 8 --lr 5e-5 \
  --init-from /content/drive/MyDrive/openswells/runs/sfno_0p5deg_v3_r4/best.pt
EOF

# 3. 10-day (240h) / 16-day (384h) ERA5 eval + operational NDBC buoy benchmark:
colab exec -s sfno-v3 --timeout 0 <<'EOF'
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode eval --skip-install --v3 --resolution 0.5 \
  --run-name sfno_0p5deg_v3_r8 --max-lead-hours 240
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode benchmark --skip-install --v3 --resolution 0.5 \
  --run-name sfno_0p5deg_v3_r8 --max-lead-hours 240
EOF
colab stop -s sfno-v3
```

---

## Estimated Compute Units

| Phase | Runtime | Est. Wall Time | Est. Compute Units |
| --- | --- | --- | --- |
| Data prep (1°, 2022–2024, 9 vars) | CPU | ~1–2 hr | ~0.2 CU |
| Prototype train (1°, 2022–2023, Stage 1 + 2) | L4 / A100 | 15–25 min / 8–12 min | ~1.5–2.5 CU |
| Full 1° v2 train (2010–2022, Stage 1 + 2, measured) | T4 | ~16 hr | 23.1 CU |
| **0.5° v3 prep (2017–2024, 8 yrs, ~139 GB)** | CPU high-mem | ~4–5 hr | ~1–2 CU |
| **0.5° v3 train (6yr train, 3-stage s1→r4→r8)** | L4 / A100 | ~13–18 hr / ~6.5–9 hr | **~55–80 CU / ~75–110 CU** |
| **0.25° v3 train (3yr train, 2–3 stages, ~278 GB)** | A100 80GB | ~30–50 hr | **~350–600 CU** |
| 10–16 day eval + NDBC buoy benchmark | L4 / A100 | 5–15 min | ~0.5–2 CU |

## Troubleshooting

- **`SIGKILL (exit 9)` during `fetch-era5`:** Lower `--batch-steps` (e.g.
  `--batch-steps 4`) or start the prep VM with `colab new -s prep --high-mem`.
- **`colab exec` timeout:** Always pass `--timeout 0` for long fetch or training
  commands (the default idle-output timeout is 30 seconds).
- **Resuming after a Colab disconnect:** Re-run the exact same `--mode prep` or
  `--mode train` command — finished ERA5 months are skipped and training resumes
  from `latest.pt`.
- **Updating code on an existing VM:** Run `!git -C /content/open-swells-app pull`
  before calling `train_sfno.py --skip-install`.

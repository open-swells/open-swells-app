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

## 4. Scaling to the Full 2010–2025 Split (~10–18 CU)

Once the 2022–2024 prototype looks solid, expand the dataset (existing months
are skipped automatically) and train for 30 epochs:

```sh
# In a CPU prep session:
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode prep \
  --train-range 2010-01:2022-12 \
  --val-range 2023-01:2023-12 \
  --test-range 2024-01:2025-12 \
  --ndbc-years 2021-2025

# In an L4 or A100 session:
!python3 /content/open-swells-app/research/colab/train_sfno.py \
  --mode train \
  --run-name sfno_1deg_full \
  --epochs 30 --batch-size 8 --rollout-steps 1 --coastal-weight 2.5
```

---

## Estimated Compute Units

| Phase | Runtime | Est. Wall Time | Est. Compute Units |
| --- | --- | --- | --- |
| Data prep (2022–2024, 9 vars) | CPU | ~1–2 hr | ~0.2 CU |
| Prototype train (2022–2023, Stage 1 + 2) | L4 / A100 | 15–25 min / 8–12 min | ~1.5–2.5 CU |
| Full 1° train (2010–2022, Stage 1 + 2) | L4 / A100 | 2–3 hr / 1–1.5 hr | ~10–18 CU |
| 7-day test evaluation | L4 / A100 | <2 min | <0.2 CU |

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

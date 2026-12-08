#!/usr/bin/env python3
"""Generate publication-ready Markdown tables and SVG charts comparing SFNO runs vs GFS-Wave.

Usage:
    cd research
    uv run python scripts/generate_writeup_report.py \
      --run "SFNO v1 (2yr)" results/run1_sfno_1deg \
      --out results/run1_sfno_1deg/report.md

    # Compare multiple runs (e.g. v1 vs v2 multi-swell):
    uv run python scripts/generate_writeup_report.py \
      --run "SFNO v1 (2yr)" results/run1_sfno_1deg \
      --run "SFNO v2 (13yr multi-swell)" results/run2_sfno_v2 \
      --out results/comparison_report.md
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

COLORS = ("#2563eb", "#059669", "#d97706", "#dc2626", "#7c3aed")


def _load_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def _svg_line_chart(
    title: str,
    y_label: str,
    x_label: str,
    xs: list[int],
    series: list[tuple[str, list[float], str, str]],
    y_max: float,
    x_ticks: list[tuple[int, str]],
    y_ticks: list[float],
) -> str:
    w, h, pl, pr, pt, pb = 700, 260, 56, 20, 34, 42
    lines = [
        (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" '
            'style="background:#ffffff;font-family:system-ui,-apple-system,sans-serif">'
        ),
        f'<text x="{pl}" y="20" font-size="14" font-weight="600" fill="#111827">{title}</text>',
    ]
    for yt in y_ticks:
        py = pt + (1.0 - yt / y_max) * (h - pt - pb)
        lines.append(
            f'<line x1="{pl}" y1="{py:.1f}" x2="{w - pr}" y2="{py:.1f}" '
            f'stroke="#e5e7eb" stroke-dasharray="3,3"/>'
        )
        lines.append(
            f'<text x="{pl - 8}" y="{py + 4:.1f}" text-anchor="end" font-size="11" '
            f'fill="#6b7280">{yt:g}</text>'
        )
    for xt, lbl in x_ticks:
        px = pl + (xt - xs[0]) / max(1, xs[-1] - xs[0]) * (w - pl - pr)
        lines.append(
            f'<line x1="{px:.1f}" y1="{pt}" x2="{px:.1f}" y2="{h - pb}" stroke="#f3f4f6"/>'
        )
        lines.append(
            f'<text x="{px:.1f}" y="{h - pb + 16}" text-anchor="middle" font-size="11" '
            f'fill="#6b7280">{lbl}</text>'
        )
    for _, ys, color, dash in series:
        pts = " ".join(
            f"{pl + (x - xs[0]) / max(1, xs[-1] - xs[0]) * (w - pl - pr):.1f},"
            f"{pt + (1.0 - min(y, y_max) / y_max) * (h - pt - pb):.1f}"
            for x, y in zip(xs, ys)
        )
        da = f' stroke-dasharray="{dash}"' if dash else ""
        lines.append(
            f'<polyline fill="none" stroke="{color}" stroke-width="2.2" points="{pts}"{da}/>'
        )
    # Legend in top-right
    lx = w - pr
    for name, _, color, dash in reversed(series):
        w_est = len(name) * 6.5 + 28
        lx -= w_est
        da = f' stroke-dasharray="{dash}"' if dash else ""
        lines.append(
            f'<line x1="{lx:.1f}" y1="16" x2="{lx + 16:.1f}" y2="16" '
            f'stroke="{color}" stroke-width="2.5"{da}/>'
        )
        lines.append(
            f'<text x="{lx + 20:.1f}" y="20" font-size="11" fill="#374151">{name}</text>'
        )
    lines.append(
        f'<text x="{w / 2:.1f}" y="{h - 6}" text-anchor="middle" font-size="11" '
        f'fill="#6b7280">{x_label}</text>'
    )
    lines.append(
        f'<text x="14" y="{(pt + h - pb) / 2:.1f}" text-anchor="middle" font-size="11" '
        f'fill="#6b7280" transform="rotate(-90 14 {(pt + h - pb) / 2:.1f})">{y_label}</text>'
    )
    lines.append("</svg>")
    return "\n".join(lines)


def build_report(runs: list[tuple[str, Path]], out_path: Path) -> None:
    out_dir = out_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    md: list[str] = ["# OpenSwells SFNO Evaluation Report", ""]

    # 1. Operational NDBC Buoy Benchmark vs NOAA GFS-Wave
    bench_runs = []
    for label, rdir in runs:
        bfiles = sorted(rdir.glob("benchmark_gfs_vs_sfno*.json"))
        if bfiles:
            bench_runs.append((label, json.loads(bfiles[-1].read_text())))

    if bench_runs:
        md.append("## 1. Operational NDBC Buoy Benchmark (GFS Forecast Winds vs NOAA GFS-Wave)")
        md.append("")
        md.append(
            "| Model | Hs RMSE (m) | Hs Bias (m) | Hs Corr (r) | Tp RMSE (s) | Dp MAE (°) | Pairs |"
        )
        md.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
        # Reference GFS-Wave row from the first benchmark
        gfs = bench_runs[0][1]["gfswave_1deg"]["overall"]
        md.append(
            f"| **NOAA GFS-Wave (1° baseline)** | {gfs['hs']['rmse']:.3f} | "
            f"{gfs['hs']['bias']:+.3f} | {gfs['hs']['corr']:.3f} | "
            f"{gfs['tp']['rmse']:.2f} | {gfs['dp']['mae_deg']:.1f} | {gfs['hs']['n']} |"
        )
        for label, bdata in bench_runs:
            ov = bdata["sfno_gfs_winds"]["overall"]
            md.append(
                f"| {label} | {ov['hs']['rmse']:.3f} | {ov['hs']['bias']:+.3f} | "
                f"{ov['hs']['corr']:.3f} | {ov['tp']['rmse']:.2f} | "
                f"{ov['dp']['mae_deg']:.1f} | {ov['hs']['n']} |"
            )
        md.append("")

        # Lead-time table + SVG
        leads = sorted(int(k) for k in bench_runs[0][1]["gfswave_1deg"]["by_lead_hours"])
        key_leads = [h for h in (6, 24, 48, 72, 96, 120, 144, 168) if h in leads]
        header = "| Lead | NOAA GFS-Wave (m) | " + " | ".join(f"{lbl} (m)" for lbl, _ in bench_runs) + " |"
        sep = "| ---: | ---: | " + " | ".join("---:" for _ in bench_runs) + " |"
        md.extend([header, sep])
        for h in key_leads:
            g_val = bench_runs[0][1]["gfswave_1deg"]["by_lead_hours"][str(h)]["hs"]["rmse"]
            vals = [
                f"{bdata['sfno_gfs_winds']['by_lead_hours'][str(h)]['hs']['rmse']:.3f}"
                for _, bdata in bench_runs
            ]
            md.append(f"| {h}h | {g_val:.3f} | " + " | ".join(vals) + " |")
        md.append("")

        series = [
            (
                "NOAA GFS-Wave",
                [bench_runs[0][1]["gfswave_1deg"]["by_lead_hours"][str(h)]["hs"]["rmse"] for h in leads],
                "#059669",
                "6,3",
            )
        ]
        for idx, (label, bdata) in enumerate(bench_runs):
            series.append(
                (
                    label,
                    [bdata["sfno_gfs_winds"]["by_lead_hours"][str(h)]["hs"]["rmse"] for h in leads],
                    COLORS[idx % len(COLORS)],
                    "",
                )
            )
        svg_path = out_dir / "buoy_hs_rmse_by_lead.svg"
        svg_path.write_text(
            _svg_line_chart(
                "NDBC Buoy Hs RMSE vs Lead Time (Operational GFS Winds)",
                "Hs RMSE (m)",
                "Forecast Lead Time",
                leads,
                series,
                y_max=0.80,
                x_ticks=[(6, "6h"), (24, "D1"), (48, "D2"), (72, "D3"), (96, "D4"), (120, "D5"), (144, "D6"), (168, "D7")],
                y_ticks=[0.0, 0.2, 0.4, 0.6, 0.8],
            )
        )
        md.append(f"![NDBC Buoy Hs RMSE by Lead Time]({svg_path.name})")
        md.append("")

    # 2. Held-out ERA5 7-day Rollout Comparison (Stage 1 vs Stage 2)
    era5_runs = []
    for label, rdir in runs:
        s2_path = rdir / "stage2_eval.json"
        s1_path = rdir / "stage1_eval.json"
        if s2_path.exists():
            era5_runs.append((label, json.loads(s2_path.read_text()), json.loads(s1_path.read_text()) if s1_path.exists() else None))

    if era5_runs:
        md.append("## 2. Held-Out ERA5 7-Day Rollout Skill (Global vs Coastal)")
        md.append("")
        md.append(
            "| Run | 24h Global Hs | 24h Coastal Hs | 168h Global Hs | 168h Coastal Hs | 168h Coastal Tp | 168h Coastal Dp MAE |"
        )
        md.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
        for label, s2, s1 in era5_runs:
            if s1 is not None:
                b24, b168 = s1["by_lead_hours"]["24"], s1["by_lead_hours"]["168"]
                md.append(
                    f"| {label} (Stage 1) | {b24['hs_rmse_m']:.3f}m | {b24.get('coastal_hs_rmse_m', float('nan')):.3f}m | "
                    f"{b168['hs_rmse_m']:.3f}m | {b168.get('coastal_hs_rmse_m', float('nan')):.3f}m | "
                    f"{b168.get('coastal_tp_rmse_s', float('nan')):.2f}s | {b168.get('coastal_dp_mae_deg', float('nan')):.1f}° |"
                )
            b24, b168 = s2["by_lead_hours"]["24"], s2["by_lead_hours"]["168"]
            md.append(
                f"| **{label} (Stage 2)** | {b24['hs_rmse_m']:.3f}m | {b24.get('coastal_hs_rmse_m', float('nan')):.3f}m | "
                f"{b168['hs_rmse_m']:.3f}m | {b168.get('coastal_hs_rmse_m', float('nan')):.3f}m | "
                f"{b168.get('coastal_tp_rmse_s', float('nan')):.2f}s | {b168.get('coastal_dp_mae_deg', float('nan')):.1f}° |"
            )
        md.append("")

    out_path.write_text("\n".join(md) + "\n")
    print(f"wrote {out_path}")


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument(
        "--run",
        nargs=2,
        action="append",
        metavar=("LABEL", "DIR"),
        required=True,
        help="run label and directory containing eval/benchmark JSONs (repeatable)",
    )
    p.add_argument("--out", required=True, help="output Markdown report path")
    args = p.parse_args()
    runs = [(label, Path(d)) for label, d in args.run]
    build_report(runs, Path(args.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

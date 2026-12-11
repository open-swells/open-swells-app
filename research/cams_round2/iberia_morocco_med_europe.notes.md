# Regional surf camera research — 2026-12-10

All listed YouTube streams returned `is_live|True|<channel_id>|public|True` using `yt-dlp --skip-download --print "%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s|%(title)s"`. Titles and the [source directory](https://whitebeltsurfer.com/surf-cams/) identify the beach view; spot IDs were checked against the catalog. No video ID appears in `app/data/cams.json`. The directory coordinates are approximate; Texel is mapped by the specific Paal 17 name. Streams may go offline or change IDs.

| Spot | Camera and evidence |
| --- | --- |
| `praia-do-norte-portugal-north-beira` | [Nazaré — Praia do Norte Live](https://www.youtube.com/watch?v=_Gi8UC_HPKM) — live, public, embeddable; channel `UCJRuk-FJ6dzX0MOpnd0UDCg` |
| `costa-da-caparica` | [Costa da Caparica — Panoramic Live Cam](https://www.youtube.com/watch?v=oDbKeeojgyk) — live, public, embeddable; channel `UCHSNLuGE3aeMG1RaS4r6sFg` |
| `praia-do-meco` | [Praia do Meco Live Cam](https://www.youtube.com/watch?v=EqnyST2s53I) — live, public, embeddable; channel `UCHSNLuGE3aeMG1RaS4r6sFg` |
| `somo` | [Loredo and Somo Surf Cam](https://www.youtube.com/watch?v=bV_ltoX7Jy8) — live, public, embeddable; channel `UCHu6Tk3ZKYpLxPNF4SyXpqA` |
| `paguera-tora` | [Paguera Tora Beach Live Cam](https://www.youtube.com/watch?v=pOBUep2YwDE) — live, public, embeddable; channel `UCe5o5VIs9avmljPs_pJCHtQ` |
| `scheveningen` | [Scheveningen Beach Live Cam](https://www.youtube.com/watch?v=A5kXiKzbBFs) — live, public, embeddable; channel `UCgDKPUQWlxzaqPm6tOFrInw` |
| `ter-heijde` | [Ter Heijde Beach Live Cam](https://www.youtube.com/watch?v=fXL2w_ZBQp8) — live, public, embeddable; channel `UCgDKPUQWlxzaqPm6tOFrInw` |
| `texel-paal-17` | [Texel Paal 17 Beach Live Cam](https://www.youtube.com/watch?v=Hq2Qbcuph4w) — live, public, embeddable; channel `UCne6b1whLLhDRJ-IXWNWZbQ` |

## Rejected candidates

- Camp de Mar `AtHeW1Eut7s`: video removed by uploader.
- Puerto del Carmen `YlRJXr4fCgM` and Playa del Inglés `X0bc8qnAnFM`: live stream recordings unavailable.
- El Frontón `3BYNDLmIEa4`: `was_live`, `is_live=False`.
- Playa de Altea `hvsK8Fvz4rE`: live, but the directory location is too imprecise to establish a matching surf spot view.
- Zinola `2G2aFuZEYVM` and Jesolo `JFpV_LBgK3M`: live, but nearest catalog spots are approximately 14 km and 18 km away, respectively.
- Rodos Palladium `kpyEOpLmXUk`: live, but cannot establish a matching catalog spot.
- Arillas `CcnlJI_UXyM`: live, but cannot establish that nearby Agios Georgios is the same view.
- MEO Beachcam Nazaré: site states reproduction or retransmission requires prior permission; an independently embeddable player was not verified.

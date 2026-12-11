# Asia and Africa surf cam research

Checked 2026-12-10 Pacific time (2026-12-11 UTC). Deduplicated against `app/data/cams.json`; spot IDs checked against `app/data/spots.json`. Camera locations and credits were cross-checked against the [DiveFree beach camera directory](https://divefree.co.za/dive/live). YouTube fields below are from `yt-dlp --skip-download --print '%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s'`; iframe status and headers were checked directly. Automated YouTube checks later began returning bot challenges, so the successful checks below are point-in-time results, not a guarantee of continued availability.

| Candidate | Spot ID | Verification evidence |
| --- | --- | --- |
| [Bloubergstrand](https://www.youtube.com/watch?v=vOLCjL4kv-w) | `blaauwberg` | `is_live|True|UCLaxio5CTbT1gl5i8FB2-yw|public|True`; title identifies Bloubergstrand beach, directory identifies surf view. |
| [The Wedge](https://www.youtube.com/watch?v=sXWLXNSGX68) | `plett-wedge` | `is_live|True|UCtLaqdQYL-JPh2YarCGOPOw|public|True`; title identifies Wedge to Beacon Isle. |
| [Nature's Valley](https://www.youtube.com/watch?v=bVtf0Qcc_gY) | `nature-s-valley` | `is_live|True|UCtLaqdQYL-JPh2YarCGOPOw|public|True`; directory identifies beach and title identifies Nature's Valley. |
| [North Beach, Durban](https://v.angelcam.com/iframe?v=m17yd197ye) | `north-beach-south-africa-durban` | HTTP 200; no X-Frame-Options or CSP headers; `/player/status?v=m17yd197ye` returned `{"playable":true}`; embedded HLS playlist HTTP 200 with current timestamped segments. Directory labels it North Beach. |
| [Marine Parade, Durban](https://v.angelcam.com/iframe?v=27r3477vyx) | `north-beach-south-africa-durban` | HTTP 200; no X-Frame-Options or CSP headers; `/player/status?v=27r3477vyx` returned `{"playable":true}`; embedded HLS playlist HTTP 200 with current timestamped segments. Directory labels it Marine Parade, near North Beach. |

## Rejected candidates

1. J-Bay Supertubes `7rdk79WCsQs`: already in `cams.json`.
2. Muizenberg REEF `JkK8vMtHo24`: already in `cams.json`.
3. Clifton 4th Beach `IGu55JrxyHU`: YouTube reported `playable_in_embed=False`.
4. Strand Beach `ZJfybS9NZHU`: YouTube reported `was_live|False`.
5. J-Bay Lower Point `pMhXWpyUhsk`: YouTube reported live recording unavailable.
6. Kalk Bay Brass Bell `ZfiGeTowMWU`: YouTube reported live recording unavailable.
7. Miura Beach, Japan `MOkZUavnHM4`: live and embeddable, but no sufficiently precise existing spot mapping established.
8. Bali Eye Uluwatu / Kuta: directory reported the streams unavailable at time checked; no directly verified embeddable stream identified.
9. Bali Digital surf cams: directory states most are powered by Surfline and may require a free account; excluded under the no-login requirement.
10. Lankasurf Sri Lanka directory: candidate page found, but no directly verifiable stream or embed URL established.

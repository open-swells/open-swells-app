# Northern and Central California camera research

Checked 2026-12-10 Pacific time (2026-12-11 UTC). No candidates met every required verification test. YouTube checks used `yt-dlp --skip-download --print '%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s'`. Existing camera IDs were checked against `app/data/cams.json`.

| Candidate | Verification evidence | Result |
| --- | --- | --- |
| None | No candidate passed both the availability and current-view verification requirements. | 0 accepted |

## Rejected or unverified

| Candidate | Evidence and reason |
| --- | --- |
| [Sharp Park Beach, Pacifica](https://www.youtube.com/watch?v=z9iRUzmXhBQ) | `is_live|True|UC029bcZGqxOsRkvWrZLhgKQ|public|True`; Sharp Park spot exists, but a live frame could not be retrieved. YouTube's thumbnail displays an old 2020 timestamp, so it does not verify the current view. |
| [Pacifica Pier and Beach](https://www.youtube.com/watch?v=3vqiXAw1Km4) | `is_live|True|UC029bcZGqxOsRkvWrZLhgKQ|public|True`; current frame could not be retrieved and thumbnail displays an old 2020 timestamp. |
| [Linda Mar Beach](https://www.youtube.com/watch?v=TDcKozRHlKs) | `is_live|True|UCfE8Al-UWpwUFwa78mrYPVQ|public|True`; current frame could not be retrieved; thumbnail is a promotional image and does not verify the current view. |
| [Cayucos Beach](https://www.youtube.com/watch?v=_ngSQv9o41o) | Live and embeddable, but yt-dlp reports `unlisted`, not required `public`; [provider](https://805webcams.com/cayucos-beach-pier-california-webcam/). |
| [Pismo Beach](https://www.youtube.com/watch?v=PPXm94iyebQ) | Live and embeddable, but yt-dlp reports `unlisted`; [provider](https://805webcams.com/pismo-beach-live-webcam/). |
| [Cambria Moonstone Beach](https://www.youtube.com/watch?v=Z78U4xvjwuA) | Live and embeddable, but yt-dlp reports `unlisted`; [provider](https://805webcams.com/cambria-moonstone-beach-webcam/). |
| [Pismo Beach Pacific Point](https://www.youtube.com/watch?v=60kJ99oz7D0) | Live and embeddable, but yt-dlp reports `unlisted`; [provider](https://805webcams.com/pismo-beach-live-webcam-shore-cliff/). |
| [Avila Beach](https://www.youtube.com/watch?v=3_4wmScAbBw) | yt-dlp returned `This live stream recording is not available`; [provider](https://805webcams.com/avila-beach-live-webcam/). |
| [Avila whale video](https://www.youtube.com/watch?v=b5u8si5866U) | yt-dlp reports `not_live|False`; recorded clip. |
| [Mori Point](https://www.youtube.com/watch?v=iQ7XJDXYSMo) | Live and public but video ID already exists in app inventory. |
| [Santa Cruz Harbor](https://www.santacruzharbor.org/santa-cruz-harbor-webcam) | The public page embeds an HDRelay player whose URL is signed and expires; player HEAD returned HTTP 200 without frame restrictions, but a current beach view and stable third-party playback could not be verified. The provider says it cycles to non-beach views. |

Frame extraction using yt-dlp's HLS URLs and ffmpeg failed in this environment; no old thumbnail was treated as a current frame. The unlisted 805 Webcams streams may be accessible without login, but the explicit `public` criterion excludes them.

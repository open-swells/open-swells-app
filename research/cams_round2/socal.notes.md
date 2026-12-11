# Southern California cameras — 2026-12-10 Pacific time

Checked against `app/data/cams.json` by video ID, stream URL and embed URL; spot IDs checked against `app/data/spots.json`. Nighttime limits visibility. YouTube results below use `yt-dlp --skip-download --print '%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s'`. Current frames obtained from the actual live stream with yt-dlp and mpv, not the YouTube thumbnail.

| Candidate | Verification evidence |
| --- | --- |
| [Oceanside Pier — Mission Pacific Rooftop](https://www.youtube.com/watch?v=cvP_F-c2Upw) | `is_live|True|UC88QpAaX8sdqm1fWYSjzbSQ|public|True`; live frame at 23:03 PST shows Oceanside Pier and breaking waves, labeled south of pier. The camera is remotely controllable and its view can change. Spot `oceanside-pier`; different video ID from the existing fixed wide west feed. |

## Rejected or unresolved candidates

| Candidate | Reason |
| --- | --- |
| [Campus Point GRIT](https://www.youtube.com/watch?v=Gku_mSvCB8o) | Public, live and embeddable, but the current nighttime frame is too dark to confirm surf or beach; daytime thumbnail shows the beach. Recheck in daylight. |
| [Malibu LA Times](https://www.youtube.com/watch?v=E0TZTmTK-Ws) | Public, live and embeddable, but its exact surf spot and present view could not be established; thumbnail shows a Malibu sign and road. |
| [San Clemente city beach](https://www.youtube.com/watch?v=2c7NV66YzKA) | Live and embeddable, but yt-dlp reports `unlisted`, failing the specified `public` requirement. |
| [San Diego Beach Cam](https://www.youtube.com/watch?v=6P2-XNLtsAI) | yt-dlp reports `was_live|False`. |
| [Oceanside Live Surf Cam](https://www.youtube.com/watch?v=oHjz0OUdu3A) | yt-dlp reports `not_live|False`. |
| [La Jolla Beach & Tennis Club](https://g1.ipcamlive.com/player/player.php?alias=6036f4de24d28) | Player returns HTTP 200 with no X-Frame-Options or CSP frame-ancestors, but live video and current beach view could not be independently confirmed. |
| [The Marine Room](https://g1.ipcamlive.com/player/player.php?alias=62e87e7e03fa3) | Player returns HTTP 200 with no X-Frame-Options or CSP frame-ancestors, but live video and current beach view could not be independently confirmed. |
| [Blackies surf cam 1](https://g1.ipcamlive.com/player/player.php?alias=blackiessurfcam1) | Player returns HTTP 200 with no X-Frame-Options or CSP frame-ancestors; official Blackies site embeds it, but live video and current view could not be independently confirmed. |
| [Blackies surf cam 2](https://g1.ipcamlive.com/player/player.php?alias=blackiessurfcam2) | Official Blackies site embeds it, but live video and current view could not be independently confirmed. |

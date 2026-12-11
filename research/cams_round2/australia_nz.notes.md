# Australia and New Zealand camera checks

Checked 2026-12-11 UTC (local workspace date 2026-12-10). NSW feeds are government coastal bar cameras, which rotate through a tour; they are not fixed views of the surf break. Video segments were fetched, but frames could not be inspected because ffmpeg is unavailable.

| Candidate | Evidence |
| --- | --- |
| Brunswick Heads bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Evans Head bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Nambucca Heads bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Port Macquarie bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Cudgen Creek entrance | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Forster–Tuncurry entrance | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Moruya River entrance | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Narooma bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Merimbula bar | HTTP 200 master and media playlists; CORS *; segment HTTP 206, 2048 bytes; official provider identifies the coastal bar; camera tours views (up to 2 min). |
| Manu Bay | yt-dlp: is_live / True / public / playable_in_embed True; channel UCqR6Fd9jS7RKKw9SWCR3HDw; live HLS manifest resolved. |

## Rejected

| Candidate | Reason |
| --- | --- |
| Raglan Bar eOnZBBVqwb0 | Live, public and embeddable; no sufficiently close matching Raglan Bar / Ngarunui spot found. |
| Piha TecjLIS968M | YouTube live recording unavailable. |
| Bream Bay N2lk_S-n6s4 | YouTube live recording unavailable. |
| Fitzroy 4wYECEw9UqE | yt-dlp reports was_live / False. |
| Lyall Bay e10p-eTUk-4 | Video unavailable. |
| Lyall Bay 4k-gfoFXdYA | Live recording unavailable. |
| Titahi Bay pjNVpgp18Z4 | Live but availability unlisted; also boating club view. |
| Titahi Bay OeQygjQI0fw | was_live and embedding disabled. |
| Himatangi wIGz09w5T7o | Video unavailable. |
| Waitarere QpueIAAde-U | Live recording unavailable. |
| Island Bay BqdaED9_1Qw and 0LY3u-cs_vg | Live recordings unavailable. |
| Brunswick other still-camera options | Not independently verified. |

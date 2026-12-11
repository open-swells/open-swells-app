# UK, Ireland and France camera research

Checked 2026-12-11 07:02–07:04 UTC (2026-12-10 Pacific time). Deduplicated against `app/data/cams.json`, including IPCamLive aliases even where hostnames or query parameters differ. One candidate met the requirements; the 10-camera target was not reached.

| Spot | Candidate | Verification evidence |
| --- | --- | --- |
| `lusty-glaze` | [Lusty Glaze Beach](https://ipcamlive.com/player/player.php?alias=63594051c78dd) | [SurfGo](https://surfgo.app/en/surf-cams/united-kingdom/) identifies this alias as the Lusty Glaze surf cam. The player returned HTTP 200, without X-Frame-Options or CSP frame-ancestors restrictions. Its player identifies stream `7ciw96ynmtrlbh8xk` at `s124.ipcamlive.com`; the corresponding HLS playlist returned HTTP 200, `#EXTM3U`, advancing live segments, and `Access-Control-Allow-Origin: *`. A current snapshot showed beach and breaking waves. The `lusty-glaze` spot exists and the alias is absent from the current camera list. |

## Rejected or excluded leads

| Candidate | Reason |
| --- | --- |
| [Riviere Towans qKlaqHUhxPE](https://www.youtube.com/watch?v=qKlaqHUhxPE) | yt-dlp: `was_live`, `False`, public, playable in embed. |
| [Riviere Towans vvx_UEPRBXA](https://www.youtube.com/watch?v=vvx_UEPRBXA) | yt-dlp: `was_live`, `False`, public, playable in embed. |
| [Tenby South Beach b9cG6F69ryg](https://www.youtube.com/watch?v=b9cG6F69ryg) | yt-dlp: `was_live`, `False`, public, playable in embed. |
| [Saundersfoot W-ouHLSr3fc](https://www.youtube.com/watch?v=W-ouHLSr3fc) | yt-dlp: live, public, embeddable, but no Saundersfoot spot found in the dataset. |
| [Broad Haven tkpmcVQroqs](https://www.youtube.com/watch?v=tkpmcVQroqs) | yt-dlp: live and public, but `playable_in_embed=False`; no exact Broad Haven spot found. |
| [Portrush MOuzujw_Z7E](https://www.youtube.com/watch?v=MOuzujw_Z7E) | yt-dlp reported that the live stream recording is not available. |
| [Strandhill Surf School](https://ipcamlive.com/player/player.php?alias=strandhillsurfsch) | Same IPCamLive alias already in `cams.json`. |
| [Rossnowlagh Surf Club](https://ipcamlive.com/player/player.php?alias=641c1c9267f16) | Same IPCamLive alias already in `cams.json`. |
| [Ben's Surf Clinic, Lahinch](https://g0.ipcamlive.com/player/player.php?alias=5ccb0357657cf) | Player frameable and HLS live with CORS, but current snapshot showed a dark promenade/information board; beach and surf could not be verified visually. Recheck in daylight. |
| [Scarborough Beach -JZf3deL-Rs](https://www.youtube.com/watch?v=-JZf3deL-Rs) | Live and embeddable, but the camera is in Maine, outside the assigned region; a directory incorrectly labeled it UK. |

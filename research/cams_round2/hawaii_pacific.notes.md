# Hawaii and Pacific camera research

Checked 2026-12-10 Hawaii local time (2026-12-11 UTC). YouTube checks used `yt-dlp --skip-download --print "%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s"`. Both accepted IDs returned `is_live|True|UCspnu6n44ydqafj6nFIw5hw|public|True`. Actual HLS video frames were extracted with ffmpeg; it was nighttime, limiting visibility. Spot IDs and video IDs were checked against the existing data.

| Candidate | Evidence |
| --- | --- |
| [Sheraton Kauai / Poipu](https://www.youtube.com/watch?v=tuj4OvU6UZI) | Live, public, embeddable; actual frame shows a dark waterfront. [Camera directory](https://portofcams.com/cameras/hawaii/) identifies Poipu shoreline, and daytime provider thumbnail shows the beach and surf. Map to `poipu`. |
| [Waikiki Marriott Ozolio Plus](https://www.youtube.com/watch?v=_tF6BRZxzXI) | Live, public, embeddable; actual frame shows Waikiki beachfront and water; daytime thumbnail shows breaking waves. Map to `queens-usa-hawaii-oahu`. This is a second YouTube broadcast of the Marriott view already in the inventory under a different video ID; it may be omitted if physical-camera deduplication is desired. |

## Rejected or deferred candidates

| Candidate | Reason |
| --- | --- |
| [Maui Surfer Girls](https://www.youtube.com/watch?v=WbNSQGqLvuI) | Metadata live/public/embeddable, but nighttime thumbnail is too dark and video frame capture failed; view not confirmed. |
| [afarTV North Shore](https://www.youtube.com/watch?v=j6okWYjU_40) | Metadata live/public/embeddable, but current view and precise spot not confirmed; thumbnail is promotional. |
| [Sheraton Maui Ozolio Plus](https://www.youtube.com/watch?v=HuYWHvFWais) | Live/public/embeddable, but video capture failed and nearest relevant spot coordinates are uncertain; `ka-anapali-coast` is incorrectly located on the north side of Maui in the spots file. |
| [Sheraton Maui Ozolio Live](https://www.youtube.com/watch?v=YXji6UQ0bwY) | Same uncertainty as the other Sheraton Maui broadcast; appears to be the same physical camera. |
| [Waimea Bay SurfCAM](https://www.youtube.com/watch?v=efp1JWAPg9k) | yt-dlp returned `was_live|False`. |
| [Tahiti Ahonu / Orofara](https://rtsp.me/embed/4ad69YEz/) | Provider uses the same player for both differently named locations. HTTP 200 and no frame restriction observed, but actual live video and correct location not verified. |
| [Tahiti Motu Martin](https://rtsp.me/embed/frreRybG/) | HTTP 200 and no frame restriction observed, but actual live video and accurate spot mapping not verified. |
| [Tahiti Papara](https://rtsp.me/embed/rAkeNeGF/) | HTTP 200 and no frame restriction observed, but actual live video not verified. |

The Tahiti endpoints were discovered in [Tahiti Webcams' own player configuration](https://www.tahitiwebcams.com/js/app.js). An unrestricted player response alone does not prove its stream is online.

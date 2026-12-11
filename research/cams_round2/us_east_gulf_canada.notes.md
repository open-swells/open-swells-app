# US East, Gulf and Canada camera research

Checked 2026-12-10 Pacific time (2026-12-11 UTC). The accepted list is empty: current images could not be verified as showing the surf. Descriptions and live status alone are not sufficient. No existing camera IDs were added.

| Candidate | Verification evidence | Result |
| --- | --- | --- |
| Margate, NJ east view [VuM5l3WV7rw](https://www.youtube.com/watch?v=VuM5l3WV7rw) | yt-dlp: `is_live|True|UChVjiSTRW53Ts590LBbLq8w|public|True`; operator describes beach and surf, but the current thumbnail was nearly black at night. | Rejected pending visual confirmation of current surf view. |
| Margate, NJ south panorama [8be_ykDhH3Q](https://www.youtube.com/watch?v=8be_ykDhH3Q) | yt-dlp: `is_live|True|UChVjiSTRW53Ts590LBbLq8w|public|True`; present surf view not verified. | Rejected pending visual confirmation. |
| Margate, NJ north panorama [JgSnNRp2cIo](https://www.youtube.com/watch?v=JgSnNRp2cIo) | yt-dlp: `is_live|True|UChVjiSTRW53Ts590LBbLq8w|public|True`; present surf view not verified. | Rejected pending visual confirmation. |
| Newport, RI [7nmyXI1zQbc](https://www.youtube.com/watch?v=7nmyXI1zQbc) | yt-dlp returned “This live event will begin in a few moments.” | Rejected: live status not established. |
| [Blue's Kill Devil Hills cam](https://www.outerbanksblue.com/outer-banks-beach-cam) | Page embeds channel `UCbJ66y_0de8jrMpZzZPsYMg`; yt-dlp reports channel is not currently live. | Rejected: offline. |
| [Beachside Hotel Cocoa Beach](https://beachsidehotelcocoabeach.com/beach-cam/) | Player endpoint returned HTTP 200 without X-Frame-Options or CSP frame-ancestors, but the underlying Brid player and live beach image could not be verified. | Rejected: live playback and view unconfirmed. |
| [Sunnyside Up Nags Head](https://www.youtube.com/watch?v=nqzBqUyaWiM) | yt-dlp: `is_live|True|UCrn0oLlqBp1z5sh_wdqMqIg|public|True`. | Rejected: video ID already in `app/data/cams.json`. |

Previous-round Ocean City MD and Flagler candidates are not in the existing camera file, but their prior notes explicitly request a daytime view check; this round did not establish their current visual content, so they are not repeated here. Previous notes also identified no defensible match for the available Nova Scotia coastal feeds. This is not an exhaustive survey of every regional source.

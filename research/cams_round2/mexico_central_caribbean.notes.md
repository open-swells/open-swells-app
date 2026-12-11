# Mexico, Central America and Caribbean camera research

Checked 2026-12-10 Pacific time (2026-12-11 UTC). Each listed YouTube stream returned `is_live|True|<channel_id>|public|True` from `yt-dlp --skip-download --print '%(live_status)s|%(is_live)s|%(channel_id)s|%(availability)s|%(playable_in_embed)s'`. A current HLS frame was retrieved and examined; the views are at night. Both IDs were checked against the existing catalog and the spot IDs against spots.json. Camera locations are nearby beach views, not necessarily a view of the named surf break.

| Spot | Camera | Verification evidence |
| --- | --- | --- |
| chacmool | [Grand Park Royal Cancún](https://www.youtube.com/watch?v=hAGNCcPGae8) | Live, public, embedding true; channel UC1Lz8E2e08WqN6q7p2pgdAg; frame shows beach and ocean. Hotel is near Chac Mool; [location reference](https://www.grandparkroyal-cancun.com/activities/). |
| playa-delphine | [Hotel Emporio Cancún](https://www.youtube.com/watch?v=vCxkIILJsHs) | Live, public, embedding true; channel UCJuQw8L4bXPY4K5cwAuX0tg; frame shows beach and waves. Hotel is on the southern hotel-zone beach near Playa Delfines; [hotel location](https://emporiohotels.com/hotels/emporio-cancun/). |

## Rejected candidates

| Candidate | Reason |
| --- | --- |
| Popoyo Beginner Bay `BXc4IvD5jz4` | yt-dlp: live stream recording unavailable. |
| Popoyo Beginner Bay `Dz-rZTAUFxI` | yt-dlp: video unavailable. |
| Punta Cana TRS Turquesa HLS | HTTP 200 but no Access-Control-Allow-Origin; playlist also contains EXT-X-ENDLIST. |
| Punta Cancún `NeHO46kDJ20` | Current frame too dark to confirm beach or surf. |
| Live Aqua Cancún `EQgngcJjApk` | Night frame too dark to confirm surf. |
| Fiesta Americana Cancún `72Cy1h3u7qU` | Current frame faces inland/lagoon, no surf visible. |
| Mazatlán `ZJoYo-XxszY` | Current frame faces buildings and street; surf not visible. |
| Sorobon Bonaire `EcumU_n6fTY` | Night frame too dark to confirm beach or surf. |
| Cabo El Médano `POijZWZ1qwc`, `anmRfKwtPAc` | Beach view but nearest catalog surf spot is around the headland; not the same view. |
| Playa Condesa Acapulco `Ozvr21XUhfY` | Nearest catalog spot 11.7 km away, not the same break. |
| Eagle Beach Aruba `_ZXMjk5K0_s` | Nearest spot is 8.3 km away on a different coast. |
| Cozumel `CTivhpHqQ0o`, `OpHLAkcPls8`, `_DmNoCNtuNI` | Nearest catalog spot is 14 km or more away, across the island. |
| Curaçao `loHbMM9JfCs`, `47Ze6Cp3CWQ` | Nearest catalog spot over 10 km away on opposite coast. |
| Huatulco `OW_kgsqvZkI` | Nearest catalog spot over 40 km away. |
| Ixtapa `pMt97RnUwug`, `Xz7WNFEWdCY` | Nearest catalog surf spot about 5–6 km away; same break not established. |
| Puerto Vallarta `duccREgWTx4`, `xMJrMGtXEGI` | Nearest catalog spot roughly 24–25 km away. |
| Montego Bay `ac0v_QwqYfw` | Square, not beach. |
| Cinnamon Bay `C0e8bpZ-5WY` | Closest spot is 5 km away; same view not established. |
| Playa Langosta `GYZs0ijxUCc` | On sheltered north-facing coast; nearest surf spot is on east-facing shore. |
| Nuevo Vallarta `NyLfXeGDYCY` | Could not retrieve a current frame before YouTube began requiring bot verification. |
| Existing Tamarindo `QT-KDqUpqsI`, `cdcBYdVh3To` | Already present in cams.json; excluded as duplicates. |

YouTube later began returning a bot-verification error during further checks. The two included streams were verified and frames retrieved before that restriction; availability can change.

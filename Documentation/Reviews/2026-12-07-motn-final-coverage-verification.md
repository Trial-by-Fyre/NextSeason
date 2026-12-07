# MotN final coverage verification

NextSeason · December 7, 2026 · API capture at 12:52 p.m. Pacific

**Proceed with conditions.** All four newly supported services returned standalone offers at show, season and episode level for the target titles and markets. The standalone Apple TV gap remains. Treat Apple TV as partial coverage for season-level availability and alerts.

## Services confirmed in the API

The v4 `/countries` response lists these top-level services in NextSeason’s six markets. The offer type below is what the targeted show lookups returned.

| Service | API ID | Markets in the inventory | Offer type observed |
| --- | --- | --- | --- |
| Acorn TV | `acorntv` | US, Canada, UK, Australia, New Zealand | Standalone subscription |
| CBC Gem | `cbcgem` | Canada | Free |
| ABC iview | `abciview` | Australia | Free |
| TVNZ+ | `tvnzplus` | New Zealand | Free |

Acorn TV is absent from MotN’s Ireland inventory. Its UK inventory entry was verified, but the *Madame Blanc* season 5 show comparison used the four markets in Acorn’s release announcement. [Acorn release announcement](https://www.amcglobalmedia.com/2026/10/22/acorn-tv-debuts-trailer-and-key-art-for-new-season-of-treasured-escapist-crime-drama-the-madame-blanc-mysteries-premiering-monday-november-9/)

## Before and after

“Episodes” means entries with a matching service and offer type in MotN. Linked playback was outside the test.

| Title and target | November 30 | December 7 |
| --- | --- | --- |
| *Murdoch Mysteries* S20 · Canada · CBC Gem | CBC Gem absent. S20 carried an Apple purchase entry with no matching E1 offer. | CBC Gem free at show and S20 level and on E1–8, all eight episodes in the response. [Official show site](https://murdochmysteries.com/) |
| *Murdoch Mysteries* S19 · US · Acorn TV | Acorn via Prime and Roku add-ons, alongside purchase offers. | Standalone Acorn subscription at show and S19 level and on E1–21. Prime and Roku add-ons remain separately identified. [Acorn S19](https://acorn.tv/murdoch/season19/) |
| *The Madame Blanc Mysteries* S5 · US, Canada, Australia, New Zealand · Acorn TV | Acorn via Prime in US, Canada and Australia, plus Roku in the US. No S5 offer in New Zealand. | Standalone Acorn subscription at show and S5 level in all four markets. US and Canada list E1–4. Australia and New Zealand list E1–5. US/CA/AU also list Acorn add-ons. [Acorn S5](https://acorn.tv/madameblanc/series5/) |
| *The Newsreader* S3 · Australia · ABC iview | Purchase offers only in the checked S3 data. | ABC iview free at show and S3 level and on all six episodes. [ABC iview S3](https://iview.abc.net.au/show/newsreader/series/3) |
| *The Rookie* S8 · New Zealand · TVNZ+ | Prime purchase for S8 and E1. TVNZ+ absent. | TVNZ+ free at show and S8 level and on all 18 episodes. Prime purchase remains separate. [TVNZ title listing](https://www.tvnz.co.nz/tvseries/the-rookie) |
| *Ted Lasso* S1–4 · all six markets · Apple TV | Standalone Apple TV at show level, S1 and S1 E1–6 only. | Same cutoff in all six markets. Prime’s Apple TV add-on covers all four seasons and 44 episodes in every market, as does Roku’s Apple TV add-on in the US. [Apple’s release confirmation](https://www.apple.com/tv-pr/news/2026/11/apples-global-hit-juggernaut-ted-lasso-lands-season-five-renewal/) |

## Remaining gaps and decision

- **Standalone Apple TV.** MotN reports `apple` / `subscription` at show level while omitting it for S1 E7–10 and all of S2–4 in every market. Apple confirms that all four seasons stream on its standalone service globally. Since the cutoff remained unchanged, the other three Apple originals were not requeried. Their November 30 results remain their last verified API observations.
- **Same-day Acorn episode.** *Madame Blanc* S5E5 was scheduled for December 7 in the US and Canada and was absent from MotN’s standalone offers in those markets at capture. Australia and New Zealand already showed it. This snapshot establishes the discrepancy at capture. It leaves playback, the cause and any eventual delay unverified. [Acorn US/Canada premiere schedule](https://support.acorn.tv/kb/guide/en/us-canada-premiere-schedule-P7EqZV3YiG/Steps/4297204)
- **Provider decision.** The four service additions strengthen the case for using MotN as NextSeason’s regional availability source. Use season and episode evidence for Apple TV alerts and preserve standalone and add-on labels. MotN’s show-level Apple TV entry can overstate newer-season coverage, while relying on its season-level entries alone can miss standalone availability. Keep that known gap explicit. Licensing, freshness and availability semantics remain separate decision items.

**Verification scope.** One live service inventory and five unfiltered v4 show lookups. Standalone episode links used the expected service domains. The November 30 comparisons use the values recorded in the prior reports because the original temporary payloads were unavailable. This is a targeted comparison of API records for five titles.

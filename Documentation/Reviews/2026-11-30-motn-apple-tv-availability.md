# MotN follow-up · Standalone Apple TV availability

This report records the November 30 investigation. See the [December 7 coverage verification](2026-12-07-motn-final-coverage-verification.md) for the latest coverage findings.

November 30, 2026 · Three new MotN v4 show lookups, with the saved *Severance* response rechecked.

**Finding.** The same gap appears on all four Apple originals checked. In all six NextSeason markets, MotN lists standalone Apple TV at the show level and for season 1 episodes 1–6 only. All later episodes and seasons lack the standalone subscription offer, while the add-ons cover every released episode of the three newly tested titles. This suggests a potentially systemic issue in MotN’s standalone Apple TV data. Its cause and extent across the full catalog remain unknown.

## Availability by market

Each cell shows **standalone subscription / Apple TV add-on routes** as reported by MotN. Both routes also appear at show level. “Prime” means the Apple TV add-on on Prime Video. “Roku” means the Apple TV add-on on The Roku Channel. Every listed add-on includes every released season and episode checked for that title.

| Market | Ted Lasso · 4 seasons, 44 episodes | For All Mankind · 5 seasons, 50 episodes | Slow Horses · 6 seasons, 36 episodes |
| --- | --- | --- | --- |
| US | S1 E1–6 / Prime + Roku | S1 E1–6 / Prime + Roku | S1 E1–6 / Prime + Roku |
| Canada | S1 E1–6 / Prime | S1 E1–6 / Prime | S1 E1–6 / Prime |
| UK | S1 E1–6 / Prime | S1 E1–6 / Prime | S1 E1–6 / Prime |
| Australia | S1 E1–6 / Prime | S1 E1–6 / Prime | S1 E1–6 / Prime |
| New Zealand | S1 E1–6 / Prime | S1 E1–6 / Prime | S1 E1–6 / Prime |
| Ireland | S1 E1–6 / Prime | S1 E1–6 / Prime | S1 E1–6 / Prime |

## Show, season and episode differences

- **Standalone Apple TV.** The show-level offer is present in all 18 new title-market combinations. At season level only S1 has the offer. At episode level it stops after E6 even though S1 has 10 episodes for *Ted Lasso* and *For All Mankind*. *Slow Horses* has six S1 episodes, so its gap starts at S2. The prior *Severance* payload has the same S1 E1–6 cutoff in all six markets.
- **Add-ons.** Prime carried all released seasons and episodes of the three new titles in each market. Roku carried them in the US. MotN separately flagged *Slow Horses* S1E1 as free on Prime in five markets (all except Ireland). Its show- and season-level free entries should be understood in light of that episode-level coverage.
- **Raw response check.** I inspected the unfiltered country-keyed `streamingOptions` at show, season and episode level. Standalone entries use `service.id=apple`, `type=subscription` and an Apple link. Prime uses `service.id=prime`, `type=addon` and regional Apple TV add-on IDs including `appletvus`, `appletvca`, `appletvuk`, `appletvau`, `appletvnz` and `appletvie`. Roku uses `service.id=roku`, `type=addon`, `addon.id=appletv`. The standalone cutoff is present in MotN’s raw data. The analysis did not use country or catalog filters on the requests.
- **Apple baseline.** Apple confirms that the first four seasons of *Ted Lasso* are streaming globally and lists the released episodes of *For All Mankind* season 5 and *Slow Horses* season 6, both announced for global Apple TV release. Localized storefronts were used as corroboration. Playback behind a subscription was outside the test. [Ted Lasso global availability](https://www.apple.com/tv-pr/news/2026/11/apples-global-hit-juggernaut-ted-lasso-lands-season-five-renewal/) · [For All Mankind episodes](https://images.apple.com/tv-pr/originals/for-all-mankind/episodes-images/) · [Slow Horses episodes](https://images.apple.com/tv-pr/originals/slow-horses/episodes-images/) · [Slow Horses global release](https://www.apple.com/tv-pr/news/2026/06/apple-tv-unveils-first-look-at-season-six-of-emmy-and-bafta-award-winning-espionage-drama-slow-horses-starring-academy-award-winner-sir-gary-oldman/)

**Implication for NextSeason.** Use season- or episode-level evidence before claiming standalone Apple TV availability for a new season. Where MotN supplies only an add-on, retain its access label. A show-level subscription entry alone would produce misleading season-level coverage here.

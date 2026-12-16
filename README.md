# Doom Gauge

A daily index of how bleak the news is. Toy metric, straight face.

## How it works

1. `fetch_doom.py` (stdlib-only Python) pulls RSS/Atom from the feeds in
   `feeds.json`, scores each headline against `doom_lexicon.json`
   (word-boundary keyword weights, clamped 0–100), merges near-duplicate
   stories across sources (Jaccard ≥ 0.45 or 70% word-subset overlap), and
   writes `doom.json` (current snapshot) plus `history.json` (daily rollup,
   365 days).
2. The score is **doom prevalence**: the share of today's unique stories
   scoring ≥ 20. Verdicts: <15 "Mostly survivable.", <30 "Getting spicy.",
   <50 "Rough out there.", ≥50 "Everything is terrible."
3. `.github/workflows/doom.yml` runs the fetcher hourly and commits the
   JSON back. `index.html` + `doom.css` + `doom.js` render it — no build step.
4. The history chart's blue bars are CISA KEV additions per day
   (`kev_history` inside `doom.json`, rebuilt from the full KEV catalog
   each run, last 365 days, so it backfills immediately). Toggle them
   with the KEV button. The gold line is the VIX daily close
   (`vix_history` inside `doom.json`, Stooq with a Yahoo fallback,
   trading days only), toggled with the VIX button. Since v1.30.0
   every overlay (KEV, VIX and all the rest) is drawn at its true
   weight in the Doom Level: normalized on the same fixed scale the
   blend uses, then capped at its real share of the score
   (30 / number of blend indicators, about 1.6 to 1.9 points). A
   maxed-out indicator is a bump, not a tower; raw values stay in
   the hover readout and the notes under the chart. Since v1.31.0
   those notes are color-coded: each series description carries a
   swatch chip and its label in the exact color the chart draws
   that series in, so text and chart match at a glance. The chart
   axis also fits the data now: the ceiling is the highest plotted
   value rounded up to the next multiple of 10 (minimum 20, cap
   100) instead of a fixed 100, so the chart no longer sits in the
   bottom half when scores stay low. Axis presentation only; the
   scoring and the true-weight overlay math are unchanged.
5. Eight more indicator overlays, each opt-in with its own toggle:
   GDELT conflict coverage (line), USGS M6+ earthquakes,
   GDACS orange/red alerts, ACLED conflict fatalities, Polymarket
   catastrophe odds (line), NOAA Kp geomagnetic index,
   NASA asteroids within 10 lunar distances, and US wildfires (WFIGS).
   GDELT, USGS and ACLED re-pull a full 365 days each run; Kp, NeoWs,
   WFIGS and Polymarket publish only recent windows or snapshots, so
   the fetcher merges them into the stored series and their history
   accumulates. GDACS accumulates an event list (`gdacs_events`) for
   the same reason. ACLED needs ACLED_API_KEY and ACLED_EMAIL from the
   environment (repo secrets); without them it silently keeps the
   previous series. The header badge is the Doomsday Clock setting
   (85 seconds, 2026), a constant in the fetcher updated by hand each
   January.
6. Ten more overlays (v1.29.0; feed repairs in v1.29.1), each with
   its own toggle: Brent crude
   oil close (Stooq, Yahoo chart API fallback, WTI last), significant country-level internet
   outages (IODA events with score 10000+, counted per day; the raw
   feed is mostly trivial BGP blips), CDC influenza-like illness by
   epi week (Delphi FluView), CONUS share in severe drought or worse
   (US Drought Monitor, D3+D4), global food prices (FAO CSV, with
   FRED's IMF food price index as fallback), weekly initial jobless
   claims (FRED ICSA), the 10Y-2Y Treasury spread plotted inverted
   (FRED T10Y2Y), active US flood alerts (NWS, daily snapshot,
   accumulates), volcanoes in the Smithsonian GVP weekly report
   (weekly snapshot, accumulates), and the NASA GISS global
   temperature anomaly by month. Oil, IODA, FluView, drought, food,
   claims, curve and temperature re-pull their full windows each run.
7. The Doom Level itself is a blend: 70% headline score plus 30%
   real-world component. The component is the equal-weight average of
   each indicator's current value normalized to 0-100 against a fixed
   scale: VIX close 12 to 40; KEV additions today 0 to 10; GDELT
   conflict coverage 5% to 25%; M6+ quakes today 0 to 5; GDACS
   orange/red alerts today 0 to 3; ACLED fatalities 100 to 800;
   Polymarket basket odds as-is; Kp 0 to 9; asteroids within 10 lunar
   distances today 0 to 2; US wildfires 100 to 2,500 active; Brent
   crude $50 to $120; significant internet outages 0 to 15 per day
   (provisional); influenza-like illness 1% to 8%; severe drought
   0% to 25% of CONUS; food price index 90 to 170; jobless claims
   180,000 to 500,000; yield curve spread +0.5 to -1.0 (inverted);
   active flood alerts 0 to 200 (provisional); volcanoes in the
   weekly report 10 to 35 (provisional); temperature anomaly
   +0.9 C to +1.9 C. Scales are set from observed data ranges and
   recalibrated when live data proves them wrong (GDELT, v1.28.0).
   Indicators with no fresh value drop out and the rest re-weight.
   Freshness windows are set wider than each source's publication
   lag (v1.29.1: flu 21 days, food 80, temperature 60, volcano 16,
   claims 14), so slow publishers still seat in the blend.
   `doom.json` carries `headline_score`, `world_score` and a `blend`
   breakdown the page displays; history entries record the blended
   score plus both components. Before v1.27.0 the score was headlines
   only, and days recorded earlier keep their headline-only scores.

## Deploy

1. Create a public repo (suggested name: `DoomGauge`) and push the contents
   of `doom-gauge-github/` to its root.
2. Repo Settings → Pages → Deploy from branch → `main` / `/ (root)`.
3. The workflow runs on the next hour; the page reads `doom.json` live.
   `doom.json`/`history.json` ship with seed data from the first local run.

No secrets needed — `GITHUB_TOKEN` handles the data commits.

## Tuning

- Add/remove feeds in `feeds.json` (`{"name": ..., "url": ...}`). Dead feeds
  are skipped with a stderr note; they don't break the run.
- Adjust keyword weights in `doom_lexicon.json`. `DOOM_CUTOFF` (default 20)
  and verdict bands live in `fetch_doom.py`.

## Honest limits

- Measures the sources, not your personal reading.
- Keyword scoring is crude — sports metaphors and sarcasm will fool it.
- AP / Reuters / CNN block automated fetches (403/401/dropped connections);
  the default feed list only includes outlets that serve RSS to scripts.

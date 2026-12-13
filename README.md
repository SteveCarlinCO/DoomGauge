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
   trading days only), toggled with the VIX button.
5. Eight more indicator overlays, each opt-in with its own toggle:
   GDELT conflict coverage (line, plotted x20), USGS M6+ earthquakes,
   GDACS orange/red alerts, ACLED conflict fatalities, Polymarket
   catastrophe odds (line), NOAA Kp geomagnetic index (true 0-9 scale),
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

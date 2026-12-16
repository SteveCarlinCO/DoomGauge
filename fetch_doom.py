#!/usr/bin/env python3
"""Doom Gauge fetcher — stdlib only.

Fetches RSS/Atom feeds, scores headlines against doom_lexicon.json,
dedupes cross-source stories, and writes doom.json (current snapshot)
plus history.json (daily rollup, 365 days).

Designed to run hourly from GitHub Actions; also runs locally:
    python3 fetch_doom.py
"""
import csv
import json
import os
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
DENVER = ZoneInfo("America/Denver")
UA = {"User-Agent": "DoomGauge/1.0 (+https://github.com/stevecarlinco/DoomGauge)"}
DEDUP_JACCARD = 0.45
DEDUP_SUBSET = 0.7
DOOM_CUTOFF = 15  # a headline scoring >= this counts as doom
HISTORY_DAYS = 365
STREAK_THRESHOLD = 35  # a day this doom or worse extends the streak
MIN_FEEDS_OK = 5    # abort the run if fewer feeds than this succeed
MIN_HEADLINES = 40  # abort the run if fewer headlines than this were fetched

STOPWORDS = set(
    "the a an and or of to in on for with as at by from is are was were be been "
    "it its this that these those will would can could has have had not no vs via "
    "after amid among into over under more most".split()
)

# Topic buckets for the "what kind of doom" breakdown. A doom headline
# counts toward every topic with at least one keyword hit.
TOPICS = {
    "War": ["war", "invasion", "airstrike", "missile", "troops", "ceasefire",
            "battlefield", "military", "bombing", "bomb", "shelling", "nuclear",
            "offensive", "siege", "combat", "casualties", "warship", "drone strike"],
    "Disaster": ["earthquake", "flood", "hurricane", "wildfire", "tsunami",
                 "tornado", "storm", "drought", "landslide", "volcano",
                 "avalanche", "disaster", "evacuate", "evacuation", "rescue"],
    "Economy": ["recession", "inflation", "crash", "layoffs", "unemployment",
                "stocks", "debt", "default", "bankrupt", "tariff", "sanctions",
                "selloff", "market"],
    "Crime": ["murder", "shooting", "stabbing", "kidnapping", "arrested",
              "prison", "sentenced", "gunman", "robbery", "assault",
              "trafficking", "cartel", "gang", "homicide"],
    "Politics": ["election", "coup", "protest", "impeach", "scandal",
                 "corruption", "resign", "parliament", "crackdown",
                 "martial law", "authoritarian"],
    "Health": ["outbreak", "pandemic", "epidemic", "virus", "disease",
               "vaccine", "hospital", "ebola", "cholera", "dengue",
               "infection", "quarantine"],
}


def compile_topics():
    out = {}
    for topic, keys in TOPICS.items():
        pats = []
        for k in keys:
            base = r"\b" + re.escape(k)
            tail = r"\b" if k.endswith("s") else r"(?:s|es)?\b"
            pats.append(re.compile(base + tail, re.IGNORECASE))
        out[topic] = pats
    return out


def load(name, default):
    try:
        return json.loads((HERE / name).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def save(name, obj):
    (HERE / name).write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n",
                             encoding="utf-8")


def fetch(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=25) as r:
        return r.read()


def titles_from_xml(raw):
    """Return [(title, link)] from RSS (<item>) or Atom (<entry>)."""
    out = []
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return out
    for item in root.iter("item"):
        t = item.findtext("title")
        if t and t.strip():
            l = item.findtext("link") or ""
            out.append((t.strip(), l.strip()))
    if not out:
        # RSS 1.0 / RDF: items live in the http://purl.org/rss/1.0/ namespace
        ns1 = "{http://purl.org/rss/1.0/}"
        for item in root.iter(ns1 + "item"):
            t = item.findtext(ns1 + "title")
            if t and t.strip():
                l = item.findtext(ns1 + "link") or ""
                out.append((t.strip(), l.strip()))
    if not out:
        ns = {"a": "http://www.w3.org/2005/Atom"}
        for e in root.findall("a:entry", ns):
            t = e.findtext("a:title", "", ns)
            if t and t.strip():
                link = e.find("a:link", ns)
                href = link.get("href", "") if link is not None else ""
                out.append((t.strip(), href.strip()))
    return out


# Layoff pressure (Steve, 2026-11-21): the WARN source is scored on the
# trailing-180-day total of workers named in WARN notices, as a share of the
# BLS unemployed count. A grind of small weekly tolls accumulates into the
# score even when no single week spikes. Anchor: a 5% share scores 15 (the
# doom cutoff); the score scales linearly from there and caps at 100.
PRESSURE_WINDOW_DAYS = 180
PRESSURE_FULL_SHARE = 5.0
FALLBACK_UNEMPLOYED = 7_068_000  # BLS Oct 2026 (USDL-26-1632), if API is down


def fetch_unemployed():
    """Latest BLS unemployed count (series LNS13000000, values in thousands).
    Returns (count, 'YYYY-MM' period, source); source is 'BLS' or 'fallback'."""
    try:
        raw = fetch("https://api.bls.gov/publicAPI/v2/timeseries/data/"
                    "LNS13000000?latest=true")
        d = json.loads(raw)
        pt = d["Results"]["series"][0]["data"][0]
        return (int(float(pt["value"])) * 1000,
                f"{pt['year']}-{pt['period'][1:]}", "BLS")
    except Exception as ex:  # noqa: BLE001 - never let BLS kill the run
        print(f"BLS FAIL: {type(ex).__name__}: {ex}", file=sys.stderr)
        return FALLBACK_UNEMPLOYED, "2026-10", "fallback"


def titles_from_warn_csv(raw):
    """NextChapter's layoffs CSV is the WARN filings themselves, collected
    daily from state labor departments - the same notices Kadoa republishes,
    as a data file instead of an HTML table. The newest 25 filings with a
    worker count become headline-shaped items. Also returns the layoff
    pressure info computed over the FULL file (see PRESSURE_* above), or
    None when no filing carries a parseable notice date."""
    import csv
    import io
    text = raw.decode("utf-8-sig", "replace") if isinstance(raw, bytes) else raw
    rows = []
    for r in csv.DictReader(io.StringIO(text)):
        try:
            workers = int((r.get("workers") or "").replace(",", "").strip())
        except ValueError:
            continue
        company = (r.get("employer") or "").strip()
        state = (r.get("state") or "").strip()
        if workers <= 0 or not company or not state:
            continue
        link = ((r.get("nextchapter_url") or "").strip()
                or (r.get("source_url") or "").strip())
        rows.append(((r.get("notice_date") or "").strip(), workers, company,
                     state, link))
    rows.sort(key=lambda x: (x[0], x[1]), reverse=True)
    out, seen = [], set()
    for _, workers, company, state, link in rows:
        key = (company, state, workers)
        if key in seen:
            continue
        seen.add(key)
        noun = "layoff" if workers == 1 else "layoffs"
        out.append((f"{company} announces {workers:,} {noun} in {state}", link))
        if len(out) >= 25:
            break
    dated = []
    for ns, w, *_ in rows:
        try:
            dated.append((datetime.strptime(ns, "%Y-%m-%d").date(), w))
        except ValueError:
            continue
    info = None
    if dated:
        latest = max(d for d, _ in dated)

        def _win(days):
            return sum(w for d, w in dated if 0 <= (latest - d).days < days)

        w180 = _win(PRESSURE_WINDOW_DAYS)
        unemployed, period, src = fetch_unemployed()
        share = round(100.0 * w180 / unemployed, 2) if unemployed else 0.0
        info = {"workers_7d": _win(7), "workers_30d": _win(30),
                "workers_90d": _win(90), "workers_180d": w180,
                "unemployed": unemployed, "unemployed_period": period,
                "unemployed_source": src, "share_pct": share,
                "pressure_score": max(0, min(100, round(
                    15.0 * share / PRESSURE_FULL_SHARE))),
                "window_days": PRESSURE_WINDOW_DAYS,
                "full_share_pct": PRESSURE_FULL_SHARE,
                "as_of": latest.isoformat()}
    return out, info


def clean_gnews_title(t, url):
    """Google News RSS appends ' - Outlet' to every title; strip it."""
    if "news.google.com" in url and " - " in t:
        return t.rsplit(" - ", 1)[0].strip()
    return t


def compile_lexicon(lex):
    """Word-boundary matching, case-insensitive, with optional plural s/es."""
    pats = []
    for k, w in lex.get("weights", {}).items():
        base = r"\b" + re.escape(k)
        tail = r"\b" if k.endswith("s") else r"(?:s|es)?\b"
        pats.append((k, re.compile(base + tail, re.IGNORECASE), w))
    return pats


def score_headline(text, patterns):
    return max(0, min(100, sum(w for _, rx, w in patterns if rx.search(text))))


def score_breakdown(text, patterns):
    """Which lexicon keywords fired, with weights, heaviest first."""
    hits = [(k, w) for k, rx, w in patterns if rx.search(text)]
    hits.sort(key=lambda kw: -kw[1])
    return [{"keyword": k, "weight": w} for k, w in hits]


def norm_words(text):
    return {w for w in re.findall(r"[a-z]{4,}", text.lower())
            if w not in STOPWORDS}


def jaccard(a, b):
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def dedupe(headlines):
    """Drop near-duplicate stories across sources; keep highest score."""
    kept = []
    for h in sorted(headlines, key=lambda x: -x["score"]):
        words = norm_words(h["title"])
        dup = False
        for k in kept:
            kw = norm_words(k["title"])
            j = jaccard(words, kw)
            sub = (len(words & kw) / min(len(words), len(kw))) if words and kw else 0
            if j >= DEDUP_JACCARD or sub >= DEDUP_SUBSET:
                dup = True
                break
        if not dup:
            kept.append(h)
    return kept


def verdict(score):
    # score = % of today's unique stories that are doom (prevalence)
    if score < 15:
        return "Mostly survivable."
    if score < 30:
        return "Getting spicy."
    if score < 50:
        return "Rough out there."
    return "Everything is terrible."


# ---------------------------------------------------------------------------
# OG share image: pure-stdlib PNG writer + 3x5 pixel font. No dependencies.
# ---------------------------------------------------------------------------
FONT_3X5 = {
 "0": ("###","#.#","#.#","#.#","###"),
 "1": (".#.","##.",".#.",".#.","###"),
 "2": ("###","..#","###","#..","###"),
 "3": ("###","..#",".##","..#","###"),
 "4": ("#.#","#.#","###","..#","..#"),
 "5": ("###","#..","###","..#","###"),
 "6": ("###","#..","###","#.#","###"),
 "7": ("###","..#","..#",".#.",".#."),
 "8": ("###","#.#","###","#.#","###"),
 "9": ("###","#.#","###","..#","###"),
 "A": (".#.","#.#","###","#.#","#.#"),
 "B": ("##.","#.#","##.","#.#","##."),
 "C": (".##","#..","#..","#..",".##"),
 "D": ("##.","#.#","#.#","#.#","##."),
 "E": ("###","#..","##.","#..","###"),
 "F": ("###","#..","##.","#..","#.."),
 "G": (".##","#..","#.#","#.#",".##"),
 "H": ("#.#","#.#","###","#.#","#.#"),
 "I": ("###",".#.",".#.",".#.","###"),
 "J": ("..#","..#","..#","#.#",".#."),
 "K": ("#.#","#.#","##.","#.#","#.#"),
 "L": ("#..","#..","#..","#..","###"),
 "M": ("#.#","###","###","#.#","#.#"),
 "N": ("#.#","###","#.#","#.#","#.#"),
 "O": (".#.","#.#","#.#","#.#",".#."),
 "P": ("##.","#.#","##.","#..","#.."),
 "Q": (".#.","#.#","#.#","##.",".##"),
 "R": ("##.","#.#","##.","#.#","#.#"),
 "S": (".##","#..",".#.","..#",".##"),
 "T": ("###",".#.",".#.",".#.",".#."),
 "U": ("#.#","#.#","#.#","#.#","###"),
 "V": ("#.#","#.#","#.#","#.#",".#."),
 "W": ("#.#","#.#","###","###","#.#"),
 "X": ("#.#","#.#",".#.","#.#","#.#"),
 "Y": ("#.#","#.#",".#.",".#.",".#."),
 "Z": ("###","..#",".#.","#..","###"),
 " ": ("...","...","...","...","..."),
 ".": ("...","...","...","...",".#."),
 "%": ("#.#","..#",".#.","#..","#.#"),
 ",": ("...","...","...",".#.","#.."),
 "!": (".#.",".#.",".#.","...",".#."),
 "-": ("...","...","###","...","..."),
 "+": ("...",".#.","###",".#.","..."),
 ":": ("...",".#.","...",".#.","..."),
}

VERDICT_HEX = {
    "Mostly survivable.": "#7ee2a8",
    "Getting spicy.": "#ffd166",
    "Rough out there.": "#ff9f5a",
    "Everything is terrible.": "#ff5a52",
}


def _hexrgb(s):
    s = s.lstrip("#")
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def _write_png(path, w, h, px):
    import struct
    import zlib

    def chunk(tag, data):
        c = tag + data
        return (struct.pack(">I", len(data)) + c +
                struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF))

    rows = b"".join(b"\x00" + b"".join(bytes(p) for p in row) for row in px)
    blob = (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows))
            + chunk(b"IEND", b""))
    Path(path).write_bytes(blob)


def _draw_text(px, x, y, text, scale, color):
    h, w = len(px), len(px[0])
    for ch in text.upper():
        glyph = FONT_3X5.get(ch, FONT_3X5[" "])
        for r, row in enumerate(glyph):
            for c, on in enumerate(row):
                if on == "#":
                    for dy in range(scale):
                        for dx in range(scale):
                            yy, xx = y + r * scale + dy, x + c * scale + dx
                            if 0 <= yy < h and 0 <= xx < w:
                                px[yy][xx] = color
        x += 4 * scale
    return x


def make_og_image(score, verdict_text, date_str, n_sources, path):
    """Render a 1200x630 share card with today's score. Stdlib only."""
    W, H = 1200, 630
    bg, muted, light = (11, 14, 26), (139, 147, 167), (232, 234, 240)
    px = [[bg] * W for _ in range(H)]
    for y in range(14):  # red accent bar
        for x in range(W):
            px[y][x] = (229, 57, 53)
    vcolor = _hexrgb(VERDICT_HEX.get(verdict_text, "#e8eaf0"))

    def centered(y, text, scale, color):
        _draw_text(px, (W - len(text) * 4 * scale) // 2, y, text, scale, color)

    _draw_text(px, 60, 70, "DOOM GAUGE", 6, muted)
    _draw_text(px, 60, 130, date_str, 5, muted)
    centered(220, f"{score}%", 34, vcolor)
    centered(445, verdict_text, 9, light)
    centered(560, f"{n_sources} SOURCES - UPDATED HOURLY", 5, muted)
    _write_png(path, W, H, px)


KEV_URL = ("https://www.cisa.gov/sites/default/files/feeds/"
           "known_exploited_vulnerabilities.json")
VIX_URLS = [
    "https://stooq.com/q/d/l/?s=%5Evix&i=d",
    ("https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX"
     "?range=1y&interval=1d"),
]
GDELT_URL = ("https://api.gdeltproject.org/api/v2/doc/doc"
             "?query=%28war%20OR%20conflict%20OR%20airstrike%20OR%20missile%29"
             "&mode=timelinevol&format=json")
USGS_URL = ("https://earthquake.usgs.gov/fdsnws/event/1/query"
            "?format=geojson&minmagnitude=6&starttime={}&endtime={}")
GDACS_URL = "https://www.gdacs.org/xml/rss.xml"
KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json"
NEO_URL = ("https://api.nasa.gov/neo/rest/v1/feed"
           "?start_date={}&end_date={}&api_key={}")
NEO_MAX_LUNAR = 10.0
WFIGS_URL = ("https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/"
             "services/WFIGS_Incident_Locations_Current/FeatureServer/0/query")
POLY_URL = "https://gamma-api.polymarket.com/public-search?q={}&limit_per_type=10"
POLY_QUERIES = ["nuclear war", "us recession", "pandemic", "world war"]
ACLED_AGG_URL = "https://api.acleddata.com/agg/agg"
# Bulletin of the Atomic Scientists, set 2026-01-27. Update by hand each
# January; there is no machine feed for it.
DOOMSDAY_CLOCK = {"seconds": 85, "year": 2026}
KEV_DAYS = 365
KEV_ITEMS_PER_DAY = 3


def kev_series():
    """Daily CISA KEV additions for the last KEV_DAYS days, rebuilt from the
    full catalog each run (so the chart backfills instantly). Returns
    [{date, count, items: [{cve, product}]}] or None on any failure; the
    caller keeps the previous series when this returns None."""
    try:
        cat = json.loads(fetch(KEV_URL))
        vulns = cat["vulnerabilities"]
    except Exception as ex:  # noqa: BLE001 - KEV must never kill the run
        print(f"KEV FAIL: {type(ex).__name__}: {ex}", file=sys.stderr)
        return None
    by_date = {}
    for v in vulns:
        d = (v.get("dateAdded") or "").strip()
        if not d:
            continue
        e = by_date.setdefault(d, {"date": d, "count": 0, "items": []})
        e["count"] += 1
        if len(e["items"]) < KEV_ITEMS_PER_DAY:
            e["items"].append({
                "cve": v.get("cveID", ""),
                "product": ((v.get("vendorProject", "") + " " +
                             v.get("product", "")).strip())})
    cutoff = (datetime.now(DENVER).date() -
              timedelta(days=KEV_DAYS - 1)).isoformat()
    return [by_date[d] for d in sorted(by_date) if d >= cutoff]


def headline_topics(title, topic_pats):
    """Names of every topic bucket with at least one keyword hit in title."""
    return [t for t, pats in topic_pats.items()
            if any(p.search(title) for p in pats)]


def vix_series():
    """Daily VIX closes for the trailing 365 days as
    [{"date": "YYYY-MM-DD", "close": float}], oldest first, or None on
    failure. Stooq's free daily CSV first, Yahoo's chart API as fallback.
    The bot re-pulls the full window each run, so the series self-heals
    and backfills instantly. VIX trades weekdays only, so gaps are
    normal and the chart connects consecutive closes."""
    cutoff = (datetime.now(timezone.utc).date()
              - timedelta(days=365)).isoformat()
    rows = []
    try:
        text = fetch(VIX_URLS[0])
        if isinstance(text, bytes):
            text = text.decode("utf-8", "replace")
        for line in text.splitlines()[1:]:
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 5 or not parts[0][:4].isdigit():
                continue
            try:
                close = float(parts[4])
            except ValueError:
                continue
            if parts[0] >= cutoff:
                rows.append({"date": parts[0], "close": round(close, 2)})
    except Exception as e:
        print(f"VIX stooq fetch failed: {e}")
    if not rows:
        try:
            raw = fetch(VIX_URLS[1])
            result = json.loads(raw)["chart"]["result"][0]
            stamps = result.get("timestamp") or []
            closes = (result.get("indicators", {}).get("quote", [{}])[0]
                      .get("close") or [])
            for ts, close in zip(stamps, closes):
                if close is None:
                    continue
                day = datetime.fromtimestamp(ts, timezone.utc) \
                    .date().isoformat()
                if day >= cutoff:
                    rows.append({"date": day, "close": round(close, 2)})
        except Exception as e:
            print(f"VIX yahoo fetch failed: {e}")
    if not rows:
        return None
    rows.sort(key=lambda r: r["date"])
    deduped = {}
    for r in rows:
        deduped[r["date"]] = r
    return [deduped[d] for d in sorted(deduped)]


def _json_fetch(url):
    return json.loads(fetch(url))


def merge_series(prev, fresh, days=365):
    """Merge fresh rows into the previous series by date (fresh wins),
    pruned to the trailing `days` window. Rows are dicts with a date.
    Used by sources that only publish a recent window (Kp, NeoWs) or a
    daily snapshot (Polymarket, WFIGS), so their history accumulates."""
    by = {}
    for row in (prev or []):
        if isinstance(row, dict) and row.get("date"):
            by[row["date"]] = row
    for row in (fresh or []):
        if isinstance(row, dict) and row.get("date"):
            by[row["date"]] = row
    cutoff = (datetime.now(DENVER).date()
              - timedelta(days=days - 1)).isoformat()
    return [by[d] for d in sorted(by) if d >= cutoff]


BLEND_WORLD_WEIGHT = 0.30


def _latest(rows, max_age_days=2):
    """Newest row in a series, or None if missing or older than
    max_age_days (Denver today). Used for series that publish a value
    for every period (VIX, GDELT, odds, Kp, asteroids, wildfires)."""
    if not rows:
        return None
    row = max(rows, key=lambda r: r.get("date", ""))
    try:
        age = (datetime.now(DENVER).date()
               - datetime.strptime(row["date"], "%Y-%m-%d").date()).days
    except (KeyError, ValueError):
        return None
    return row if -1 <= age <= max_age_days else None


def _today_count(rows, today_str):
    """Count for today from a complete count series (KEV, USGS, GDACS):
    a missing date in a complete series means zero events, not missing
    data. None only when the series itself is absent."""
    if not rows:
        return None
    for r in rows:
        if r.get("date") == today_str:
            return r.get("count", 0)
    return 0


def _norm(value, lo, hi):
    """Linear 0-100 normalization: lo maps to 0, hi maps to 100,
    clamped. None in, None out."""
    if value is None:
        return None
    return max(0.0, min(100.0, 100.0 * (value - lo) / (hi - lo)))


def world_component(kev, vix, gdelt, quake, gdacs, acled, odds, kp, neo,
                    fire, today_str, oil=None, outage=None, flu=None,
                    drought=None, food=None, claims=None, curve=None,
                    flood=None, volcano=None, temp=None):
    """Real-world doom component, 0-100: equal-weight average of every
    available indicator's current value, each normalized against a
    fixed reference scale (README has the table). Indicators with no
    fresh value are excluded and the rest re-weight. Returns
    (score, parts); score is None when nothing is available."""
    parts = {}
    row = _latest(vix)
    if row:
        parts["VIX"] = _norm(row.get("close"), 12, 40)
    count = _today_count(kev, today_str)
    if count is not None:
        parts["KEV"] = _norm(count, 0, 10)
    row = _latest(gdelt)
    if row:
        parts["GDELT"] = _norm(row.get("value"), 5, 25)
    count = _today_count(quake, today_str)
    if count is not None:
        parts["quakes"] = _norm(count, 0, 5)
    count = _today_count(gdacs, today_str)
    if count is not None:
        parts["GDACS"] = _norm(count, 0, 3)
    row = _latest(acled)
    if row:
        parts["ACLED"] = _norm(row.get("fatalities"), 100, 800)
    row = _latest(odds)
    if row:
        parts["odds"] = _norm(row.get("value"), 0, 100)
    row = _latest(kp)
    if row:
        parts["Kp"] = _norm(row.get("kp"), 0, 9)
    row = _latest(neo)
    if row:
        parts["asteroids"] = _norm(row.get("count", 0), 0, 2)
    row = _latest(fire)
    if row:
        parts["wildfires"] = _norm(row.get("fires"), 100, 2500)
    # Batch 2 (v1.29.0): scales set from observed data ranges where
    # the source could be sampled; OUTAGE, FLOOD and VOLCANO scales
    # are provisional until a few bot runs of real data land.
    row = _latest(oil, 4)
    if row:
        parts["oil"] = _norm(row.get("close"), 50, 120)
    row = _latest(outage, 3)
    if row:
        parts["outages"] = _norm(row.get("count"), 0, 15)
    row = _latest(flu, 21)
    if row:
        parts["flu"] = _norm(row.get("value"), 1, 8)
    row = _latest(drought, 10)
    if row:
        parts["drought"] = _norm(row.get("value"), 0, 25)
    row = _latest(food, 80)
    if row:
        parts["food"] = _norm(row.get("value"), 90, 170)
    row = _latest(claims, 14)
    if row:
        parts["claims"] = _norm(row.get("value"), 180000, 500000)
    row = _latest(curve, 4)
    if row:
        parts["yield_curve"] = _norm(row.get("inv"), -0.5, 1.0)
    row = _latest(flood, 1)
    if row:
        parts["floods"] = _norm(row.get("count"), 0, 200)
    row = _latest(volcano, 16)
    if row:
        parts["volcanoes"] = _norm(row.get("count"), 10, 35)
    row = _latest(temp, 60)
    if row:
        parts["temperature"] = _norm(row.get("value"), 0.9, 1.9)
    parts = {k: round(v, 1) for k, v in parts.items() if v is not None}
    if not parts:
        return None, {}
    return round(sum(parts.values()) / len(parts), 1), parts


def gdelt_series():
    """GDELT conflict coverage: percent of worldwide news matching
    war/conflict keywords, daily for 365 days, re-pulled in full each
    run. Returns [{date, value}] or None on failure. Tries the
    start/end-datetime form first, then timespan forms: the DOC API is
    picky and answers some parameter shapes with plain-text errors, so
    each attempt logs what came back."""
    now = datetime.now(timezone.utc)
    start = now - timedelta(days=365)
    urls = [
        GDELT_URL + "&startdatetime=" + start.strftime("%Y%m%d%H%M%S")
        + "&enddatetime=" + now.strftime("%Y%m%d%H%M%S"),
        GDELT_URL + "&timespan=365d",
        GDELT_URL + "&timespan=12m",
    ]
    for url in urls:
        try:
            raw = fetch(url)
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            data = json.loads(raw)
            series = data["timeline"]
            points = max((s.get("data") or [] for s in series), key=len)
        except Exception as e:
            snippet = ""
            try:
                snippet = str(raw)[:120].replace("\n", " ")
            except Exception:
                pass
            print(f"GDELT attempt failed ({e}); response starts: {snippet}")
            continue
        rows = []
        for p in points:
            raw_date = str(p.get("date", ""))
            if len(raw_date) < 8:
                continue
            try:
                rows.append({"date": f"{raw_date[0:4]}-{raw_date[4:6]}-"
                             f"{raw_date[6:8]}",
                             "value": round(float(p["value"]), 3)})
            except (KeyError, TypeError, ValueError):
                continue
        if rows:
            return rows
    return None


def quake_series():
    """USGS magnitude 6+ earthquakes per day, trailing 365 days, rebuilt
    from the event API each run. [{date, count, max_mag, place}] or None."""
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=365)
    try:
        feats = _json_fetch(USGS_URL.format(start.isoformat(),
                                            end.isoformat()))["features"]
    except Exception as e:
        print(f"USGS fetch failed: {e}")
        return None
    by = {}
    for f in feats:
        props = f.get("properties") or {}
        ts, mag = props.get("time"), props.get("mag")
        if ts is None or mag is None:
            continue
        day = datetime.fromtimestamp(ts / 1000, timezone.utc) \
            .date().isoformat()
        e = by.setdefault(day, {"date": day, "count": 0, "max_mag": 0,
                                "place": ""})
        e["count"] += 1
        if mag > e["max_mag"]:
            e["max_mag"] = mag
            e["place"] = props.get("place") or ""
    return [by[d] for d in sorted(by)]


def gdacs_fresh_events():
    """Orange and Red GDACS alerts in the current RSS feed as
    [{id, date, type, level, name}]. The feed only holds recent events,
    so the caller accumulates these into a stored event list."""
    try:
        root = ET.fromstring(fetch(GDACS_URL))
    except Exception as e:
        print(f"GDACS fetch failed: {e}")
        return None
    out = []
    for item in root.iter("item"):
        fields = {}
        for child in item:
            fields[child.tag.split("}")[-1]] = (child.text or "").strip()
        level = fields.get("alertlevel", "")
        if level not in ("Orange", "Red"):
            continue
        day = ""
        for key in ("fromdate", "pubDate"):
            raw = fields.get(key, "")
            for fmt in ("%a, %d %b %Y %H:%M:%S %Z", "%d/%m/%Y %H:%M:%S"):
                try:
                    day = datetime.strptime(raw, fmt).date().isoformat()
                    break
                except ValueError:
                    continue
            if day:
                break
        if not day:
            continue
        out.append({"id": fields.get("eventid", ""), "date": day,
                    "type": fields.get("eventtype", ""), "level": level,
                    "name": fields.get("title", "")[:80]})
    return out


def gdacs_build(events):
    """Group accumulated GDACS events into the per-day chart series."""
    by = {}
    for ev in events or []:
        e = by.setdefault(ev["date"], {"date": ev["date"], "count": 0,
                                       "items": []})
        e["count"] += 1
        if len(e["items"]) < 3:
            e["items"].append({"type": ev.get("type", ""),
                               "level": ev.get("level", ""),
                               "name": ev.get("name", "")})
    return [by[d] for d in sorted(by)]


def kp_fresh():
    """Daily max Kp from NOAA SWPC (rolling recent window of 3-hourly
    values). Caller merges into the stored series. [{date, kp}] or None."""
    try:
        data = _json_fetch(KP_URL)
    except Exception as e:
        print(f"KP fetch failed: {e}")
        return None
    by = {}
    for row in data:
        try:
            if isinstance(row, dict):
                day, kp = str(row["time_tag"])[:10], float(row["Kp"])
            else:  # older array-of-arrays shape
                day, kp = str(row[0])[:10], float(row[1])
        except (KeyError, TypeError, ValueError, IndexError):
            continue
        if day not in by or kp > by[day]["kp"]:
            by[day] = {"date": day, "kp": kp}
    return [by[d] for d in sorted(by)] or None


def neo_fresh():
    """NASA NeoWs feed for the last 8 days: asteroids passing within
    NEO_MAX_LUNAR lunar distances per day, plus the day's closest
    approach. [{date, count, closest_ld, closest_name}] or None."""
    key = os.environ.get("NASA_API_KEY") or "DEMO_KEY"
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=7)
    try:
        by_day = _json_fetch(NEO_URL.format(start.isoformat(),
                                            end.isoformat(),
                                            key))["near_earth_objects"]
    except Exception as e:
        print(f"NEO fetch failed: {e}")
        return None
    rows = []
    for day in sorted(by_day):
        count = 0
        closest_ld, closest_name = None, ""
        for obj in by_day[day]:
            for approach in obj.get("close_approach_data") or []:
                try:
                    ld = float(approach["miss_distance"]["lunar"])
                except (KeyError, TypeError, ValueError):
                    continue
                if closest_ld is None or ld < closest_ld:
                    closest_ld, closest_name = ld, obj.get("name", "")
                if ld < NEO_MAX_LUNAR:
                    count += 1
        rows.append({"date": day, "count": count,
                     "closest_ld": (round(closest_ld, 1)
                                    if closest_ld is not None else None),
                     "closest_name": closest_name})
    return rows or None


def fire_fresh(today):
    """Current US wildfire snapshot from WFIGS: active incident count and
    total acres, stored against today. [{date, fires, acres}] or None."""
    base = WFIGS_URL + "?"
    try:
        counted = _json_fetch(base + urllib.parse.urlencode(
            {"where": "1=1", "returnCountOnly": "true", "f": "json"}))
        stats = _json_fetch(base + urllib.parse.urlencode({
            "where": "1=1",
            "outStatistics": json.dumps([{
                "statisticType": "sum", "onStatisticField": "IncidentSize",
                "outStatisticFieldName": "acres"}]),
            "f": "json"}))
        fires = int(counted["count"])
        acres = stats["features"][0]["attributes"]["acres"] or 0
    except Exception as e:
        print(f"WFIGS fetch failed: {e}")
        return None
    return [{"date": today, "fires": fires, "acres": round(float(acres))}]


def odds_fresh(today):
    """Polymarket catastrophe basket: average Yes price (percent) across
    active, liquid markets matching doom queries. One point per day,
    accumulated by the caller. [{date, value, markets}] or None."""
    prices = []
    for q in POLY_QUERIES:
        try:
            data = _json_fetch(POLY_URL.format(urllib.parse.quote(q)))
        except Exception as e:
            print(f"Polymarket search failed ({q}): {e}")
            continue
        for event in data.get("events") or []:
            for m in event.get("markets") or []:
                if m.get("closed") or not m.get("active"):
                    continue
                try:
                    outcomes = json.loads(m.get("outcomes") or "[]")
                    raw_prices = json.loads(m.get("outcomePrices") or "[]")
                    volume = float(m.get("volume") or 0)
                except (TypeError, ValueError):
                    continue
                if outcomes[:1] != ["Yes"] or not raw_prices \
                        or volume < 10000:
                    continue
                try:
                    prices.append(float(raw_prices[0]) * 100)
                except (TypeError, ValueError):
                    continue
    if not prices:
        return None
    return [{"date": today, "value": round(sum(prices) / len(prices), 1),
             "markets": len(prices)}]


def acled_series():
    """ACLED reported conflict fatalities per day, trailing 365 days.
    Needs ACLED_API_KEY and ACLED_EMAIL in the environment (repo
    secrets passed by the workflow); returns None when unconfigured or
    on failure, and the caller keeps the previous series."""
    key = os.environ.get("ACLED_API_KEY")
    email = os.environ.get("ACLED_EMAIL")
    if not key or not email:
        return None
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=365)
    params = {"key": key, "email": email, "group_by": "event_date",
              "event_date": f"{start.isoformat()}|{end.isoformat()}",
              "event_date_where": "BETWEEN", "limit": 400}
    try:
        rows_in = _json_fetch(ACLED_AGG_URL + "?"
                              + urllib.parse.urlencode(params))["data"]
    except Exception as e:
        print(f"ACLED fetch failed: {e}")
        return None
    rows = []
    for r in rows_in:
        try:
            rows.append({"date": r["event_date"],
                         "fatalities": int(r["fatalities"])})
        except (KeyError, TypeError, ValueError):
            continue
    return rows or None


OIL_URLS = ["https://stooq.com/q/d/l/?s=cbf.f&i=d",
            "https://stooq.com/q/d/l/?s=cl.f&i=d"]


def _stooq_rows(text, cutoff):
    rows = []
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    for line in text.splitlines()[1:]:
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 5 or not parts[0][:4].isdigit():
            continue
        try:
            close = float(parts[4])
        except ValueError:
            continue
        if parts[0] >= cutoff:
            rows.append({"date": parts[0], "close": round(close, 2)})
    rows.sort(key=lambda r: r["date"])
    deduped = {r["date"]: r for r in rows}
    return [deduped[d] for d in sorted(deduped)]


OIL_YAHOO_URLS = [
    ("https://query1.finance.yahoo.com/v8/finance/chart/BZ%3DF"
     "?range=1y&interval=1d"),
    ("https://query1.finance.yahoo.com/v8/finance/chart/CL%3DF"
     "?range=1y&interval=1d"),
]


def oil_series():
    """Daily Brent crude closes for 365 days (Stooq cbf.f), WTI
    (cl.f) as fallback, or None. Validates the payload parses as a
    price CSV, so an HTML challenge page falls through to the next
    symbol instead of poisoning the series. Stooq challenges the
    GitHub runner too, so Yahoo's chart API (Brent BZ=F, then WTI
    CL=F) is the second fallback, same parsing as vix_series."""
    cutoff = (datetime.now(timezone.utc).date()
              - timedelta(days=365)).isoformat()
    for url in OIL_URLS:
        try:
            rows = _stooq_rows(fetch(url), cutoff)
        except Exception as e:
            print(f"OIL fetch failed ({url}): {e}")
            continue
        if rows:
            return rows
    for url in OIL_YAHOO_URLS:
        try:
            raw = fetch(url)
            result = json.loads(raw)["chart"]["result"][0]
            stamps = result.get("timestamp") or []
            closes = (result.get("indicators", {})
                      .get("quote", [{}])[0].get("close") or [])
            rows = []
            for ts, close in zip(stamps, closes):
                if close is None:
                    continue
                day = datetime.fromtimestamp(ts, timezone.utc) \
                    .date().isoformat()
                if day >= cutoff:
                    rows.append({"date": day,
                                 "close": round(close, 2)})
        except Exception as e:
            print(f"OIL yahoo fetch failed ({url}): {e}")
            continue
        if rows:
            rows.sort(key=lambda r: r["date"])
            deduped = {r["date"]: r for r in rows}
            return [deduped[d] for d in sorted(deduped)]
    return None


def outage_series():
    """IODA country-level internet outage events per day for 365
    days, full re-pull: [{date, count}] or None."""
    now = datetime.now(timezone.utc)
    # A single 365-day events query times out even on a healthy
    # network path; four quarterly chunks answer reliably.
    events = []
    ok_chunks = 0
    for q in range(4):
        start = now - timedelta(days=365 - q * 91)
        end = now - timedelta(days=max(0, 274 - q * 91)) \
            if q < 3 else now
        url = ("https://api.ioda.inetintel.cc.gatech.edu/v2/outages/"
               f"events/?entityType=country"
               f"&from={int(start.timestamp())}"
               f"&until={int(end.timestamp())}&format=ioda&limit=10000")
        try:
            data = _json_fetch(url)
        except Exception as e:
            print(f"IODA chunk {q} failed: {e}")
            continue
        chunk = data.get("data") if isinstance(data, dict) else None
        if isinstance(chunk, dict):
            chunk = chunk.get("events") or chunk.get("data")
        if isinstance(chunk, list):
            events.extend(chunk)
            ok_chunks += 1
    if not ok_chunks:
        return None
    # Raw IODA events are mostly trivial BGP blips (about 70 a day,
    # median score ~600). The doom signal is significant outages:
    # score >= 10000, roughly the top decile, a handful per day.
    # Dedupe on (country, start) because chunk boundaries overlap.
    counts = {}
    seen = set()
    for ev in events:
        if not isinstance(ev, dict):
            continue
        try:
            if float(ev.get("score") or 0) < 10000:
                continue
        except (TypeError, ValueError):
            continue
        ts = ev.get("from") or ev.get("startDate") or ev.get("start")
        code = ((ev.get("entity") or {}).get("code")
                if isinstance(ev.get("entity"), dict) else None)
        key = (code, ts)
        if key in seen:
            continue
        seen.add(key)
        try:
            day = datetime.fromtimestamp(int(ts), timezone.utc) \
                .date().isoformat()
        except (TypeError, ValueError, OSError, OverflowError):
            continue
        counts[day] = counts.get(day, 0) + 1
    if not counts:
        return None
    return [{"date": d, "count": counts[d]} for d in sorted(counts)]


def _epi_sunday(year, week):
    """Sunday starting MMWR epi week `week` of epi year `year`."""
    jan1 = datetime(year, 1, 1).date()
    first = jan1 - timedelta(days=(jan1.weekday() + 1) % 7)
    if (jan1 - first).days > 3:
        first += timedelta(days=7)
    return first + timedelta(weeks=week - 1)


def _epiweek_of(d):
    sunday = d - timedelta(days=(d.weekday() + 1) % 7)
    year = (sunday + timedelta(days=3)).year
    return year * 100 + ((sunday - _epi_sunday(year, 1)).days // 7) + 1


def flu_series():
    """CDC influenza-like illness (weighted ILI %) by epi week for
    the trailing year, via CMU Delphi's FluView mirror:
    [{date (Sunday of epi week), value}] or None."""
    today_d = datetime.now(DENVER).date()
    weeks = []
    cursor = today_d - timedelta(days=371)
    while cursor <= today_d:
        w = _epiweek_of(cursor)
        if w not in weeks:
            weeks.append(w)
        cursor += timedelta(days=7)
    weeks.append(_epiweek_of(today_d))
    url = ("https://api.delphi.cmu.edu/epidata/fluview/?epiweeks="
           + ",".join(str(w) for w in weeks) + "&regions=nat")
    try:
        data = _json_fetch(url)
        rows_in = data["epidata"]
    except Exception as e:
        print(f"FluView fetch failed: {e}")
        return None
    rows = []
    for r in rows_in:
        value = r.get("wili")
        if value is None:
            value = r.get("ili")
        try:
            ew = int(r["epiweek"])
            day = _epi_sunday(ew // 100, ew % 100).isoformat()
            rows.append({"date": day, "value": round(float(value), 2)})
        except (KeyError, TypeError, ValueError):
            continue
    rows.sort(key=lambda r: r["date"])
    return rows or None


def drought_series():
    """Percent of CONUS in severe drought or worse (USDM categories
    D3 + D4), weekly for the trailing year, from the US Drought
    Monitor data service: [{date, value}] or None."""
    today_d = datetime.now(DENVER).date()
    start = today_d - timedelta(days=370)
    fmt = lambda d: f"{d.month}/{d.day}/{d.year}"
    url = ("https://usdmdataservices.unl.edu/api/USStatistics/"
           "GetDroughtSeverityStatisticsByAreaPercent?aoi=us"
           f"&startdate={fmt(start)}&enddate={fmt(today_d)}"
           "&statisticsType=1")
    try:
        raw = fetch(url)
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
        reader = csv.DictReader(raw.splitlines())
        rows = []
        for r in reader:
            # The service returns both CONUS and Total rows per week;
            # keep CONUS only or every date lands twice.
            if (r.get("AreaOfInterest") or "").strip() != "CONUS":
                continue
            md = (r.get("MapDate") or "").strip()
            if len(md) != 8:
                continue
            value = float(r["D3"]) + float(r["D4"])
            rows.append({"date": f"{md[0:4]}-{md[4:6]}-{md[6:8]}",
                         "value": round(value, 2)})
    except Exception as e:
        print(f"Drought fetch failed: {e}")
        return None
    rows.sort(key=lambda r: r["date"])
    return rows or None


def _fred_rows(series_id, days_back=400):
    """FRED fredgraph CSV (no key): [{date, value}] oldest first."""
    start = (datetime.now(timezone.utc).date()
             - timedelta(days=days_back)).isoformat()
    raw = fetch("https://fred.stlouisfed.org/graph/fredgraph.csv"
                f"?id={series_id}&cosd={start}")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "replace")
    rows = []
    for line in raw.splitlines()[1:]:
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 2 or len(parts[0]) != 10:
            continue
        try:
            rows.append({"date": parts[0], "value": float(parts[1])})
        except ValueError:
            continue
    rows.sort(key=lambda r: r["date"])
    return rows


def claims_series():
    """Weekly initial US jobless claims (FRED ICSA):
    [{date, value}] or None."""
    try:
        rows = _fred_rows("ICSA")
    except Exception as e:
        print(f"Claims fetch failed: {e}")
        return None
    for r in rows:
        r["value"] = int(r["value"])
    return rows or None


def curve_series():
    """10Y minus 2Y Treasury spread (FRED T10Y2Y), daily:
    [{date, value, inv}] where inv = -value, the doom direction
    (inverted curve = positive doom), or None."""
    try:
        rows = _fred_rows("T10Y2Y")
    except Exception as e:
        print(f"Yield curve fetch failed: {e}")
        return None
    for r in rows:
        r["value"] = round(r["value"], 2)
        r["inv"] = round(-r["value"], 2)
    return rows or None


def food_series():
    """Global food price index, monthly: [{date, value}] or None.
    FAO's published CSV first (tolerant parse: a date-like first
    column and the index in the second), FRED's IMF food price index
    (PFOODINDEXM) as fallback."""
    fao_urls = [
        "https://www.fao.org/media/docs/worldfoodsituationlibraries/"
        "food_price_indices_data_new.csv",
        "https://www.fao.org/media/docs/worldfoodsituationlibraries/"
        "food_price_indices_data.csv",
    ]
    for url in fao_urls:
        try:
            raw = fetch(url)
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            rows = []
            for line in raw.splitlines():
                parts = [p.strip().strip('"') for p in line.split(",")]
                if len(parts) < 2:
                    continue
                head = parts[0]
                day = None
                if len(head) == 7 and head[4] == "-":
                    day = head + "-01"
                elif len(head) == 4 and head.isdigit():
                    day = head + "-01-01"
                if not day:
                    continue
                try:
                    rows.append({"date": day,
                                 "value": round(float(parts[1]), 1)})
                except ValueError:
                    continue
            rows.sort(key=lambda r: r["date"])
            cutoff = (datetime.now(timezone.utc).date()
                      - timedelta(days=400)).isoformat()
            rows = [r for r in rows if r["date"] >= cutoff]
            if len(rows) >= 6:
                return rows
        except Exception as e:
            print(f"FAO food fetch failed ({url}): {e}")
    try:
        rows = _fred_rows("PFOODINDEXM")
        for r in rows:
            r["value"] = round(r["value"], 1)
        return rows or None
    except Exception as e:
        print(f"FRED food fetch failed: {e}")
        return None


def flood_fresh(today_str):
    """Active US flood alerts right now (NWS api.weather.gov):
    [{date, count}] snapshot or None. Counts Flood Warnings, Flash
    Flood Warnings and Flood Watches in the active alert feed."""
    # No limit parameter: the NWS API rejects it with HTTP 400.
    url = "https://api.weather.gov/alerts/active?status=actual"
    count = 0
    seen_pages = 0
    try:
        while url and seen_pages < 4:
            data = _json_fetch(url)
            for feat in data.get("features") or []:
                event = ((feat.get("properties") or {})
                         .get("event") or "")
                if "Flood" in event:
                    count += 1
            url = (data.get("pagination") or {}).get("next")
            seen_pages += 1
    except Exception as e:
        print(f"NWS flood fetch failed: {e}")
        return None
    return [{"date": today_str, "count": count}]


def volcano_fresh():
    """Smithsonian GVP weekly volcanic activity report (RSS): one
    row keyed to the newest report item's date, counting the
    volcanoes in the report: [{date, count, names}] or None."""
    try:
        raw = fetch("https://volcano.si.edu/news/"
                    "WeeklyVolcanoRSS.xml")
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
    except Exception as e:
        print(f"GVP fetch failed: {e}")
        return None
    items = re.findall(r"<item>(.*?)</item>", raw, re.S)
    rows = []
    names = []
    latest = None
    for item in items:
        tm = re.search(r"<title>(.*?)</title>", item, re.S)
        title = ""
        if tm:
            title = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1",
                           tm.group(1), flags=re.S).strip()
        if title:
            names.append(title)
        pm = re.search(r"<pubDate>(.*?)</pubDate>", item, re.S)
        if pm:
            try:
                dt = parsedate_to_datetime(pm.group(1).strip())
                day = dt.date().isoformat()
                if latest is None or day > latest:
                    latest = day
            except (TypeError, ValueError):
                continue
    if not items or latest is None:
        return None
    return [{"date": latest, "count": len(items), "names": names[:3]}]


def temp_series():
    """NASA GISS global land-ocean temperature anomaly by month
    (degrees C vs the 1951-1980 baseline), trailing 400 days:
    [{date, value}] or None."""
    try:
        raw = fetch("https://data.giss.nasa.gov/gistemp/"
                    "tabledata_v4/GLB.Ts+dSST.csv")
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
    except Exception as e:
        print(f"GISS fetch failed: {e}")
        return None
    cutoff = (datetime.now(timezone.utc).date()
              - timedelta(days=400)).isoformat()
    rows = []
    for line in raw.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 13 or not parts[0].isdigit():
            continue
        year = int(parts[0])
        for month in range(1, 13):
            cell = parts[month]
            if cell in ("***", "", "*** "):
                continue
            try:
                value = float(cell)
            except ValueError:
                continue
            day = f"{year:04d}-{month:02d}-01"
            if day >= cutoff:
                rows.append({"date": day, "value": value})
    rows.sort(key=lambda r: r["date"])
    return rows or None


def mark_stale(feeds_ok, total_heads, n_feeds):
    """Too few feeds/headlines for an honest score. Keep the last good
    doom.json, flag it stale, and exit 0 so the workflow commits the
    flag instead of failing silently."""
    doom = load("doom.json", None)
    if doom is None:
        print(f"ABORT: only {feeds_ok}/{n_feeds} feeds ok, "
              f"{total_heads} headlines — and no previous doom.json to keep.",
              file=sys.stderr)
        sys.exit(1)
    reason = (f"only {feeds_ok}/{n_feeds} feeds ok, {total_heads} headlines "
              f"(minimums: {MIN_FEEDS_OK} feeds, {MIN_HEADLINES} headlines)")
    doom["stale"] = True
    doom["stale_reason"] = reason
    doom["last_attempt"] = datetime.now(timezone.utc).isoformat()
    doom["generated_at"] = doom["last_attempt"]
    save("doom.json", doom)
    print(f"STALE: {reason} — kept last good score {doom.get('score')}.")
    sys.exit(0)


def main():
    feeds = load("feeds.json", [])
    lex = load("doom_lexicon.json", {"weights": {}})
    patterns = compile_lexicon(lex)

    per_source = []
    all_heads = []
    health = []
    layoff_info = {}
    for f in feeds:
        name, url = f["name"], f["url"]
        score_override = None
        try:
            raw = fetch(url)
            if f.get("type") == "warncsv":
                items, warn_info = titles_from_warn_csv(raw)
                if warn_info:
                    score_override = warn_info["pressure_score"]
                    layoff_info.update(warn_info)
                    print(f"LAYOFF PRESSURE {name}: "
                          f"{warn_info['workers_180d']:,} workers / 180d = "
                          f"{warn_info['share_pct']}% of "
                          f"{warn_info['unemployed']:,} unemployed "
                          f"({warn_info['unemployed_source']} "
                          f"{warn_info['unemployed_period']}) -> score "
                          f"{score_override}")
            else:
                items = titles_from_xml(raw)
            if "news.google.com" in url:
                items = [(clean_gnews_title(t, url), l) for t, l in items]
        except Exception as ex:  # noqa: BLE001 - one bad feed must not kill the run
            print(f"FEED FAIL {name}: {type(ex).__name__}: {ex}", file=sys.stderr)
            health.append({"name": name, "url": url, "ok": False, "headlines": 0,
                           "error": type(ex).__name__, "sample": []})
            continue
        scored = [{"title": t, "link": l,
                   "score": (score_override if score_override is not None
                             else score_headline(t, patterns)),
                   "source": name} for t, l in items]
        health.append({"name": name, "url": url, "ok": True, "headlines": len(items),
                       "error": None,
                       "sample": [{"title": h["title"], "score": h["score"],
                                   "link": h["link"]}
                                  for h in sorted(scored, key=lambda h: -h["score"])[:8]]})
        all_heads.extend(scored)
        prev = (round(100 * sum(1 for h in scored if h["score"] >= DOOM_CUTOFF)
                      / len(scored), 1) if scored else 0.0)
        per_source.append({"name": name, "score": prev, "count": len(scored),
                           "doom": sum(1 for h in scored
                                       if h["score"] >= DOOM_CUTOFF)})
        print(f"FEED OK {name}: {len(scored)} headlines, doom share {prev}%")

    feeds_ok, total_heads = len(per_source), len(all_heads)
    if feeds_ok < MIN_FEEDS_OK or total_heads < MIN_HEADLINES:
        mark_stale(feeds_ok, total_heads, len(feeds))

    # Sources that returned nothing, or whose headlines matched zero keywords,
    # carry no signal — exclude them from the score.
    signaling = {h["source"] for h in all_heads if h["score"] > 0}
    calc_heads = [h for h in all_heads if h["source"] in signaling]
    n_dropped_src = len({h["source"] for h in all_heads}) - len(signaling)
    if n_dropped_src:
        print(f"EXCLUDED {len(all_heads) - len(calc_heads)} headlines from "
              f"{n_dropped_src} non-signaling sources: "
              f"{sorted({h['source'] for h in all_heads} - signaling)}")

    unique = dedupe(calc_heads)
    n = len(unique)
    overall = (round(100 * sum(1 for h in unique if h["score"] >= DOOM_CUTOFF) / n, 1)
               if n else 0.0)
    top = sorted(unique, key=lambda h: -h["score"])[:8]

    total_doom = sum(s["doom"] for s in per_source)
    champ = max(per_source, key=lambda s: s["doom"])
    contributor = ({"name": champ["name"],
                    "share": round(100 * champ["doom"] / total_doom, 1)}
                   if total_doom else None)

    now_denver = datetime.now(DENVER)
    today = now_denver.strftime("%Y-%m-%d")

    doom_heads = [h for h in unique if h["score"] >= DOOM_CUTOFF]

    # Keyword tally: total weight per keyword across today's doom headlines.
    tally = {}
    for h in doom_heads:
        for hit in score_breakdown(h["title"], patterns):
            tally[hit["keyword"]] = tally.get(hit["keyword"], 0) + hit["weight"]
    keyword_tally = sorted(({"keyword": k, "weight": w} for k, w in tally.items()),
                           key=lambda x: -x["weight"])[:20]

    # Compact full headline list for client-side search: [title, score, source, link]
    all_headlines = [[h["title"], h["score"], h["source"], h["link"]] for h in unique]
    topic_pats = compile_topics()
    topics = []
    for topic, pats in topic_pats.items():
        n = sum(1 for h in doom_heads
                if any(p.search(h["title"]) for p in pats))
        if n:
            topics.append({"name": topic, "count": n,
                           "share": round(100 * n / len(doom_heads), 1)})
    topics.sort(key=lambda t: -t["count"])

    history = load("history.json", [])
    prev_day = next((h for h in reversed(history) if h["date"] < today), None)
    delta = round(overall - prev_day["score"], 1) if prev_day else None
    delta_date = prev_day["date"] if prev_day else None
    entry = {"date": today, "score": overall, "verdict": verdict(overall),
             "sources": {s["name"]: s["score"] for s in per_source
                         if s["name"] in signaling},
             "topics": {t["name"]: t["share"] for t in topics},
             "top_keywords": [x["keyword"] for x in keyword_tally[:3]],
             "top": [{"title": h["title"], "score": h["score"],
                      "source": h["source"]} for h in top[:5]]}
    history = [h for h in history if h["date"] != today] + [entry]
    history = history[-HISTORY_DAYS:]

    streak = 0
    for h in reversed(history):
        if h["score"] >= STREAK_THRESHOLD:
            streak += 1
        else:
            break

    # KEV rides inside doom.json (already committed by the workflow) rather
    # than its own file: the GitHub App cannot push workflow-file changes,
    # so a new committed filename is not an option. On KEV fetch failure,
    # keep the previous run's series.
    kev = kev_series()
    if kev is None:
        prev_doom = load("doom.json", {})
        kev = prev_doom.get("kev_history") if isinstance(prev_doom, dict) else None
        print("KEV kept previous series from doom.json")
    else:
        print(f"KEV {len(kev)} days with additions, "
              f"{sum(k['count'] for k in kev)} additions in {KEV_DAYS} days")

    # Same deal for the VIX line: on failure keep the previous series.
    vix = vix_series()
    if vix is None:
        prev_doom = load("doom.json", {})
        vix = prev_doom.get("vix_history") if isinstance(prev_doom, dict) else None
        print("VIX kept previous series from doom.json")
    else:
        print(f"VIX {len(vix)} trading days, latest close {vix[-1]['close']}")

    # The other doom indicators. Full re-pull series (GDELT, USGS, ACLED)
    # fall back to the previous doom.json on failure; windowed or
    # snapshot sources (Kp, NeoWs, WFIGS, Polymarket) merge into the
    # stored series so their history accumulates run over run. GDACS
    # accumulates an event list and derives its series from it. None of
    # them may fail the run.
    prev = load("doom.json", {})
    if not isinstance(prev, dict):
        prev = {}

    gdelt = gdelt_series()
    if gdelt is None:
        gdelt = prev.get("gdelt_history")
    quake = quake_series()
    if quake is None:
        quake = prev.get("quake_history")
    acled = acled_series()
    if acled is None:
        acled = prev.get("acled_history")

    fresh = kp_fresh()
    kp = merge_series(prev.get("kp_history"), fresh) \
        if fresh else prev.get("kp_history")
    fresh = neo_fresh()
    neo = merge_series(prev.get("neo_history"), fresh) \
        if fresh else prev.get("neo_history")
    fresh = fire_fresh(today)
    fire = merge_series(prev.get("fire_history"), fresh) \
        if fresh else prev.get("fire_history")
    fresh = odds_fresh(today)
    odds = merge_series(prev.get("odds_history"), fresh) \
        if fresh else prev.get("odds_history")

    # Batch 2 indicators (v1.29.0). Full re-pulls fall back to the
    # previous series on failure; the two snapshot sources (NWS flood
    # alerts, GVP weekly volcano report) merge and accumulate.
    oil = oil_series()
    if oil is None:
        oil = prev.get("oil_history")
    outage = outage_series()
    if outage is None:
        outage = prev.get("outage_history")
    flu = flu_series()
    if flu is None:
        flu = prev.get("flu_history")
    drought = drought_series()
    if drought is None:
        drought = prev.get("drought_history")
    food = food_series()
    if food is None:
        food = prev.get("food_history")
    claims = claims_series()
    if claims is None:
        claims = prev.get("claims_history")
    curve = curve_series()
    if curve is None:
        curve = prev.get("curve_history")
    temp = temp_series()
    if temp is None:
        temp = prev.get("temp_history")
    fresh = flood_fresh(today)
    flood = merge_series(prev.get("flood_history"), fresh) \
        if fresh else prev.get("flood_history")
    fresh = volcano_fresh()
    volcano = merge_series(prev.get("volcano_history"), fresh) \
        if fresh else prev.get("volcano_history")

    print(f"Batch2: oil={len(oil or [])} outage={len(outage or [])} "
          f"flu={len(flu or [])} drought={len(drought or [])} "
          f"food={len(food or [])} claims={len(claims or [])} "
          f"curve={len(curve or [])} flood={len(flood or [])} "
          f"volcano={len(volcano or [])} temp={len(temp or [])}")

    gdacs_events = prev.get("gdacs_events") or []
    fresh_events = gdacs_fresh_events()
    if fresh_events is not None:
        by_id = {e.get("id"): e for e in gdacs_events if e.get("id")}
        for e in fresh_events:
            if e.get("id"):
                by_id[e["id"]] = e
        gdacs_cutoff = (now_denver.date()
                        - timedelta(days=365)).isoformat()
        gdacs_events = [e for e in by_id.values()
                        if e.get("date", "") >= gdacs_cutoff]
        gdacs_events.sort(key=lambda e: e["date"])
    gdacs = gdacs_build(gdacs_events)

    print(f"Indicators: gdelt={len(gdelt or [])} quake={len(quake or [])} "
          f"gdacs={len(gdacs)} acled={len(acled or [])} "
          f"odds={len(odds or [])} kp={len(kp or [])} "
          f"neo={len(neo or [])} fire={len(fire or [])}")

    # Blend the real-world component into the Doom Level: 70% headline
    # score, 30% world component. The history entry, verdict, delta and
    # streak all follow the blended score; the raw headline score is
    # kept alongside for honesty. With no fresh indicator values the
    # score stays headline-only and blend stays None.
    headline_score = overall
    world, world_parts = world_component(
        kev, vix, gdelt, quake, gdacs, acled, odds, kp, neo, fire, today,
        oil=oil, outage=outage, flu=flu, drought=drought, food=food,
        claims=claims, curve=curve, flood=flood, volcano=volcano,
        temp=temp)
    blend_info = None
    if world is not None:
        overall = round((1 - BLEND_WORLD_WEIGHT) * headline_score
                        + BLEND_WORLD_WEIGHT * world, 1)
        entry["score"] = overall
        entry["verdict"] = verdict(overall)
        entry["headline_score"] = headline_score
        entry["world_score"] = world
        delta = round(overall - prev_day["score"], 1) if prev_day else None
        streak = 0
        for h in reversed(history):
            if h["score"] >= STREAK_THRESHOLD:
                streak += 1
            else:
                break
        blend_info = {"headline": headline_score, "world": world,
                      "world_weight": BLEND_WORLD_WEIGHT,
                      "indicators": len(world_parts), "parts": world_parts}
        print(f"BLEND headline={headline_score} world={world} "
              f"({len(world_parts)} indicators) -> score={overall}")

    doom = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "fetched_at": now_denver.strftime("%Y-%m-%d %H:%M %Z"),
        "date": today,
        "score": overall,
        "stale": False,
        "verdict": verdict(overall),
        "delta": delta,
        "delta_date": delta_date,
        "sources": per_source,
        "topics": topics,
        "headlines": [{"title": h["title"], "score": h["score"],
                       "source": h["source"], "link": h["link"],
                       "topics": headline_topics(h["title"], topic_pats),
                       "hits": score_breakdown(h["title"], patterns)}
                      for h in top],
        "top_contributor": contributor,
        "streak_days": streak,
        "feed_health": health,
        "layoffs": layoff_info or None,
        "feed_count": len(per_source),
        "headline_count": len(all_heads),
        "unique_stories": len(unique),
        "keyword_tally": keyword_tally,
        "all_headlines": all_headlines,
        "kev_history": kev,
        "vix_history": vix,
        "gdelt_history": gdelt,
        "quake_history": quake,
        "gdacs_history": gdacs,
        "gdacs_events": gdacs_events,
        "acled_history": acled,
        "odds_history": odds,
        "kp_history": kp,
        "neo_history": neo,
        "fire_history": fire,
        "oil_history": oil,
        "outage_history": outage,
        "flu_history": flu,
        "drought_history": drought,
        "food_history": food,
        "claims_history": claims,
        "curve_history": curve,
        "flood_history": flood,
        "volcano_history": volcano,
        "temp_history": temp,
        "doomsday_clock": DOOMSDAY_CLOCK,
        "headline_score": headline_score,
        "world_score": world,
        "blend": blend_info,
    }
    save("doom.json", doom)
    save("history.json", history)
    # Intraday log for the hourly chart: keep 48h.
    now_utc = datetime.now(timezone.utc)
    intra = load("intraday.json", [])
    intra.append({"t": now_utc.isoformat(), "score": overall})
    cutoff = now_utc - timedelta(hours=48)
    intra = [e for e in intra
             if datetime.fromisoformat(e["t"].replace("Z", "+00:00")) > cutoff]
    save("intraday.json", intra)
    make_og_image(overall, doom["verdict"], today, len(feeds),
                  HERE / "og-image.png")
    print(f"DONE score={overall} feeds={len(per_source)} "
          f"headlines={len(all_heads)} unique={len(unique)} streak={streak}")


if __name__ == "__main__":
    main()

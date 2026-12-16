/* Doom Gauge — renders doom.json + history.json. No build step. */
(function () {
  "use strict";

  var ARC = 251.33; // half-circumference of the r=80 gauge arc

  function bandColor(score) {
    if (score < 15) return "#34d17b";
    if (score < 30) return "#f5a623";
    if (score < 50) return "#ff7a45";
    return "#ff453a";
  }

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function fmtDate(isoDate) {
    // "2026-10-19" -> "SUNDAY, OCTOBER 19" in America/Denver
    try {
      var d = new Date(isoDate + "T12:00:00");
      var parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Denver", weekday: "long",
        month: "long", day: "numeric"
      }).formatToParts(d);
      var get = function (t) {
        var p = parts.find(function (x) { return x.type === t; });
        return p ? p.value : "";
      };
      return (get("weekday") + ", " + get("month") + " " + get("day")).toUpperCase();
    } catch (e) { return isoDate; }
  }

  var openLexicon = null;

  function renderUpdated(iso) {
    var el = document.getElementById("updated");
    var datePart, tzPart;
    try {
      var dt = new Date(iso);
      datePart = dt.toLocaleString("en-US", {
        timeZone: "America/Denver", month: "short", day: "numeric",
        hour: "numeric", minute: "2-digit"
      });
      tzPart = dt.toLocaleString("en-US", {
        timeZone: "America/Denver", timeZoneName: "short"
      }).split(" ").pop();
    } catch (e) {
      el.textContent = "Updated " + iso + " · fetches hourly";
      return;
    }
    el.innerHTML = "Updated " + esc(datePart) +
      ' <button id="tzBtn" class="tz-btn" title="Review the doom lexicon">' +
      esc(tzPart) + "</button> · fetches hourly";
    document.getElementById("tzBtn").addEventListener("click", function () {
      if (openLexicon) openLexicon();
    });
  }

  function renderGauge(score) {
    var color = bandColor(score);
    var fill = document.getElementById("gaugeFill");
    fill.setAttribute("stroke", color);
    fill.setAttribute("stroke-dasharray", (ARC * score / 100).toFixed(1) + " " + ARC);
    var num = document.getElementById("gaugeNum");
    num.textContent = Math.round(score) + "%";
    num.setAttribute("fill", color);
    return color;
  }

  function sparkline(scores) {
    // 7-day trail, oldest first. Pure SVG, no dependencies.
    if (!scores || scores.length < 2) {
      return '<span class="spark none" title="Not enough history yet">—</span>';
    }
    var w = 64, h = 18, pts = [];
    for (var i = 0; i < scores.length; i++) {
      var x = (i / (scores.length - 1) * w).toFixed(1);
      var y = (h - 2 - (Math.min(100, scores[i]) / 100) * (h - 4)).toFixed(1);
      pts.push(x + "," + y);
    }
    var c = bandColor(scores[scores.length - 1]);
    return '<svg class="spark" viewBox="0 0 ' + w + " " + h + '" aria-hidden="true">' +
      '<polyline points="' + pts.join(" ") + '" fill="none" stroke="' + c +
      '" stroke-width="1.5"/></svg>';
  }

  var LOGOS = {
    "NPR": "npr.org", "BBC": "bbc.com", "Al Jazeera": "aljazeera.com",
    "CBS": "cbsnews.com", "PBS": "pbs.org", "ABC": "abcnews.go.com",
    "NBC": "nbcnews.com", "Sky": "news.sky.com", "DW": "dw.com",
    "France24": "france24.com", "Guardian": "theguardian.com",
    "The Hill": "thehill.com", "ZeroHedge": "zerohedge.com",
    "ReliefWeb": "reliefweb.int", "TOI": "timesofindia.indiatimes.com",
    "ABC-AU": "abc.net.au", "Slate": "slate.com",
    "Times of Israel": "timesofisrael.com", "Vox": "vox.com",
    "Euronews": "euronews.com", "CNBC": "cnbc.com", "Politico": "politico.com",
    "ProPublica": "propublica.org", "Dawn": "dawn.com",
    "Japan Times": "japantimes.co.jp", "The Diplomat": "thediplomat.com",
    "Reason": "reason.com", "The Hindu": "thehindu.com",
    "Jerusalem Post": "jpost.com", "FOX News": "foxnews.com",
    "CNN": "cnn.com", "MSNBC": "msnbc.com", "CBC": "cbc.ca",
    "WARN Layoffs": "launchyournextchapter.com"
  };
  function logoFor(name) {
    var d = LOGOS[name];
    if (!d) return '<span class="src-name">' + esc(name) + "</span>";
    return '<img class="src-logo" alt="' + esc(name) + '" title="' + esc(name) + '"' +
      ' src="https://www.google.com/s2/favicons?domain=' + d + '&sz=64"' +
      " onerror=\"this.style.display='none';this.nextElementSibling.style.display='inline'\">" +
      '<span class="src-name" style="display:none">' + esc(name) + "</span>";
  }

  function renderSources(sources, history) {
    var el = document.getElementById("sources");
    var rows = sources.filter(function (s) { return s.score > 0; })
      .slice().sort(function (a, b) { return b.score - a.score; });
    el.innerHTML = rows.map(function (s) {
      var c = bandColor(s.score);
      var trail = [];
      (history || []).slice(-7).forEach(function (day) {
        if (day.sources && typeof day.sources[s.name] === "number") {
          trail.push(day.sources[s.name]);
        }
      });
      return '<div class="src-row">' + logoFor(s.name) +
        '<div class="src-bar"><div class="src-fill" style="width:' +
        Math.min(100, s.score).toFixed(1) + "%;background:" + c + ';"></div></div>' +
        sparkline(trail) +
        '<span class="src-val">' + s.score.toFixed(0) + "</span></div>";
    }).join("");
  }

  var topicFilter = null;
  var lastHeadlines = [];
  var lastTopics = [];

  function renderHeadlines(headlines) {
    lastHeadlines = headlines;
    var el = document.getElementById("headlines");
    var list = topicFilter
      ? headlines.filter(function (h) {
          return h.topics && h.topics.indexOf(topicFilter) !== -1;
        })
      : headlines;
    var note = topicFilter
      ? '<div class="filter-note">Showing ' + esc(topicFilter) +
        " only — click the topic again to clear.</div>"
      : "";
    if (!list.length) {
      el.innerHTML = note + '<div class="empty">' +
        (topicFilter ? "No headlines tagged " + esc(topicFilter) + "."
                     : "No headlines scored yet.") + "</div>";
      return;
    }
    el.innerHTML = note + list.map(function (h) {
      var c = bandColor(h.score);
      var title = esc(h.title);
      var body = h.link
        ? '<a href="' + esc(h.link) + '" target="_blank" rel="noopener">' + title + "</a>"
        : title;
      var hits = (h.hits && h.hits.length)
        ? h.hits.map(function (hit) {
            return '<span class="hit">' + esc(hit.keyword) +
              " <b>+" + hit.weight + "</b></span>";
          }).join("")
        : '<span class="hit none">no keyword breakdown recorded</span>';
      return '<div class="hl-wrap"><div class="hl" role="button" tabindex="0" ' +
        'title="Click to inspect score"><div>' + body +
        ' <span class="src">' + esc(h.source) + "</span></div>" +
        '<span class="hl-score" style="color:' + c + '">' + h.score + "</span></div>" +
        '<div class="hl-hits" hidden>' + hits + "</div></div>";
    }).join("");
    Array.prototype.forEach.call(el.querySelectorAll(".hl"), function (row) {
      function toggle(e) {
        if (e && e.target && e.target.closest && e.target.closest("a")) return;
        var det = row.parentNode.querySelector(".hl-hits");
        det.hidden = !det.hidden;
        row.classList.toggle("open", !det.hidden);
      }
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(e); }
      });
    });
  }

  var historyRange = 30;
  var lastHistory = [];
  var chartPts = [];
  var lastKev = [];
  var kevOn = true;
  var lastVix = [];
  var vixOn = true;
  var blendCount = 0;

  // True-weight plotting (v1.30.0): every overlay is normalized on
  // the same fixed scale the fetcher's blend uses, then drawn at
  // its real share of the score - at most 30 / blendCount points on
  // the 0-100 axis. A maxed-out indicator is a bump, not a tower,
  // because that is all it can actually do to the Doom Level.
  function weightCap() { return 30 / Math.max(1, blendCount || 20); }
  function wPlot(raw, lo, hi) {
    var n = ((+raw || 0) - lo) / (hi - lo);
    return Math.max(0, Math.min(1, n)) * weightCap();
  }

  // Generic chart overlays for the other doom indicators. Each is
  // opt-in via its toggle button and draws bars or a line at its
  // true weight in the score (see wPlot): norm is the same fixed
  // [lo, hi] scale the fetcher's blend normalizes against. fmt()
  // feeds the hover readout, note() the stats line.
  function fmtInt(n) {
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  var OVERLAYS = [
    { key: "gdelt_history", btn: "gdeltToggle", label: "GDELT",
      color: "#4dd0e1", type: "line", field: "value", norm: [5, 25],
      fmt: function (r) { return "GDELT " + r.value.toFixed(1) + "% of news"; },
      note: function (rows) {
        var peak = rows.reduce(function (a, b) { return b.value > a.value ? b : a; });
        return '<div class="note">Cyan line: GDELT conflict coverage, share of worldwide news matching war/conflict keywords, peak ' +
          peak.value.toFixed(1) + "% on " + peak.date + ".</div>";
      } },
    { key: "quake_history", btn: "quakeToggle", label: "QUAKE",
      color: "#ff9f43", type: "bars", field: "count", norm: [0, 5],
      fmt: function (r) {
        return "QUAKE " + r.count + " x M6+ (max M" + r.max_mag.toFixed(1) +
          (r.place ? ", " + r.place : "") + ")";
      },
      note: function (rows) {
        var total = rows.reduce(function (a, r) { return a + r.count; }, 0);
        var big = rows.reduce(function (a, b) { return b.max_mag > a.max_mag ? b : a; });
        return '<div class="note">Orange bars: USGS magnitude 6+ earthquakes, ' + total +
          " in this window, biggest M" + big.max_mag.toFixed(1) + " (" +
          esc(big.place) + ") on " + big.date + ".</div>";
      } },
    { key: "gdacs_history", btn: "gdacsToggle", label: "GDACS",
      color: "#ff4757", type: "bars", field: "count", norm: [0, 3],
      fmt: function (r) {
        return "GDACS " + r.count + " orange/red alert" + (r.count === 1 ? "" : "s");
      },
      note: function (rows) {
        var total = rows.reduce(function (a, r) { return a + r.count; }, 0);
        return '<div class="note">Red bars: GDACS orange and red disaster alerts, ' + total +
          " in this window. The feed only carries recent events, so this series accumulates from Dec 2026.</div>";
      } },
    { key: "acled_history", btn: "acledToggle", label: "ACLED",
      color: "#a4b0be", type: "bars", field: "fatalities", norm: [100, 800],
      fmt: function (r) { return "ACLED " + fmtInt(r.fatalities) + " reported deaths"; },
      note: function (rows) {
        var total = rows.reduce(function (a, r) { return a + r.fatalities; }, 0);
        return '<div class="note">Grey bars: ACLED reported conflict fatalities, ' +
          fmtInt(total) + " in this window.</div>";
      } },
    { key: "odds_history", btn: "oddsToggle", label: "ODDS",
      color: "#1dd1a1", type: "line", field: "value", norm: [0, 100],
      fmt: function (r) { return "ODDS " + r.value.toFixed(1) + "%"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Teal line: Polymarket catastrophe basket, average Yes odds across ' +
          last.markets + " active doom markets, latest " + last.value.toFixed(1) +
          "% on " + last.date + ". Accumulates daily, no backfill.</div>";
      } },
    { key: "kp_history", btn: "solarToggle", label: "SOLAR",
      color: "#a29bfe", type: "bars", field: "kp", norm: [0, 9],
      fmt: function (r) { return "SOLAR Kp " + r.kp.toFixed(1); },
      note: function (rows) {
        var peak = rows.reduce(function (a, b) { return b.kp > a.kp ? b : a; });
        return '<div class="note">Lavender bars: NOAA Kp geomagnetic index, daily max, peak Kp ' +
          peak.kp.toFixed(1) + " on " + peak.date + ".</div>";
      } },
    { key: "neo_history", btn: "neoToggle", label: "ASTRO",
      color: "#fd79a8", type: "bars", field: "count", norm: [0, 2],
      fmt: function (r) {
        return "ASTRO " + r.count + " within 10 LD" +
          (r.closest_ld != null ? " (closest " + r.closest_ld.toFixed(1) +
            " LD: " + r.closest_name + ")" : "");
      },
      note: function (rows) {
        var total = rows.reduce(function (a, r) { return a + r.count; }, 0);
        return '<div class="note">Pink bars: NASA asteroids passing within 10 lunar distances, ' +
          total + " in this window. Accumulates from Dec 2026.</div>";
      } },
    { key: "fire_history", btn: "fireToggle", label: "FIRE",
      color: "#e17055", type: "bars", field: "fires", norm: [100, 2500],
      fmt: function (r) {
        return "FIRE " + fmtInt(r.fires) + " active, " + fmtInt(r.acres) + " acres";
      },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Burnt orange bars: US wildfires (WFIGS), latest ' +
          fmtInt(last.fires) + " active incidents and " + fmtInt(last.acres) +
          " acres on " + last.date + ". Daily snapshots, accumulates.</div>";
      } },
    { key: "oil_history", btn: "oilToggle", label: "OIL",
      color: "#e1b12c", type: "line", field: "close", norm: [50, 120],
      fmt: function (r) { return "OIL $" + r.close.toFixed(2); },
      note: function (rows) {
        var last = rows[rows.length - 1];
        var peak = rows.reduce(function (a, b) { return b.close > a.close ? b : a; });
        return '<div class="note">Dark gold line: Brent crude oil close, latest $' +
          last.close.toFixed(2) + " on " + last.date + ", peak $" +
          peak.close.toFixed(2) + " on " + peak.date + " in this window.</div>";
      } },
    { key: "outage_history", btn: "outageToggle", label: "OUTAGE",
      color: "#74b9ff", type: "bars", field: "count", norm: [0, 15],
      fmt: function (r) { return "OUTAGE " + r.count + " significant"; },
      note: function (rows) {
        var total = rows.reduce(function (a, r) { return a + r.count; }, 0);
        return '<div class="note">Sky bars: significant country-level internet outages (IODA, score 10000+), ' +
          total + " outage-days in this window.</div>";
      } },
    { key: "flu_history", btn: "fluToggle", label: "FLU",
      color: "#55efc4", type: "line", field: "value", norm: [1, 8],
      fmt: function (r) { return "FLU ILI " + r.value.toFixed(1) + "%"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Mint line: CDC influenza-like illness, weighted ILI percent by week, latest ' +
          last.value.toFixed(1) + "% for the week of " + last.date + ".</div>";
      } },
    { key: "drought_history", btn: "droughtToggle", label: "DROUGHT",
      color: "#fdcb6e", type: "bars", field: "value", norm: [0, 25],
      fmt: function (r) { return "DROUGHT " + r.value.toFixed(1) + "% severe+"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Pale gold bars: share of the continental US in severe drought or worse (D3+D4, US Drought Monitor), latest ' +
          last.value.toFixed(1) + "% on " + last.date + ".</div>";
      } },
    { key: "food_history", btn: "foodToggle", label: "FOOD",
      color: "#81ecec", type: "line", field: "value", norm: [90, 170],
      fmt: function (r) { return "FOOD index " + r.value.toFixed(0); },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Pale cyan line: global food price index (monthly), latest ' +
          last.value.toFixed(1) + " for " + last.date.slice(0, 7) + ".</div>";
      } },
    { key: "claims_history", btn: "claimsToggle", label: "CLAIMS",
      color: "#fab1a0", type: "bars", field: "value", norm: [180000, 500000],
      fmt: function (r) { return "CLAIMS " + Math.round(r.value / 1000) + "k"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Peach bars: weekly initial US jobless claims, latest ' +
          fmtInt(last.value) + " for the week ending " + last.date + ".</div>";
      } },
    { key: "curve_history", btn: "curveToggle", label: "CURVE",
      color: "#ff7675", type: "line", field: "inv", norm: [-0.5, 1.0],
      fmt: function (r) { return "CURVE " + (r.value >= 0 ? "+" : "") + r.value.toFixed(2) + " (10Y-2Y)"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Soft red line: yield curve inversion, drawn as minus the 10Y-2Y Treasury spread, so it rises as the curve inverts. Latest spread ' +
          (last.value >= 0 ? "+" : "") + last.value.toFixed(2) + " on " + last.date + ".</div>";
      } },
    { key: "flood_history", btn: "floodToggle", label: "FLOOD",
      color: "#6c5ce7", type: "bars", field: "count", norm: [0, 200],
      fmt: function (r) { return "FLOOD " + r.count + " active alerts"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Purple bars: active US flood alerts (NWS warnings and watches), latest ' +
          last.count + " on " + last.date + ". Daily snapshots, accumulates.</div>";
      } },
    { key: "volcano_history", btn: "volcanoToggle", label: "VOLCANO",
      color: "#e77f67", type: "bars", field: "count", norm: [10, 35],
      fmt: function (r) {
        return "VOLCANO " + r.count + " in weekly report" +
          (r.names && r.names.length ? ": " + r.names.join("; ") : "");
      },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Coral bars: volcanoes in the Smithsonian GVP weekly activity report, latest ' +
          last.count + " on " + last.date + ". Weekly snapshots, accumulates.</div>";
      } },
    { key: "temp_history", btn: "tempToggle", label: "TEMP",
      color: "#48dbfb", type: "line", field: "value", norm: [0.9, 1.9],
      fmt: function (r) { return "TEMP +" + r.value.toFixed(2) + " C"; },
      note: function (rows) {
        var last = rows[rows.length - 1];
        return '<div class="note">Bright blue line: NASA GISS global temperature anomaly vs the 1951-1980 baseline (monthly), latest +' +
          last.value.toFixed(2) + " C for " + last.date.slice(0, 7) + ".</div>";
      } }
  ];
  var overlayData = {};
  var overlayOn = {};

  function isoOf(d) {
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function dayDiff(aIso, bIso) {
    // whole days from aIso to bIso, both "YYYY-MM-DD"
    return Math.round((new Date(bIso + "T12:00:00") -
      new Date(aIso + "T12:00:00")) / 86400000);
  }

  function fmtShort(iso) {
    var d = new Date(iso + "T12:00:00");
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  // Color-coded notes (v1.31.0): each series note under the chart
  // gets a swatch chip and its leading label ("Blue bars:", "Gold
  // line:", ...) rendered in the exact color the chart draws that
  // series in, so a reader can match text to chart at a glance.
  // The note wording is untouched; markup is only added around
  // the label, which always ends at the first colon.
  function colorNote(html, color) {
    var open = '<div class="note">';
    if (html.indexOf(open) !== 0) return html;
    var body = html.slice(open.length);
    var ci = body.indexOf(":");
    if (ci < 0) return html;
    return open + '<span class="sw" style="background:' + color +
      '"></span><b style="color:' + color + '">' +
      body.slice(0, ci + 1) + "</b>" + body.slice(ci + 1);
  }

  function renderChart(history) {
    lastHistory = history;
    var el = document.getElementById("chart");
    var tip = document.getElementById("chartTip");
    var statsEl = document.getElementById("chartStats");
    document.getElementById("historyTitle").textContent =
      historyRange === 7 ? "THE WEEK" : "LAST " + historyRange + " DAYS";
    if (!history.length) {
      el.innerHTML = '<div class="empty">History builds up day by day.</div>';
      tip.textContent = "";
      statsEl.innerHTML = "";
      chartPts = [];
      return;
    }
    var sorted = history.slice().sort(function (a, b) {
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
    var lastDay = sorted[sorted.length - 1];
    var end = new Date(lastDay.date + "T12:00:00");
    var start = new Date(end);
    start.setDate(start.getDate() - (historyRange - 1));
    var startIso = isoOf(start);
    var days = sorted.filter(function (h) {
      return h.date >= startIso && h.date <= lastDay.date;
    });
    if (!days.length) days = [lastDay];

    var W = 640, H = 232, L = 36, R = 12, T = 12, B = 26;
    var iw = W - L - R, ih = H - T - B;
    var span = Math.max(1, historyRange - 1);
    function X(iso) { return L + (dayDiff(startIso, iso) / span) * iw; }

    // Dynamic axis ceiling (v1.31.0): fit the axis to what is
    // actually plotted instead of always running to 100 and leaving
    // the top half empty. The score line sets the scale; an enabled
    // overlay can never plot above its true-weight cap, so the cap
    // is the overlays' contribution to the max. Rounded up to the
    // next multiple of 10, minimum 20, hard cap 100. Presentation
    // only: scores, blend weights and true-weight overlay points
    // are unchanged, they just get more pixels each.
    var maxPlot = days.reduce(function (a, h) {
      return h.score > a ? h.score : a;
    }, 0);
    if (kevOn || vixOn || OVERLAYS.some(function (c) {
      return overlayOn[c.key];
    })) maxPlot = Math.max(maxPlot, weightCap());
    var ceil = Math.ceil(maxPlot / 10) * 10;
    if (ceil <= maxPlot) ceil += 10;
    ceil = Math.min(100, Math.max(20, ceil));
    function Y(s) { return T + ih - (Math.min(ceil, Math.max(0, s)) / ceil) * ih; }

    var color = bandColor(lastDay.score);
    var parts = [];
    [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
      var g = ceil * f;
      var glab = g % 1 === 0 ? String(g) : g.toFixed(1);
      parts.push('<line x1="' + L + '" y1="' + Y(g) + '" x2="' + (W - R) +
        '" y2="' + Y(g) + '" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>' +
        '<text x="' + (L - 6) + '" y="' + (Y(g) + 3) +
        '" text-anchor="end" font-size="9" fill="#8b93a7">' + glab + "</text>");
    });
    [15, 30, 50].filter(function (g) { return g < ceil; }).forEach(function (g) {
      parts.push('<line x1="' + L + '" y1="' + Y(g) + '" x2="' + (W - R) +
        '" y2="' + Y(g) + '" stroke="' + bandColor(g + 1) +
        '" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="3 4"/>');
    });

    // CISA KEV additions per day: blue bars behind the doom line, at
    // true weight - normalized on the blend's 0-10/day scale, capped
    // at KEV's real share of the score.
    var kevByDate = {};
    var kevDays = [];
    if (kevOn) {
      lastKev.forEach(function (k) {
        if (k.date >= startIso && k.date <= lastDay.date) {
          kevByDate[k.date] = k;
          kevDays.push(k);
        }
      });
    }
    if (kevDays.length) {
      var bw = Math.max(2, Math.min(12, (iw / span) * 0.7));
      kevDays.forEach(function (k) {
        var bh = (wPlot(k.count, 0, 10) / ceil) * ih;
        if (bh <= 0) return;
        bh = Math.max(2, bh);
        parts.push('<rect x="' + (X(k.date) - bw / 2).toFixed(1) +
          '" y="' + (T + ih - bh).toFixed(1) + '" width="' + bw.toFixed(1) +
          '" height="' + bh.toFixed(1) + '" fill="#5eb1ff" ' +
          'fill-opacity="0.38" rx="1"><title>KEV +' + k.count + " on " +
          k.date + "</title></rect>");
      });
      parts.push('<text x="' + (W - R) + '" y="' + (T + 9) +
        '" text-anchor="end" font-size="9" fill="#5eb1ff">overlays at ' +
        "true weight, max " + weightCap().toFixed(1) + " pts each</text>");
    }

    // VIX daily closes: gold line at true weight - normalized on the
    // blend's 12-40 scale, capped at VIX's real share of the score.
    // Trading days only, so consecutive closes connect straight
    // across weekends instead of breaking.
    var vixByDate = {};
    var vixDays = [];
    if (vixOn) {
      lastVix.forEach(function (v) {
        if (v.date >= startIso && v.date <= lastDay.date) {
          vixByDate[v.date] = v;
          vixDays.push(v);
        }
      });
    }
    if (vixDays.length > 1) {
      var vpath = vixDays.map(function (v, i) {
        return (i ? "L" : "M") + X(v.date).toFixed(1) + " " +
          Y(wPlot(v.close, 12, 40)).toFixed(1);
      }).join(" ");
      parts.push('<path d="' + vpath + '" fill="none" stroke="#ffd166" ' +
        'stroke-width="1.6" stroke-opacity="0.9" stroke-linejoin="round" ' +
        'stroke-linecap="round"><title>VIX close</title></path>');
      var lastV = vixDays[vixDays.length - 1];
      parts.push('<text x="' + X(lastV.date) + '" y="' +
        (Y(wPlot(lastV.close, 12, 40)) - 5) + '" text-anchor="end" font-size="9" ' +
        'fill="#ffd166">VIX ' + lastV.close.toFixed(1) + "</text>");
    }

    // Generic overlays (GDELT, quakes, GDACS, ACLED, odds, Kp,
    // asteroids, wildfires) for whichever toggles are on.
    var ovMaps = {};
    var ovNotes = "";
    OVERLAYS.forEach(function (cfg) {
      if (!overlayOn[cfg.key]) return;
      var rows = (overlayData[cfg.key] || []).filter(function (r) {
        return r.date >= startIso && r.date <= lastDay.date;
      });
      if (!rows.length) return;
      var map = {};
      rows.forEach(function (r) { map[r.date] = r; });
      ovMaps[cfg.key] = map;
      if (cfg.type === "bars") {
        var obw = Math.max(2, Math.min(12, (iw / span) * 0.7));
        rows.forEach(function (r) {
          var bh = (wPlot(r[cfg.field], cfg.norm[0], cfg.norm[1]) / ceil) * ih;
          if (bh <= 0) return;
          bh = Math.max(2, bh);
          parts.push('<rect x="' + (X(r.date) - obw / 2).toFixed(1) +
            '" y="' + (T + ih - bh).toFixed(1) + '" width="' + obw.toFixed(1) +
            '" height="' + bh.toFixed(1) + '" fill="' + cfg.color +
            '" fill-opacity="0.38" rx="1"><title>' + cfg.label + " " +
            r.date + "</title></rect>");
        });
      } else if (rows.length > 1) {
        var lp = rows.map(function (r, i) {
          var v = wPlot(r[cfg.field], cfg.norm[0], cfg.norm[1]);
          return (i ? "L" : "M") + X(r.date).toFixed(1) + " " +
            Y(v).toFixed(1);
        }).join(" ");
        parts.push('<path d="' + lp + '" fill="none" stroke="' + cfg.color +
          '" stroke-width="1.6" stroke-opacity="0.9" stroke-linejoin="round" ' +
          'stroke-linecap="round"><title>' + cfg.label + "</title></path>");
      }
      ovNotes += colorNote(cfg.note(rows), cfg.color);
    });

    // Line segments break across missing days so gaps stay honest.
    var segments = [], cur = [];
    days.forEach(function (h) {
      if (cur.length && dayDiff(cur[cur.length - 1].date, h.date) > 1) {
        segments.push(cur); cur = [];
      }
      cur.push(h);
    });
    if (cur.length) segments.push(cur);

    chartPts = days.map(function (h) {
      var k = kevByDate[h.date];
      var v = vixByDate[h.date];
      return { x: X(h.date), y: Y(h.score), date: h.date,
               score: h.score, verdict: h.verdict || "",
               kevCount: k ? k.count : 0, kevItems: k ? k.items : [],
               vix: v ? v.close : null };
    });
    var hoverPts = chartPts.slice();
    if (kevOn) {
      kevDays.forEach(function (k) {
        if (!days.some(function (h) { return h.date === k.date; })) {
          hoverPts.push({ x: X(k.date),
            y: Y(wPlot(k.count, 0, 10)),
            date: k.date, score: null, verdict: "",
            kevCount: k.count, kevItems: k.items, vix: null });
        }
      });
      hoverPts.sort(function (a, b) { return a.x - b.x; });
    }
    if (vixOn) {
      hoverPts.forEach(function (p) {
        if (p.vix == null && vixByDate[p.date]) p.vix = vixByDate[p.date].close;
      });
      vixDays.forEach(function (v) {
        if (!hoverPts.some(function (p) { return p.date === v.date; })) {
          hoverPts.push({ x: X(v.date), y: Y(wPlot(v.close, 12, 40)),
            date: v.date, score: null, verdict: "",
            kevCount: 0, kevItems: [], vix: v.close });
        }
      });
      hoverPts.sort(function (a, b) { return a.x - b.x; });
    }
    // Overlay values join the hover readout; dates that only have
    // overlay data get their own hover points.
    hoverPts.forEach(function (p) {
      p.ov = [];
      OVERLAYS.forEach(function (cfg) {
        var m = ovMaps[cfg.key];
        if (m && m[p.date]) p.ov.push(cfg.fmt(m[p.date]));
      });
    });
    var seenDates = {};
    hoverPts.forEach(function (p) { seenDates[p.date] = 1; });
    OVERLAYS.forEach(function (cfg) {
      var m = ovMaps[cfg.key];
      if (!m) return;
      Object.keys(m).forEach(function (d) {
        if (seenDates[d]) return;
        seenDates[d] = 1;
        var np = { x: X(d), y: Y(0), date: d, score: null, verdict: "",
                   kevCount: 0, kevItems: [], vix: null, ov: [] };
        OVERLAYS.forEach(function (c2) {
          var m2 = ovMaps[c2.key];
          if (m2 && m2[d]) np.ov.push(c2.fmt(m2[d]));
        });
        hoverPts.push(np);
      });
    });
    hoverPts.sort(function (a, b) { return a.x - b.x; });

    segments.forEach(function (seg) {
      if (seg.length < 2) return;
      var line = seg.map(function (h, i) {
        return (i ? "L" : "M") + X(h.date).toFixed(1) + " " + Y(h.score).toFixed(1);
      }).join(" ");
      parts.push('<path d="' + line + " L" + X(seg[seg.length - 1].date).toFixed(1) +
        " " + Y(0) + " L" + X(seg[0].date).toFixed(1) + " " + Y(0) +
        ' Z" fill="' + color + '" fill-opacity="0.10" stroke="none"/>');
      parts.push('<path d="' + line + '" fill="none" stroke="' + color +
        '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>');
    });
    if (days.length > 1) {
      var avg = days.reduce(function (a, h) { return a + h.score; }, 0) / days.length;
      parts.push('<line x1="' + L + '" y1="' + Y(avg) + '" x2="' + (W - R) +
        '" y2="' + Y(avg) + '" stroke="#e8eaf0" stroke-opacity="0.45" ' +
        'stroke-width="1" stroke-dasharray="5 4"/>' +
        '<text x="' + (W - R) + '" y="' + (Y(avg) - 4) +
        '" text-anchor="end" font-size="9" fill="#aab0c2">avg ' +
        avg.toFixed(1) + "</text>");
    }
    if (chartPts.length <= 92) {
      chartPts.forEach(function (p) {
        parts.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) +
          '" r="2.2" fill="' + bandColor(p.score) + '"/>');
      });
    }
    var midIso = isoOf(new Date(start.getTime() +
      Math.floor(span / 2) * 86400000));
    [[startIso, L, "start"], [midIso, L + iw / 2, "middle"],
     [lastDay.date, W - R, "end"]].forEach(function (lab) {
      parts.push('<text x="' + lab[1] + '" y="' + (H - 8) +
        '" text-anchor="' + lab[2] + '" font-size="9" fill="#8b93a7">' +
        fmtShort(lab[0]) + "</text>");
    });
    parts.push('<line id="chartGuide" x1="0" y1="' + T + '" x2="0" y2="' +
      (T + ih) + '" stroke="rgba(255,255,255,0.35)" stroke-width="1" ' +
      'visibility="hidden"/>' +
      '<circle id="chartDot" r="4" fill="#e8eaf0" stroke="#0e1424" ' +
      'stroke-width="1.5" visibility="hidden"/>' +
      '<rect id="chartHit" x="' + L + '" y="' + T + '" width="' + iw +
      '" height="' + ih + '" fill="transparent"/>');

    el.innerHTML = '<svg id="chartSvg" viewBox="0 0 ' + W + " " + H +
      '" role="img" aria-label="Doom score over the last ' + historyRange +
      ' days">' + parts.join("") + "</svg>";

    var svg = document.getElementById("chartSvg");
    var guide = document.getElementById("chartGuide");
    var dot = document.getElementById("chartDot");
    function showPoint(p) {
      guide.setAttribute("x1", p.x); guide.setAttribute("x2", p.x);
      guide.setAttribute("visibility", "visible");
      dot.setAttribute("cx", p.x); dot.setAttribute("cy", p.y);
      dot.setAttribute("visibility", "visible");
      var html = "<b>" + esc(p.date) + "</b> - " +
        (p.score === null ? "no doom score recorded"
          : p.score.toFixed(1) + "%" +
            (p.verdict ? " - " + esc(p.verdict) : ""));
      if (kevOn && p.kevCount) {
        html += " · <b>KEV +" + p.kevCount + "</b>";
        if (p.kevItems && p.kevItems.length) {
          html += "<br>" + p.kevItems.map(function (it) {
            return esc(it.cve) + (it.product ? " (" + esc(it.product) + ")" : "");
          }).join(", ") + (p.kevCount > p.kevItems.length ? ", …" : "");
        }
      }
      if (vixOn && p.vix != null) {
        html += " · <b>VIX " + p.vix.toFixed(1) + "</b>";
      }
      if (p.ov && p.ov.length) {
        html += "<br>" + p.ov.map(function (s) { return esc(s); }).join(" · ");
      }
      tip.innerHTML = html;
    }
    function nearest(clientX) {
      var rect = svg.getBoundingClientRect();
      var x = (clientX - rect.left) * (W / rect.width);
      var best = null, bd = 1e9;
      hoverPts.forEach(function (p) {
        var d = Math.abs(p.x - x);
        if (d < bd) { bd = d; best = p; }
      });
      if (best) showPoint(best);
    }
    var hit = document.getElementById("chartHit");
    hit.addEventListener("mousemove", function (e) { nearest(e.clientX); });
    hit.addEventListener("touchstart", function (e) {
      if (e.touches.length) nearest(e.touches[0].clientX);
    }, { passive: true });
    hit.addEventListener("touchmove", function (e) {
      if (e.touches.length) nearest(e.touches[0].clientX);
    }, { passive: true });
    showPoint(chartPts[chartPts.length - 1]);

    var hi = days.reduce(function (a, b) { return b.score > a.score ? b : a; });
    var lo = days.reduce(function (a, b) { return b.score < a.score ? b : a; });
    var avgAll = days.reduce(function (a, h) { return a + h.score; }, 0) / days.length;
    var change = days.length > 1 ? days[days.length - 1].score - days[0].score : 0;
    var changeTxt = days.length > 1
      ? " · Change " + (change > 0 ? "+" : "") + change.toFixed(1) + " pts"
      : "";
    var kevNote = "";
    if (kevOn && kevDays.length) {
      var kevTotal = kevDays.reduce(function (a, k) { return a + k.count; }, 0);
      var kevPeak = kevDays.reduce(function (a, b) {
        return b.count > a.count ? b : a;
      });
      kevNote = colorNote('<div class="note">Blue bars: CISA KEV additions, ' +
        kevTotal + " in this window, peak " + kevPeak.count + " on " +
        kevPeak.date + ". KEV lists vulnerabilities with confirmed " +
        "active exploitation.</div>", "#5eb1ff");
    }
    var vixNote = "";
    if (vixOn && vixDays.length) {
      var vixPeak = vixDays.reduce(function (a, b) {
        return b.close > a.close ? b : a;
      });
      var vixLast = vixDays[vixDays.length - 1];
      vixNote = colorNote('<div class="note">Gold line: VIX close (the market ' +
        "fear index), latest " + vixLast.close.toFixed(1) + " on " +
        vixLast.date + ", peak " + vixPeak.close.toFixed(1) + " on " +
        vixPeak.date + " in this window.</div>", "#ffd166");
    }
    var anyOverlayOn = kevOn || vixOn || OVERLAYS.some(function (c) {
      return overlayOn[c.key];
    });
    var weightNote = anyOverlayOn
      ? '<div class="note">Overlays are drawn at their true weight in ' +
        "the Doom Level: each is scaled on the same range the blend " +
        "uses and capped at its real share of the score, about " +
        weightCap().toFixed(1) + " points out of 100. Nothing on this " +
        "chart can look bigger than the damage it can actually do; " +
        "raw values are in the readout and the notes below.</div>"
      : "";
    statsEl.innerHTML = "Average <b>" + avgAll.toFixed(1) + "%</b> · High <b>" +
      hi.score.toFixed(1) + "%</b> (" + hi.date + ") · Low <b>" +
      lo.score.toFixed(1) + "%</b> (" + lo.date + ")" + changeTxt +
      (days.length < historyRange
        ? '<div class="note">Only ' + days.length + " of " + historyRange +
          " days recorded in this window so far. History started " +
          sorted[0].date + " and the fetcher now keeps 365 days, so the " +
          "longer ranges fill in day by day.</div>"
        : "") + weightNote + kevNote + vixNote + ovNotes;
  }

  function initKevToggle() {
    var btn = document.getElementById("kevToggle");
    if (!btn) return;
    btn.addEventListener("click", function () {
      kevOn = !kevOn;
      btn.classList.toggle("on", kevOn);
      renderChart(lastHistory);
    });
  }
  initKevToggle();

  function initVixToggle() {
    var btn = document.getElementById("vixToggle");
    if (!btn) return;
    btn.addEventListener("click", function () {
      vixOn = !vixOn;
      btn.classList.toggle("on", vixOn);
      renderChart(lastHistory);
    });
  }
  initVixToggle();

  function initOverlayToggles() {
    OVERLAYS.forEach(function (cfg) {
      var btn = document.getElementById(cfg.btn);
      if (!btn) return;
      btn.addEventListener("click", function () {
        overlayOn[cfg.key] = !overlayOn[cfg.key];
        btn.classList.toggle("on", !!overlayOn[cfg.key]);
        renderChart(lastHistory);
      });
    });
  }
  initOverlayToggles();

  function initRangeToggle() {
    var btns = document.querySelectorAll(".range-btn[data-range]");
    function set(n) {
      historyRange = n;
      Array.prototype.forEach.call(btns, function (b) {
        b.classList.toggle("on", +b.getAttribute("data-range") === n);
      });
      renderChart(lastHistory);
      renderBleakWeek(lastHistory);
      renderTopicTrends(lastHistory);
    }
    Array.prototype.forEach.call(btns, function (b) {
      b.addEventListener("click", function () {
        set(+b.getAttribute("data-range"));
      });
    });
  }
  initRangeToggle();

  function renderBleakWeek(history) {
    var el = document.getElementById("bleakWeek");
    var days = history.slice(-7);
    if (!days.length) {
      el.innerHTML = '<div class="empty">History builds up day by day.</div>';
      return;
    }
    var sums = {}, counts = {};
    days.forEach(function (h) {
      var srcs = h.sources || {};
      Object.keys(srcs).forEach(function (name) {
        sums[name] = (sums[name] || 0) + srcs[name];
        counts[name] = (counts[name] || 0) + 1;
      });
    });
    var rows = Object.keys(sums).map(function (name) {
      return { name: name, avg: sums[name] / counts[name] };
    }).filter(function (r) { return r.avg > 0; })
      .sort(function (a, b) { return b.avg - a.avg; });
    var max = rows.length ? rows[0].avg : 0;
    el.innerHTML = rows.map(function (r, i) {
      var pct = max ? (100 * r.avg / max) : 0;
      return '<div class="src-row"><span class="src-rank">' + (i + 1) +
        "</span>" + logoFor(r.name) +
        '<div class="src-bar"><div class="src-fill" style="width:' +
        pct.toFixed(1) + "%;background:" + bandColor(r.avg) +
        '"></div></div><span class="src-val">' + r.avg.toFixed(1) + "%</span></div>";
    }).join("") + '<div class="note">Average daily share of bleakness, last ' +
      days.length + " day" + (days.length === 1 ? "" : "s") + ".</div>";
  }

  function renderTopicTrends(history) {
    var el = document.getElementById("topicTrends");
    var days = history.slice(-historyRange).filter(function (h) { return h.topics; });
    if (!days.length) {
      el.innerHTML = '<div class="note">Topic history starts with the next fetch.</div>';
      return;
    }
    var names = {};
    days.forEach(function (h) {
      Object.keys(h.topics).forEach(function (n) { names[n] = true; });
    });
    var rows = Object.keys(names).map(function (n) {
      var pts = days.map(function (h) { return h.topics[n] || 0; });
      var avg = pts.reduce(function (a, b) { return a + b; }, 0) / pts.length;
      return { name: n, pts: pts, avg: avg };
    }).sort(function (a, b) { return b.avg - a.avg; });
    el.innerHTML = rows.map(function (r) {
      return '<div class="src-row"><span class="src-name">' + esc(r.name) +
        "</span>" + sparkline(r.pts) +
        '<span class="src-val">' + r.avg.toFixed(1) + "%</span></div>";
    }).join("");
  }

  var HAPPY = ["😀","😜","🏖️","🥲","😁","🤸‍♂️","😂","🙂","😤","🥳","🤸","🤸‍♀️","🤣","😃","😄","☺️","🌞","😎"];
  var SCARY = ["💀","☠️","👹","👺","🧟","🪦","⚰️","😱","😨","😧","🔪","🗡️","😈","😠","👿","😤","😡","💢","👹","🤬","💩"];

  function moodFor(score) {
    if (score < 15) return HAPPY[Math.floor(Math.random() * HAPPY.length)];
    if (score > 70) return SCARY[Math.floor(Math.random() * SCARY.length)];
    return "";
  }

  function doomForecast(history) {
    var days = history.slice(-7);
    if (days.length < 2) return null;
    var n = days.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    days.forEach(function (h, i) {
      sx += i; sy += h.score; sxx += i * i; sxy += i * h.score;
    });
    var denom = n * sxx - sx * sx;
    var slope = denom ? (n * sxy - sx * sy) / denom : 0;
    var intercept = (sy - slope * sx) / n;
    var pred = intercept + slope * n;
    return Math.max(0, Math.min(100, Math.round(pred * 10) / 10));
  }

  function forecastQuip(pred) {
    if (pred < 15) return "Mostly survivable. Pack sunscreen and low expectations.";
    if (pred < 30) return "Getting spicy. Maybe skip the comments section.";
    if (pred < 50) return "Rough out there. Hug your chickens.";
    return "Everything is terrible. Cancel your plans.";
  }

  function renderForecast(history) {
    var el = document.getElementById("forecast");
    var pred = doomForecast(history);
    if (pred === null) {
      el.innerHTML = '<div class="note">Not enough history to guess. Check back tomorrow.</div>';
      return;
    }
    el.innerHTML = '<span class="forecast-num">' + pred.toFixed(1) + '%</span>' +
      '<span class="forecast-quip">' + esc(forecastQuip(pred)) + "</span>" +
      '<div class="note">Extrapolated from the last 7 days. ' +
      "About as reliable as a horoscope.</div>";
  }

  function renderTopics(topics) {
    lastTopics = topics;
    var el = document.getElementById("topics");
    if (!topics.length) {
      el.innerHTML = '<div class="empty">No doom to categorize. Suspiciously peaceful.</div>';
      return;
    }
    el.innerHTML = topics.map(function (t) {
      var c = bandColor(t.share);
      var active = topicFilter === t.name ? " active" : "";
      return '<div class="src-row topic-row' + active + '" data-topic="' +
        esc(t.name) + '" role="button" tabindex="0" title="Click to filter headlines">' +
        '<span class="src-name">' + esc(t.name) + "</span>" +
        '<div class="src-bar"><div class="src-fill" style="width:' +
        Math.min(100, t.share).toFixed(1) + "%;background:" + c + ';"></div></div>' +
        '<span class="src-val">' + t.share.toFixed(0) + "</span></div>";
    }).join("");
    Array.prototype.forEach.call(el.querySelectorAll(".topic-row"), function (row) {
      function toggle() {
        var t = row.getAttribute("data-topic");
        topicFilter = (topicFilter === t) ? null : t;
        renderTopics(lastTopics);
        renderHeadlines(lastHeadlines);
      }
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
      });
    });
  }

  var feedHealthData = [];
  function renderHealth(health, fetchedAt) {
    feedHealthData = health;
    var el = document.getElementById("health");
    el.innerHTML = health.map(function (h, i) {
      var sub = h.ok ? h.headlines + " headlines" : esc(h.error || "failed");
      return '<button class="pill' + (h.ok ? "" : " bad") + '" data-i="' + i + '">' +
        '<span class="dot"></span>' + logoFor(h.name) +
        '<span class="pill-sub">' + sub + "</span></button>";
    }).join("");
    document.getElementById("healthNote").textContent =
      "Last checked " + (fetchedAt || "—") + ".";
    el.querySelectorAll("button.pill").forEach(function (b) {
      b.addEventListener("click", function () {
        showFeed(feedHealthData[+b.getAttribute("data-i")]);
      });
    });
  }

  function showFeed(h) {
    if (!h) return;
    var modal = document.getElementById("feedModal");
    document.getElementById("feedTitle").textContent = h.name.toUpperCase();
    var html = '<div class="feed-meta">' +
      (h.ok ? h.headlines + " headlines fetched" : "Failed: " + esc(h.error || "unknown")) +
      "</div>";
    if (h.url) {
      html += '<div class="feed-url"><a href="' + esc(h.url) +
        '" target="_blank" rel="noopener">' + esc(h.url) + "</a></div>";
    }
    html += (h.sample && h.sample.length) ? h.sample.map(function (s) {
      var row = '<div class="feed-story"><span class="feed-score">' + s.score + "</span>";
      row += s.link
        ? '<a href="' + esc(s.link) + '" target="_blank" rel="noopener">' + esc(s.title) + "</a>"
        : "<span>" + esc(s.title) + "</span>";
      return row + "</div>";
    }).join("") : '<div class="empty">No headlines sampled.</div>';
    document.getElementById("feedBody").innerHTML = html;
    modal.hidden = false;
  }

  function initFeedModal() {
    var modal = document.getElementById("feedModal");
    var close = document.getElementById("feedClose");
    function shut() { modal.hidden = true; }
    close.addEventListener("click", shut);
    modal.addEventListener("click", function (e) { if (e.target === modal) shut(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") shut(); });
  }
  initFeedModal();

  function getJSON(path) {
    return fetch(path, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error(path + " " + r.status);
      return r.json();
    });
  }

  function initFeedsModal() {
    var btn = document.getElementById("feedsBtn");
    var modal = document.getElementById("feedsModal");
    var close = document.getElementById("feedsClose");
    var list = document.getElementById("feedsList");
    var loaded = false;
    function open() {
      modal.hidden = false;
      if (loaded) return;
      loaded = true;
      list.innerHTML = '<div class="empty">Loading…</div>';
      getJSON("feeds.json").then(function (feeds) {
        document.getElementById("feedCount").textContent = feeds.length;
        list.innerHTML = feeds.map(function (f) {
          return '<div class="feed-row"><div class="feed-name">' + esc(f.name) +
            '</div><div class="feed-url"><a href="' + esc(f.url) +
            '" target="_blank" rel="noopener">' + esc(f.url) + "</a></div></div>";
        }).join("");
      }).catch(function () {
        list.innerHTML = '<div class="empty">Could not load feeds.json.</div>';
      });
    }
    function shut() { modal.hidden = true; }
    btn.addEventListener("click", open);
    close.addEventListener("click", shut);
    modal.addEventListener("click", function (e) {
      if (e.target === modal) shut();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") shut();
    });
  }
  initFeedsModal();

  function initLexiconModal() {
    var modal = document.getElementById("lexModal");
    var close = document.getElementById("lexClose");
    var list = document.getElementById("lexList");
    var loaded = false;
    function shut() { modal.hidden = true; }
    function open() {
      modal.hidden = false;
      if (loaded) return;
      loaded = true;
      list.innerHTML = '<div class="empty">Loading…</div>';
      getJSON("doom_lexicon.json").then(function (lex) {
        var weights = lex.weights || {};
        var keys = Object.keys(weights).sort(function (a, b) {
          return weights[b] - weights[a];
        });
        document.getElementById("lexCount").textContent = keys.length;
        list.innerHTML = '<div class="lex-grid">' + keys.map(function (k) {
          var w = weights[k];
          var cls = w < 0 ? "hit good" : "hit";
          var sign = w > 0 ? "+" : "";
          return '<span class="' + cls + '">' + esc(k) +
            " <b>" + sign + w + "</b></span>";
        }).join("") + "</div>" +
          '<div class="note">Negative weights are anti-doom dampeners. ' +
          "Weights sum per headline, clamped 0–100. Deliberately crude.</div>";
      }).catch(function () {
        list.innerHTML = '<div class="empty">Could not load doom_lexicon.json.</div>';
      });
    }
    openLexicon = open;
    close.addEventListener("click", shut);
    modal.addEventListener("click", function (e) {
      if (e.target === modal) shut();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") shut();
    });
  }
  initLexiconModal();

  /* ---- v1.19.0: nine enhancements ---- */
  var allHeads = [];
  var doomScore = 0, doomVerdict = "";

  function renderPct(score, history) {
    var el = document.getElementById("pct");
    var scores = history.map(function (h) { return h.score; });
    if (scores.length < 3) { el.hidden = true; return; }
    el.hidden = false;
    var below = scores.filter(function (s) { return s < score; }).length;
    var pct = Math.round(100 * below / scores.length);
    el.textContent = "Bleaker than " + pct + "% of " + scores.length + " recorded days.";
  }

  function renderWhy(tally) {
    var el = document.getElementById("why");
    if (!tally || tally.length < 3) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = "Driven by " +
      tally.slice(0, 3).map(function (k) { return "\u2018" + k.keyword + "\u2019"; }).join(", ") + ".";
  }

  function renderCloud(tally) {
    var el = document.getElementById("wordCloud");
    if (!tally || !tally.length) {
      el.innerHTML = '<div class="empty">No keywords today.</div>';
      return;
    }
    var max = tally[0].weight || 1;
    el.innerHTML = tally.map(function (k, i) {
      var f = k.weight / max;
      var size = 14 + Math.round(26 * f);
      var op = (0.45 + 0.5 * f).toFixed(2);
      var hue = Math.round(200 + 80 * (i / tally.length));
      var delay = (-(i * 0.6)).toFixed(2);
      return '<span class="cloud-word" style="font-size:' + size + "px;opacity:" + op +
        ";color:hsl(" + hue + ",70%,80%);" +
        "text-shadow:0 0 14px hsla(" + hue + ",80%,70%,0.55);" +
        "animation-delay:" + delay + 's" title="' +
        k.weight + ' doom-weight">' + esc(k.keyword) + "</span>";
    }).join(" ");
    floatCloud();
  }

  function floatCloud() {
    var el = document.getElementById("wordCloud");
    if (!el) return;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    var words = el.querySelectorAll(".cloud-word");
    if (!words.length) return;
    var H = 230;
    el.style.position = "relative";
    el.style.height = H + "px";
    el.style.overflow = "hidden";
    el.style.textAlign = "left";
    el.style.lineHeight = "1.4";
    var W = el.clientWidth || 600;
    var cols = 5, rows = 4, items = [];
    Array.prototype.forEach.call(words, function (w, i) {
      w.style.position = "absolute";
      w.style.margin = "0";
      w.style.left = "0";
      w.style.top = "0";
      var ww = w.offsetWidth || 80, wh = w.offsetHeight || 28;
      var col = i % cols, row = Math.floor(i / cols) % rows;
      var x = ((col + 0.5) / cols) * W + (Math.random() - 0.5) * 50 - ww / 2;
      var y = ((row + 0.5) / rows) * H + (Math.random() - 0.5) * 24 - wh / 2;
      x = Math.max(0, Math.min(W - ww, x));
      y = Math.max(0, Math.min(H - wh, y));
      var ang = Math.random() * Math.PI * 2, sp = 5 + Math.random() * 11;
      items.push({ el: w, x: x, y: y,
        vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp * 0.7 });
    });
    var last = null;
    function tick(now) {
      if (last === null) last = now;
      var dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      var W2 = el.clientWidth || W;
      items.forEach(function (it) {
        it.x += it.vx * dt;
        it.y += it.vy * dt;
        var ww = it.el.offsetWidth || 80, wh = it.el.offsetHeight || 28;
        if (it.x <= 0) { it.x = 0; it.vx = Math.abs(it.vx); }
        else if (it.x + ww >= W2) { it.x = W2 - ww; it.vx = -Math.abs(it.vx); }
        if (it.y <= 0) { it.y = 0; it.vy = Math.abs(it.vy); }
        else if (it.y + wh >= H) { it.y = H - wh; it.vy = -Math.abs(it.vy); }
        it.el.style.transform = "translate(" + it.x.toFixed(1) + "px," + it.y.toFixed(1) + "px)";
      });
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function renderBias(history) {
    var el = document.getElementById("bias");
    var days = history.slice(-7);
    var sums = {}, counts = {}, total = 0, n = 0;
    days.forEach(function (h) {
      Object.keys(h.sources || {}).forEach(function (name) {
        sums[name] = (sums[name] || 0) + h.sources[name];
        counts[name] = (counts[name] || 0) + 1;
        total += h.sources[name]; n++;
      });
    });
    if (!n) { el.innerHTML = '<div class="empty">History builds up day by day.</div>'; return; }
    var overall = total / n;
    var rows = Object.keys(sums).map(function (name) {
      return { name: name, bias: sums[name] / counts[name] - overall };
    }).sort(function (a, b) { return b.bias - a.bias; });
    var maxAbs = Math.max.apply(null, rows.map(function (r) { return Math.abs(r.bias); }).concat([1]));
    el.innerHTML = rows.map(function (r) {
      var w = Math.max(2, Math.round(50 * Math.abs(r.bias) / maxAbs));
      var fill = r.bias >= 0
        ? '<div class="bias-fill hot" style="left:50%;width:' + w + '%"></div>'
        : '<div class="bias-fill cool" style="right:50%;width:' + w + '%"></div>';
      var v = (r.bias >= 0 ? "+" : "") + r.bias.toFixed(1);
      return '<div class="bias-row">' + logoFor(r.name) +
        '<div class="bias-track">' + fill + '</div>' +
        '<span class="bias-val">' + v + "</span></div>";
    }).join("");
  }

  function initSearch() {
    var input = document.getElementById("search");
    input.addEventListener("input", function () {
      var q = input.value.trim().toLowerCase();
      var box = document.getElementById("headlines");
      if (!q) { renderHeadlines(lastHeadlines); return; }
      var hits = allHeads.filter(function (h) {
        return h[0].toLowerCase().indexOf(q) !== -1;
      }).slice(0, 60);
      box.innerHTML = hits.length ? hits.map(function (h) {
        return '<div class="hl-wrap"><div class="hl"><div><a href="' + esc(h[3] || "#") +
          '" target="_blank" rel="noopener">' + esc(h[0]) + "</a>" +
          ' <span class="src">' + esc(h[2]) + "</span></div>" +
          '<span class="hl-score">' + h[1] + "</span></div></div>";
      }).join("") : '<div class="empty">No headlines match.</div>';
    });
  }
  initSearch();

  function initShare() {
    document.getElementById("shareBtn").addEventListener("click", function () {
      var c = document.createElement("canvas");
      c.width = 800; c.height = 420;
      var x = c.getContext("2d");
      x.fillStyle = "#0e1424"; x.fillRect(0, 0, 800, 420);
      x.fillStyle = "#e8eaf0"; x.font = "bold 44px sans-serif"; x.textAlign = "center";
      x.fillText("DOOM GAUGE", 400, 80);
      x.fillStyle = "#ffb020"; x.font = "bold 120px sans-serif";
      x.fillText(doomScore.toFixed(1) + "%", 400, 220);
      x.fillStyle = "#c8cddb"; x.font = "32px sans-serif";
      x.fillText(doomVerdict, 400, 290);
      x.fillStyle = "#8b93a7"; x.font = "24px sans-serif";
      x.fillText(new Date().toLocaleDateString("en-US",
        { year: "numeric", month: "long", day: "numeric" }), 400, 350);
      var a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = "doom-gauge.png";
      document.body.appendChild(a); a.click(); a.remove();
    });
  }
  initShare();

  function renderIntraday() {
    var el = document.getElementById("intraday");
    getJSON("intraday.json").catch(function () { return []; }).then(function (data) {
      var fmt = new Intl.DateTimeFormat("en-CA",
        { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" });
      var today = fmt.format(new Date());
      var hours = {};
      (data || []).forEach(function (e) {
        var d = new Date(e.t);
        if (fmt.format(d) !== today) return;
        var h = parseInt(new Intl.DateTimeFormat("en-US",
          { timeZone: "America/Denver", hour: "numeric", hour12: false }).format(d), 10) % 24;
        hours[h] = e.score;
      });
      var keys = Object.keys(hours).map(Number).sort(function (a, b) { return a - b; });
      if (!keys.length) {
        el.innerHTML = '<div class="empty">Hourly data starts accumulating today.</div>';
        return;
      }
      var max = Math.max.apply(null, keys.map(function (k) { return hours[k]; }).concat([1]));
      el.innerHTML = '<div class="intraday-wrap" style="display:flex;align-items:flex-end;gap:3px;height:90px;width:100%">' +
        keys.map(function (k) {
          var hgt = Math.max(4, Math.round(86 * hours[k] / max));
          return '<div class="hour-bar" style="height:' + hgt + "px;background:" +
            bandColor(hours[k]) + '" title="' + k + ":00 — " + hours[k].toFixed(1) +
            '%"><span class="hh">' + k + "</span></div>";
        }).join("") + "</div>";
    });
  }

  function renderDigest(history) {
    var el = document.getElementById("digest");
    var days = history.slice(-7);
    if (days.length < 2) {
      el.innerHTML = '<div class="empty">The weekly digest needs a few days of history.</div>';
      return;
    }
    var avg = days.reduce(function (a, h) { return a + h.score; }, 0) / days.length;
    var high = days.reduce(function (a, b) { return b.score > a.score ? b : a; });
    var low = days.reduce(function (a, b) { return b.score < a.score ? b : a; });
    var kw = {};
    days.forEach(function (h) {
      (h.top_keywords || []).forEach(function (k) { kw[k] = (kw[k] || 0) + 1; });
    });
    var topKw = Object.keys(kw).sort(function (a, b) { return kw[b] - kw[a]; }).slice(0, 3);
    el.innerHTML =
      '<div class="digest-row"><span class="digest-k">7-day average</span><b>' + avg.toFixed(1) + "%</b></div>" +
      '<div class="digest-row"><span class="digest-k">Bleakest day</span><b>' + high.date + " — " + high.score.toFixed(1) + "%</b></div>" +
      '<div class="digest-row"><span class="digest-k">Calmest day</span><b>' + low.date + " — " + low.score.toFixed(1) + "%</b></div>" +
      (topKw.length ? '<div class="digest-row"><span class="digest-k">Recurring doom words</span><b>' +
        topKw.map(esc).join(", ") + "</b></div>" : "");
  }

  (function initEmbedMode() {
    var q = "";
    try { q = window.location.search || ""; } catch (e) {}
    if (q.indexOf("embed=1") === -1) return;
    document.body.classList.add("embed-mode");
    var brand = document.querySelector(".brand");
    if (brand) {
      var a = document.createElement("a");
      a.className = "brand";
      a.href = "https://stevecarlinco.github.io/DoomGauge/";
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = brand.textContent;
      brand.parentNode.replaceChild(a, brand);
    }
  })();

  function initEmbed() {    var modal = document.getElementById("embedModal");
    var btn = document.getElementById("embedBtn");
    var close = document.getElementById("embedClose");
    var code = document.getElementById("embedCode");
    var copy = document.getElementById("embedCopy");
    function shut() { modal.hidden = true; }
    btn.addEventListener("click", function () {
      code.value = '<iframe src="https://stevecarlinco.github.io/DoomGauge/?embed=1" ' +
        'style="width:100%;max-width:600px;height:400px;border:0" title="Doom Gauge"></iframe>' +
        '\n<div><a href="https://stevecarlinco.github.io/DoomGauge/" ' +
        'target="_blank" rel="noopener">Doom Gauge</a></div>';
      modal.hidden = false;
    });
    close.addEventListener("click", shut);
    modal.addEventListener("click", function (e) { if (e.target === modal) shut(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") shut(); });
    copy.addEventListener("click", function () {
      code.select();
      if (navigator.clipboard) navigator.clipboard.writeText(code.value);
      else document.execCommand("copy");
      copy.textContent = "Copied!";
      setTimeout(function () { copy.textContent = "Copy"; }, 1500);
    });
  }
  initEmbed();

  Promise.all([getJSON("doom.json"), getJSON("history.json").catch(function () { return []; })])
    .then(function (res) {
      var d = res[0], history = res[1];
      lastKev = d.kev_history || [];
      lastVix = d.vix_history || [];
      blendCount = (d.blend && d.blend.indicators) ||
        (d.blend && d.blend.parts
          ? Object.keys(d.blend.parts).length : 0);
      OVERLAYS.forEach(function (cfg) {
        overlayData[cfg.key] = d[cfg.key] || [];
      });
      var clockEl = document.getElementById("clockBadge");
      if (clockEl && d.doomsday_clock) {
        clockEl.textContent = "DOOMSDAY CLOCK: " +
          d.doomsday_clock.seconds + " SECONDS TO MIDNIGHT";
        clockEl.hidden = false;
      }
      document.getElementById("date").textContent = fmtDate(d.date);
      var color = renderGauge(d.score);
      var v = document.getElementById("verdict");
      v.textContent = d.verdict;
      v.style.color = color;
      document.getElementById("mood").textContent = moodFor(d.score);
      var deltaEl = document.getElementById("delta");
      if (d.delta === null || d.delta === undefined) {
        deltaEl.hidden = true;
      } else {
        deltaEl.hidden = false;
        var cls = d.delta > 0 ? "up" : d.delta < 0 ? "down" : "flat";
        var when = d.delta_date ? "vs " + d.delta_date : "vs yesterday";
        deltaEl.className = "delta " + cls;
        deltaEl.textContent = d.delta === 0 ? "No change " + when :
          (d.delta > 0 ? "▲ " : "▼ ") + Math.abs(d.delta).toFixed(1) +
          " pts " + when;
      }
      if (d.stale) {
        var badge = document.createElement("div");
        badge.className = "stale-badge";
        badge.textContent = "STALE DATA — last good fetch " + (d.fetched_at || "unknown");
        if (d.stale_reason) badge.title = d.stale_reason;
        var hero = document.querySelector(".hero");
        hero.parentNode.insertBefore(badge, hero);
      }
      var contrib = d.top_contributor
        ? "Top contributor: " + d.top_contributor.name + " — " +
          d.top_contributor.share + "% of bleakness<br/>"
        : "";
      var streak = d.streak_days > 0
        ? "Streak: " + d.streak_days + " day" + (d.streak_days === 1 ? "" : "s") +
          " at 35%+ doom<br/>"
        : "Streak: reset. Enjoy it.<br/>";
      var blendTxt = d.blend
        ? "Blend: headlines " + d.blend.headline.toFixed(1) + "% at 70% + real world " +
          d.blend.world.toFixed(1) + "% at 30% (" + d.blend.indicators +
          " indicators)<br/>"
        : "";
      document.getElementById("stats").innerHTML = contrib + streak + blendTxt +
        "Headlines scored: " + d.headline_count + " across " + d.feed_count + " feeds";
      renderSources(d.sources, history);
      renderTopics(d.topics || []);
      renderHeadlines(d.headlines);
      renderChart(history);
      renderBleakWeek(history);
      renderTopicTrends(history);
      renderForecast(history);
      renderHealth(d.feed_health || [], d.fetched_at);
      renderUpdated(d.generated_at);
      doomScore = d.score;
      doomVerdict = d.verdict;
      allHeads = d.all_headlines || [];
      renderPct(d.score, history);
      renderWhy(d.keyword_tally);
      renderCloud(d.keyword_tally);
      renderBias(history);
      renderIntraday();
      renderDigest(history);
    })
    .catch(function (err) {
      document.getElementById("verdict").textContent =
        "No data yet — the hourly fetch hasn't run.";
      document.getElementById("verdict").style.color = "#8b93a7";
      document.getElementById("stats").textContent = String(err && err.message || err);
    });
})();

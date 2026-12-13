/* app.js — Survival: launchpad survival terminal
 *
 * Reference design: /index.html (canonical prototype).
 * Rules: /frontend.md. Backend contract: FastAPI routes in backend/src/app/main.py.
 *
 * Three levels of depth: Overview → Launchpad → Token.
 * Wired directly to the live FastAPI data. Pending cohorts render as "pending",
 * never as zero.
 *
 * Zero dependencies. Hand-drawn SVG. No keys.
 */

(function () {
  "use strict";

  /* ── API base ───────────────────────────────────────────────── */
  /* Set by js/config.js, which is generated from BACKEND_URL at deploy time.
   * Empty means same-origin (nginx proxies /api/). */
  const API_BASE = String(window.SURVIVAL_API_BASE || "")
    .trim()
    .replace(/\/+$/, "");

  function apiUrl(path) {
    return /^https?:\/\//i.test(path) ? path : API_BASE + path;
  }

  /* ── state ─────────────────────────────────────────────────── */
  const T = {
    data: null,
    sample: false,
    live: false,
    asof: null,
    threshold: 500,
    syncing: false,
    methodology: null,
    liveCohorts: [],
    liveFindings: [],
    listCache: {},
    listInflight: {},
    lpPad: null,
    lpSort: { k: "launchedAt", d: 1 },
  };

  const MINUS = "\u2212";
  // The study is not a real-time feed. Cache every JSON endpoint for 10 min.
  const CACHE_TTL = 10 * 60 * 1000;

  /* ── formatting (frontend.md §7) ───────────────────────────── */
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function fmtUSD(v) {
    if (v == null || !isFinite(Number(v))) return "—";
    const n = Number(v), a = Math.abs(n);
    let body;
    if (a >= 1e12) body = (a / 1e12).toFixed(1).replace(/\.0$/, "") + "T";
    else if (a >= 1e9) body = (a / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    else if (a >= 1e6) body = (a / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    else if (a >= 1e3) body = (a >= 1e5 ? Math.round(a / 1e3) : (a / 1e3).toFixed(1).replace(/\.0$/, "")) + "k";
    else body = String(Math.round(a));
    return (n < 0 ? MINUS : "") + "$" + body;
  }
  function fmtPct(v) {
    return v == null || !isFinite(Number(v)) ? "—" : Number(v).toFixed(1) + "%";
  }
  function fmtSignedPct(v) {
    return v == null || !isFinite(Number(v)) ? "—" : (v < 0 ? MINUS : "+") + Math.abs(Number(v)).toFixed(1) + "%";
  }
  function fmtPts(v) {
    return v == null || !isFinite(Number(v)) ? "—" : (v < 0 ? MINUS : "+") + Math.abs(Number(v)).toFixed(1);
  }
  function fmtCount(v) {
    return v == null || !isFinite(Number(v)) ? "—" : Number(v).toLocaleString("en-US");
  }
  function fmtDur(hours) {
    if (hours == null || !isFinite(Number(hours))) return "—";
    const h = Number(hours);
    if (h < 48) return Math.round(h) + "h";
    const d = h / 24;
    return (d >= 10 ? Math.round(d) : Math.round(d * 10) / 10) + "d";
  }
  function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return isNaN(d) ? String(iso).slice(0, 10) : d.toISOString().slice(0, 10);
  }
  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return isNaN(d) ? String(iso) : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  function fmtHoursAge(hours) {
    if (hours == null || !isFinite(Number(hours))) return "—";
    const h = Number(hours);
    if (h < 1) return Math.max(1, Math.round(h * 60)) + "m";
    if (h < 48) return Math.round(h) + "h";
    const d = h / 24;
    return (d >= 10 ? Math.round(d) : Math.round(d * 10) / 10) + "d";
  }
  function fmtAge(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return "—";
    const mins = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
    if (mins < 60) return mins + "m";
    const h = Math.floor(mins / 60), m = mins % 60;
    if (h < 48) return h + "h " + String(m).padStart(2, "0") + "m";
    const days = h / 24;
    if (days >= 30) {
      const months = Math.max(1, Math.round(days / 30.44));
      return months >= 12 ? Math.round(months / 12) + "y" : months + "mo";
    }
    return (days >= 10 ? Math.round(days) : Math.round(days * 10) / 10) + "d";
  }
  function fmtPrice(v) {
    if (v == null || !isFinite(Number(v))) return "—";
    const n = Number(v), a = Math.abs(n);
    if (a === 0) return "$0";
    if (a >= 1) return "$" + n.toFixed(2);
    if (a >= 0.01) return "$" + n.toFixed(4);
    if (a >= 0.0001) return "$" + n.toFixed(6);
    return "$" + n.toFixed(10).replace(/0+$/, "");
  }
  function titleCase(s) {
    return String(s || "").replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase());
  }
  function median(arr) {
    const v = arr.filter(x => x != null && isFinite(x)).slice().sort((a, b) => a - b);
    return v.length ? v[Math.floor(v.length / 2)] : null;
  }
  function sum(arr, f) { return arr.reduce((s, x) => s + (f(x) || 0), 0); }
  function gradeOf(d30) {
    if (d30 == null) return null;
    if (d30 >= 50) return "A";
    if (d30 >= 35) return "B";
    if (d30 >= 20) return "C";
    if (d30 >= 10) return "D";
    if (d30 >= 5) return "E";
    return "F";
  }
  /* ── icons (prototype IC set, 15px, 2px line) ──────────────── */
  const IC = {
    skull: '<circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><path d="M8 20v2h8v-2"/><path d="M16 20a2 2 0 0 0 1.56-3.25 8 8 0 1 0-11.12 0A2 2 0 0 0 8 20"/>',
    dash: '<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    line: '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>',
    act: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    dl: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    ruler: '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.4 2.4 0 0 1 0-3.4l2.6-2.6a2.4 2.4 0 0 1 3.4 0z"/><path d="m14.5 12.5 2-2"/><path d="m11.5 9.5 2-2"/><path d="m8.5 6.5 2-2"/><path d="m17.5 15.5 2-2"/>',
  };
  const svg = (k, s = 15) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">${IC[k]}</svg>`;

  /* ── navigation ────────────────────────────────────────────── */
  const NAV = [
    { group: null, items: [
      { label: "Overview", icon: "dash", to: "#/", key: "overview" },
    ]},
    { group: "Launchpads", launchpads: true },
    { group: "Analysis", items: [
      { label: "Insight", icon: "bulb", to: "#/insight", key: "insight" },
    ]},
    { group: "Media", items: [
      { label: "Data export", icon: "dl", to: "#/data-export", key: "export" },
    ]},
    { group: "About", items: [
      { label: "Methodology", icon: "ruler", to: "#/methodology", key: "methodology" },
    ]},
  ];

  function parse() {
    const raw = (location.hash || "#/").replace(/^#/, "") || "/";
    const [path, qs] = raw.split("?");
    return { path: path || "/", params: new URLSearchParams(qs || "") };
  }
  function activeKey() {
    const { path: p, params } = parse();
    if (p === "/" || p === "") return "overview";
    if (p.indexOf("/launchpad/") === 0) return "lp:" + decodeURIComponent(p.slice("/launchpad/".length));
    if (p.indexOf("/token/") === 0) {
      const lp = params.get("launchpad");
      return lp ? "lp:" + lp : "";
    }
    if (p === "/cohorts") return "cohorts";
    if (p === "/why-tokens-die") return "why";
    if (p === "/insight" || p === "/findings") return "insight";
    if (p === "/weekly-report") return "weekly";
    if (p === "/data-export") return "export";
    if (p === "/methodology") return "methodology";
    return "";
  }
  const LAUNCHPAD_ICONS = {
    "pump.fun": "https://icons.llamao.fi/icons/protocols/pump.fun",
    "pump-fun": "https://icons.llamao.fi/icons/protocols/pump.fun",
    "letsbonk": "https://icons.llamao.fi/icons/protocols/bonk.fun-launchpad",
    "bonk.fun-launchpad": "https://icons.llamao.fi/icons/protocols/bonk.fun-launchpad",
    "raydium-launchlab": "https://icons.llamao.fi/icons/protocols/launchlab",
    "launchlab": "https://icons.llamao.fi/icons/protocols/launchlab",
    "stonkfun": "https://icons.llamao.fi/icons/protocols/stonkfun",
    "meteora-dbc": "https://icons.llamao.fi/icons/protocols/meteora-dynamic-bonding-curve",
    "meteora-dynamic-bonding-curve": "https://icons.llamao.fi/icons/protocols/meteora-dynamic-bonding-curve",
    "bags": "https://icons.llamao.fi/icons/protocols/bags",
    "bags-fm": "https://icons.llamao.fi/icons/protocols/bags",
    "bags.fm": "https://icons.llamao.fi/icons/protocols/bags",
    "moonshot": "https://icons.llamao.fi/icons/protocols/moonshot-create",
    "moonshot-create": "https://icons.llamao.fi/icons/protocols/moonshot-create",
    "moonit": "https://icons.llamao.fi/icons/protocols/moon-it",
    "moon-it": "https://icons.llamao.fi/icons/protocols/moon-it",
  };
  // Rendered in the sidebar immediately, before /api/overview resolves, so the
  // launchpad list never flashes empty. Extra pads from the API are appended.
  const NAV_LAUNCHPADS = [
    { id: "pump.fun", name: "Pump Fun" },
    { id: "raydium-launchlab", name: "Raydium Launchlab" },
    { id: "stonkfun", name: "Stonkfun" },
    { id: "letsbonk", name: "Letsbonk" },
    { id: "meteora-dbc", name: "Meteora Dbc" },
    { id: "bags", name: "Bags" },
    { id: "moonshot", name: "Moonshot" },
    { id: "moonit", name: "Moonit" },
  ];
  function launchpadIconUrl(idOrName) {
    const key = String(idOrName || "").trim().toLowerCase();
    return LAUNCHPAD_ICONS[key] || LAUNCHPAD_ICONS[key.replace(/\s+/g, "-")] || "";
  }
  function launchpadLogo(idOrName, withRocketFallback) {
    const url = launchpadIconUrl(idOrName);
    if (!url) return withRocketFallback ? svg("rocket") : "";
    const fb = withRocketFallback ? ' data-fallback="rocket"' : "";
    return `<img class="lp-logo" src="${esc(url)}" alt=""${fb}>`;
  }

  function renderSidebar() {
    const ak = activeKey();
    const side = document.getElementById("side");
    if (!side) return;
    const { path, params } = parse();
    const navQuery = path === "/search" ? (params.get("q") || "") : "";
    const body = NAV.map(g => {
      if (g.launchpads) {
        const norm = s => String(s || "").trim().toLowerCase().replace(/[.\s]+/g, "-");
        const seen = new Set(NAV_LAUNCHPADS.map(p => norm(p.id)));
        const extra = ((T.data && T.data.pads) || []).filter(p => p && !seen.has(norm(p.id)));
        const sorted = NAV_LAUNCHPADS.concat(extra.map(p => ({ id: p.id, name: p.name })));
        const items = sorted.map(p => {
          const key = "lp:" + p.id;
          return `<a class="nv${key === ak ? " on" : ""}" href="#/launchpad/${encodeURIComponent(p.id)}">` +
            `${launchpadLogo(p.id, true)}<span>${esc(p.name)}</span></a>`;
        }).join("");
        return `<div class="sl sl-lp">${esc(g.group || "Launchpads")}</div>` +
          (items ? `<div class="nv-scroll">${items}</div>` : `<div class="nv-empty">No launchpads</div>`);
      }
      return (g.group ? `<div class="sl">${g.group}</div>` : "") +
        (g.items || []).map(it =>
          `<a class="nv${it.key === ak ? " on" : ""}" href="${it.to}">${svg(it.icon)}<span>${esc(it.label)}</span></a>`
        ).join("");
    }).join("");
    side.innerHTML =
      `<div class="brand">${svg("skull", 16)}Survival</div>` +
      `<button class="nav-toggle" type="button" aria-expanded="false" aria-controls="side-nav" aria-label="Toggle navigation">` +
      `<span></span><span></span><span></span><span class="nav-toggle-label">Menu</span></button>` +
      `<button class="nav-backdrop" type="button" aria-label="Close navigation"></button>` +
      `<div class="side-nav" id="side-nav">` +
      `<div class="nav-search">${svg("search", 14)}` +
      `<input id="nav-q" type="search" placeholder="Search tokens" value="${esc(navQuery)}" aria-label="Search tokens">` +
      `<kbd>/</kbd></div>` +
      body +
      `<div class="foot"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Data by CoinGecko</a></div></div>`;
    bindTokenLogos(side);

    const navToggle = side.querySelector(".nav-toggle");
    const navPanel = side.querySelector(".side-nav");
    const navBackdrop = side.querySelector(".nav-backdrop");
    const setNav = open => {
      side.classList.toggle("nav-open", open);
      if (navToggle) navToggle.setAttribute("aria-expanded", String(open));
    };
    if (navToggle) {
      navToggle.setAttribute("aria-expanded", String(side.classList.contains("nav-open")));
      navToggle.addEventListener("click", () => setNav(!side.classList.contains("nav-open")));
      navToggle.addEventListener("keydown", e => {
        if (e.key === "Escape") setNav(false);
      });
    }
    if (navBackdrop) navBackdrop.addEventListener("click", () => setNav(false));
    if (navPanel) navPanel.addEventListener("keydown", e => {
      if (e.key === "Escape") setNav(false);
    });
    side.querySelectorAll("a.nv").forEach(link => link.addEventListener("click", () => {
      if (window.innerWidth <= 768) setNav(false);
    }));

    const search = document.getElementById("nav-q");
    if (search) search.addEventListener("keydown", e => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const value = search.value.trim();
      if (!value) return;
      search.blur();
      location.hash = "#/search?q=" + encodeURIComponent(value);
    });
  }

  /* ── API ───────────────────────────────────────────────────── */
  async function fetchJSON(url, timeout = 8000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(apiUrl(url), { signal: ctrl.signal, headers: { Accept: "application/json" }, cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // Cached JSON for list endpoints. Fresh hits are instant; stale hits are
  // returned immediately and refreshed in the background (stale-while-
  // revalidate). Concurrent requests for the same URL share one fetch.
  const MAX_LIST_CACHE = 200;

  function refreshListJSON(url, timeout) {
    if (T.listInflight[url]) return T.listInflight[url];
    const p = fetchJSON(url, timeout)
      .then(data => {
        T.listCache[url] = { at: Date.now(), data };
        const keys = Object.keys(T.listCache);
        if (keys.length > MAX_LIST_CACHE) {
          keys.sort((a, b) => T.listCache[a].at - T.listCache[b].at);
          keys.slice(0, keys.length - MAX_LIST_CACHE).forEach(k => { delete T.listCache[k]; });
        }
        return data;
      })
      .finally(() => { delete T.listInflight[url]; });
    T.listInflight[url] = p;
    return p;
  }

  function fetchListJSON(url, ttl = 60000, timeout = 12000) {
    const hit = T.listCache[url];
    if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.data);
    if (hit) {
      refreshListJSON(url, timeout).catch(() => {});
      return Promise.resolve(hit.data);
    }
    return refreshListJSON(url, timeout);
  }

  async function copyText(text) {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      return;
    } catch (err) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) { /* ignore */ }
      ta.remove();
    }
  }

  /* ── adapters ──────────────────────────────────────────────── */
  function refTok(t, padId) {
    return {
      address: t.address, symbol: t.symbol, name: t.symbol, launchpad: padId,
      launchedAt: t.launched_at, peak: t.peak_liquidity_usd, current: t.current_liquidity_usd,
      drawdown: t.drawdown_pct, days: t.days_alive, status: t.status, graduated: !!t.graduated,
      neverTraded: !!t.never_traded, d1: t.survived_d1, d7: t.survived_d7, d30: t.survived_d30,
      liq1d: t.liquidity_1d, liq7d: t.liquidity_7d, liq14d: t.liquidity_14d, liq30d: t.liquidity_30d,
      interesting: t.checkpoints_above_interesting,
      interestThreshold: t.interesting_threshold_usd,
      sample: t.sample_size, refId: t.id, pools: t.pools,
    };
  }
  function liveTok(t) {
    return {
      address: t.token_address, symbol: t.symbol || (t.token_address || "").slice(0, 5),
      name: t.name === t.token_address ? null : t.name,
      logo: t.image_url || t.logo_url, launchpad: t.launchpad, launchedAt: t.launch_time,
      peak: t.peak_liquidity, current: t.current_liquidity, drawdown: t.drawdown_pct,
      marketCap: t.market_cap, marketCapIsFdv: t.market_cap_is_fdv,
      days: t.days_alive, status: t.status, graduated: !!t.graduated,
      price: t.price, volume: t.volume_24h, trades: t.trades_24h,
      marketUpdatedAt: t.market_updated_at,
      change1h: t.price_change_1h,
      change6h: t.price_change_6h, change24h: t.price_change_24h,
      neverTraded: t.pool_count === 0, d1: t.survived_1d, d7: t.survived_7d, d30: t.survived_30d,
      liq1d: t.liquidity_1d, liq7d: t.liquidity_7d, liq14d: t.liquidity_14d, liq30d: t.liquidity_30d,
      interesting: t.checkpoints_above_interesting,
      interestThreshold: t.interesting_threshold_usd,
      sample: null, refId: null, pools: t.pool_count,
    };
  }
  function statusLabel(t) {
    if (t.graduated) return "Alive";
    if (t.status === "dead") return "Dead";
    if (t.status === "fading") return "Fading";
    if (t.status === "alive") {
      if (t.current != null && t.current < T.threshold * 2) return "Fading";
      return "Alive";
    }
    return "Fading";
  }
  function statusClass(label) {
    return label === "Alive" ? "ok" : label === "Dead" ? "bad" : "";
  }

  function buildReference() {
    const D = window.TOMBSTONE_DATA;
    const pads = [];
    const tokensByPad = {};
    (D.LAUNCHPADS || []).forEach(l => {
      const toks = (D.TOKENS[l.id] || []).map(t => refTok(t, l.id));
      tokensByPad[l.id] = toks;
      const deadDays = toks.filter(t => t.status === "dead" && t.days != null).map(t => t.days);
      const med = median(deadDays);
      pads.push({
        id: l.id, name: l.name, launched: l.launched, graduated: l.graduated,
        d7: l.d7, d30: l.d30,
        alive7: l.d7 == null ? null : Math.round(l.launched * l.d7 / 100),
        alive30: l.d30 == null ? null : Math.round(l.launched * l.d30 / 100),
        matured7: l.launched, matured30: l.launched,
        pendingD30: l.d30 == null || !!l.pendingD30,
        pending: toks.filter(t => !t.graduated && (t.days == null || t.days < 30)).length,
        medianLifeH: med == null ? null : med * 24,
        grade: gradeOf(l.d30), status: l.status,
      });
    });
    const tracked = sum(pads, p => p.launched) || 1;
    const allDead = [];
    Object.keys(tokensByPad).forEach(k => tokensByPad[k].forEach(t => {
      if (t.status === "dead" && t.days != null) allDead.push(t.days);
    }));
    return {
      pads, tokensByPad, sample: true, live: false,
      asof: new Date((D.now || Date.now())).toISOString(),
      stats: {
        tracked,
        d7: sum(pads, p => p.alive7) / tracked * 100,
        d30: sum(pads, p => p.alive30) / tracked * 100,
        medianLifeH: median(allDead) == null ? null : median(allDead) * 24,
        trackedChange: "+8.0%", d7Change: -1.2, d30Change: -0.4,
      },
      findings: (D.FINDINGS || []).map(f => ({
        tag: f.tag, title: f.title, body: f.body, number: f.number,
        comparison: f.comparison, sample: f.sample,
      })),
      cohorts: D.COHORTS || {},
    };
  }

  function buildLive(ov, grades, findings) {
    const gm = {};
    (grades || []).forEach(g => { if (g && g.launchpad) gm[g.launchpad] = g; });
    const pads = (ov.launchpads || []).map(l => {
      const g = gm[l.id] || {};
      const tc = g.token_count != null ? g.token_count : l.graduated;
      const checkpoints = l.liquidity_checkpoints || g.liquidity_checkpoints || {};
      const p7 = g.pending_7d != null ? g.pending_7d : (l.pendingD30 ? tc : 0);
      const p30 = g.pending_30d != null ? g.pending_30d : (l.pendingD30 ? tc : 0);
      const m7 = checkpoints[7]?.measured ?? Math.max(0, tc - p7);
      const m30 = checkpoints[30]?.measured ?? Math.max(0, tc - p30);
      const d7 = checkpoints[7] ? checkpoints[7].alive_pct : g.survival_7d_pct ?? null;
      const d30 = checkpoints[30] ? checkpoints[30].alive_pct : g.survival_30d_pct ?? null;
      return {
        id: l.id, name: l.name || titleCase(l.id),
        launched: g.pools_launched != null ? g.pools_launched : l.launched,
        tokens: tc,
        graduated: tc, d7, d30,
        launched24h: l.launched24h != null ? l.launched24h : (g.launched_24h || 0),
        graduated24h: l.graduated24h != null ? l.graduated24h : (g.graduated_24h || 0),
        volume24h: l.volume24h != null ? l.volume24h : (g.volume_24h ?? null),
        transactions24h: l.transactions24h != null ? l.transactions24h : (g.transactions_24h ?? null),
        traders24h: l.traders24h != null ? l.traders24h : (g.traders_24h ?? null),
        medianLiquidity30d: g.median_liquidity_30d != null ? g.median_liquidity_30d : (l.median_liquidity_30d ?? null),
        checkpoints,
        alive7: checkpoints[7]?.survived ?? null,
        alive30: checkpoints[30]?.survived ?? null,
        matured7: m7, matured30: m30,
        pendingD30: p30 >= tc, pending: p30,
        medianLifeH: null,
        grade: d30 == null ? null : (g.grade || gradeOf(d30)),
        status: d30 == null ? "pending" : d30 >= 10 ? "alive" : "rugged",
      };
    });
    const tracked = sum(pads, p => p.tokens) || 1;
    const m7 = sum(pads, p => p.matured7), a7 = sum(pads, p => p.alive7);
    const m30 = sum(pads, p => p.matured30), a30 = sum(pads, p => p.alive30);
    const hasMature = pads.some(p => p.d7 != null || p.d30 != null);
    return {
      pads, tokensByPad: {}, sample: false, live: true, hasMature,
      asof: ov.asof || new Date().toISOString(),
      stats: {
        tracked, d7: m7 > 0 ? a7 / m7 * 100 : null, d30: m30 > 0 ? a30 / m30 * 100 : null,
        medianLifeH: null, trackedChange: null, d7Change: null, d30Change: null,
      },
      findings: (findings || []).map(f => ({
        tag: f.rule_name, title: f.title, body: f.description, number: f.number,
        comparison: f.comparison, sample: f.sample_size != null ? "n = " + fmtCount(f.sample_size) : "",
      })),
      cohorts: null,
    };
  }

  async function load() {
    T.syncing = true;
    const [ov, grades, findings, meth, cohorts] = await Promise.all([
      fetchListJSON("/api/overview", CACHE_TTL).catch(() => null),
      fetchListJSON("/api/launchpads", CACHE_TTL).catch(() => null),
      fetchListJSON("/api/findings", CACHE_TTL).catch(() => null),
      fetchListJSON("/api/methodology", CACHE_TTL).catch(() => null),
      fetchListJSON("/api/cohorts", CACHE_TTL).catch(() => null),
    ]);
    T.methodology = meth || null;
    T.liveFindings = Array.isArray(findings) ? findings : [];
    T.liveCohorts = Array.isArray(cohorts) ? cohorts : [];
    if (meth && meth.alive_definition && meth.alive_definition.thresholds) {
      const th = meth.alive_definition.thresholds.min_liquidity_usd;
      if (th != null) T.threshold = Number(th);
    }
    let live = null;
    if (ov && Array.isArray(ov.launchpads) && ov.launchpads.length) {
      try { live = buildLive(ov, Array.isArray(grades) ? grades : [], T.liveFindings); } catch (e) { live = null; }
    }
    if (live) {
      T.data = live; T.sample = false; T.live = true;
    } else {
      // No live payload: render an honest empty state, never invented data.
      T.data = {
        pads: [], tokensByPad: {}, sample: false, live: false, hasMature: false,
        asof: new Date().toISOString(),
        stats: { tracked: 0, d7: null, d30: null, medianLifeH: null },
        findings: [], cohorts: null,
      };
      T.sample = false; T.live = false;
    }
    T.asof = T.data.asof;
    T.syncing = false;
    renderSidebar();
  }

  /* ── token access ──────────────────────────────────────────── */
  const LP_PAGE_SIZE = 25;

  async function fetchLaunchpadTokens(pad, opts) {
    const o = opts || {};
    const params = new URLSearchParams({
      launchpad: pad.id,
      page: String(Math.max(1, Number(o.page) || 1)),
      page_size: String(o.pageSize || LP_PAGE_SIZE),
      sort: o.sort || "priority",
      order: o.order || "desc",
    });
    if (o.search) params.set("search", o.search);
    // Bypass the 10-minute list cache: the backend is fast now and each page
    // must pick up the live-market values warmed by the previous request.
    const result = await refreshListJSON(
      "/api/tokens?" + params.toString(), 12000
    );
    if (!Array.isArray(result?.tokens)) throw new Error("Invalid token list response");
    return result;
  }

  async function fetchLaunchpadTicker(pad) {
    const result = await fetchListJSON(
      `/api/tokens?launchpad=${encodeURIComponent(pad.id)}` +
      "&page=1&page_size=20&sort=market_cap&order=desc",
      CACHE_TTL,
      12000
    ).catch(() => null);
    return result && Array.isArray(result.tokens) ? result.tokens.map(liveTok) : [];
  }

  async function getTokenContext(addr, launchpad) {
    if (T.sample) {
      const D = window.TOMBSTONE_DATA;
      for (const padId of Object.keys(D.TOKENS || {})) {
        const raw = (D.TOKENS[padId] || []).find(t => t.address === addr);
        if (raw) {
          return {
            tok: refTok(raw, padId),
            pad: T.data.pads.find(p => p.id === padId) || null,
            series: (D.SERIES[padId] || {})[raw.id] || null,
            pools: null,
          };
        }
      }
      return null;
    }
    const query = launchpad ? "?" + new URLSearchParams({ launchpad }) : "";
    const detail = await fetchListJSON("/api/token/" + encodeURIComponent(addr) + query, CACHE_TTL, 15000);
    const raw = detail.token || detail;
    const tok = liveTok(raw);
    return {
      tok,
      pad: T.data.pads.find(p => p.id === tok.launchpad) || null,
      series: null,
      pools: detail.pools || [],
      checkpoints: detail.liquidity_checkpoints || {},
      ohlcv: detail.ohlcv || { available: false, pool_address: null },
      pool: detail.pool || null,
      quoteSymbol: detail.quote_symbol || (detail.pool && detail.pool.quote_symbol) || null,
      graduatedAt: raw.grad_ts,
      liveLiquidity: raw.market_reserve_usd,
    };
  }

  /* ── shared view pieces ────────────────────────────────────── */
  const pageEl = () => document.getElementById("page");
  function setCrumb(html) {
    const c = document.getElementById("crumb");
    if (!c) return;
    c.innerHTML = html || "";
    c.style.display = html ? "" : "none";
    if (html) bindTokenLogos(c);
  }
  function sampleChip() {
    return "";
  }
  function panelHead(title, meta, chip) {
    return `<div class="ph"><b>${esc(title)}</b>${chip ? sampleChip() : ""}` +
      (meta ? `<span class="m">${meta}</span>` : "") + `</div>`;
  }
  function cell(label, value, context) {
    return `<div class="cell"><div class="cl">${esc(label)}</div>` +
      `<div class="cv">${value}</div><div class="cc">${context || ""}</div></div>`;
  }
  function strip(cells) {
    return `<div class="strip">${cells.join("")}</div>`;
  }
  function pendingSpan() {
    return `<span class="pend">pending</span>`;
  }
  function dash() { return `<span class="pend">—</span>`; }

  /* ── loading spinner ──────────────────────────────────────── */
  const SPINNER_COLOR = "#F2A600";

  function spPoint(r, deg) {
    const rad = (deg - 90) * Math.PI / 180;
    return [50 + r * Math.cos(rad), 50 + r * Math.sin(rad)];
  }

  function spArc(r, from, to) {
    const a = spPoint(r, from), b = spPoint(r, to);
    const large = to - from > 180 ? 1 : 0;
    return `M${a[0].toFixed(3)} ${a[1].toFixed(3)}A${r} ${r} 0 ${large} 1 ${b[0].toFixed(3)} ${b[1].toFixed(3)}`;
  }

  function spRing(r, count, gap) {
    let out = "";
    const step = 360 / count;
    for (let i = 0; i < count; i++) {
      out += `<path d="${spArc(r, i * step + gap / 2, (i + 1) * step - gap / 2)}" ` +
        `fill="none" stroke="${SPINNER_COLOR}" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
    }
    return out;
  }

  function spDots() {
    let out = "";
    for (let i = 0; i < 6; i++) {
      const p = spPoint(20, i * 60);
      out += `<circle cx="${p[0].toFixed(3)}" cy="${p[1].toFixed(3)}" r="2.5" ` +
        `fill="none" stroke="${SPINNER_COLOR}" stroke-width="1.5" ` +
        `vector-effect="non-scaling-stroke" style="--i:${i}"/>`;
    }
    return out;
  }

  function spinnerSVG() {
    return `<svg class="spinner-svg" viewBox="0 0 100 100" aria-hidden="true" focusable="false">` +
      `<g class="sp-outer">${spRing(46, 6, 18)}</g>` +
      `<g class="sp-middle">${spRing(33, 10, 10)}</g>` +
      `<g class="sp-inner">${spDots()}</g>` +
      `<circle class="sp-core" cx="50" cy="50" r="3" fill="none" stroke="${SPINNER_COLOR}" ` +
      `stroke-width="1.5" vector-effect="non-scaling-stroke"/>` +
      `</svg>`;
  }

  // Only insert the spinner when loading has lasted longer than 150ms.
  let spTimer = null;
  function loadingBlock(label) {
    clearTimeout(spTimer);
    spTimer = setTimeout(() => {
      const slot = document.querySelector("[data-page-loading] .sp-slot");
      if (slot && !slot.firstChild) slot.innerHTML = spinnerSVG();
    }, 150);
    const text = label || "Loading";
    return `<div class="page-loading" data-page-loading role="status" aria-live="polite" aria-label="${esc(text)}">` +
      `<div class="sp-slot" aria-hidden="true"></div>` +
      `<div class="sp-label">${esc(text)}</div>` +
      `</div>`;
  }

  function bindRowNavigation(root) {
    (root || document).querySelectorAll("tr.r[data-href]").forEach(tr => {
      tr.addEventListener("click", e => {
        if (e.target.closest("a")) return;
        location.hash = tr.dataset.href.replace(/^#/, "");
      });
    });
  }

  /* ── overview ──────────────────────────────────────────────── */
  const CHECKPOINT_DAYS = [1, 7, 14, 30];

  function survivalValue(summary) {
    if (!summary) return dash();
    if (!summary.measured) return `<span class="pend">${summary.missing ? "No data" : "Pending"}</span>`;
    return `${fmtCount(summary.survived)} / ${fmtCount(summary.measured)} (${fmtPct(summary.alive_pct)})`;
  }

  function survivalCoverage(summary) {
    return summary ? `${fmtCount(summary.pending)} pending · ${fmtCount(summary.missing)} no data` : "";
  }

  const OV_TOKEN_COLS = [
    { label: "Token", key: "symbol" },
    { label: "Launchpad", key: "launchpad" },
    { label: "Age", key: "launchedAt" },
    { label: "Market Cap", key: "marketCap" },
    { label: "Liq. Now", key: "current" },
    { label: "Price", key: "price" },
    { label: "VOL(24)", key: "volume" },
    { label: "Hist. Liq. 7D", key: "liq7d", title: "Historical liquidity at the day 7 checkpoint (stored, not live)" },
    { label: "Hist. Liq. 14D", key: "liq14d", title: "Historical liquidity at the day 14 checkpoint (stored, not live)" },
    { label: "Hist. Liq. 30D", key: "liq30d", title: "Historical liquidity at the day 30 checkpoint (stored, not live)" },
  ];
  const OV_TOKEN_SORTS = {
    symbol: "symbol",
    launchedAt: "launch_time",
    marketCap: "market_cap",
    current: "current_liquidity",
    price: "price",
    volume: "volume_24h",
    liq7d: "liquidity_7d",
    liq14d: "liquidity_14d",
    liq30d: "liquidity_30d",
    interest: "interesting",
    recent: "recent_liquid",
  };

  async function renderOverview(params) {
    if (!T.data) return;
    const ps = params || new URLSearchParams();
    const sortKey = ps.get("sort") || "recent";
    const order = ps.get("order") || "desc";
    const page = Math.max(1, parseInt(ps.get("page") || "1", 10) || 1);
    const per = 25;

    const padName = id => {
      const pad = T.data.pads.find(p => p.id === id);
      return pad ? pad.name : id;
    };

    const hash = location.hash;
    pageEl().innerHTML =
      panelHead("Overview", "", true) +
      loadingBlock("Loading tokens…");
    const tickerReq = fetchListJSON(
      "/api/tokens?sort=market_cap&order=desc&page=1&page_size=20",
      CACHE_TTL,
      12000
    ).catch(() => null);
    const [res, tickerRes] = await Promise.all([
      fetchListJSON(
        `/api/tokens?sort=${encodeURIComponent(OV_TOKEN_SORTS[sortKey] || "market_cap")}` +
        `&order=${encodeURIComponent(order)}&page=${page}&page_size=${per}`,
        CACHE_TTL,
        12000
      ).catch(() => null),
      tickerReq,
    ]);
    if (location.hash !== hash) return;
    if (!res || !Array.isArray(res.tokens)) {
      pageEl().innerHTML =
        panelHead("Overview", "", true) +
        `<div class="empty">Couldn’t load tokens. <button type="button" data-retry-tokens>Retry</button></div>`;
      pageEl().querySelector("[data-retry-tokens]").addEventListener("click", () => renderOverview(ps));
      return;
    }

    const rows = res.tokens.map(liveTok);
    const pages = Math.max(1, Number(res.pages) || 1);
    const head = `<tr>${OV_TOKEN_COLS.map(c =>
      c.key === "launchpad"
        ? `<th class="no-sort">${esc(c.label)}</th>`
        : `<th class="${c.key === sortKey ? "a" : ""}" data-k="${c.key}"${c.title ? ` title="${esc(c.title)}"` : ""}>${esc(c.label)}</th>`
    ).join("")}</tr>`;

    const body = rows.map((t, i) => {
      return `<tr class="r" data-href="${esc(tokenHref(t))}">
        <td><span class="rk">${(page - 1) * per + i + 1}</span>${tokenBadge(t)}</td>
        <td><a class="lp-cell" href="#/launchpad/${encodeURIComponent(t.launchpad)}">${launchpadLogo(t.launchpad, false)}<span>${esc(padName(t.launchpad))}</span></a></td>
        <td>${fmtAge(t.launchedAt)}</td>
        <td${t.marketCapIsFdv ? ' title="Fully diluted valuation; market cap unavailable"' : ""}>${fmtUSD(t.marketCap)}</td>
        <td>${fmtUSD(t.current)}</td>
        <td>${fmtPrice(t.price)}</td>
        <td>${fmtUSD(t.volume)}</td>
        <td>${liqCell(t.liq7d, t.liq1d)}</td>
        <td>${liqCell(t.liq14d, t.liq7d)}</td>
        <td>${liqCell(t.liq30d, t.liq14d)}</td>
      </tr>`;
    }).join("");

    const pg =
      `<div class="pg pg-center">
        ${page > 1 ? `<span class="chip link" data-page="${page - 1}">Prev</span>` : `<span class="chip dis">Prev</span>`}
        ${page < pages ? `<span class="chip link" data-page="${page + 1}">Next</span>` : `<span class="chip dis">Next</span>`}
      </div>`;

    const ticker = marketTicker(((tickerRes && tickerRes.tokens) || []).map(liveTok));
    pageEl().innerHTML =
      ticker +
      panelHead("Overview", "", true) +
      `<div class="tw ov-tokens-wrap"><table class="ov-tokens-table"><thead>${head}</thead><tbody>${body ||
        `<tr><td colspan="${OV_TOKEN_COLS.length}" class="pend">No tokens found.</td></tr>`}</tbody></table></div>` +
      pg;

    bindTokenLogos(pageEl());
    bindRowNavigation(pageEl());

    const go = next => {
      const p = new URLSearchParams();
      p.set("sort", next.sort || sortKey);
      p.set("order", next.order || order);
      if ((next.page || 1) > 1) p.set("page", String(next.page));
      location.hash = "#/" + (p.toString() ? "?" + p.toString() : "");
    };

    pageEl().querySelectorAll("th[data-k]").forEach(th => {
      th.addEventListener("click", () => {
        const key = th.dataset.k;
        go({ sort: key, order: key === sortKey && order === "desc" ? "asc" : "desc", page: 1 });
      });
    });
    pageEl().querySelectorAll("[data-page]").forEach(el => {
      el.addEventListener("click", () => go({ page: Number(el.dataset.page) }));
    });
  }

  /* ── launchpad ─────────────────────────────────────────────── */
  const LP_COLS = [
    { label: "Token", key: "symbol" },
    { label: "Age", key: "launchedAt" },
    { label: "Market Cap", key: "marketCap" },
    { label: "Liq. Now", key: "current" },
    { label: "Price", key: "price" },
    { label: "VOL(24)", key: "volume" },
    { label: "Hist. Liq. 7D", key: "liq7d", title: "Historical liquidity at the day 7 checkpoint (stored, not live)" },
    { label: "Hist. Liq. 14D", key: "liq14d", title: "Historical liquidity at the day 14 checkpoint (stored, not live)" },
    { label: "Hist. Liq. 30D", key: "liq30d", title: "Historical liquidity at the day 30 checkpoint (stored, not live)" },
  ];
  function liqCell(value, previous) {
    if (value == null || !isFinite(Number(value))) return dash();
    let cls = "";
    if (previous != null && isFinite(Number(previous))) {
      cls = Number(value) < Number(previous) ? "dn" : "up";
    }
    return `<span class="${cls}">${fmtUSD(value)}</span>`;
  }
  function tokenHref(t) {
    const query = t.launchpad ? "?" + new URLSearchParams({ launchpad: t.launchpad }) : "";
    return "#/token/" + encodeURIComponent(t.address) + query;
  }

  function tokenLogo(t) {
    const symbol = t.symbol || "?";
    const logo = /^https?:\/\//i.test(t.logo || "")
      ? `<img class="tk-logo" src="${esc(t.logo)}" alt="" loading="lazy">`
      : "";
    return `<span class="tk-logo-wrap" aria-hidden="true"><span class="tk-logo tk-logo-ph">${esc(Array.from(symbol)[0])}</span>${logo}</span>`;
  }

  function tokenBadge(t) {
    const name = t.name ? `<span class="tk-name">${esc(t.name)}</span>` : "";
    return `<a class="tk" href="${esc(tokenHref(t))}">${tokenLogo(t)}` +
      `<span class="tk-text"><span class="tk-sym">${esc(t.symbol || "?")}</span>${name}</span></a>`;
  }

  function marketTicker(tokens) {
    const list = (tokens || []).slice()
      .sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0))
      .slice(0, 20);
    if (!list.length) return "";
    const item = (t, clone) => {
      const chg = t.change24h;
      const arrow = chg == null
        ? ""
        : chg >= 0
          ? `<span class="tk-up" aria-label="Up">▲</span>`
          : `<span class="tk-dn" aria-label="Down">▼</span>`;
      return `<a class="ticker-item" href="${esc(tokenHref(t))}"${clone ? ' tabindex="-1" aria-hidden="true"' : ""}>` +
        `${tokenLogo(t)}` +
        `<span class="ticker-name">${esc(t.name || t.symbol)}</span>` +
        `<span class="ticker-mc">${fmtUSD(t.marketCap)}</span>${arrow}</a>`;
    };
    const items = list.map(t => item(t, false)).join("");
    const clone = list.map(t => item(t, true)).join("");
    return `<div class="ticker" aria-label="Top tokens by market cap">` +
      `<div class="ticker-track">` +
        `<div class="ticker-group">${items}</div>` +
        `<div class="ticker-group" aria-hidden="true">${clone}</div>` +
      `</div></div>`;
  }

  function bindTokenLogos(root) {
    root.querySelectorAll("img.tk-logo, img.lp-logo").forEach(img => {
      const onErr = () => {
        if (img.dataset.fallback === "rocket") {
          img.outerHTML = svg("rocket", 13);
        } else {
          img.remove();
        }
      };
      img.addEventListener("error", onErr, { once: true });
      if (img.complete && !img.naturalWidth) onErr();
    });
  }

  async function renderLaunchpad(slug, params) {
    // The nav is always rendered from NAV_LAUNCHPADS, including when the
    // overview request fails and T.data.pads is empty. Resolve the pad from
    // the live payload first, then fall back to the static list so a
    // launchpad click never depends on /api/overview succeeding.
    const want = String(slug).toLowerCase();
    const fromData = T.data && (T.data.pads.find(p => p.id === slug) ||
      T.data.pads.find(p => String(p.name).toLowerCase() === want));
    const fromNav = NAV_LAUNCHPADS.find(p => p.id === slug) ||
      NAV_LAUNCHPADS.find(p => String(p.name).toLowerCase() === want);
    const pad = fromData || fromNav;
    if (!pad) { render404("Launchpad not found"); return; }

    setCrumb(`<a href="#/">OVERVIEW</a> / <span class="crumb-lp">${launchpadLogo(pad.id, false)}<span>${esc(String(pad.name).toUpperCase())}</span></span>`);
    const ps = params || new URLSearchParams();
    const f = {
      search: ps.get("q") || "",
      page: Math.max(1, parseInt(ps.get("page") || "1", 10) || 1),
    };
    const sortKey = ps.get("sort") || "priority";
    let sortDir = ps.get("order") || (ps.get("sort") ? "asc" : "desc");
    const query = String(f.search || "").trim();
    const per = LP_PAGE_SIZE;
    const serverSort = sortKey === "mixed" ? "priority" : sortKey;

    // Keep the previous table visible while paging, sorting, or searching.
    const hash = location.hash;
    const keepOld = T.lpPad === pad.id && !!pageEl().querySelector(".lp-tokens-wrap");
    if (!keepOld) pageEl().innerHTML = loadingBlock("Loading tokens…");
    T.lpPad = pad.id;

    let result = null;
    let tickerRows = [];
    try {
      const [pageRes, tickerRes] = await Promise.all([
        fetchLaunchpadTokens(pad, {
          page: f.page,
          pageSize: per,
          sort: serverSort,
          order: sortDir,
          search: query,
        }),
        fetchLaunchpadTicker(pad),
      ]);
      result = pageRes;
      tickerRows = tickerRes;
    } catch (_) {
      result = null;
    }
    if (location.hash !== hash) return;
    if (!result) {
      pageEl().innerHTML = `<div class="empty">Couldn’t load tokens. <button type="button" data-retry-tokens>Retry</button></div>`;
      pageEl().querySelector("[data-retry-tokens]").addEventListener("click", () => renderLaunchpad(slug, params));
      return;
    }

    let pages = Math.max(1, Number(result.pages) || 1);
    if (f.page > pages) {
      f.page = pages;
      result = await fetchLaunchpadTokens(pad, {
        page: f.page, pageSize: per, sort: serverSort, order: sortDir, search: query,
      }).catch(() => result);
      if (location.hash !== hash) return;
      pages = Math.max(1, Number(result.pages) || 1);
    }

    // A search miss must not wipe the page: keep the unfiltered first page
    // visible and show a signal above it instead.
    const notFound = !!query && Number(result.total) === 0;
    if (notFound) {
      f.page = 1;
      result = await fetchLaunchpadTokens(pad, {
        page: 1, pageSize: per, sort: serverSort, order: sortDir,
      }).catch(() => result);
      if (location.hash !== hash) return;
      pages = Math.max(1, Number(result.pages) || 1);
    }

    // Hard guard: a token may only appear on its own launchpad page.
    const rows = (result.tokens || []).map(liveTok).filter(t => t.launchpad === pad.id);
    f.page = Math.min(f.page, pages);

    // A full mint address may belong to another launchpad (or be untracked).
    // Look it up globally so the signal can say which.
    const mintQuery = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(query);
    let elsewhere = null;
    if (mintQuery && notFound) {
      const found = await searchTokens(query).catch(() => []);
      if (location.hash !== hash) return;
      elsewhere = (found || []).find(t => String(t.address || "").toLowerCase() === query.toLowerCase()) || null;
    }

    let col = sortKey === "mixed" || sortKey === "priority"
      ? { key: "priority", label: "Priority" }
      : sortKey === "interest"
        ? { key: "interest", label: "Interesting" }
        : (LP_COLS.find(c => c.key === sortKey) || LP_COLS[0]);

    const head = `<tr>${LP_COLS.map(c =>
      `<th class="${c.key === col.key ? "a" : ""}" data-k="${c.key}"${c.title ? ` title="${esc(c.title)}"` : ""}>${esc(c.label)}</th>`).join("")}</tr>`;

    // Rows arrive already ordered and paginated by the backend.
    const orderedRows = rows;

    const renderRows = list => list.map((t, i) => {
      return `<tr class="r" data-href="${esc(tokenHref(t))}">
        <td><span class="rk">${(f.page - 1) * per + i + 1}</span>${tokenBadge(t)}</td>
        <td>${fmtAge(t.launchedAt)}</td>
        <td${t.marketCapIsFdv ? ' title="Fully diluted valuation; market cap unavailable"' : ""}>${fmtUSD(t.marketCap)}</td>
        <td>${fmtUSD(t.current)}</td>
        <td>${fmtPrice(t.price)}</td>
        <td>${fmtUSD(t.volume)}</td>
        <td>${liqCell(t.liq7d, t.liq1d)}</td>
        <td>${liqCell(t.liq14d, t.liq7d)}</td>
        <td>${liqCell(t.liq30d, t.liq14d)}</td>
      </tr>`;
    }).join("");

    const filterBar =
      `<div class="filters">
        <input type="text" id="f-q" placeholder="Search by name, symbol, or mint address" value="${esc(f.search)}" aria-label="Search tokens">
      </div>`;

    const ticker = marketTicker(tickerRows);

    const renderPager = () =>
      `<div class="pg pg-center" data-pager>
        ${f.page > 1 ? `<span class="chip link" data-page="${f.page - 1}">Prev</span>` : `<span class="chip dis">Prev</span>`}
        ${f.page < pages ? `<span class="chip link" data-page="${f.page + 1}">Next</span>` : `<span class="chip dis">Next</span>`}
      </div>`;

    const otherPad = elsewhere
      ? (T.data.pads.find(p => p.id === elsewhere.launchpad) || null)
      : null;
    const notice =
      notFound
        ? `<div class="note">` + (elsewhere
          ? `<b>Not on this launchpad.</b> That mint belongs to ` +
            `<a href="#/launchpad/${encodeURIComponent(elsewhere.launchpad)}">${esc(otherPad ? otherPad.name : elsewhere.launchpad)}</a>. ` +
            `<a href="${esc(tokenHref(elsewhere))}">Open ${esc(elsewhere.symbol || "token")} →</a>`
          : `<b>No token matches “${esc(query)}”.</b> Showing all ${esc(pad.name)} tokens instead.`) + `</div>`
        : !rows.length
          ? `<div class="note"><b>No tokens tracked</b> for this launchpad yet.</div>`
          : "";

    const emptyRow = () => `<tr><td colspan="${LP_COLS.length}" class="pend">` +
      "No tokens found." +
      `</td></tr>`;

    pageEl().innerHTML = ticker + filterBar + notice + (rows.length
      ? `<div class="tw lp-tokens-wrap"><table class="lp-tokens-table"><thead>${head}</thead><tbody>${renderRows(orderedRows) || emptyRow()}</tbody></table></div>` + renderPager()
      : "");

    bindTokenLogos(pageEl());
    const tbody = pageEl().querySelector("tbody");
    const bindRows = () => {
      if (!tbody) return;
      bindTokenLogos(tbody);
      bindRowNavigation(tbody);
    };

    const setListUrl = next => {
      const p = new URLSearchParams();
      if (next.search) p.set("q", next.search);
      p.set("sort", col.key);
      p.set("order", sortDir);
      if (next.page > 1) p.set("page", String(next.page));
      const qs = p.toString();
      history.replaceState(null, "", "#/launchpad/" + encodeURIComponent(pad.id) + (qs ? "?" + qs : ""));
      return p;
    };
    const update = patch => renderLaunchpad(pad.id, setListUrl(Object.assign({}, f, patch)));

    let timer = null;
    const q = document.getElementById("f-q");
    if (q) q.addEventListener("input", () => {
      const value = q.value;
      const caret = q.selectionStart;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await update({ search: value, page: 1 });
        // The list re-renders, so put focus and the caret back in the search box.
        const next = document.getElementById("f-q");
        if (!next) return;
        next.focus({ preventScroll: true });
        try { next.setSelectionRange(caret, caret); } catch (_) {}
      }, 250);
    });
    const bindPager = () => pageEl().querySelectorAll("[data-page]").forEach(el => {
      el.addEventListener("click", () => {
        update({ page: Number(el.dataset.page) || 1 });
      });
    });

    pageEl().querySelectorAll("th[data-k]").forEach(th => {
      th.addEventListener("click", () => {
        const next = LP_COLS.find(c => c.key === th.dataset.k);
        if (!next) return;
        sortDir = next === col && sortDir === "desc" ? "asc" : "desc";
        col = next;
        update({ page: 1 });
      });
    });
    bindPager();
    bindRows();
  }

  /* ── chart ─────────────────────────────────────────────────── */
  function chartMetricValue(p, opts) {
    return opts && opts.metric === "sol" ? p.sol : p.value;
  }
  function chartPlot(points, opts) {
    return points.filter(p => {
      const v = chartMetricValue(p, opts);
      return v != null && isFinite(v);
    });
  }
  function chartAxisText(v, metric) {
    if (metric === "sol") {
      if (v === 0) return "0";
      return v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toPrecision(2);
    }
    return fmtUSD(v);
  }
  function chartGeom(points, threshold, graduationDay, opts) {
    const o = opts || {};
    const metric = o.metric === "sol" ? "sol" : "usd";
    const log = !!o.log;
    const showPrice = !!o.showPrice;
    const requestedW = Math.round(Number(o.width) || 760);
    const W = Math.max(280, Math.min(760, requestedW));
    const H = W < 480 ? 230 : 270;
    const PL = W < 480 ? 46 : 60;
    const PR = showPrice ? (W < 480 ? 66 : 88) : 24;
    const PT = 18, PB = 28;
    const extraDays = [];
    (o.pricePoints || []).forEach(p => { if (isFinite(p.day)) extraDays.push(p.day); });
    (o.volumePoints || []).forEach(p => { if (isFinite(p.day)) extraDays.push(p.day); });
    const xmax = Math.max(30, graduationDay ?? 0, ...points.map(p => p.day), ...extraDays);
    const floor = metric === "sol" ? 0.01 : 1;
    const values = points.map(p => chartMetricValue(p, o)).filter(v => v != null && isFinite(v));
    const thresholdVisible = metric === "usd";
    const rawMax = Math.max(...values, thresholdVisible ? threshold : 0, floor);
    const ymax = log
      ? Math.pow(10, Math.ceil(Math.log10(Math.max(rawMax, floor * 10))))
      : Math.max(rawMax * 1.05, floor * 2);
    const y = log
      ? v => H - PB - (Math.log10(Math.max(v, floor)) - Math.log10(floor)) /
          (Math.log10(ymax) - Math.log10(floor)) * (H - PB - PT)
      : v => H - PB - v / ymax * (H - PB - PT);
    return {
      W, H, PL, PR, PT, PB, xmax, ymax, floor, log, metric, thresholdVisible,
      showPrice,
      unit: o.unit || (metric === "sol" ? "SOL" : null),
      x: d => PL + d / xmax * (W - PL - PR),
      y,
      valueOf: p => chartMetricValue(p, o),
      base: log ? H - PB : H - PB,
    };
  }
  function chartYTicks(g) {
    if (g.log) {
      const ticks = [];
      const lo = Math.round(Math.log10(g.floor));
      const hi = Math.round(Math.log10(g.ymax));
      for (let e = lo; e <= hi; e++) ticks.push(Math.pow(10, e));
      return ticks;
    }
    return [0, 0.25, 0.5, 0.75, 1].map(f => g.ymax * f);
  }
  function liquidityChartSVG(points, threshold, graduationDay, opts) {
    const plot = chartPlot(points, opts);
    if (!plot.length) return "";
    const g = chartGeom(plot, threshold, graduationDay, opts);
    const last = plot[plot.length - 1];
    const gid = "af" + Math.random().toString(36).slice(2);
    let s = `<svg id="ch" viewBox="0 0 ${g.W} ${g.H}" width="100%" role="img" aria-label="Liquidity over time for this token">`;
    s += `<defs><linearGradient id="${gid}" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0" stop-color="#E8B33C" stop-opacity=".14"/><stop offset="1" stop-color="#E8B33C" stop-opacity="0"/></linearGradient></defs>`;
    chartYTicks(g).forEach(v => {
      const y = g.y(v);
      s += `<line x1="${g.PL}" x2="${g.W - g.PR}" y1="${y}" y2="${y}" stroke="#1A2024"/>` +
        `<text x="${g.PL - 8}" y="${y + 4}" text-anchor="end" class="tp-axis">${chartAxisText(v, g.metric)}</text>`;
    });
    const ticks = CHECKPOINT_DAYS.slice();
    if (g.xmax >= 36) ticks.push(Math.floor(g.xmax));
    ticks.forEach(d => {
      s += `<text x="${g.x(d)}" y="${g.H - 8}" text-anchor="middle" class="tp-axis">D${d}</text>`;
    });
    CHECKPOINT_DAYS.forEach(d => {
      const x = g.x(d);
      s += `<line x1="${x}" x2="${x}" y1="${g.PT}" y2="${g.H - g.PB}" stroke="#2A3238" stroke-dasharray="3 4"/>`;
    });
    if (graduationDay != null) {
      const x = g.x(graduationDay);
      s += `<line x1="${x}" x2="${x}" y1="${g.PT}" y2="${g.H - g.PB}" stroke="#77818B" stroke-dasharray="2 4"/>` +
        `<circle cx="${x}" cy="${g.PT - 4}" r="4" fill="#77818B"><title>Graduation · Day ${Number(graduationDay.toFixed(2))}</title></circle>`;
    }
    const pricePts = ((opts && opts.showPrice && opts.pricePoints) || [])
      .filter(p => Number.isFinite(p.day) && Number.isFinite(p.value) && p.value > 0)
      .sort((a, b) => a.day - b.day);
    const priceScale = (() => {
      if (!pricePts.length) return null;
      const top = g.PT, bottom = g.H - g.PB;
      const vals = pricePts.map(p => p.value);
      const lo = Math.min(...vals), hi = Math.max(...vals);
      if (opts && opts.log) {
        const floor = Math.pow(10, Math.floor(Math.log10(lo)));
        const ceil = Math.pow(10, Math.ceil(Math.log10(hi)));
        return {
          y: v => bottom - (Math.log10(Math.max(v, floor)) - Math.log10(floor)) /
            (Math.log10(ceil) - Math.log10(floor)) * (bottom - top),
          inv: yy => {
            const f = (bottom - yy) / (bottom - top);
            return Math.pow(10, Math.log10(floor) + f * (Math.log10(ceil) - Math.log10(floor)));
          },
        };
      }
      const pad = (hi - lo) * 0.08 || hi * 0.08 || 1;
      const min = Math.max(0, lo - pad), max = hi + pad;
      return {
        y: v => bottom - (v - min) / (max - min) * (bottom - top),
        inv: yy => min + (bottom - yy) / (bottom - top) * (max - min),
      };
    })();
    const volPts = ((opts && opts.showVolume && opts.volumePoints) || [])
      .filter(p => Number.isFinite(p.day) && Number.isFinite(p.value) && p.value >= 0)
      .sort((a, b) => a.day - b.day);
    if (volPts.length) {
      const vmax = Math.max(...volPts.map(p => p.value), 0);
      if (vmax > 0) {
        const band = (g.H - g.PT - g.PB) * 0.16;
        const step = (g.W - g.PL - g.PR) / Math.max(g.xmax, 1);
        const bw = Math.max(1.5, Math.min(14, step * 0.55));
        volPts.forEach(p => {
          if (p.day < 0 || p.day > g.xmax) return;
          const h = Math.max(0.5, p.value / vmax * band);
          s += `<rect x="${(g.x(p.day) - bw / 2).toFixed(1)}" y="${(g.H - g.PB - h).toFixed(1)}"` +
            ` width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="#4E7A5E" opacity=".5">` +
            `<title>Day ${p.day.toFixed(1)} · volume ${fmtUSD(p.value)}</title></rect>`;
        });
      }
    }
    const line = plot.map((p, i) => (i ? "L" : "M") + g.x(p.day) + "," + g.y(g.valueOf(p))).join(" ");
    s += `<path d="M${g.x(plot[0].day)},${g.base} L${line.slice(1)} L${g.x(last.day)},${g.base} Z" fill="url(#${gid})"/>`;
    if (g.thresholdVisible) {
      const ty = g.y(threshold);
      s += `<line x1="${g.PL}" x2="${g.W - g.PR}" y1="${ty}" y2="${ty}" stroke="#8A6A24" stroke-dasharray="4 4"/>`;
    }
    const runs = [];
    let prev = null;
    plot.forEach(p => {
      if (!prev || !!prev.measured !== !!p.measured) runs.push({ m: !!p.measured, pts: prev ? [prev, p] : [p] });
      else runs[runs.length - 1].pts.push(p);
      prev = p;
    });
    runs.forEach(r => {
      if (r.pts.length < 2) return;
      s += `<polyline points="${r.pts.map(p => g.x(p.day) + "," + g.y(g.valueOf(p))).join(" ")}" fill="none" stroke="#E8B33C" stroke-width="2" stroke-linejoin="round"${r.m ? "" : ' stroke-dasharray="5 4"'}/>`;
    });
    s += `<circle cx="${g.x(last.day)}" cy="${g.y(g.valueOf(last))}" r="3.5" fill="#E8B33C"/>`;
    if (priceScale && pricePts.length) {
      s += `<polyline points="${pricePts.map(p => g.x(p.day) + "," + priceScale.y(p.value)).join(" ")}"` +
        ` fill="none" stroke="#5B9BD5" stroke-width="1.6" stroke-linejoin="round" opacity=".95"/>`;
      pricePts.forEach(p => {
        s += `<circle cx="${g.x(p.day)}" cy="${priceScale.y(p.value)}" r="1.6" fill="#5B9BD5" opacity=".9">` +
          `<title>Day ${p.day.toFixed(1)} · price ${fmtPrice(p.value)}</title></circle>`;
      });
      const top = g.PT, bottom = g.H - g.PB;
      for (let i = 0; i < 4; i++) {
        const yy = bottom - i / 3 * (bottom - top);
        s += `<text x="${g.W - g.PR + 8}" y="${yy + 4}" text-anchor="start" class="tp-axis">` +
          `${fmtPrice(priceScale.inv(yy))}</text>`;
      }
    }
    s += `<g id="hv" style="display:none"><line id="hl" y1="${g.PT}" y2="${g.H - g.PB}" stroke="#E8B33C"/>` +
      `<circle id="hd" r="3" fill="#E8B33C"/>` +
      `<rect id="hb" width="170" height="20" fill="#000" stroke="#2A3238"/>` +
      `<text id="ht" font-size="11" fill="#DBD8D2"></text></g>` +
      `<rect id="ov2" x="${g.PL}" y="${g.PT}" width="${g.W - g.PL - g.PR}" height="${g.H - g.PT - g.PB}" fill="transparent"/>`;
    s += `</svg>`;
    return s;
  }
  function bindChart(points, threshold, graduationDay, opts) {
    const plot = chartPlot(points, opts);
    const el = document.getElementById("ch");
    const o = document.getElementById("ov2");
    if (!el || !o || !plot.length) return;
    const g = chartGeom(plot, threshold, graduationDay, opts);
    o.addEventListener("mousemove", e => {
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      const px = (e.clientX - r.left) / r.width * g.W;
      let best = 0;
      plot.forEach((p, i) => {
        if (Math.abs(g.x(p.day) - px) < Math.abs(g.x(plot[best].day) - px)) best = i;
      });
      const p = plot[best], value = g.valueOf(p), cx = g.x(p.day), cy = g.y(value);
      const bx = cx > g.W - 210 ? cx - 180 : cx + 10;
      const hv = document.getElementById("hv"), hl = document.getElementById("hl"),
        hd = document.getElementById("hd"), hb = document.getElementById("hb"), ht = document.getElementById("ht");
      if (!hv) return;
      hv.style.display = "block";
      hl.setAttribute("x1", cx); hl.setAttribute("x2", cx);
      hd.setAttribute("cx", cx); hd.setAttribute("cy", cy);
      hb.setAttribute("x", bx); hb.setAttribute("y", g.PT + 2);
      ht.setAttribute("x", bx + 8); ht.setAttribute("y", g.PT + 16);
      const amount = g.metric === "sol"
        ? `${Number(value).toFixed(value < 1 ? 4 : 2)} ${g.unit || "SOL"}`
        : fmtUSD(value);
      ht.textContent = `${p.label === "graduation" ? "Graduation" : "Day " + Number(p.day.toFixed(2))} · ${amount}`;
    });
    o.addEventListener("mouseleave", () => {
      const hv = document.getElementById("hv");
      if (hv) hv.style.display = "none";
    });
  }

  /* ── token ─────────────────────────────────────────────────── */
  function poolPoints(pool) {
    const tl = (pool.timeline || []).filter(s => s.reserve_usd != null);
    return tl.map(s => ({
      day: (s.t || 0) / 24,
      value: Number(s.reserve_usd),
      sol: s.sol_reserve == null ? null : Number(s.sol_reserve),
      label: s.label,
      measured: s.source === "measured",
    }));
  }
  function seriesPoints(series) {
    return (series.liq_series || []).map(p => ({
      day: (p.t || 0) / 24,
      value: Number(p.v),
      label: p.label,
      measured: (p.t || 0) / 24 <= 7,
    }));
  }

  async function renderToken(addr, params) {
    const hash = location.hash;
    const ps = params || new URLSearchParams();
    pageEl().innerHTML = loadingBlock("Loading token…");
    let ctx;
    try {
      ctx = await getTokenContext(addr, ps.get("launchpad"));
    } catch (err) {
      if (location.hash !== hash) return;
      if (err.message === "HTTP 404") { render404("Token not found"); return; }
      pageEl().innerHTML = `<div class="empty">Couldn’t load token analysis. <button type="button" data-retry-token>Retry</button></div>`;
      pageEl().querySelector("[data-retry-token]").addEventListener("click", () => renderToken(addr, ps));
      return;
    }
    if (location.hash !== hash) return;
    if (!ctx) { render404("Token not found"); return; }
    const tok = ctx.tok;
    const pad = ctx.pad || (tok.launchpad ? { id: tok.launchpad, name: titleCase(tok.launchpad) } : null);
    const quoteSym = ctx.quoteSymbol || (ctx.pool && ctx.pool.quote_symbol) || "SOL";
    const quoteUnits = `${quoteSym} reserve`;

    setCrumb(pad
      ? `<a href="#/">OVERVIEW</a> / <a class="crumb-lp" href="#/launchpad/${esc(pad.id)}">${launchpadLogo(pad.id, false)}<span>${esc(String(pad.name).toUpperCase())}</span></a> / ${esc(String(tok.symbol || "").toUpperCase())}`
      : `<a href="#/">OVERVIEW</a> / TOKEN`);

    let points = [];
    let poolList = [];
    let chosen = null;
    if (T.sample && ctx.series) {
      points = seriesPoints(ctx.series);
    } else if (ctx.pools && ctx.pools.length) {
      poolList = ctx.pools.map(p => ({ pool: p, pts: poolPoints(p), last: (poolPoints(p).slice(-1)[0] || { value: 0 }).value }));
      const wanted = ps.get("pool");
      chosen = poolList.find(x => x.pool.pool_address === wanted) ||
        poolList.slice().sort((a, b) => b.last - a.last)[0];
      points = chosen ? chosen.pts : [];
    }
    points = points.filter(p => isFinite(p.day) && isFinite(p.value)).sort((a, b) => a.day - b.day);

    const checkpoints = ctx.checkpoints || {};
    const threshold = checkpoints[1]?.threshold_usd ?? T.threshold;
    const elapsedDays = (Date.parse(ctx.graduatedAt) - Date.parse(tok.launchedAt)) / 86400000;
    const graduationDay = Number.isFinite(elapsedDays) && elapsedDays >= 0 ? elapsedDays : null;

    const timeline = ((chosen && chosen.pool.timeline) || (ctx.pools && ctx.pools[0] && ctx.pools[0].timeline) || [])
      .filter(p => p.reserve_usd != null)
      .slice()
      .sort((a, b) => a.t - b.t);
    const pointByLabel = {};
    timeline.forEach(p => { if (p.label) pointByLabel[p.label] = p; });
    const pointName = label => label === "graduation"
      ? "Graduation"
      : /^\d+d$/.test(label || "") ? "Day " + label.slice(0, -1) : (label || "—");

    const rows = [];
    CHECKPOINT_DAYS.forEach(day => {
      const cp = checkpoints[day] || {};
      const pt = pointByLabel[day + "d"];
      rows.push({
        name: "Day " + day,
        hours: day * 24,
        ts: pt?.timestamp || cp.due_at,
        value: cp.status === "pending" ? null : (cp.liquidity_usd ?? pt?.reserve_usd ?? null),
        sol: pt?.sol_reserve ?? null,
        stage: pt?.stage ?? null,
      });
    });
    let prevValue = null;
    const stageName = s => s === "pool" ? "Pool" : s === "curve" ? "Bonding curve" : (s ? titleCase(s) : "—");
    const checkpointRows = rows.map(r => {
      const change = r.value != null && prevValue ? r.value / prevValue - 1 : null;
      if (r.value != null) prevValue = r.value;
      const tone = change == null || change === 0 ? "" : change < 0 ? "tp-down" : "tp-up";
      return `<tr>
        <td class="tp-point">${esc(r.name)}</td>
        <td>${stageName(r.stage)}</td>
        <td>${fmtDateTime(r.ts)}</td>
        <td class="tp-num">${fmtUSD(r.value)}</td>
        <td class="tp-num">${r.sol == null || !isFinite(r.sol) ? "—" : Number(r.sol).toFixed(r.sol < 1 ? 4 : 2)}</td>
        <td class="tp-num ${tone}">${change == null ? "—" : fmtSignedPct(change * 100)}</td>
      </tr>`;
    }).join("");

    const marketRow = (label, value, opts) => {
      const o = opts || {};
      const icon = o.icon ? `<span class="tp-ico">${o.icon}</span>` : "";
      return `<div><dt>${icon}${label}</dt><dd class="${o.tone || ""}"${o.title ? ` title="${esc(o.title)}"` : ""}>${value}</dd></div>`;
    };
    const ico = path => `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
    const poolInfo = ctx.pool || null;
    const poolRow = poolInfo ? marketRow("Pool",
      `<a href="https://solscan.io/account/${encodeURIComponent(poolInfo.address)}" target="_blank" rel="noopener noreferrer" title="Open pool on Solscan">${esc(poolInfo.pair)}</a>` +
      ` <button type="button" class="tp-copy" data-copy-pool="${esc(poolInfo.address)}" title="Copy pool address" aria-label="Copy pool address">` +
        `<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" fill="none" stroke="currentColor"/><path d="M3.5 10.5h-1v-8h8v1" fill="none" stroke="currentColor"/></svg>` +
      `</button>`,
      { icon: ico(`<path d="M2.5 8c1.5-2.5 3.3-3.8 5.5-3.8S12 5.5 13.5 8c-1.5 2.5-3.3 3.8-5.5 3.8S4 10.5 2.5 8z"/><circle cx="8" cy="8" r="1.6"/>`) }) : "";
    const marketRows =
      marketRow("Price", fmtPrice(tok.price),
        { icon: ico(`<path d="M8 2v12M10.8 4.6c-.5-.8-1.6-1.1-2.8-1.1-1.7 0-2.8.9-2.8 2.2 0 1.4 1.1 2 2.8 2.3 1.7.3 2.8.9 2.8 2.3 0 1.3-1.1 2.2-2.8 2.2-1.2 0-2.3-.3-2.8-1.1"/>`) }) +
      marketRow("Market cap", fmtUSD(tok.marketCap),
        { icon: ico(`<path d="M8 2.5A5.5 5.5 0 1 0 13.5 8H8V2.5z"/><path d="M9.5 2.5A4 4 0 0 1 13.5 6.5H9.5v-4z"/>`),
          title: tok.marketCapIsFdv ? "Fully diluted valuation; market cap unavailable" : "" }) +
      marketRow("Liquidity", fmtUSD(ctx.liveLiquidity),
        { icon: ico(`<path d="M8 2.5s4 4.1 4 6.5a4 4 0 0 1-8 0C4 6.6 8 2.5 8 2.5z"/>`) }) +
      poolRow +
      marketRow("Volume (24h)", fmtUSD(tok.volume),
        { icon: ico(`<path d="M2.5 13.5h11M4 13V9.5M7 13V6M10 13V8M13 13V4"/>`) }) +
      marketRow("Trades (24h)", fmtCount(tok.trades),
        { icon: ico(`<path d="M3 5.5h9M9.5 3l2.5 2.5L9.5 8M13 10.5H4M6.5 8L4 10.5 6.5 13"/>`) });

    const gradHours = ctx.graduatedAt && tok.launchedAt
      ? (Date.parse(ctx.graduatedAt) - Date.parse(tok.launchedAt)) / 3600000
      : null;
    const lastPoint = timeline[timeline.length - 1];
    const historyRows =
      marketRow("Created", fmtDateTime(tok.launchedAt), { icon: ico(`<rect x="2.5" y="3.5" width="11" height="10" rx="1"/><path d="M2.5 6.5h11M5.5 2.5v2M10.5 2.5v2"/>`) }) +
      marketRow("Launchpad", pad
        ? `<a href="#/launchpad/${encodeURIComponent(pad.id)}" style="display:inline-flex;align-items:center;gap:6px">${launchpadLogo(pad.id, false)}<span>${esc(pad.name)}</span></a>`
        : "—",
        { icon: ico(`<path d="M9.5 2.5c2 0 4 2 4 4 0 2.5-2 5-6 7l-3-3c2-4 4.5-6 7-6z"/><circle cx="10.5" cy="5.5" r="1.2"/>`) }) +
      marketRow("Stage now", tok.graduated ? "Graduated (pool)" : "Bonding curve",
        { icon: ico(`<path d="M8 2.5l5.5 2.8L8 8 2.5 5.3 8 2.5zM2.5 8.2L8 11l5.5-2.8M2.5 11.1L8 13.9l5.5-2.8"/>`) }) +
      marketRow("Graduated after", tok.graduated
        ? (Number.isFinite(gradHours) && gradHours >= 0 ? fmtHoursAge(gradHours) : "—")
        : "No",
        { icon: ico(`<circle cx="8" cy="8" r="5.5"/><path d="M8 4.7V8l2.4 1.4"/>`) }) +
      marketRow("Latest point", lastPoint ? `${esc(pointName(lastPoint.label))} · ${fmtDateTime(lastPoint.timestamp)}` : "—",
        { icon: ico(`<path d="M1.8 8h3l1.6-3.2 3.2 6.4L11.2 8h3"/>`) });

    const poolSelector = poolList.length > 1
      ? `<div class="filters">${poolList.map(x =>
          `<span class="chip${chosen && x.pool.pool_address === chosen.pool.pool_address ? " s" : " link"}" data-pool="${esc(x.pool.pool_address)}">${esc(String(x.pool.pool_address).slice(0, 8))}… ${fmtUSD(x.last)}</span>`).join("")}</div>`
      : "";

    const chartHTML = opts => {
      const plot = chartPlot(points, opts);
      if (plot.length) return `<div class="chart-wrap">${liquidityChartSVG(points, threshold, graduationDay, opts)}</div>`;
      return `<div class="empty">${opts && opts.metric === "sol"
        ? `${quoteSym} reserve is not available for this token.`
        : "No liquidity series available for this token yet."}</div>`;
    };
    const ohlcvMeta = ctx.ohlcv || {};
    let ohlcvAvailable = !!ohlcvMeta.available;
    let showPrice = false;
    let showVolume = false;
    let pricePoints = [];
    let volumePoints = [];
    const chartWidth = () => {
      if (window.innerWidth > 768) return 0;
      const host = pageEl().querySelector("[data-chart]");
      return host ? host.clientWidth : 0;
    };
    const chartOpts = (metric, log) => ({
      metric: metric || "usd",
      log: !!log,
      unit: quoteSym,
      width: chartWidth(),
      pricePoints,
      volumePoints,
      showPrice: showPrice && pricePoints.length > 0,
      showVolume: showVolume && volumePoints.length > 0,
    });
    const chartLegend = opts => {
      let out = opts && opts.metric === "sol"
        ? `${quoteUnits}`
        : `<span class="tp-legend-line"></span>Minimum <b>${fmtUSD(threshold)}</b>`;
      if (opts && opts.showPrice) {
        out += ` <span style="display:inline-block;width:10px;height:2px;background:#5B9BD5;vertical-align:middle;margin:0 4px 0 10px"></span>Price (USD)`;
      }
      if (opts && opts.showVolume) {
        out += ` <span style="display:inline-block;width:8px;height:8px;background:#4E7A5E;opacity:.7;vertical-align:middle;margin:0 4px 0 10px"></span>Volume (USD)`;
      }
      return out;
    };
    const ohlcvToggles = ohlcvAvailable
      ? `<button type="button" class="chip link price off" data-chart-toggle="price" aria-pressed="false">Price</button>` +
        `<button type="button" class="chip link volume off" data-chart-toggle="volume" aria-pressed="false">Volume</button>`
      : "";

    const identityMeta = [
      tok.symbol && tok.symbol !== tok.name ? esc(tok.symbol) : "",
      pad ? `Launched on <a href="#/launchpad/${encodeURIComponent(pad.id)}" style="display:inline-flex;align-items:center;gap:4px;vertical-align:middle">${launchpadLogo(pad.id, false)}<span>${esc(pad.name)}</span></a>` : "",
      tok.launchedAt ? fmtDate(tok.launchedAt) : "",
    ].filter(Boolean).join(" · ");
    const lead = `This page tracks the liquidity of ` +
      `<b>${esc(tok.name || tok.symbol || "this token")}</b>. ` +
      `It follows the token from launch through its ` +
      `<span style="color:#fff">Day 1, 7, 14 and 30</span> checkpoints ` +
      `against a ${fmtUSD(threshold)} minimum and displays its liquidity across those ranges.`;

    const checkpointValue = day => {
      const cp = checkpoints[day] || {};
      return cp.status === "pending" ? null : (cp.liquidity_usd ?? null);
    };
    const checkpointNote = day => {
      const status = (checkpoints[day] || {}).status;
      if (status === "pending") return "Not reached yet";
      if (status === "no_data") return "Reached, not measured";
      return `Liquidity after ${day} days`;
    };
    const firstThirty = timeline.filter(p => (p.t || 0) <= 30 * 24);
    const peak = firstThirty.reduce((best, p) =>
      p.reserve_usd != null && (!best || p.reserve_usd > best.reserve_usd) ? p : best, null);
    const latestThirty = firstThirty[firstThirty.length - 1] || null;
    const stagePeakSol = latestThirty
      ? Math.max(...firstThirty
          .filter(p => p.stage === latestThirty.stage && p.sol_reserve != null)
          .map(p => p.sol_reserve))
      : null;
    const retained = latestThirty && latestThirty.sol_reserve != null && Number.isFinite(stagePeakSol) && stagePeakSol > 0
      ? latestThirty.sol_reserve / stagePeakSol
      : null;
    const kpi = (label, value, note) =>
      `<div class="tp-kpi"><small>${label}</small><b>${value}</b><span>${note}</span></div>`;
    const kpis =
      kpi("Day 7", fmtUSD(checkpointValue(7)), checkpointNote(7)) +
      kpi("Day 30", fmtUSD(checkpointValue(30)), checkpointNote(30)) +
      kpi("Peak liquidity (first 30 days)", fmtUSD(peak && peak.reserve_usd),
        peak ? `Highest measured point, ${fmtHoursAge(peak.t)} after launch` : "No measured points yet") +
      kpi(`${quoteSym} retained (first 30 days)`,
        retained == null ? "—" : (retained * 100).toFixed(retained < 0.01 ? 2 : 0) + "%",
        latestThirty && latestThirty.sol_reserve != null && Number.isFinite(stagePeakSol)
          ? `${latestThirty.sol_reserve.toFixed(2)} of ${stagePeakSol.toFixed(2)} ${quoteSym} peak within 30 days`
          : `${quoteSym} reserve unavailable`);

    pageEl().innerHTML =
      `<div data-token-ticker></div>` +
      `<article class="token-page">
        <section class="tp-about" aria-label="Token summary">
          <div class="tp-desc tp-desc-lead">
            <div class="tp-desc-head">
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.2v4"/><circle cx="8" cy="4.9" r=".7" fill="currentColor" stroke="none"/></svg>
            </div>
            <p class="tp-lead">${lead}</p>
          </div>
        </section>
        <header class="tp-head">
          <div class="tp-id">${tokenLogo(tok)}
            <div class="tp-idtext">
              <h1>${esc(tok.name || tok.symbol)}<button type="button" class="tp-copy" data-copy-address title="Copy mint address" aria-label="Copy mint address">
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" fill="none" stroke="currentColor"/><path d="M3.5 10.5h-1v-8h8v1" fill="none" stroke="currentColor"/></svg>
              </button></h1>
              <p>${identityMeta}</p>
            </div>
          </div>
          <div class="tp-price">${fmtPrice(tok.price)}<span>Current price</span></div>
        </header>
        <div class="tp-kpis">${kpis}</div>
        <div class="tp-grid">
          <div class="tp-main">
            <section class="tp-card" aria-labelledby="tp-chart-title">
              <div class="tp-card-head">
                <h2 id="tp-chart-title">Liquidity history</h2>
                <div class="tp-chart-tools">
                  ${ohlcvToggles}
                  <select data-chart-metric class="tp-chart-select" aria-label="Chart metric">
                    <option value="usd">USD</option>
                    <option value="sol">${quoteUnits}</option>
                  </select>
                  <div class="ins-lp-dd tp-chart-dd" data-chart-dd="metric">
                    <button type="button" class="ins-lp-toggle tp-chart-toggle" data-dd-toggle="metric" aria-haspopup="listbox" aria-expanded="false"><span class="ins-lp-toggle-name" data-dd-name="metric">USD</span><span class="ins-lp-caret">▾</span></button>
                    <div class="ins-lp-menu tp-chart-menu" data-dd-menu="metric" role="listbox">
                      <button type="button" class="ins-lp-opt sel" data-dd-opt="metric" data-value="usd" role="option" aria-selected="true"><span class="ins-lp-opt-name">USD</span></button>
                      <button type="button" class="ins-lp-opt" data-dd-opt="metric" data-value="sol" role="option" aria-selected="false"><span class="ins-lp-opt-name">${quoteUnits}</span></button>
                    </div>
                  </div>
                  <select data-chart-scale class="tp-chart-select" aria-label="Y-axis scale">
                    <option value="lin">Linear</option>
                    <option value="log">Log</option>
                  </select>
                  <div class="ins-lp-dd tp-chart-dd" data-chart-dd="scale">
                    <button type="button" class="ins-lp-toggle tp-chart-toggle" data-dd-toggle="scale" aria-haspopup="listbox" aria-expanded="false"><span class="ins-lp-toggle-name" data-dd-name="scale">Linear</span><span class="ins-lp-caret">▾</span></button>
                    <div class="ins-lp-menu tp-chart-menu" data-dd-menu="scale" role="listbox">
                      <button type="button" class="ins-lp-opt sel" data-dd-opt="scale" data-value="lin" role="option" aria-selected="true"><span class="ins-lp-opt-name">Linear</span></button>
                      <button type="button" class="ins-lp-opt" data-dd-opt="scale" data-value="log" role="option" aria-selected="false"><span class="ins-lp-opt-name">Log</span></button>
                    </div>
                  </div>
                </div>
              </div>
              ${poolSelector}
              <div data-chart>${chartHTML()}</div>
              <p class="tp-legend" data-chart-legend>${chartLegend()}</p>
            </section>
            <section class="tp-card" aria-labelledby="tp-checkpoints-title">
              <div class="tp-card-head">
                <h2 id="tp-checkpoints-title">Liquidity checkpoints</h2>
              </div>
              <div class="tp-desc">
                <div class="tp-desc-head">
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.2v4"/><circle cx="8" cy="4.9" r=".7" fill="currentColor" stroke="none"/></svg>
                </div>
                <p>Liquidity measured from launch day at each checkpoint, against the ${fmtUSD(threshold)} minimum.</p>
              </div>
              <div class="tp-table-wrap">
                <table class="tp-table">
                  <thead><tr>
                    <th scope="col">Point</th><th scope="col">Stage</th><th scope="col">Date</th>
                    <th scope="col" class="tp-num">Liquidity</th><th scope="col" class="tp-num">${quoteUnits}</th><th scope="col" class="tp-num">Change</th>
                  </tr></thead>
                  <tbody>${checkpointRows || `<tr><td colspan="6" class="tp-mut">No checkpoints measured yet.</td></tr>`}</tbody>
                </table>
              </div>
            </section>
          </div>
          <aside class="tp-side">
            <section class="tp-card" aria-labelledby="tp-market-title">
              <div class="tp-card-head">
                <h2 id="tp-market-title">Market overview</h2>
              </div>
              <dl class="tp-list">${marketRows}</dl>
            </section>
            <section class="tp-card" aria-labelledby="tp-history-title">
              <div class="tp-card-head"><h2 id="tp-history-title">History</h2></div>
              <dl class="tp-list">${historyRows}</dl>
            </section>
          </aside>
        </div>
      </article>`;

    bindTokenLogos(pageEl());
    if (pad && T.sample) {
      const host = pageEl().querySelector("[data-token-ticker]");
      if (host) host.innerHTML = marketTicker((T.data.tokensByPad[pad.id] || []).slice(0, 20));
    } else if (pad) {
      const tickerUrl = `/api/tokens?launchpad=${encodeURIComponent(pad.id)}` +
        `&sort=market_cap&order=desc&page=1&page_size=20`;
      fetchListJSON(tickerUrl, CACHE_TTL, 12000).then(res => {
        if (location.hash !== hash) return;
        const host = pageEl().querySelector("[data-token-ticker]");
        if (!host) return;
        const rows = ((res && res.tokens) || [])
          .map(liveTok)
          .filter(t => t.launchpad === pad.id);
        host.innerHTML = marketTicker(rows);
      }).catch(() => {});
    }
    const chartMetricSel = pageEl().querySelector("[data-chart-metric]");
    const chartScaleSel = pageEl().querySelector("[data-chart-scale]");
    const redrawChart = () => {
      const host = pageEl().querySelector("[data-chart]");
      const legend = pageEl().querySelector("[data-chart-legend]");
      if (!host) return;
      const opts = chartOpts(chartMetricSel ? chartMetricSel.value : "usd",
        chartScaleSel ? chartScaleSel.value === "log" : false);
      host.innerHTML = chartHTML(opts);
      if (legend) legend.innerHTML = chartLegend(opts);
      if (points.length) bindChart(points, threshold, graduationDay, opts);
    };
    redrawChart();
    let chartResizeTimer = null;
    const onChartResize = () => {
      if (location.hash !== hash) {
        window.removeEventListener("resize", onChartResize);
        return;
      }
      clearTimeout(chartResizeTimer);
      chartResizeTimer = setTimeout(redrawChart, 120);
    };
    window.addEventListener("resize", onChartResize);
    if (chartMetricSel) chartMetricSel.addEventListener("change", redrawChart);
    if (chartScaleSel) chartScaleSel.addEventListener("change", redrawChart);
    const chartToolsEl = pageEl().querySelector(".tp-chart-tools");
    const ddCloseAll = () => {
      pageEl().querySelectorAll("[data-dd-menu]").forEach(m => m.setAttribute("aria-hidden", "true"));
      pageEl().querySelectorAll("[data-dd-toggle]").forEach(b => b.setAttribute("aria-expanded", "false"));
    };
    pageEl().querySelectorAll("[data-dd-toggle]").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        const menu = pageEl().querySelector(`[data-dd-menu="${btn.dataset.ddToggle}"]`);
        if (!menu) return;
        const wasOpen = menu.getAttribute("aria-hidden") === "false";
        ddCloseAll();
        if (!wasOpen) {
          menu.setAttribute("aria-hidden", "false");
          btn.setAttribute("aria-expanded", "true");
        }
      });
    });
    pageEl().querySelectorAll("[data-dd-opt]").forEach(opt => {
      opt.addEventListener("click", () => {
        const kind = opt.dataset.ddOpt;
        const sel = kind === "metric" ? chartMetricSel : chartScaleSel;
        if (sel) sel.value = opt.dataset.value;
        const nameEl = pageEl().querySelector(`[data-dd-name="${kind}"]`);
        const labelEl = opt.querySelector(".ins-lp-opt-name");
        if (nameEl && labelEl) nameEl.textContent = labelEl.textContent;
        pageEl().querySelectorAll(`[data-dd-opt="${kind}"]`).forEach(o => {
          const on = o === opt;
          o.classList.toggle("sel", on);
          o.setAttribute("aria-selected", on ? "true" : "false");
        });
        ddCloseAll();
        redrawChart();
      });
    });
    if (chartToolsEl) chartToolsEl.addEventListener("click", e => {
      if (!e.target.closest("[data-chart-dd]")) ddCloseAll();
    });
    pageEl().querySelectorAll("[data-chart-toggle]").forEach(btn => {
      btn.addEventListener("click", () => {
        const which = btn.dataset.chartToggle;
        if (which === "price") showPrice = !showPrice;
        else showVolume = !showVolume;
        const on = which === "price" ? showPrice : showVolume;
        btn.classList.toggle("off", !on);
        btn.setAttribute("aria-pressed", String(on));
        redrawChart();
      });
    });
    if (ohlcvAvailable) {
      const q = pad ? "?" + new URLSearchParams({ launchpad: pad.id }).toString() : "";
      fetchListJSON("/api/token/" + encodeURIComponent(tok.address) + "/ohlcv" + q, CACHE_TTL, 20000)
        .then(data => {
          if (location.hash !== hash) return;
          const list = (data && data.ohlcv) || [];
          if (!list.length) {
            ohlcvAvailable = false;
            pageEl().querySelectorAll("[data-chart-toggle]").forEach(el => el.remove());
            showPrice = showVolume = false;
            redrawChart();
            return;
          }
          const launchTs = Number(data.launch_ts) || (Date.parse(tok.launchedAt) / 1000);
          pricePoints = list.map(c => ({
            day: (Number(c[0]) - launchTs) / 86400,
            value: Number(c[4]),
          })).filter(p => isFinite(p.day) && isFinite(p.value) && p.value > 0);
          volumePoints = list.map(c => ({
            day: (Number(c[0]) - launchTs) / 86400,
            value: Number(c[5]),
          })).filter(p => isFinite(p.day) && isFinite(p.value) && p.value >= 0);
          if (!pricePoints.length) {
            showPrice = false;
            const b = pageEl().querySelector('[data-chart-toggle="price"]');
            if (b) b.remove();
          }
          if (!volumePoints.length) {
            showVolume = false;
            const b = pageEl().querySelector('[data-chart-toggle="volume"]');
            if (b) b.remove();
          }
          redrawChart();
        })
        .catch(() => {
          if (location.hash !== hash) return;
          ohlcvAvailable = false;
          pageEl().querySelectorAll("[data-chart-toggle]").forEach(el => el.remove());
          showPrice = showVolume = false;
          redrawChart();
        });
    }
    const copyBtn = pageEl().querySelector("[data-copy-address]");
    if (copyBtn) copyBtn.addEventListener("click", async () => {
      await copyText(tok.address || "");
      copyBtn.classList.add("copied");
      copyBtn.title = "Copied";
      setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.title = "Copy mint address";
      }, 1500);
    });
    pageEl().querySelectorAll("[data-copy-pool]").forEach(btn => {
      btn.addEventListener("click", async () => {
        await copyText(btn.dataset.copyPool || "");
        btn.classList.add("copied");
        btn.title = "Copied";
        setTimeout(() => {
          btn.classList.remove("copied");
          btn.title = "Copy pool address";
        }, 1500);
      });
    });
    pageEl().querySelectorAll("[data-pool]").forEach(el => {
      el.addEventListener("click", () => {
        const p = new URLSearchParams(location.hash.split("?")[1] || "");
        p.set("pool", el.dataset.pool);
        history.replaceState(null, "", "#/token/" + encodeURIComponent(tok.address) + "?" + p.toString());
        renderToken(tok.address, p);
      });
    });
  }

  /* ── cohorts ───────────────────────────────────────────────── */
  function cohortRows() {
    if (T.sample) {
      const D = window.TOMBSTONE_DATA;
      const out = [];
      Object.keys(D.COHORTS || {}).forEach(pad => {
        (D.COHORTS[pad] || []).forEach(w => {
          out.push({ pad, week: w.week, n: w.launched, d1: w.d1, d7: w.d7, d14: w.d14, d30: w.mature ? w.d30 : null });
        });
      });
      return out.sort((a, b) => a.pad.localeCompare(b.pad) || b.week.localeCompare(a.week));
    }
    return (T.liveCohorts || []).map(c => ({
      pad: c.launchpad, week: c.launch_week, n: c.cohort_size,
      checkpoints: c.survival_curve,
    }));
  }
  function cohortCell(v) {
    if (v == null) return `<span class="pend">pending</span>`;
    const cls = v >= 50 ? "cohort-up" : v >= 30 ? "cohort-acc" : "cohort-dn";
    return `<span class="${cls}">${fmtPct(v)}</span>`;
  }
  function renderCohorts() {
    setCrumb(`<a href="#/">OVERVIEW</a> / COHORTS`);
    const rows = cohortRows();
    const body = rows.map(r =>
      `<tr><td>${esc(r.pad)}</td><td>${esc(r.week)}</td><td>${fmtCount(r.n)}</td>` +
      CHECKPOINT_DAYS.map(day => {
        if (T.sample) return `<td>${cohortCell(r[`d${day}`])}</td>`;
        const summary = r.checkpoints?.find(c => c.day === day);
        return `<td>${survivalValue(summary)}${summary ? `<br><small class="pend">${survivalCoverage(summary)}</small>` : ""}</td>`;
      }).join("") + `</tr>`
    ).join("") || `<tr><td colspan="${3 + CHECKPOINT_DAYS.length}" class="pend">No cohorts tracked yet.</td></tr>`;
    pageEl().innerHTML =
      panelHead("Cohort retention", "LAUNCH WEEK × CHECKPOINT · COINGECKO ONCHAIN", true) +
      `<div class="tw"><table><thead><tr>
        <th class="no-sort">Launchpad</th><th class="no-sort">Week</th><th class="no-sort">N</th>
        ${CHECKPOINT_DAYS.map(day => `<th class="no-sort">D${day}</th>`).join("")}
      </tr></thead><tbody>${body}</tbody></table></div>` +
      `<div class="note">Percentages exclude pending tokens and missing measurements.</div>`;
  }

  /* ── findings ──────────────────────────────────────────────── */
  function renderFindings() {
    setCrumb(`<a href="#/">OVERVIEW</a> / FINDINGS`);
    const list = (T.data && T.data.findings) || [];
    const body = list.map(f =>
      `<article class="fnd">
        <div class="fnd-top"><span class="fnd-tag">${esc(f.tag || "FINDING")}</span>${f.number ? `<span class="fnd-num">${esc(f.number)}</span>` : ""}</div>
        <div class="fnd-title">${esc(f.title || "")}</div>
        <div class="fnd-body">${f.body || ""}</div>
        <div class="fnd-foot">${f.comparison ? `<span>${esc(f.comparison)}</span>` : ""}${f.sample ? `<span>${esc(f.sample)}</span>` : ""}</div>
      </article>`).join("") ||
      `<div class="empty">No findings yet — detectors run automatically once cohorts mature (D7 / D30).</div>`;
    pageEl().innerHTML = panelHead("Findings", "RULE-BASED DETECTORS · EACH CARRIES ITS N", true) + body;
  }

  /* ── insight: launchpad liquidity survival (live) ──────────── */
  const INS_PER = [1, 7, 14, 30];
  const INS_FLOORS = [100, 500, 1000, 5000, 10000, 50000];
  function insPc(v) { return (v * 100).toFixed(0) + "%"; }
  function insWilson(k, n) {
    if (!n) return [0, 0];
    const z = 1.96, p = k / n, d = 1 + z * z / n;
    const c = (p + z * z / (2 * n)) / d;
    const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
    return [Math.max(0, c - h), Math.min(1, c + h)];
  }
  function insDay(p) {
    return p === 1 ? "1 day" : `${p} days`;
  }
  function fetchInsight(period) {
    return fetchListJSON(`/api/insight?period=${period}`, CACHE_TTL, 30000);
  }

  function renderInsight() {
    setCrumb(`<a href="#/">OVERVIEW</a> / INSIGHT`);
    const cache = T.insightCache || (T.insightCache = {});
    const S = {
      lp: null, period: 7, floor: 500, rank: 30, cmpError: false,
      sel: new Set(), loading: !cache[7], error: null,
    };

    const gauge = (k, n, lo, hi) => {
      const p = n ? k / n : 0;
      const notAlive = Math.max(0, n - k);
      return `<svg class="ins-gauge" viewBox="0 0 120 74" role="img" aria-label="${insPc(p)} alive, interval ${insPc(lo)} to ${insPc(hi)}">` +
        `<path class="ins-g-seg" data-label="${notAlive.toLocaleString()}" data-mid="${((p + 1) / 2).toFixed(4)}" d="M10 64 A50 50 0 0 1 110 64" pathLength="100" fill="none" stroke="var(--line2)" stroke-width="12"/>` +
        `<path class="ins-g-seg" data-label="${notAlive.toLocaleString()}" data-mid="${((lo + hi) / 2).toFixed(4)}" d="M10 64 A50 50 0 0 1 110 64" pathLength="100" fill="none" stroke="var(--up)" stroke-opacity=".4" stroke-width="12" stroke-dasharray="${(lo * 100).toFixed(2)} ${Math.max((hi - lo) * 100, 0.6).toFixed(2)} 200"/>` +
        `<path class="ins-g-seg" data-label="${k.toLocaleString()}" data-mid="${(p / 2).toFixed(4)}" d="M10 64 A50 50 0 0 1 110 64" pathLength="100" fill="none" stroke="var(--up)" stroke-width="12" stroke-dasharray="${(p * 100).toFixed(2)} 200"/>` +
        `<text x="60" y="58" text-anchor="middle" style="font:700 22px var(--mono);fill:var(--txt)">${n ? insPc(p) : "n/a"}</text>` +
        `<text x="10" y="73" text-anchor="middle" style="font-size:7px">0%</text><text x="60" y="14" text-anchor="middle" style="font-size:7px">50%</text><text x="110" y="73" text-anchor="middle" style="font-size:7px">100%</text>` +
        `<text class="ins-g-hover" text-anchor="middle" visibility="hidden"></text></svg>`;
    };
    const bar = (k, n) => {
      const p = n ? k / n : 0, w = insWilson(k, n);
      return `<div class="ins-bt"><i style="width:${p * 100}%"></i><u style="left:${w[0] * 100}%;width:${(w[1] - w[0]) * 100}%"></u></div>` +
        `<div class="ins-bar-note">${n ? insPc(p) : "n/a"} · ${k} of ${n}</div>`;
    };

    pageEl().innerHTML =
      `<div class="ins-page">
        <div class="ins-card">
          <div class="ins-hd"><h2>Liquidity survival</h2>
            <div class="ins-seg">${INS_PER.map(p => `<button type="button" class="ins-btn${p === S.period ? " on" : ""}" data-ins-period="${p}">${insDay(p)}</button>`).join("")}</div>
          </div>
          <div class="ins-flt">
            <div class="ins-fld">
              <span>Launchpad</span>
              <div class="ins-lp-dd" id="ins-lp-dd">
                <button type="button" class="ins-lp-toggle" id="ins-lp-toggle" aria-haspopup="listbox" aria-expanded="false">
                  <img src="" alt="" class="ins-lp-logo" />
                  <span class="ins-lp-toggle-name"></span>
                  <span class="ins-lp-caret">▾</span>
                </button>
                <div class="ins-lp-menu" id="ins-lp-menu" role="listbox"></div>
              </div>
            </div>
            <div class="ins-fld ins-floor-fld"><span>Liquidity threshold (USD)</span>
              <select id="ins-floor" class="ins-floor-select">${INS_FLOORS.map(v => `<option value="${v}">${fmtUSD(v)}</option>`).join("")}</select>
              <div class="ins-lp-dd ins-floor-dd" id="ins-floor-dd">
                <button type="button" class="ins-lp-toggle ins-floor-toggle" id="ins-floor-toggle" aria-haspopup="listbox" aria-expanded="false">
                  <span class="ins-lp-toggle-name ins-floor-toggle-name" id="ins-floor-toggle-name"></span>
                  <span class="ins-lp-caret">▾</span>
                </button>
                <div class="ins-lp-menu ins-floor-menu" id="ins-floor-menu" role="listbox"></div>
              </div>
            </div>
          </div>
          <div id="ins-ans"></div>
        </div>
        <div class="ins-card ins-sec">
          <h2>Compare launchpads</h2>
          <div class="ins-chips" id="ins-cchips"></div>
          <div class="ins-scroll"><table id="ins-ctbl" class="ins-table"></table></div>
        </div>
        <div class="ins-foot" id="ins-foot"></div>
      </div>`;

    const ins = pageEl().querySelector(".ins-page");
    const ans = ins.querySelector("#ins-ans");
    const chips = ins.querySelector("#ins-cchips");
    const tbl = ins.querySelector("#ins-ctbl");
    const foot = ins.querySelector("#ins-foot");

    const showArcLabel = e => {
      const seg = e.target.closest && e.target.closest(".ins-g-seg");
      const svg = ans.querySelector(".ins-gauge");
      const label = svg && svg.querySelector(".ins-g-hover");
      if (!seg || !label) return;
      const r = svg.getBoundingClientRect();
      let f = +seg.dataset.mid || 0.5;
      if (r.width && r.height && (e.clientX || e.clientY)) {
        const x = (e.clientX - r.left) / r.width * 120;
        const y = (e.clientY - r.top) / r.height * 74;
        const dx = x - 60, dy = 64 - y;
        if (dx || dy) f = (Math.PI - Math.atan2(dy, dx)) / Math.PI;
      }
      f = Math.max(0.1, Math.min(0.9, f));
      const ang = Math.PI - f * Math.PI;
      label.setAttribute("x", (60 + 40 * Math.cos(ang)).toFixed(2));
      label.setAttribute("y", (64 - 40 * Math.sin(ang) + 2.5).toFixed(2));
      label.textContent = seg.dataset.label || "";
      label.setAttribute("visibility", "visible");
    };
    const hideArcLabel = () => {
      const label = ans.querySelector(".ins-g-hover");
      if (label) label.setAttribute("visibility", "hidden");
    };
    ans.addEventListener("mouseover", showArcLabel);
    ans.addEventListener("mousemove", showArcLabel);
    ans.addEventListener("mouseout", e => {
      const seg = e.target.closest && e.target.closest(".ins-g-seg");
      if (!seg) return;
      if (e.relatedTarget && seg.contains(e.relatedTarget)) return;
      hideArcLabel();
    });

    const lpsFor = p => (cache[p] && cache[p].launchpads) || [];
    const lpEntry = (p, lp) => lpsFor(p).find(x => x.launchpad === lp) || null;
    const lpNames = p => lpsFor(p).map(x => x.launchpad);
    const aliveToks = entry => entry
      ? entry.tokens.filter(t => Number(t.liquidity_usd) >= S.floor && t.active)
      : [];
    const uniq = a => [...new Set(a)];

    const currentLp = p => {
      if (S.lp && lpEntry(p, S.lp)) return S.lp;
      return lpNames(p)[0] || null;
    };

    const renderAns = () => {
      if (S.loading) {
        ans.innerHTML = `<div class="ins-anssub" style="margin-top:18px">Loading measured checkpoints…</div>`;
        return;
      }
      if (S.error) {
        ans.innerHTML = `<div class="ins-anssub" style="margin-top:18px">Could not load liquidity data: ${esc(S.error)}</div>`;
        return;
      }
      const lp = currentLp(S.period);
      const entry = lp ? lpEntry(S.period, lp) : null;
      if (!entry) {
        ans.innerHTML = `<div class="ins-anssub" style="margin-top:18px">No measured tokens for this period.</div>`;
        return;
      }
      const survivors = aliveToks(entry)
        .sort((a, b) => Number(b.liquidity_usd) - Number(a.liquidity_usd));
      const n = entry.total, k = survivors.length;
      const w = insWilson(k, n);
      const rows = survivors.map(t => {
        const name = t.name || t.symbol;
        const symLine = t.name && t.name !== t.symbol ? `<div class="ins-tok-sym">${esc(t.symbol)}</div>` : "";
        const img = t.image_url
          ? `<img src="${esc(t.image_url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`
          : "";
        const href = tokenHref({ address: t.mint, launchpad: S.lp });
        return `<div class="ins-tok" data-href="${esc(href)}" role="link" tabindex="0">` +
          `<div class="ins-tok-id">` +
            `<span class="ins-tok-logo" aria-hidden="true">${esc((t.symbol || "?")[0].toUpperCase())}${img}</span>` +
            `<span class="ins-tok-nm"><span class="ins-tok-nameline"><span class="ins-tok-name">${esc(name)}</span>` +
            `<button type="button" class="ins-copy" data-copy-mint="${esc(t.mint)}" title="Copy mint address" aria-label="Copy mint address">` +
            `<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" fill="none" stroke="currentColor"/><path d="M3.5 10.5h-1v-8h8v1" fill="none" stroke="currentColor"/></svg>` +
            `</button></span>${symLine}</span>` +
          `</div>` +
          `<div class="ins-tok-usd">${fmtUSD(t.liquidity_usd)}</div></div>`;
      }).join("") ||
        `<div class="ins-tok ins-tok-empty">No tokens clear this threshold.</div>`;
      ans.innerHTML = `<div class="ins-answer">
        <div class="ins-list-card">
          <div class="ins-list-head">
            <div class="ins-list-headtext">
              <div class="ins-list-title">Tokens with real liquidity</div>
              <div class="ins-list-sub">${k.toLocaleString()} of ${n.toLocaleString()} tokens still held real liquidity ${insDay(S.period)} after launch · ranked by liquidity USD</div>
            </div>
            <div class="ins-seg ins-seg-list">${INS_PER.map(p => `<button type="button" class="ins-btn${p === S.period ? " on" : ""}" data-ins-period="${p}">${p}d</button>`).join("")}</div>
          </div>
          <div class="ins-tok-head"><span>Token</span><span>Liquidity USD</span></div>
          <div class="ins-tok-list">${rows}</div>
        </div>
        <div class="ins-gauge-wrap">
          ${gauge(k, n, w[0], w[1])}
          <div class="ins-anssub ins-gauge-note"><b>${n ? insPc(k / n) : "—"}</b> of the ${n.toLocaleString()} tokens still held real liquidity ${insDay(S.period)} after launch.</div>
        </div>
      </div>`;
    };

    const lpLogoUrl = (lp) => launchpadIconUrl(lp);

    const renderCmp = () => {
      if (S.loading || S.error) {
        chips.innerHTML = "";
        tbl.innerHTML = `<tr><td class="ins-anssub">${S.error ? "Comparison unavailable." : "Loading…"}</td></tr>`;
        return;
      }
      if (!cache[7] || !cache[30]) {
        chips.innerHTML = "";
        tbl.innerHTML = `<tr><td class="ins-anssub">${S.cmpError ? "Comparison unavailable." : "Loading comparison data…"}</td></tr>`;
        return;
      }
      const names = uniq([...lpNames(7), ...lpNames(30)]);
      chips.innerHTML = names.map(l => `<button type="button" class="ins-btn${S.sel.has(l) ? " on" : ""}" data-ins-l="${esc(l)}">${esc(l)}</button>`).join("");
      const rows = names.filter(l => S.sel.has(l)).map(l => {
        const e7 = lpEntry(7, l), e30 = lpEntry(30, l);
        const base = e7 || e30;
        return {
          l,
          t: base ? base.total : 0,
          a: { k: aliveToks(e7).length, n: e7 ? e7.total : 0 },
          b: { k: aliveToks(e30).length, n: e30 ? e30.total : 0 },
          g: base && base.total ? base.graduated / base.total : 0,
          nv: base && base.total ? base.never_funded / base.total : 0,
        };
      });
      const key = r => { const q = S.rank === 7 ? r.a : r.b; return q.n ? q.k / q.n : -1; };
      rows.sort((x, y) => key(y) - key(x));
      const logoCell = r => {
        const url = lpLogoUrl(r.l);
        const img = url ? `<img src="${esc(url)}" alt="" class="ins-lp-logo" onerror="this.style.display='none'">` : "";
        return `${img}${esc(r.l)}`;
      };
      tbl.innerHTML = `<tr><th>Launchpad</th><th class="n" style="text-align:right">Tokens</th><th style="width:24%">Day 7</th><th style="width:24%">Day 30</th><th class="n">Graduated</th><th class="n">Never funded</th></tr>` +
        rows.map(r => `<tr><td>${logoCell(r)}</td>` +
          `<td class="n">${r.t.toLocaleString()}</td><td>${bar(r.a.k, r.a.n)}</td><td>${bar(r.b.k, r.b.n)}</td>` +
          `<td class="n">${insPc(r.g)}</td><td class="n">${insPc(r.nv)}</td></tr>`).join("");
    };

    const sync = () => {
      const lpSel = ins.querySelector("#ins-lp-dd");
      const toggle = ins.querySelector("#ins-lp-toggle");
      const menu = ins.querySelector("#ins-lp-menu");
      const names = uniq([...lpNames(7), ...lpNames(S.period), ...lpNames(30)]);
      const cur = currentLp(S.period) || names[0];
      const lpLogoUrl = (lp) => launchpadIconUrl(lp);
      const lpToggleName = toggle.querySelector(".ins-lp-toggle-name");
      const lpToggleImg = toggle.querySelector("img.ins-lp-logo");
      lpToggleImg.src = lpLogoUrl(cur) || "";
      lpToggleName.textContent = esc(cur);
      toggle.setAttribute("aria-label", esc(cur));
      menu.innerHTML = names.map(l => {
        const sel = l === cur;
        const url = lpLogoUrl(l) || "";
        return `<button type="button" class="ins-lp-opt${sel ? " sel" : ""}" data-lp="${esc(l)}" role="option" aria-selected="${sel ? "true" : "false"}">` +
          `<img src="${esc(url)}" alt="" class="ins-lp-logo" onerror="this.style.display='none'" />` +
          `<span class="ins-lp-opt-name">${esc(l)}</span>` +
          `</button>`;
      }).join("");
      const lp = currentLp(S.period);
      if (lp) toggle.dataset.value = lp;
      ins.querySelector("#ins-floor").value = String(S.floor);
      const floorName = ins.querySelector("#ins-floor-toggle-name");
      if (floorName) floorName.textContent = fmtUSD(S.floor);
      const floorMenuEl = ins.querySelector("#ins-floor-menu");
      if (floorMenuEl) floorMenuEl.innerHTML = INS_FLOORS.map(v => `<button type="button" class="ins-lp-opt${v === S.floor ? " sel" : ""}" data-floor="${v}" role="option" aria-selected="${v === S.floor ? "true" : "false"}"><span class="ins-lp-opt-name">${fmtUSD(v)}</span></button>`).join("");
      ins.querySelectorAll("[data-ins-period]").forEach(b => b.classList.toggle("on", S.period === +b.dataset.insPeriod));
      ins.querySelectorAll("[data-ins-rank]").forEach(b => b.classList.toggle("on", S.rank === +b.dataset.insRank));
    };

    const render = () => {
      sync();
      renderAns();
      renderCmp();
      foot.textContent = "";
    };

    const initSel = () => {
      const names = uniq([...lpNames(7), ...lpNames(30)]);
      if (!S.lp || !lpNames(7).includes(S.lp)) S.lp = names[0] || S.lp;
      if (!S.sel.size) names.forEach(n => S.sel.add(n));
    };

    const inflight = T.insightInflight || (T.insightInflight = {});
    const fetchPeriod = p => {
      if (cache[p]) return Promise.resolve(cache[p]);
      if (inflight[p]) return inflight[p];
      inflight[p] = fetchInsight(p).then(
        data => { cache[p] = data; delete inflight[p]; return data; },
        err => { delete inflight[p]; throw err; }
      );
      return inflight[p];
    };

    async function fetchPeriods(periods) {
      const missing = [...new Set(periods)].filter(p => !cache[p]);
      if (!missing.length) return true;
      try {
        await Promise.all(missing.map(fetchPeriod));
        return true;
      } catch (e) {
        return (e && e.message) || String(e);
      }
    }

    async function loadCurrent() {
      if (cache[S.period]) {
        S.loading = false;
        S.error = null;
        initSel();
        render();
        return;
      }
      S.loading = true;
      S.error = null;
      render();
      const ok = await fetchPeriods([S.period]);
      if (!ins.isConnected) return;
      S.loading = false;
      if (ok === true) initSel(); else S.error = ok;
      render();
    }

    async function loadCompare() {
      const ok = await fetchPeriods([7, 30]);
      if (!ins.isConnected) return;
      if (ok !== true) S.cmpError = true;
      initSel();
      render();
    }

    const lpToggle = ins.querySelector("#ins-lp-toggle");
    const lpMenu = ins.querySelector("#ins-lp-menu");
    let menuOpen = false;
    const floorToggle = ins.querySelector("#ins-floor-toggle");
    const floorMenu = ins.querySelector("#ins-floor-menu");
    let floorOpen = false;
    const closeFloor = () => {
      floorOpen = false;
      floorMenu.setAttribute("aria-hidden", "true");
      floorToggle.setAttribute("aria-expanded", "false");
    };
    floorToggle.addEventListener("click", e => {
      e.stopPropagation();
      floorOpen = !floorOpen;
      floorMenu.setAttribute("aria-hidden", floorOpen ? "false" : "true");
      floorToggle.setAttribute("aria-expanded", floorOpen ? "true" : "false");
      if (floorOpen) {
        menuOpen = false;
        lpMenu.setAttribute("aria-hidden", "true");
        lpToggle.setAttribute("aria-expanded", "false");
      }
    });
    floorMenu.addEventListener("click", e => {
      const opt = e.target.closest("button[data-floor]");
      if (!opt) return;
      S.floor = +opt.dataset.floor;
      closeFloor();
      render();
    });
    lpToggle.addEventListener("click", e => {
      e.stopPropagation();
      menuOpen = !menuOpen;
      lpMenu.setAttribute("aria-hidden", menuOpen ? "false" : "true");
      lpToggle.setAttribute("aria-expanded", menuOpen ? "true" : "false");
      closeFloor();
    });
    lpMenu.addEventListener("click", e => {
      const opt = e.target.closest("button[data-lp]");
      if (!opt) return;
      S.lp = opt.dataset.lp;
      menuOpen = false;
      lpMenu.setAttribute("aria-hidden", "true");
      lpToggle.setAttribute("aria-expanded", "false");
      render();
    });
    ins.addEventListener("click", e => {
      if (!e.target.closest("#ins-lp-dd")) {
        menuOpen = false;
        lpMenu.setAttribute("aria-hidden", "true");
        lpToggle.setAttribute("aria-expanded", "false");
      }
      if (!e.target.closest("#ins-floor-dd")) closeFloor();
    });
    ins.querySelector("#ins-floor").addEventListener("change", e => {
      S.floor = +e.target.value;
      render();
    });
    const copyMint = async btn => {
      const text = btn.dataset.copyMint || "";
      try {
        if (!navigator.clipboard) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(text);
      } catch (err) {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand("copy"); } catch (e) { /* ignore */ }
        ta.remove();
      }
      btn.classList.add("copied");
      btn.title = "Copied";
      setTimeout(() => {
        btn.classList.remove("copied");
        btn.title = "Copy mint address";
      }, 1500);
    };
    ins.addEventListener("click", e => {
      const copy = e.target.closest("[data-copy-mint]");
      if (copy) { copyMint(copy); return; }
      const tok = e.target.closest(".ins-tok[data-href]");
      if (tok && !e.target.closest("a,button")) {
        location.hash = tok.dataset.href.replace(/^#/, "");
        return;
      }
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.insPeriod) {
        S.period = +b.dataset.insPeriod;
        if (cache[S.period]) render(); else loadCurrent();
        return;
      }
      if (b.dataset.insRank) { S.rank = +b.dataset.insRank; render(); return; }
      if (b.dataset.insL !== undefined) {
        const l = b.dataset.insL;
        if (S.sel.has(l)) { if (S.sel.size > 1) S.sel.delete(l); }
        else S.sel.add(l);
        render();
      }
    });
    ins.addEventListener("keydown", e => {
      const tok = e.target.closest && e.target.closest(".ins-tok[data-href]");
      if (tok && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        location.hash = tok.dataset.href.replace(/^#/, "");
      }
    });

    render();
    loadCurrent();
    loadCompare();
  }

  /* ── methodology ───────────────────────────────────────────── */
  function renderMethodology() {
    setCrumb(`<a href="#/">OVERVIEW</a> / METHODOLOGY`);
    const m = T.methodology;
    const th = (m && m.alive_definition && m.alive_definition.thresholds) || {};
    const threshold = th.min_liquidity_usd != null ? fmtUSD(th.min_liquidity_usd) : "$500";
    const checkpoints = (m && m.checkpoints && m.checkpoints.length) ? m.checkpoints.join(", ") : "1, 7, 14, 30";
    const mv = (m && m.measured_vs_estimated) || {};
    const row = (k, v) => `<div class="row"><span>${esc(k)}</span><span class="grow">${v}</span></div>`;
    const body = m
      ? `<div class="meth">
          ${row("Question", `After launch, how many tokens still hold real liquidity at day ${esc(checkpoints)}?`)}
          ${row("Launch", "The clock starts when the token's first pool is created. Graduation moves a token from a bonding curve to a pool. It does not reset the clock.")}
          ${row("Alive at day N", `A token is alive when its best pool holds at least <b>${threshold}</b> of measured liquidity at that checkpoint.`)}
          ${row("Liquidity", "Quote-side reserves held by the pool vaults, converted to USD at the price of that moment. Reserves in SOL, USDC or JUP keep their own asset label.")}
          ${row("Checkpoints", `${esc(checkpoints)} days after launch. Each checkpoint is scored on its own.`)}
          ${row("Mature cohort", "A checkpoint is scored only for tokens old enough to have reached it. Younger tokens are pending. Tokens old enough but missing a measurement are reported as missing, never as dead.")}
          ${row("Measured", esc(mv.measured || "Liquidity read from on-chain vault balances at the checkpoint."))}
          ${row("Estimated", esc(mv.unsupported || "A quote asset without a USD price keeps its raw reserve. No guessed USD value is used."))}
          ${row("Graduation", esc((m.graduation && m.graduation.description) || "Read from the protocol state account and the terminal curve transaction."))}
          ${row("Survival formula", `<code>${esc((m.survival_formula && m.survival_formula.survived_N) || "liquidity_usd_N >= threshold")}</code>`)}
          ${row("Data sources", `${esc((m.sources && m.sources.coingecko) || "CoinGecko")} ${esc((m.sources && m.sources.helius) || "Solana RPC")}`)}
          ${row("Tracking unit", esc(m.tracking_unit || "Token, mapped to its original launchpad and mint."))}
          ${row("Coverage", m.coverage ? esc(m.coverage) : "No checkpoint has been synced yet.")}
        </div>`
      : `<div class="empty">Methodology data is unavailable because the API did not respond. A token is alive when its best pool holds at least $500 of measured liquidity at the checkpoint. Only mature checkpoints are scored.</div>`;
    pageEl().innerHTML = panelHead("Methodology", "", false) + body;
  }

  /* ── token search ──────────────────────────────────────────── */
  async function searchTokens(q) {
    if (!q) return [];
    if (T.sample) {
      const out = [];
      Object.keys(T.data.tokensByPad || {}).forEach(pad => {
        T.data.tokensByPad[pad].forEach(t => {
          if ((String(t.symbol || "") + " " + String(t.name || "") + " " + String(t.address || "")).toLowerCase().indexOf(q.toLowerCase()) !== -1) out.push(t);
        });
      });
      return out.slice(0, 100);
    }
    const res = await fetchListJSON(`/api/tokens?search=${encodeURIComponent(q)}&page_size=100`, CACHE_TTL).catch(() => null);
    return res && res.tokens ? res.tokens.map(liveTok) : [];
  }
  async function defaultTokens() {
    if (T.sample) {
      const out = [];
      Object.keys(T.data.tokensByPad || {}).forEach(pad => {
        (T.data.tokensByPad[pad] || []).forEach(t => out.push(t));
      });
      return out.slice(0, 100);
    }
    const res = await fetchListJSON("/api/tokens?page_size=100", CACHE_TTL).catch(() => null);
    return res && res.tokens ? res.tokens.map(liveTok) : [];
  }
  function tokenTable(tokens, withPad) {
    const head = `<tr>${(withPad ? `<th class="no-sort">Launchpad</th>` : "")}
      <th class="no-sort">Token</th><th class="no-sort">Launched</th><th class="no-sort">Peak liq.</th>
      <th class="no-sort">Liq. now</th><th class="no-sort">Drawdown</th><th class="no-sort">Days alive</th>
      <th class="no-sort">Status</th></tr>`;
    const body = tokens.map((t, i) => {
      const label = statusLabel(t);
      return `<tr class="r" data-href="${esc(tokenHref(t))}">
        ${withPad ? `<td><a href="#/launchpad/${esc(t.launchpad)}">${esc(t.launchpad)}</a></td>` : ""}
        <td><span class="rk">${i + 1}</span><a href="${esc(tokenHref(t))}">${esc(t.symbol)}</a></td>
        <td>${fmtDate(t.launchedAt)}</td><td>${fmtUSD(t.peak)}</td><td>${fmtUSD(t.current)}</td>
        <td class="${(t.drawdown || 0) < -90 ? "dn" : ""}">${fmtSignedPct(t.drawdown)}</td>
        <td>${t.days == null ? dash() : fmtDur(t.days * 24)}</td>
        <td><span class="chip ${statusClass(label)}">${label}</span></td>
      </tr>`;
    }).join("") || `<tr><td colspan="${withPad ? 8 : 7}" class="pend">No tokens found.</td></tr>`;
    return `<div class="tw"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  }
  async function renderSearch(params) {
    setCrumb(`<a href="#/">OVERVIEW</a> / TOKEN SEARCH`);
    const q = (params && params.get("q")) || "";
    pageEl().innerHTML =
      panelHead("Token search", "SEARCH BY NAME, SYMBOL OR MINT ADDRESS · COINGECKO ONCHAIN", true) +
      `<div class="searchbox"><input id="s-q" type="text" placeholder="Search by name, symbol, or mint address…" value="${esc(q)}" aria-label="Search tokens"></div>` +
      `<div id="s-results"></div>`;
    const input = document.getElementById("s-q");
    const results = document.getElementById("s-results");
    let fallback = null;
    const run = async value => {
      if (!value) { results.innerHTML = `<div class="empty">Type a name, symbol, or mint address to search the tracked token set.</div>`; return; }
      results.innerHTML = `<div class="empty">Searching…</div>`;
      const rows = await searchTokens(value);
      if (input.value.trim() !== value) return;
      const p = new URLSearchParams(); p.set("q", value);
      history.replaceState(null, "", "#/search?" + p.toString());
      if (rows.length) {
        results.innerHTML = tokenTable(rows, true);
      } else {
        // Keep a browsable list on screen and put the miss signal above it.
        if (!fallback) fallback = await defaultTokens();
        if (input.value.trim() !== value) return;
        results.innerHTML =
          `<div class="note"><b>No token found</b> for “${esc(value)}”. Showing all tracked tokens instead.</div>` +
          tokenTable(fallback, true);
      }
      bindRowNavigation(results);
    };
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => run(input.value.trim()), 250);
    });
    run(q);
  }

  /* ── data export ───────────────────────────────────────────── */
  function xSelect(name, label, options, def) {
    const defOpt = options.find(o => o.value === def) || options[0] || { label: "" };
    return `<div class="x-f"><span>${esc(label)}</span><select class="x-select" data-filter="${esc(name)}">` +
      options.map(o => `<option value="${esc(o.value)}"${o.value === def ? " selected" : ""}>${esc(o.label)}</option>`).join("") +
      `</select><div class="ins-lp-dd x-dd" data-xdd="${esc(name)}">` +
      `<button type="button" class="ins-lp-toggle x-dd-toggle" data-xdd-toggle aria-haspopup="listbox" aria-expanded="false"><span class="ins-lp-toggle-name" data-xdd-name>${esc(defOpt.label)}</span><span class="ins-lp-caret">▾</span></button>` +
      `<div class="ins-lp-menu x-dd-menu" data-xdd-menu role="listbox">` +
      options.map(o => `<button type="button" class="ins-lp-opt${o.value === def ? " sel" : ""}" data-xdd-opt data-value="${esc(o.value)}" role="option" aria-selected="${o.value === def ? "true" : "false"}"><span class="ins-lp-opt-name">${esc(o.label)}</span></button>`).join("") +
      `</div></div></div>`;
  }

  function xFilters(ds, pads) {
    const out = [];
    const has = f => (ds.filters || []).indexOf(f) !== -1;
    if (has("launchpad")) {
      out.push(xSelect("launchpad", "Launchpad",
        [{ value: "", label: "All launchpads" }].concat((pads || []).map(p => ({ value: p, label: p }))), ""));
    }
    if (has("quality")) {
      out.push(xSelect("quality", "Quality", [
        { value: "", label: "Measured (default)" },
        { value: "all", label: "All qualities" },
        { value: "unsupported", label: "Unsupported only" },
      ], ""));
    }
    if (has("label")) {
      out.push(xSelect("label", "Checkpoint", [
        { value: "", label: "All labels" },
        { value: "1d", label: "1d" },
        { value: "7d", label: "7d" },
        { value: "14d", label: "14d" },
        { value: "30d", label: "30d" },
        { value: "graduation", label: "graduation" },
      ], ""));
    }
    if (has("status")) {
      out.push(xSelect("status", "Status", [
        { value: "", label: "All statuses" },
        { value: "skipped", label: "skipped" },
        { value: "never_funded", label: "never_funded" },
        { value: "graduated", label: "graduated" },
        { value: "unsupported", label: "unsupported" },
        { value: "pending", label: "pending" },
        { value: "curve", label: "curve" },
        { value: "error", label: "error" },
      ], ""));
    }
    return out.length ? `<div class="x-filters">${out.join("")}</div>` : "";
  }

  function xCard(ds, pads) {
    const cols = (ds.columns || []).map(c => `<code>${esc(c)}</code>`).join("");
    return `<section class="x-card" data-ds="${esc(ds.key)}" data-file="${esc(ds.file)}">
      <div class="x-card-h">
        <div class="x-card-t">
          <div class="x-name">${esc(ds.name)}</div>
          <div class="x-desc">${esc(ds.description)}</div>
        </div>
      </div>
      ${xFilters(ds, pads)}
      <div class="x-foot">
        <details class="x-cols"><summary>${ds.column_count} columns</summary><div>${cols}</div></details>
        <div class="x-dl">
          <select class="x-fmt" aria-label="Export format">
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
            <option value="parquet">Parquet</option>
          </select>
          <div class="ins-lp-dd x-dd" data-xdd="format">
            <button type="button" class="ins-lp-toggle x-dd-toggle" data-xdd-toggle aria-haspopup="listbox" aria-expanded="false"><span class="ins-lp-toggle-name" data-xdd-name>CSV</span><span class="ins-lp-caret">▾</span></button>
            <div class="ins-lp-menu x-dd-menu" data-xdd-menu role="listbox">
              <button type="button" class="ins-lp-opt sel" data-xdd-opt data-value="csv" role="option" aria-selected="true"><span class="ins-lp-opt-name">CSV</span></button>
              <button type="button" class="ins-lp-opt" data-xdd-opt data-value="json" role="option" aria-selected="false"><span class="ins-lp-opt-name">JSON</span></button>
              <button type="button" class="ins-lp-opt" data-xdd-opt data-value="parquet" role="option" aria-selected="false"><span class="ins-lp-opt-name">Parquet</span></button>
            </div>
          </div>
          <button class="btn" data-dl>Download ↓</button>
        </div>
      </div>
    </section>`;
  }

  async function renderExport() {
    setCrumb(`<a href="#/">OVERVIEW</a> / DATA EXPORT`);
    pageEl().innerHTML = loadingBlock("Loading dataset catalogue…");
    let man;
    try {
      man = await fetchListJSON("/api/export/manifest", CACHE_TTL, 20000);
    } catch (err) {
      pageEl().innerHTML =
        `<div class="note soon"><h2>Export catalogue unavailable</h2>` +
        `<p>The backend did not return /api/export/manifest (${esc(err.message)}). ` +
        `Nothing is shown rather than falling back to session-only data.</p>` +
        `<a href="#/">← Overview</a></div>`;
      return;
    }
    T.exportManifest = man;
    const pads = man.launchpads || [];
    const cards = (man.datasets || [])
      .filter(ds => ds.key === "tokens" || ds.key === "series")
      .map(ds => xCard(ds, pads))
      .join("");
    pageEl().innerHTML = `<div class="x-grid">${cards}</div>`;

    pageEl().querySelectorAll(".x-card[data-ds]").forEach(card => {
      const ds = card.dataset.ds;
      const file = card.dataset.file || ds;
      card.querySelectorAll("[data-dl]").forEach(btn => {
        btn.addEventListener("click", () => {
          const fmt = (card.querySelector(".x-fmt") || {}).value || "csv";
          const params = new URLSearchParams({ format: fmt });
          card.querySelectorAll("[data-filter]").forEach(sel => {
            if (sel.value) params.set(sel.dataset.filter, sel.value);
          });
          const a = document.createElement("a");
          a.href = apiUrl(`/api/export/${encodeURIComponent(ds)}?${params.toString()}`);
          a.download = `tombstone-${file}.${fmt}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
      });
    });

    if (!pageEl().dataset.xddBound) {
      pageEl().dataset.xddBound = "1";
      const xCloseAll = () => {
        pageEl().querySelectorAll("[data-xdd-menu]").forEach(m => m.setAttribute("aria-hidden", "true"));
        pageEl().querySelectorAll("[data-xdd-toggle]").forEach(b => b.setAttribute("aria-expanded", "false"));
      };
      pageEl().addEventListener("click", e => {
        const toggle = e.target.closest("[data-xdd-toggle]");
        if (toggle) {
          e.stopPropagation();
          const wrap = toggle.closest(".x-f, .x-dl");
          const menu = wrap ? wrap.querySelector("[data-xdd-menu]") : null;
          if (!menu) return;
          const wasOpen = menu.getAttribute("aria-hidden") === "false";
          xCloseAll();
          if (!wasOpen) {
            menu.setAttribute("aria-hidden", "false");
            toggle.setAttribute("aria-expanded", "true");
          }
          return;
        }
        const opt = e.target.closest("[data-xdd-opt]");
        if (opt) {
          const wrap = opt.closest(".x-f, .x-dl");
          if (!wrap) return;
          const sel = wrap.querySelector("select");
          if (sel) sel.value = opt.dataset.value;
          const nameEl = wrap.querySelector("[data-xdd-name]");
          const labelEl = opt.querySelector(".ins-lp-opt-name");
          if (nameEl && labelEl) nameEl.textContent = labelEl.textContent;
          wrap.querySelectorAll("[data-xdd-opt]").forEach(o => {
            const on = o === opt;
            o.classList.toggle("sel", on);
            o.setAttribute("aria-selected", on ? "true" : "false");
          });
          xCloseAll();
          return;
        }
        if (!e.target.closest("[data-xdd]")) xCloseAll();
      });
    }
  }

  /* ── static pages ──────────────────────────────────────────── */
  function renderComingSoon(title) {
    setCrumb(`<a href="#/">OVERVIEW</a> / ${esc(title.toUpperCase())}`);
    pageEl().innerHTML =
      `<div class="note soon"><h2>${esc(title)}</h2>` +
      `<p>This page is not fed by a real endpoint yet, so it is intentionally withheld rather than filled with invented numbers.</p>` +
      `<a href="#/">← Back to overview</a></div>`;
  }
  function render404(msg) {
    setCrumb(`<a href="#/">OVERVIEW</a> / NOT FOUND`);
    pageEl().innerHTML =
      `<div class="note soon"><h2>404 — ${esc(msg || "Page not found")}</h2>` +
      `<p>The page or record you requested does not exist.</p>` +
      `<a href="#/">← Overview</a></div>`;
  }

  /* ── router ────────────────────────────────────────────────── */
  async function route() {
    renderSidebar();
    if (!T.data) {
      setCrumb("");
      pageEl().innerHTML = loadingBlock("Loading tokens…");
      return;
    }
    const { path, params } = parse();
    let m;
    if (path === "/" || path === "") { setCrumb(""); await renderOverview(params); }
    else if ((m = path.match(/^\/launchpad\/([^/]+)$/))) { await renderLaunchpad(decodeURIComponent(m[1]), params); }
    else if ((m = path.match(/^\/token\/(.+)$/))) { await renderToken(decodeURIComponent(m[1]), params); }
    else if (path === "/cohorts") { renderCohorts(); }
    else if (path === "/insight" || path === "/findings") { renderInsight(); }
    else if (path === "/methodology") { renderMethodology(); }
    else if (path === "/search") { await renderSearch(params); }
    else if (path === "/data-export") { await renderExport(); }
    else if (path === "/why-tokens-die") { renderComingSoon("Why tokens die"); }
    else if (path === "/weekly-report") { renderComingSoon("Weekly report"); }
    else { render404("Page not found"); }
    renderSidebar();
    window.scrollTo(0, 0);
  }

  /* ── boot ──────────────────────────────────────────────────── */
  async function boot() {
    renderSidebar();
    window.addEventListener("hashchange", route);
    document.addEventListener("keydown", e => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing) return;
      const nav = document.getElementById("nav-q");
      if (nav) { e.preventDefault(); nav.focus(); }
    });
    document.getElementById("page").addEventListener("click", e => {
      if (e.target.closest("a")) return;
      const row = e.target.closest("tr.r[data-href]");
      if (row) { location.hash = row.dataset.href.replace(/^#/, ""); }
    });
    // Paint the loading state immediately. route() renders the spinner while
    // T.data is null, so the page is never blank during the boot requests.
    await route();
    await load();
    await route();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // exposed for headless verification only
  window.__SURVIVAL__ = { T, route, load, parse };
})();

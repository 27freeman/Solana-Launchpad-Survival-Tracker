"""Read-only data layer over the ``extract`` schema.

The extraction pipeline (``backend/src/extraction``) is the single source of
truth. Nothing here reads ``public``.

Serving model
-------------
* Population = *tracked* tokens: tokens that have at least one ``series`` row
  (i.e. liquidity was actually measured). Tokens discovered but deferred by the
  per-day cap are not scored.
* Checkpoints come from ``extract.series`` labels ``1d``/``7d``/``14d``/``30d``
  plus ``graduation``.
* "Alive at day N" is liquidity-only: ``liquidity_usd >= LIQUIDITY_THRESHOLD_USD``.
  ``extract`` carries no 24h volume / tx-count at checkpoints, so those fields
  stay null and are never invented.
* Graduated tokens are still "alive" and are never counted dead.
"""

from __future__ import annotations

import os
import re
import threading
import time
from statistics import median
from typing import Any, Optional

from sqlalchemy import text
from sqlalchemy.exc import OperationalError, ProgrammingError

from .config import INTERESTING_LIQUIDITY_USD, LIQUIDITY_THRESHOLD_USD
from .database import engine
from . import market_cache

DAY = 86400
CHECKPOINT_DAYS = (1, 7, 14, 30)
_QUOTE_SYMBOLS = {
    "So11111111111111111111111111111111111111112": "SOL",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USDC",
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": "USDT",
    "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": "JUP",
}
_SCHEMA_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

# ---------------------------------------------------------------------------
# Tracked-row cache
# ---------------------------------------------------------------------------
# `_tracked` is the expensive shared layer behind the token lists, cohorts and
# findings: it reads every token with a series row and joins the live market
# snapshot. Cache it per launchpad until the extract data changes (signature)
# or the short TTL expires, and single-flight concurrent builds for the same
# launchpad so paging requests do not recompute it in parallel.
_TRACKED_CACHE: dict[Optional[str], tuple[float, Optional[tuple[Any, ...]], list[dict[str, Any]]]] = {}
_TRACKED_CACHE_TTL = 600.0
_TRACKED_SIGNATURE: Optional[tuple[Any, ...]] = None
_TRACKED_LOCKS: dict[Optional[str], threading.Lock] = {}
_TRACKED_LOCKS_GUARD = threading.Lock()
_SIGNATURE_CACHE: Optional[tuple[float, Optional[tuple[Any, ...]]]] = None
_SIGNATURE_CACHE_TTL = 30.0


def _data_signature() -> Optional[tuple[Any, ...]]:
    """Cheap fingerprint of the extract tables that feed token lists."""
    global _SIGNATURE_CACHE
    clock = time.time()
    if _SIGNATURE_CACHE is not None and clock - _SIGNATURE_CACHE[0] < _SIGNATURE_CACHE_TTL:
        return _SIGNATURE_CACHE[1]
    schema = _schema()
    signature: Optional[tuple[Any, ...]] = None
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text(f"""
SELECT (SELECT COUNT(*) FROM {schema}.tokens),
       (SELECT COUNT(*) FROM {schema}.series),
       (SELECT COALESCE(MAX(point_ts), 0) FROM {schema}.series),
       (SELECT COUNT(*) FROM {schema}.token_meta)
""")
            ).first()
        signature = tuple(row) if row is not None else None
    except (ProgrammingError, OperationalError):
        signature = None
    _SIGNATURE_CACHE = (clock, signature)
    return signature


def _tracked_lock(launchpad: Optional[str]) -> threading.Lock:
    with _TRACKED_LOCKS_GUARD:
        lock = _TRACKED_LOCKS.get(launchpad)
        if lock is None:
            lock = threading.Lock()
            _TRACKED_LOCKS[launchpad] = lock
        return lock


def _schema() -> str:
    raw = os.getenv("EXTRACT_SCHEMA", "extract").strip() or "extract"
    if not _SCHEMA_RE.match(raw):
        raise ValueError(f"invalid EXTRACT_SCHEMA: {raw!r}")
    return raw


def _pct(num: int, den: int) -> float:
    return round(100.0 * num / den, 2) if den else 0.0


def _flt(value: Any) -> Optional[float]:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _int(value: Any) -> Optional[int]:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _sort_value(row: dict[str, Any], key: str) -> Any:
    if key == "market_reserve":
        value = row.get("market_reserve")
        return value if value is not None else row.get("current")
    if key == "market_cap":
        value = row.get("market_cap")
        return value if value is not None else row.get("fdv")
    return row.get(key)


def _interleave_launchpads(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Round-robin tokens across launchpads, interesting tokens first.

    Inside each launchpad, tokens stay ordered by interesting checkpoints and
    then 30d liquidity. A single large launchpad can no longer fill the top of
    the overview on its own.
    """
    def rank(row: dict[str, Any]) -> int:
        return int(row.get("checkpoints_above_interesting") or 0)

    def within(row: dict[str, Any]) -> tuple[int, float]:
        return (rank(row), float(row.get("liquidity_30d") or 0.0))

    groups: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        groups.setdefault(row["launchpad"], []).append(row)
    for group in groups.values():
        group.sort(key=within, reverse=True)

    out: list[dict[str, Any]] = []
    for tier in sorted({rank(r) for r in rows}, reverse=True):
        queues = {
            pad: [r for r in group if rank(r) == tier]
            for pad, group in groups.items()
        }
        queues = {pad: q for pad, q in queues.items() if q}
        pads = sorted(queues)
        pos = {pad: 0 for pad in pads}
        while True:
            added = False
            for pad in pads:
                i = pos[pad]
                if i < len(queues[pad]):
                    out.append(queues[pad][i])
                    pos[pad] = i + 1
                    added = True
            if not added:
                break
    return out


def _recent_liquid_rows(rows: list[dict[str, Any]], now: int,
                        threshold: float) -> list[dict[str, Any]]:
    """Default ordering for token lists: recent, liquid tokens first.

    Only tokens that still hold real liquidity are kept. The primary cohort is
    30-60 days old (old enough to have a D30 checkpoint, recent enough to be
    tradeable); tokens older than 60 days come next, then the younger cohorts
    that have not reached their longer checkpoints yet.
    Within a cohort, newest launch wins; liquidity only breaks ties.
    """

    def num(value: Any) -> Optional[float]:
        try:
            return float(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    def liq_now(row: dict[str, Any]) -> Optional[float]:
        value = row.get("market_reserve")
        if value is None:
            value = row.get("current")
        return num(value)

    def aged_liquid(row: dict[str, Any], key: str) -> bool:
        # Require the checkpoint itself: a missing checkpoint is not liquidity.
        value = num(row.get(key))
        return value is not None and value >= threshold

    def meta(row: dict[str, Any]) -> Optional[tuple[int, int, float]]:
        created = num(row.get("created_ts"))
        if created is None:
            return None
        age = (now - created) / DAY
        tier: Optional[int]
        if age >= 30:
            if not aged_liquid(row, "liquidity_30d"):
                return None
            # 30-60 first, then every older token (newest first within it).
            tier = 0 if age < 60 else 1
        elif age >= 14:
            if not aged_liquid(row, "liquidity_14d"):
                return None
            tier = 2
        elif age >= 7:
            if not aged_liquid(row, "liquidity_7d"):
                return None
            tier = 3
        elif age >= 1:
            if not aged_liquid(row, "liquidity_1d"):
                return None
            tier = 4
        else:
            if (liq_now(row) or 0.0) < threshold:
                return None
            tier = 5
        # Never list a token that currently has no liquidity, even if it was
        # liquid at its checkpoint.
        if (liq_now(row) or 0.0) <= 0:
            return None
        score = num(row.get("liquidity_30d")) or num(row.get("liquidity_14d")) \
            or num(row.get("liquidity_7d")) or num(row.get("liquidity_1d")) \
            or liq_now(row) or 0.0
        return tier, int(created), score

    keyed = []
    for row in rows:
        m = meta(row)
        if m is not None:
            keyed.append((m, row))
    keyed.sort(key=lambda item: (item[0][0], -item[0][1], -item[0][2]))
    return [row for _, row in keyed]


def _grade(d30_pct: Optional[float], d7_pct: Optional[float], d1_pct: Optional[float]) -> str:
    if d30_pct is None:
        return "—"
    if d30_pct >= 70:
        return "A"
    if d30_pct >= 50:
        return "B"
    if d30_pct >= 30:
        return "C"
    if d30_pct >= 10:
        return "D"
    return "F"


def _iso(ts: Optional[int]) -> Optional[str]:
    if ts is None:
        return None
    from datetime import datetime, timezone

    return datetime.fromtimestamp(int(ts), tz=timezone.utc).isoformat()


def _iso_dt(value: Any) -> Optional[str]:
    if value is None:
        return None
    try:
        return value.isoformat()
    except AttributeError:
        return str(value)


# ---------------------------------------------------------------------------
# Tracked-token aggregate
# ---------------------------------------------------------------------------

def _token_sql(with_meta: bool = True) -> str:
    """Tracked-token aggregate.

    ``with_meta`` joins ``extract.token_meta`` (name/symbol/logo) and falls back
    to NULL columns if that table has not been created yet.

    Market data is intentionally *not* selected here: it is served from the
    in-memory ``market_cache`` so nothing is persisted to Postgres.
    """
    meta_select = (
        "m.name AS meta_name, m.symbol AS meta_symbol, m.image_url,"
        if with_meta else
        "NULL AS meta_name, NULL AS meta_symbol, NULL AS image_url,"
    )
    meta_join = (
        "LEFT JOIN {schema}.token_meta m "
        "ON m.launchpad = t.launchpad AND m.mint = t.mint"
        if with_meta else ""
    )
    return f"""
WITH s AS (
  SELECT launchpad, mint,
         MAX(liquidity_usd) FILTER (WHERE age_seconds = {DAY} AND quality = 'measured') AS liq_1d,
         MAX(liquidity_usd) FILTER (WHERE age_seconds = {7 * DAY} AND quality = 'measured') AS liq_7d,
         MAX(liquidity_usd) FILTER (WHERE age_seconds = {14 * DAY} AND quality = 'measured') AS liq_14d,
         MAX(liquidity_usd) FILTER (WHERE age_seconds = {30 * DAY} AND quality = 'measured') AS liq_30d,
         MAX(liquidity_usd) FILTER (WHERE label = 'graduation') AS liq_grad,
         MAX(liquidity_usd) AS peak_liq,
         MAX(quality) FILTER (WHERE label = '30d') AS quality_30d,
         COUNT(*) AS points
  FROM {{schema}}.series
  GROUP BY launchpad, mint
),
last AS (
  SELECT DISTINCT ON (launchpad, mint)
         launchpad, mint, liquidity_usd AS current_liq, point_ts
  FROM {{schema}}.series
  WHERE liquidity_usd IS NOT NULL
  ORDER BY launchpad, mint, point_ts DESC
)
SELECT t.launchpad, t.mint, t.created_ts, t.grad_ts, t.graduated,
       t.pool, t.pool_venue, t.curve_account, t.quote_mint, t.removed,
       {meta_select}
       s.liq_1d, s.liq_7d, s.liq_14d, s.liq_30d, s.liq_grad,
       s.peak_liq, s.quality_30d, s.points,
       l.current_liq
FROM {{schema}}.tokens t
JOIN s ON s.launchpad = t.launchpad AND s.mint = t.mint
LEFT JOIN last l ON l.launchpad = t.launchpad AND l.mint = t.mint
{meta_join}
"""


def _apply_market(rows: list[dict[str, Any]]) -> None:
    """Merge the in-memory CoinGecko snapshot into raw token rows."""
    if not rows:
        return
    snap = market_cache.snapshot([r["mint"] for r in rows])
    for r in rows:
        d = snap.get(r["mint"]) or {}
        r["cg_pool"] = d.get("pool_address")
        r["market_price"] = d.get("price_usd")
        r["market_reserve"] = d.get("reserve_usd")
        r["market_cap_usd"] = d.get("market_cap_usd")
        r["fdv_usd"] = d.get("fdv_usd")
        r["volume_24h"] = d.get("volume_24h")
        r["trades_24h"] = d.get("trades_24h")
        r["traders_24h"] = d.get("traders_24h")
        r["change_1h"] = d.get("change_1h")
        r["change_6h"] = d.get("change_6h")
        r["change_24h"] = d.get("change_24h")
        r["market_updated_at"] = d.get("updated_at")


def _pool_hints(rows: list[dict[str, Any]]) -> dict[str, Optional[str]]:
    """Map mint -> known CoinGecko pool.

    Only ``extract.tokens.pool`` is used: a launchpad ``curve_account`` is not
    a CoinGecko pool, so passing it would just waste batch slots.
    """
    return {r["mint"]: r.get("pool") for r in rows}


def _apply_market_derived(rows: list[dict[str, Any]]) -> None:
    """Refresh market fields on already-derived rows from the cache."""
    if not rows:
        return
    snap = market_cache.snapshot([r["mint"] for r in rows])
    for r in rows:
        d = snap.get(r["mint"]) or {}
        r["cg_pool"] = d.get("pool_address")
        r["market_reserve"] = _flt(d.get("reserve_usd"))
        r["market_price"] = _flt(d.get("price_usd"))
        market_cap = _flt(d.get("market_cap_usd"))
        r["fdv"] = _flt(d.get("fdv_usd"))
        r["market_cap"] = market_cap if market_cap is not None else r["fdv"]
        r["market_cap_is_fdv"] = market_cap is None and r["fdv"] is not None
        r["volume_24h"] = _flt(d.get("volume_24h"))
        r["trades_24h"] = _int(d.get("trades_24h"))
        r["traders_24h"] = _int(d.get("traders_24h"))
        r["change_1h"] = _flt(d.get("change_1h"))
        r["change_6h"] = _flt(d.get("change_6h"))
        r["change_24h"] = _flt(d.get("change_24h"))
        r["market_updated_at"] = d.get("updated_at")


def _token_rows(launchpad: Optional[str] = None) -> list[dict[str, Any]]:
    schema = _schema()
    params: dict[str, Any] = {}
    suffix = ""
    if launchpad:
        suffix += " WHERE t.launchpad = :launchpad"
        params["launchpad"] = launchpad
    suffix += " ORDER BY s.peak_liq DESC NULLS LAST, t.created_ts DESC"

    last_error: Exception | None = None
    # Progressively drop the metadata join if that table does not exist yet.
    for with_meta in (True, False):
        sql = _token_sql(with_meta).format(schema=schema) + suffix
        try:
            with engine.connect() as conn:
                rows = [dict(r) for r in conn.execute(text(sql), params).mappings()]
        except (ProgrammingError, OperationalError) as exc:
            last_error = exc
            if not with_meta:
                break
            continue
        _apply_market(rows)
        return rows
    raise last_error  # type: ignore[misc]


def _derive(row: dict[str, Any], now: int, threshold: float) -> dict[str, Any]:
    created = int(row["created_ts"])
    grad = row.get("grad_ts")
    liq = {1: row.get("liq_1d"), 7: row.get("liq_7d"), 14: row.get("liq_14d"), 30: row.get("liq_30d")}

    def reached(day: int) -> bool:
        return created + day * DAY <= now

    def survived(day: int) -> Optional[bool]:
        v = liq[day]
        if not reached(day) or v is None:
            return None
        return bool(float(v) > 0 and float(v) >= threshold)

    peak = float(row["peak_liq"]) if row.get("peak_liq") is not None else None
    current = float(row["current_liq"]) if row.get("current_liq") is not None else peak
    drawdown = round((current - peak) / peak * 100, 2) if peak and current is not None else None
    graduated = bool(row.get("graduated"))

    if graduated:
        status = "graduated"
    elif not reached(30):
        status = "pending"
    elif liq[30] is None:
        status = "pending"
    elif survived(30):
        status = "alive"
    else:
        status = "dead"

    market_cap = _flt(row.get("market_cap_usd"))
    return {
        "launchpad": row["launchpad"],
        "mint": row["mint"],
        "name": row.get("meta_name"),
        "symbol": row.get("meta_symbol"),
        "image_url": row.get("image_url"),
        "created_ts": created,
        "grad_ts": int(grad) if grad is not None else None,
        "graduated": graduated,
        "pool": row.get("pool"),
        "pool_venue": row.get("pool_venue"),
        "curve_account": row.get("curve_account"),
        "quote_mint": row.get("quote_mint"),
        "removed": bool(row.get("removed")),
        "peak": peak,
        "current": current,
        "drawdown": drawdown,
        "status": status,
        "reached": {d: reached(d) for d in CHECKPOINT_DAYS},
        "survived": {d: survived(d) for d in CHECKPOINT_DAYS},
        "liq": liq,
        "liquidity_1d": liq[1],
        "liquidity_7d": liq[7],
        "liquidity_14d": liq[14],
        "liquidity_30d": liq[30],
        "checkpoints_above_interesting": sum(
            1 for d in CHECKPOINT_DAYS
            if liq[d] is not None and float(liq[d]) > INTERESTING_LIQUIDITY_USD
        ),
        "quality": row.get("quality_30d"),
        # live CoinGecko snapshot, served from the in-memory cache (not stored)
        "cg_pool": row.get("cg_pool"),
        "market_reserve": _flt(row.get("market_reserve")),
        "market_price": _flt(row.get("market_price")),
        "market_cap": market_cap if market_cap is not None else _flt(row.get("fdv_usd")),
        "market_cap_is_fdv": market_cap is None and _flt(row.get("fdv_usd")) is not None,
        "fdv": _flt(row.get("fdv_usd")),
        "volume_24h": _flt(row.get("volume_24h")),
        "trades_24h": _int(row.get("trades_24h")),
        "traders_24h": _int(row.get("traders_24h")),
        "change_1h": _flt(row.get("change_1h")),
        "change_6h": _flt(row.get("change_6h")),
        "change_24h": _flt(row.get("change_24h")),
        "market_updated_at": _iso_dt(row.get("market_updated_at")),
    }


def _tracked(launchpad: Optional[str] = None, now: Optional[int] = None) -> list[dict[str, Any]]:
    global _TRACKED_SIGNATURE

    now = now or int(time.time())
    threshold = float(LIQUIDITY_THRESHOLD_USD)
    signature = _data_signature()
    clock = time.time()

    if signature is not None and signature != _TRACKED_SIGNATURE:
        with _TRACKED_LOCKS_GUARD:
            _TRACKED_CACHE.clear()
            _TRACKED_SIGNATURE = signature

    # If the global list is already warm (the overview always builds it), slice
    # it per launchpad instead of re-running the aggregate. This makes the
    # first click into any launchpad cheap.
    if launchpad is not None:
        global_cached = _TRACKED_CACHE.get(None)
        if (global_cached is not None and global_cached[1] == signature
                and clock - global_cached[0] < _TRACKED_CACHE_TTL):
            return [r for r in global_cached[2] if r["launchpad"] == launchpad]

    cached = _TRACKED_CACHE.get(launchpad)
    if cached is not None and cached[1] == signature and clock - cached[0] < _TRACKED_CACHE_TTL:
        return cached[2]

    # Single-flight per launchpad: concurrent page requests wait for one build.
    lock = _tracked_lock(launchpad)
    with lock:
        cached = _TRACKED_CACHE.get(launchpad)
        clock = time.time()
        if cached is not None and cached[1] == signature and clock - cached[0] < _TRACKED_CACHE_TTL:
            return cached[2]
        rows = [_derive(r, now, threshold) for r in _token_rows(launchpad)]
        _TRACKED_CACHE[launchpad] = (time.time(), signature, rows)
        return rows


def _checkpoint_summary(tokens: list[dict[str, Any]], day: int) -> dict[str, Any]:
    results = [t["survived"][day] for t in tokens if t["reached"][day]]
    survived = results.count(True)
    missing = results.count(None)
    measured = len(results) - missing
    return {
        "day": day,
        "survived": survived,
        "measured": measured,
        "pending": len(tokens) - len(results),
        "missing": missing,
        "alive_pct": _pct(survived, measured) if measured else None,
    }


def _launch_week(ts: int) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%G-W%V")


# ---------------------------------------------------------------------------
# Public API (FastAPI shapes)
# ---------------------------------------------------------------------------

def health() -> dict[str, Any]:
    schema = _schema()
    with engine.connect() as conn:
        tokens = conn.execute(text(f"SELECT COUNT(*) FROM {schema}.tokens")).scalar() or 0
        series = conn.execute(text(f"SELECT COUNT(*) FROM {schema}.series")).scalar() or 0
        launchpads = conn.execute(
            text(f"SELECT COUNT(DISTINCT launchpad) FROM {schema}.tokens")
        ).scalar() or 0
        last = conn.execute(text(f"SELECT MAX(point_ts) FROM {schema}.series")).scalar()
    return {
        "status": "ok",
        "schema": schema,
        "tokens_discovered": int(tokens),
        "series_points": int(series),
        "launchpads": int(launchpads),
        "sources": ["extract"],
        "network": "solana",
        "last_synced": _iso(last),
        "checkpoints": list(CHECKPOINT_DAYS),
    }


def fetch_survival_stats(now: Optional[int] = None) -> list[dict[str, Any]]:
    now = now or int(time.time())
    tracked = _tracked(now=now)
    threshold = float(LIQUIDITY_THRESHOLD_USD)

    # discovered counts (all tokens, tracked or not) for context
    with engine.connect() as conn:
        discovered = {
            r[0]: int(r[1])
            for r in conn.execute(text(
                f"SELECT launchpad, COUNT(*) FROM {_schema()}.tokens GROUP BY launchpad"
            ))
        }

    by_lp: dict[str, list[dict[str, Any]]] = {}
    for t in tracked:
        by_lp.setdefault(t["launchpad"], []).append(t)

    out: list[dict[str, Any]] = []
    for lp, toks in by_lp.items():
        checkpoints = {d: _checkpoint_summary(toks, d) for d in CHECKPOINT_DAYS}
        d1, d7, d14, d30 = (checkpoints[d]["alive_pct"] for d in CHECKPOINT_DAYS)
        launched_24h = sum(1 for t in toks if now - t["created_ts"] <= DAY)
        graduated_24h = sum(
            1 for t in toks if t["grad_ts"] is not None and now - t["grad_ts"] <= DAY
        )
        d30_values = [t["liq"][30] for t in toks if t["liq"][30] is not None]
        out.append({
            "launchpad": lp,
            "pools_launched": discovered.get(lp, len(toks)),
            "token_count": len(toks),
            "launched_24h": launched_24h,
            "graduated_24h": graduated_24h,
            "volume_24h": None,
            "transactions_24h": None,
            "traders_24h": None,
            "survival_1d_pct": d1,
            "survival_7d_pct": d7,
            "survival_14d_pct": d14,
            "survival_30d_pct": d30,
            "pending_1d": checkpoints[1]["pending"],
            "pending_7d": checkpoints[7]["pending"],
            "pending_14d": checkpoints[14]["pending"],
            "pending_30d": checkpoints[30]["pending"],
            "liquidity_checkpoints": checkpoints,
            "median_liquidity_30d": round(median(d30_values), 2) if d30_values else None,
            "grade": _grade(d30, d7, d1),
            "threshold_usd": threshold,
        })
    out.sort(key=lambda r: r["token_count"], reverse=True)
    return out


def fetch_tokens(
    launchpad: Optional[str] = None,
    status: Optional[str] = None,
    alive_only: bool = False,
    died_within_24h: bool = False,
    graduated_only: bool = False,
    search: Optional[str] = None,
    sort: str = "peak_liquidity",
    order: str = "desc",
    page: int = 1,
    page_size: int = 50,
) -> tuple[list[dict[str, Any]], int]:
    now = int(time.time())
    rows = _tracked(launchpad=launchpad, now=now)

    def liq_now(r: dict[str, Any]) -> float:
        v = r["market_reserve"] if r["market_reserve"] is not None else r["current"]
        return float(v or 0.0)

    if status == "alive":
        # Mirrors the UI's display status: graduated, or alive and comfortably
        # above the threshold (low-but-alive is rendered as "fading").
        rows = [
            r for r in rows
            if r["graduated"]
            or (r["status"] == "alive" and liq_now(r) >= float(LIQUIDITY_THRESHOLD_USD) * 2)
        ]
    elif status == "fading":
        rows = [
            r for r in rows
            if not r["graduated"]
            and r["status"] != "dead"
            and (r["status"] != "alive" or liq_now(r) < float(LIQUIDITY_THRESHOLD_USD) * 2)
        ]
    elif status:
        rows = [r for r in rows if r["status"] == status]
    if alive_only:
        rows = [r for r in rows if r["status"] in ("alive", "graduated")]
    if graduated_only:
        rows = [r for r in rows if r["graduated"]]
    if died_within_24h:
        rows = [r for r in rows if r["status"] == "dead" and now - r["created_ts"] <= DAY]
    if search:
        q = search.lower()
        rows = [
            r for r in rows
            if q in r["mint"].lower()
            or q in (r.get("name") or "").lower()
            or q in (r.get("symbol") or "").lower()
        ]

    pre_sorted = sort in ("recent_liquid", "recent_liquid_default")
    priority_sorted = sort in ("priority", "mixed")
    if priority_sorted:
        # Default launchpad order: 30-60D, 60-90D, 90-200D, >200D cohorts that
        # held real D30 liquidity, then everything else. Newest breaks ties.
        def priority_key(r: dict[str, Any]) -> tuple[Any, ...]:
            age = now - r["created_ts"]
            d30 = r.get("liquidity_30d")
            tier = 4
            score = r.get("market_reserve")
            if score is None:
                score = r.get("current")
            if age >= 30 * DAY and d30 is not None and float(d30) >= 200.0:
                if age < 60 * DAY:
                    tier = 0
                elif age < 90 * DAY:
                    tier = 1
                elif age < 200 * DAY:
                    tier = 2
                else:
                    tier = 3
                score = d30
            missing = score is None
            return (tier, missing, -(float(score) if score is not None else 0.0),
                    -r["created_ts"])
        rows = sorted(rows, key=priority_key)
    if pre_sorted:
        # Hydrate the in-memory market snapshot for every candidate (no
        # network calls) so the live reserve is available before filtering.
        _apply_market(rows)
        rows = _recent_liquid_rows(rows, now, float(LIQUIDITY_THRESHOLD_USD))
    interleave = sort in ("interesting", "interleaved") and not launchpad
    if interleave:
        rows = _interleave_launchpads(rows)

    key_map = {
        "peak_liquidity": "peak",
        "peak_liquidity_usd": "peak",
        "peak": "peak",
        "current_liquidity": "market_reserve",
        "current": "market_reserve",
        "liquidity": "market_reserve",
        "market_cap": "market_cap",
        "market_cap_usd": "market_cap",
        "marketCap": "market_cap",
        "fdv": "fdv",
        "price": "market_price",
        "volume_24h": "volume_24h",
        "volume": "volume_24h",
        "trades_24h": "trades_24h",
        "trades": "trades_24h",
        "traders_24h": "traders_24h",
        "price_change_1h": "change_1h",
        "change_1h": "change_1h",
        "change1h": "change_1h",
        "price_change_6h": "change_6h",
        "change_6h": "change_6h",
        "change6h": "change_6h",
        "price_change_24h": "change_24h",
        "change_24h": "change_24h",
        "change24h": "change_24h",
        "drawdown_pct": "drawdown",
        "drawdown": "drawdown",
        "days_alive": "created_ts",
        "launch_time": "created_ts",
        "launchedAt": "created_ts",
        "status": "status",
        "symbol": "symbol",
        "name": "name",
        "interesting": "checkpoints_above_interesting",
        "checkpoints_above_interesting": "checkpoints_above_interesting",
        "liquidity_1d": "liquidity_1d",
        "liquidity_7d": "liquidity_7d",
        "liquidity_14d": "liquidity_14d",
        "liquidity_30d": "liquidity_30d",
        "liq1d": "liquidity_1d",
        "liq7d": "liquidity_7d",
        "liq14d": "liquidity_14d",
        "liq30d": "liquidity_30d",
    }
    key = key_map.get(sort, "peak")

    if not interleave and not pre_sorted and not priority_sorted:
        nonnull = [r for r in rows if _sort_value(r, key) is not None]
        nulls = [r for r in rows if _sort_value(r, key) is None]
        nonnull.sort(key=lambda r: _sort_value(r, key), reverse=(order == "desc"))
        rows = nonnull + nulls

    total = len(rows)
    start = max(0, (page - 1) * page_size)
    # Copy the visible rows: the cached `_tracked` dicts must not be mutated
    # with page-specific live market fields.
    page_rows = [dict(r) for r in rows[start:start + page_size]]

    # Serve whatever live-market snapshot is cached and warm the rest behind
    # the response. On a cold cache do one short, bounded fill first (one
    # batched request) so the first view is not blank, then never block again.
    hints = _pool_hints(page_rows)
    if hints and not market_cache.has_cache(hints):
        market_cache.ensure_page(hints, budget=1.5)
    _apply_market_derived(page_rows)
    market_cache.prefetch(hints, budget=5.0)

    out = []
    for r in page_rows:
        out.append({
            "token_address": r["mint"],
            "name": r.get("name") or r["mint"],
            "symbol": r.get("symbol") or r["mint"][:6],
            "image_url": r.get("image_url"),
            "logo_url": r.get("image_url"),
            "launchpad": r["launchpad"],
            "launch_time": _iso(r["created_ts"]),
            "current_liquidity": r["market_reserve"] if r["market_reserve"] is not None else r["current"],
            "market_reserve_usd": r["market_reserve"],
            "peak_liquidity": r["peak"],
            "drawdown_pct": r["drawdown"],
            "days_alive": round((now - r["created_ts"]) / DAY, 2),
            "market_cap": r["market_cap"],
            "market_cap_is_fdv": r["market_cap_is_fdv"],
            "fdv": r["fdv"],
            "price": r["market_price"],
            "volume_24h": r["volume_24h"],
            "trades_24h": r["trades_24h"],
            "traders_24h": r["traders_24h"],
            "price_change_1h": r["change_1h"],
            "price_change_6h": r["change_6h"],
            "price_change_24h": r["change_24h"],
            "market_updated_at": r["market_updated_at"],
            "status": r["status"],
            "graduated": r["graduated"],
            "survived_1d": r["survived"][1],
            "survived_7d": r["survived"][7],
            "survived_14d": r["survived"][14],
            "survived_30d": r["survived"][30],
            "liquidity_1d": r["liquidity_1d"],
            "liquidity_7d": r["liquidity_7d"],
            "liquidity_14d": r["liquidity_14d"],
            "liquidity_30d": r["liquidity_30d"],
            "checkpoints_above_interesting": r["checkpoints_above_interesting"],
            "interesting_threshold_usd": float(INTERESTING_LIQUIDITY_USD),
            "survival_1d_source": r["quality"] or "measured",
            "survival_7d_source": r["quality"] or "measured",
            "survival_30d_source": r["quality"] or "measured",
            "pool_count": 1,
            "died_within_24h": r["status"] == "dead" and now - r["created_ts"] <= DAY,
        })
    return out, total


def _series_rows(mint: str, launchpad: Optional[str] = None) -> list[dict[str, Any]]:
    sql = (
        f"SELECT launchpad, mint, point_ts, age_seconds, label, is_checkpoint, stage, "
        f"sol_reserve, token_reserve, quote_mint, sol_usd, liquidity_usd, last_trade_ts, "
        f"active, quality FROM {_schema()}.series WHERE mint = :mint"
    )
    params: dict[str, Any] = {"mint": mint}
    if launchpad:
        sql += " AND launchpad = :launchpad"
        params["launchpad"] = launchpad
    sql += " ORDER BY point_ts"
    with engine.connect() as conn:
        return [dict(r) for r in conn.execute(text(sql), params).mappings()]


_OHLCV_CLIENT = None
_OHLCV_CACHE: dict[tuple[str, int, int], tuple[float, list[list]]] = {}
_OHLCV_CACHE_TTL = 300.0
_OHLCV_LOCK = threading.Lock()


def _ohlcv_client():
    global _OHLCV_CLIENT
    with _OHLCV_LOCK:
        if _OHLCV_CLIENT is None:
            from .coingecko_client import CoingeckoClient
            _OHLCV_CLIENT = CoingeckoClient()
        return _OHLCV_CLIENT


def _ohlcv_pool(mint: str, launchpad: Optional[str] = None) -> tuple[Optional[str], Optional[int], Optional[str]]:
    """Resolve the CoinGecko pool and launch time for a token.

    A mint only has OHLCV if it has a real pool address: either the graduated
    pool stored on ``tokens.pool`` or a pool discovered in ``pools``. The
    bonding-curve account is not a CoinGecko pool and is never used here.
    """
    schema = _schema()
    params: dict[str, Any] = {"mint": mint}
    where = " WHERE t.mint = :mint"
    if launchpad:
        where += " AND t.launchpad = :launchpad"
        params["launchpad"] = launchpad
    sql = (
        f"SELECT t.pool, t.created_ts, t.launchpad FROM {schema}.tokens t"
        f"{where} ORDER BY t.created_ts NULLS LAST, t.launchpad LIMIT 1"
    )
    with engine.connect() as conn:
        row = conn.execute(text(sql), params).mappings().first()
    if not row:
        return None, None, None

    created = _int(row.get("created_ts"))
    pool = row.get("pool") or None
    lp = row.get("launchpad")
    if pool:
        return str(pool), created, lp

    pparams: dict[str, Any] = {"mint": mint}
    pwhere = " WHERE p.mint = :mint AND p.pool_address IS NOT NULL"
    if launchpad:
        pwhere += " AND p.launchpad = :launchpad"
        pparams["launchpad"] = launchpad
    psql = (
        f"SELECT p.pool_address FROM {schema}.pools p"
        f"{pwhere} ORDER BY p.created_ts NULLS LAST LIMIT 1"
    )
    try:
        with engine.connect() as conn:
            prow = conn.execute(text(psql), pparams).mappings().first()
    except (ProgrammingError, OperationalError):
        prow = None
    if prow and prow.get("pool_address"):
        return str(prow["pool_address"]), created, lp
    return None, created, lp


def fetch_token_ohlcv(mint: str, launchpad: Optional[str] = None,
                      days: int = 30) -> dict[str, Any]:
    """Fetch the first ``days`` of daily pool OHLCV for a token, on demand.

    No pool address means no CoinGecko request. Nothing is persisted.
    """
    days = max(1, min(int(days), 30))
    pool, created, _ = _ohlcv_pool(mint, launchpad)
    result: dict[str, Any] = {
        "available": bool(pool),
        "pool_address": pool,
        "launch_ts": created,
        "ohlcv": [],
    }
    if not pool or not created:
        return result

    before = min(int(time.time()), created + days * DAY)
    key = (pool, before, days)
    clock = time.monotonic()
    with _OHLCV_LOCK:
        hit = _OHLCV_CACHE.get(key)
    if hit and clock - hit[0] < _OHLCV_CACHE_TTL:
        result["ohlcv"] = hit[1]
        return result

    try:
        candles = _ohlcv_client().get_pool_ohlcv(
            pool,
            timeframe="day",
            aggregate=1,
            before_timestamp=before,
            limit=days,
            currency="usd",
            token="base",
        )
    except Exception:
        candles = []
    if candles:
        with _OHLCV_LOCK:
            _OHLCV_CACHE[key] = (clock, candles)
    result["available"] = bool(candles)
    result["ohlcv"] = candles
    return result


def _find_token_row(mint: str, launchpad: Optional[str] = None) -> Optional[dict[str, Any]]:
    schema = _schema()
    params = {"mint": mint}
    suffix = " WHERE t.mint = :mint"
    if launchpad:
        suffix += " AND t.launchpad = :launchpad"
        params["launchpad"] = launchpad
    suffix += " ORDER BY t.created_ts, t.launchpad LIMIT 1"
    last_error: Exception | None = None
    for with_meta in (True, False):
        sql = _token_sql(with_meta).format(schema=schema) + suffix
        try:
            with engine.connect() as conn:
                row = conn.execute(text(sql), params).mappings().first()
        except (ProgrammingError, OperationalError) as exc:
            last_error = exc
            if not with_meta:
                break
            continue
        if not row:
            return None
        raw = dict(row)
        # Serve cached market values immediately; a single token is a cheap
        # one-call fill, so wait briefly on a cold cache and warm behind.
        hints = {mint: raw.get("pool")}
        if not market_cache.has_cache([mint]):
            market_cache.ensure_page(hints, budget=2.0)
        _apply_market([raw])
        market_cache.prefetch(hints, budget=3.0)
        return raw
    raise last_error  # type: ignore[misc]


def _pool_view(t: dict[str, Any], series: list[dict[str, Any]]) -> dict[str, Any]:
    timeline = [
        {
            "t": round((s["age_seconds"] or 0) / 3600.0, 2),
            "timestamp": _iso(s["point_ts"]),
            "reserve_usd": s["liquidity_usd"],
            "sol_reserve": s["sol_reserve"],
            "stage": s["stage"],
            "last_trade_ts": _iso(s["last_trade_ts"]) if s["last_trade_ts"] else None,
            "active": s["active"],
            "source": s["quality"],
            "label": s["label"],
        }
        for s in series
        if s["liquidity_usd"] is not None
    ]
    return {
        "pool_address": t["pool"] or t["curve_account"] or t["mint"],
        "token_address": t["mint"],
        "launchpad": t["launchpad"],
        "pool_created_at": _iso(t["created_ts"]),
        "initial_reserve_usd": None,
        "reserve_usd_1d": t["liq"][1],
        "reserve_usd_7d": t["liq"][7],
        "reserve_usd_14d": t["liq"][14],
        "reserve_usd_30d": t["liq"][30],
        "survived_1d": t["survived"][1],
        "survived_7d": t["survived"][7],
        "survived_14d": t["survived"][14],
        "survived_30d": t["survived"][30],
        "survival_1d_source": t["quality"] or "measured",
        "survival_7d_source": t["quality"] or "measured",
        "survival_30d_source": t["quality"] or "measured",
        "h24_volume_usd_1d": None,
        "h24_volume_usd_7d": None,
        "h24_volume_usd_30d": None,
        "h24_tx_count_1d": None,
        "h24_tx_count_7d": None,
        "h24_tx_count_30d": None,
        "liquidity_threshold_usd": float(LIQUIDITY_THRESHOLD_USD),
        "volume_threshold_usd": None,
        "tx_count_threshold": None,
        "base_token_price_usd": None,
        "quote_token_price_usd": None,
        "timeline": timeline,
    }


def fetch_token_detail(mint: str, launchpad: Optional[str] = None) -> Optional[dict[str, Any]]:
    now = int(time.time())
    row = _find_token_row(mint, launchpad)
    if not row:
        return None
    t = _derive(row, now, float(LIQUIDITY_THRESHOLD_USD))
    series = _series_rows(mint, t["launchpad"])
    token = {
        "token_address": t["mint"],
        "name": t.get("name") or t["mint"],
        "symbol": t.get("symbol") or t["mint"][:6],
        "image_url": t.get("image_url"),
        "logo_url": t.get("image_url"),
        "launchpad": t["launchpad"],
        "launch_time": _iso(t["created_ts"]),
        "launch_week": _launch_week(t["created_ts"]),
        "first_pool_address": t["pool"] or t["curve_account"],
        "all_pool_addresses": [t["pool"] or t["curve_account"]],
        "quote_mint": t.get("quote_mint"),
        "graduated": t["graduated"],
        "grad_ts": _iso(t["grad_ts"]),
        "survived_1d": t["survived"][1],
        "survived_7d": t["survived"][7],
        "survived_14d": t["survived"][14],
        "survived_30d": t["survived"][30],
        "survival_1d_source": t["quality"] or "measured",
        "survival_7d_source": t["quality"] or "measured",
        "survival_30d_source": t["quality"] or "measured",
        "current_liquidity": t["market_reserve"] if t["market_reserve"] is not None else t["current"],
        "market_reserve_usd": t["market_reserve"],
        "peak_liquidity": t["peak"],
        "drawdown_pct": t["drawdown"],
        "days_alive": round((now - t["created_ts"]) / DAY, 2),
        "market_cap": t["market_cap"],
        "market_cap_is_fdv": t["market_cap_is_fdv"],
        "fdv": t["fdv"],
        "price": t["market_price"],
        "volume_24h": t["volume_24h"],
        "trades_24h": t["trades_24h"],
        "traders_24h": t["traders_24h"],
        "price_change_1h": t["change_1h"],
        "price_change_6h": t["change_6h"],
        "price_change_24h": t["change_24h"],
        "market_updated_at": t["market_updated_at"],
        "status": t["status"],
    }
    checkpoints = {}
    for day in CHECKPOINT_DAYS:
        reached = t["reached"][day]
        result = t["survived"][day]
        checkpoints[day] = {
            "status": ("pending" if not reached else "no_data" if result is None else "pass" if result else "fail"),
            "liquidity_usd": t["liq"][day] if reached else None,
            "threshold_usd": float(LIQUIDITY_THRESHOLD_USD),
            "due_at": _iso(t["created_ts"] + day * DAY),
        }
    ohlcv_pool, _, _ = _ohlcv_pool(mint, t["launchpad"])
    quote_mint = t.get("quote_mint")
    quote_symbol = _QUOTE_SYMBOLS.get(str(quote_mint)) if quote_mint else None
    if quote_mint and not quote_symbol:
        quote_symbol = str(quote_mint)[:4]
    pool_info = None
    if ohlcv_pool:
        base_symbol = token.get("symbol") or token["token_address"][:6]
        pool_info = {
            "address": ohlcv_pool,
            "pair": f"{base_symbol}/{quote_symbol or '?'}",
            "quote_mint": quote_mint,
            "quote_symbol": quote_symbol,
        }
    return {
        "token": token,
        "pools": [_pool_view(t, series)],
        "liquidity_checkpoints": checkpoints,
        "ohlcv": {"available": bool(ohlcv_pool), "pool_address": ohlcv_pool},
        "pool": pool_info,
        "quote_mint": quote_mint,
        "quote_symbol": quote_symbol,
    }


def fetch_pool_detail(address: str) -> Optional[dict[str, Any]]:
    schema = _schema()
    with engine.connect() as conn:
        row = conn.execute(
            text(
                f"SELECT mint FROM {schema}.tokens "
                f"WHERE pool = :addr OR curve_account = :addr LIMIT 1"
            ),
            {"addr": address},
        ).mappings().first()
    if not row:
        return None
    detail = fetch_token_detail(row["mint"])
    if not detail:
        return None
    pool = detail["pools"][0]
    return {"pool": pool, "timeline": pool["timeline"]}


def fetch_cohorts(launchpad: Optional[str] = None) -> list[dict[str, Any]]:
    now = int(time.time())
    rows = _tracked(launchpad=launchpad, now=now)

    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in rows:
        groups.setdefault((r["launchpad"], _launch_week(r["created_ts"])), []).append(r)

    out = []
    for (lp, wk), toks in sorted(groups.items()):
        size = len(toks)
        entry = {"launchpad": lp, "launch_week": wk, "cohort_size": size, "survival_curve": []}
        for day in CHECKPOINT_DAYS:
            summary = _checkpoint_summary(toks, day)
            mature = summary["pending"] == 0
            entry[f"survived_{day}d"] = summary["survived"]
            entry[f"mature_{day}d"] = mature
            entry["survival_curve"].append({**summary, "cohort_size": size, "mature": mature})
        out.append(entry)
    out.sort(key=lambda r: (r["launchpad"], r["launch_week"]))
    return out


def fetch_findings() -> list[dict[str, Any]]:
    now = int(time.time())
    rows = _tracked(now=now)
    threshold = float(LIQUIDITY_THRESHOLD_USD)
    findings: list[dict[str, Any]] = []

    reached30 = [t for t in rows if t["survived"][30] is not None]
    survived30 = [t for t in reached30 if t["survived"][30] is True]
    rate = _pct(len(survived30), len(reached30))
    if reached30:
        findings.append({
            "rule_name": "low_d30_survival",
            "title": "Overall D30 survival rate",
            "description": (
                f"{rate}% of tokens with a Day 30 measurement held at least "
                f"${threshold:,.0f} liquidity ({len(survived30)} of {len(reached30)})."
            ),
            "number": rate,
            "comparison": "alive at D30 vs measured at D30",
            "sample_size": len(reached30),
            "severity": "critical" if rate < 20 else "warning",
        })

    stats = [s for s in fetch_survival_stats(now=now) if s["survival_30d_pct"] is not None]
    if len(stats) >= 3:
        pcts = [s["survival_30d_pct"] for s in stats]
        med = median(pcts)
        top = max(stats, key=lambda s: abs(s["survival_30d_pct"] - med))
        direction = "above" if top["survival_30d_pct"] >= med else "below"
        findings.append({
            "rule_name": "launchpad_outlier",
            "title": "Launchpad D30 survival outlier",
            "description": (
                f"{top['launchpad']} is the D30 survival outlier at "
                f"{top['survival_30d_pct']}%, {abs(top['survival_30d_pct'] - med):.1f} "
                f"points {direction} the median of {med:.1f}%."
            ),
            "number": top["survival_30d_pct"],
            "comparison": f"{direction} median ({med:.1f}%)",
            "sample_size": len(stats),
            "severity": "warning",
        })

    by_lp: dict[str, list[dict[str, Any]]] = {}
    for t in rows:
        by_lp.setdefault(t["launchpad"], []).append(t)
    if by_lp:
        lp, toks = max(by_lp.items(), key=lambda kv: sum(1 for t in kv[1] if t["graduated"]) / len(kv[1]))
        grads = sum(1 for t in toks if t["graduated"])
        findings.append({
            "rule_name": "graduation_rate_outlier",
            "title": "Graduation rate outlier",
            "description": (
                f"{lp} has the highest graduation rate at {_pct(grads, len(toks))}% "
                f"({grads} of {len(toks)} tracked tokens)."
            ),
            "number": _pct(grads, len(toks)),
            "comparison": "graduated vs tracked, per launchpad",
            "sample_size": len(toks),
            "severity": "info",
        })

    surv = [t["peak"] for t in rows if t["survived"][30] is True and t["peak"]]
    dead = [t["peak"] for t in rows if t["survived"][30] is False and t["peak"]]
    if surv and dead:
        ms, md = median(surv), median(dead)
        ratio = round(ms / md, 2) if md else 0.0
        findings.append({
            "rule_name": "early_signal_liquidity",
            "title": "Early signal: survivor vs dead peak liquidity",
            "description": (
                f"D30 survivors peak at a median of ${ms:,.0f} liquidity vs "
                f"${md:,.0f} for dead tokens — a {ratio}x early-strength gap."
            ),
            "number": ratio,
            "comparison": "median peak liquidity, survivors vs dead",
            "sample_size": len(surv) + len(dead),
            "severity": "info",
        })

    grad_alive = [t for t in reached30 if t["graduated"]]
    non_grad_reached = [t for t in reached30 if not t["graduated"]]
    if grad_alive and non_grad_reached:
        g_rate = _pct(
            sum(1 for t in grad_alive if t["survived"][30] is True), len(grad_alive)
        )
        ng_rate = _pct(
            sum(1 for t in non_grad_reached if t["survived"][30] is True),
            len(non_grad_reached),
        )
        findings.append({
            "rule_name": "graduation_signal",
            "title": "Graduation as a D30 signal",
            "description": (
                f"Graduated tokens hold D30 liquidity at {g_rate}% vs {ng_rate}% for "
                f"non-graduates — a {round(g_rate - ng_rate, 1)} point gap."
            ),
            "number": g_rate,
            "comparison": "graduated vs non-graduated D30 survival",
            "sample_size": len(grad_alive) + len(non_grad_reached),
            "severity": "info",
        })

    for f in findings:
        f.setdefault("created_at", _iso(now))
    return findings


_INSIGHT_CACHE: dict[int, tuple[tuple[Any, ...], dict[str, Any]]] = {}


def _insight_signature(period: int) -> tuple[Any, ...]:
    """Cheap fingerprint of the source rows for one checkpoint.

    The cache is reused while this fingerprint is unchanged, so the full
    snapshot is only recomputed when the extraction data actually changes.
    """
    schema = _schema()
    with engine.connect() as conn:
        row = conn.execute(
            text(f"""
SELECT COUNT(*), MAX(point_ts), MAX(last_trade_ts),
       COALESCE(SUM(sol_reserve), 0),
       SUM(CASE WHEN active THEN 1 ELSE 0 END)
FROM {schema}.series
WHERE label = :label AND quality = 'measured'
"""),
            {"label": f"{period}d"},
        ).first()
    return tuple(row) if row is not None else ()


def fetch_insight(period: int = 7) -> dict[str, Any]:
    """Per-token liquidity survival snapshot for one checkpoint.

    Returns active measured tokens at ``period`` days, grouped by launchpad, so
    the Insight page can filter by a SOL reserve threshold client-side without
    re-querying. Inactive tokens are counted in the launchpad totals but not
    sent individually, which keeps the payload small.
    """
    period = int(period)
    if period not in CHECKPOINT_DAYS:
        raise ValueError(f"period must be one of {CHECKPOINT_DAYS}")

    signature: Optional[tuple[Any, ...]] = None
    try:
        signature = _insight_signature(period)
    except (ProgrammingError, OperationalError):
        signature = None

    if signature is not None:
        cached = _INSIGHT_CACHE.get(period)
        if cached and cached[0] == signature:
            return cached[1]

    schema = _schema()
    label = f"{period}d"

    last_error: Exception | None = None
    # Progressively drop the metadata join if that table does not exist yet.
    for with_meta in (True, False):
        meta_fields = (
            "m.symbol, m.name, m.image_url"
            if with_meta else
            "NULL AS symbol, NULL AS name, NULL AS image_url"
        )
        meta_join = (
            f"LEFT JOIN {schema}.token_meta m "
            "ON m.launchpad = s.launchpad AND m.mint = s.mint"
            if with_meta else ""
        )
        sql = f"""
SELECT s.launchpad, s.mint, s.sol_reserve, s.liquidity_usd, s.point_ts, s.active,
       t.status, {meta_fields}
FROM {schema}.series s
JOIN {schema}.tokens t
  ON t.launchpad = s.launchpad AND t.mint = s.mint
{meta_join}
WHERE s.label = :label
  AND s.quality = 'measured'
  AND s.sol_reserve IS NOT NULL
ORDER BY s.launchpad, s.sol_reserve DESC NULLS LAST
"""
        try:
            with engine.connect() as conn:
                rows = [dict(r) for r in conn.execute(text(sql), {"label": label}).mappings()]
        except (ProgrammingError, OperationalError) as exc:
            last_error = exc
            if not with_meta:
                break
            continue

        launchpads: dict[str, dict[str, Any]] = {}
        asof: Optional[int] = None
        for r in rows:
            lp = r["launchpad"]
            entry = launchpads.setdefault(lp, {
                "launchpad": lp,
                "name": lp.replace("-", " ").replace(".", " ").title(),
                "total": 0,
                "graduated": 0,
                "never_funded": 0,
                "tokens": [],
            })
            symbol = r.get("symbol")
            status = r.get("status")
            sol = _flt(r.get("sol_reserve")) or 0.0
            entry["total"] += 1
            if status == "graduated":
                entry["graduated"] += 1
            elif status == "never_funded":
                entry["never_funded"] += 1
            if bool(r.get("active")):
                entry["tokens"].append({
                    "mint": r["mint"],
                    "symbol": symbol or r["mint"][:6],
                    "name": r.get("name"),
                    "image_url": r.get("image_url"),
                    "sol_reserve": round(sol, 6),
                    "liquidity_usd": _flt(r.get("liquidity_usd")),
                    "active": True,
                    "status": status,
                })
            ts = _int(r.get("point_ts"))
            if ts is not None and (asof is None or ts > asof):
                asof = ts

        result = {
            "period": period,
            "checkpoints": list(CHECKPOINT_DAYS),
            "asof": _iso(asof),
            "launchpads": sorted(
                launchpads.values(), key=lambda x: x["total"], reverse=True
            ),
        }
        if signature is not None:
            _INSIGHT_CACHE[period] = (signature, result)
        return result
    raise last_error  # type: ignore[misc]


def overview() -> dict[str, Any]:
    now = int(time.time())
    stats = fetch_survival_stats(now=now)
    launchpads = []
    for i, s in enumerate(stats, start=1):
        launched = s["pools_launched"]
        d30 = s["survival_30d_pct"]
        launchpads.append({
            "id": s["launchpad"],
            "name": s["launchpad"].replace("-", " ").replace(".", " ").title(),
            "short": s["launchpad"][:4].upper(),
            "rank": i,
            "launched": launched,
            "graduated": s["token_count"],
            "launched24h": s["launched_24h"],
            "graduated24h": s["graduated_24h"],
            "volume24h": s["volume_24h"],
            "transactions24h": s["transactions_24h"],
            "traders24h": s["traders_24h"],
            "d1": s["survival_1d_pct"],
            "d7": s["survival_7d_pct"],
            "d14": s["survival_14d_pct"],
            "d30": d30,
            "liquidity_checkpoints": s["liquidity_checkpoints"],
            "pendingD30": s["pending_30d"] > 0,
            "status": (
                "no_data" if d30 is None else "rugged" if d30 < 10 else "alive"
            ),
        })
    return {
        "period": 30,
        "launchpads": launchpads,
        "threshold_usd": float(LIQUIDITY_THRESHOLD_USD),
        "asof": health().get("last_synced") or _iso(now),
    }

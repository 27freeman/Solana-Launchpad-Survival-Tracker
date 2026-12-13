"""In-memory cache for live CoinGecko market data.

The token list needs current price / liquidity / volume / trades / 1h-6h-24h
change. That data is *not* persisted: it is fetched from CoinGecko's pool
endpoints and kept in this process only.

Design
------
* Keyed by token mint. Only tokens with a known pool address are cached; a
  launchpad curve (``curve_account``) is not a CoinGecko pool, so those tokens
  simply render blank market cells instead of triggering pointless calls.
* ``pools/multi`` is batched 30 pools per request (CoinGecko's hard limit).
* A background thread keeps the cache warm for every tracked token that has a
  pool, refreshing entries older than ``MARKET_CACHE_TTL_SECONDS``.
* Reads never hit the network and keep serving the last snapshot if a refresh
  fails, so the UI stays responsive.

Nothing here writes to Postgres.
"""

from __future__ import annotations

import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError, wait
from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy import text
from sqlalchemy.exc import OperationalError, ProgrammingError

from .config import COINGECKO_API_KEY, NETWORK
from .coingecko_client import CoingeckoClient
from .database import engine

BATCH_SIZE = 30                                     # CoinGecko hard limit
_SUFFIX = f"{NETWORK}_"
_SCHEMA_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

TTL_SECONDS = float(os.getenv("MARKET_CACHE_TTL_SECONDS", "600"))
NEGATIVE_TTL_SECONDS = float(os.getenv("MARKET_CACHE_NEGATIVE_TTL_SECONDS", "600"))
REFRESH_INTERVAL_SECONDS = float(os.getenv("MARKET_REFRESH_INTERVAL_SECONDS", "60"))

_LOCK = threading.RLock()
_FETCH_LOCK = threading.Lock()
_PAGE_WORKERS = 3
_PAGE_EXECUTOR = ThreadPoolExecutor(max_workers=_PAGE_WORKERS, thread_name_prefix="market-page")
_PAGE_SLOTS = threading.BoundedSemaphore(_PAGE_WORKERS)
_CACHE: dict[str, dict[str, Any]] = {}
_EXPIRY: dict[str, float] = {}
_RESOLVED: dict[str, str] = {}
_RESOLVING: set[str] = set()
_CLIENT: Optional[CoingeckoClient] = None
_THREAD: Optional[threading.Thread] = None


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def _schema() -> str:
    raw = os.getenv("EXTRACT_SCHEMA", "extract").strip() or "extract"
    if not _SCHEMA_RE.match(raw):
        raise ValueError(f"invalid EXTRACT_SCHEMA: {raw!r}")
    return raw


def _num(value: Any) -> Optional[float]:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _int(value: Any) -> Optional[int]:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _rel_mint(entry: dict, key: str) -> Optional[str]:
    raw = (((entry.get("relationships") or {}).get(key) or {}).get("data") or {}).get("id")
    if not isinstance(raw, str):
        return None
    return raw[len(_SUFFIX):] if raw.startswith(_SUFFIX) else raw


def _client() -> CoingeckoClient:
    global _CLIENT
    if _CLIENT is None:
        _CLIENT = CoingeckoClient()
    return _CLIENT


def parse_pool(entry: dict, mint: str) -> Optional[dict[str, Any]]:
    """Map a CoinGecko pool object to the market fields for ``mint``."""
    if not isinstance(entry, dict):
        return None
    attrs = entry.get("attributes") or {}
    base, quote = _rel_mint(entry, "base_token"), _rel_mint(entry, "quote_token")
    if base == mint:
        price = attrs.get("base_token_price_usd")
    elif quote == mint:
        price = attrs.get("quote_token_price_usd")
    else:
        return None

    tx = (attrs.get("transactions") or {}).get("h24") or {}
    changes = attrs.get("price_change_percentage") or {}
    buys, sells = _int(tx.get("buys")), _int(tx.get("sells"))
    trades = buys + sells if buys is not None and sells is not None else None

    return {
        "pool_address": attrs.get("address"),
        "price_usd": _num(price),
        "reserve_usd": _num(attrs.get("reserve_in_usd")),
        "market_cap_usd": _num(attrs.get("market_cap_usd")),
        "fdv_usd": _num(attrs.get("fdv_usd")),
        "volume_24h": _num((attrs.get("volume_usd") or {}).get("h24")),
        "trades_24h": trades,
        "buys_24h": buys,
        "sells_24h": sells,
        "traders_24h": _int(tx.get("unique_traders")),
        "change_1h": _num(changes.get("h1")),
        "change_6h": _num(changes.get("h6")),
        "change_24h": _num(changes.get("h24")),
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }


def _fetch_pools(pools: list[str]) -> dict[str, dict]:
    if not pools:
        return {}
    try:
        payload = _client()._get(
            f"/onchain/networks/{NETWORK}/pools/multi/" + ",".join(pools)
        )
    except Exception:
        return {}
    out: dict[str, dict] = {}
    for entry in (payload.get("data") or []) if isinstance(payload, dict) else []:
        address = (entry.get("attributes") or {}).get("address")
        if address:
            out[address] = entry
    return out


# ---------------------------------------------------------------------------
# cache access
# ---------------------------------------------------------------------------

def get(mint: str) -> Optional[dict[str, Any]]:
    """Return the last snapshot for ``mint`` even if it has gone stale."""
    with _LOCK:
        data = _CACHE.get(mint)
        return dict(data) if data else None


def snapshot(mints) -> dict[str, dict[str, Any]]:
    """Return the last snapshot for each cached mint (stale is still useful)."""
    with _LOCK:
        return {m: dict(_CACHE[m]) for m in mints if m in _CACHE}


def _fill_pools(needed: dict[str, str], deadline: Optional[float]) -> None:
    """Fetch ``{mint: pool}`` through ``pools/multi`` in batches."""
    by_pool: dict[str, list[str]] = {}
    for mint, pool in needed.items():
        by_pool.setdefault(pool, []).append(mint)

    pools = list(by_pool)
    for start in range(0, len(pools), BATCH_SIZE):
        if deadline is not None and time.time() >= deadline:
            return
        chunk = pools[start:start + BATCH_SIZE]
        entries = _fetch_pools(chunk)
        got = time.time()
        with _LOCK:
            for pool in chunk:
                entry = entries.get(pool)
                for mint in by_pool[pool]:
                    parsed = parse_pool(entry, mint) if entry else None
                    if parsed:
                        _CACHE[mint] = parsed
                        _EXPIRY[mint] = got + TTL_SECONDS
                    elif mint not in _CACHE:
                        # Remember the miss briefly to avoid refetch storms.
                        _EXPIRY[mint] = got + NEGATIVE_TTL_SECONDS


def resolve(mint: str) -> Optional[str]:
    """Resolve a token's deepest pool via ``/tokens/{mint}/pools``."""
    with _LOCK:
        cached = _RESOLVED.get(mint)
        if cached:
            return cached
        if mint in _RESOLVING:
            return None
        _RESOLVING.add(mint)
    try:
        payload = _client()._get(
            f"/onchain/networks/{NETWORK}/tokens/{mint}/pools", params={"page": 1}
        )
        best: Optional[dict[str, Any]] = None
        best_reserve = -1.0
        for entry in (payload.get("data") or []) if isinstance(payload, dict) else []:
            parsed = parse_pool(entry, mint)
            if not parsed:
                continue
            reserve = parsed.get("reserve_usd") or 0.0
            if reserve > best_reserve:
                best, best_reserve = parsed, reserve
        if best:
            address = best.get("pool_address") or ""
            with _LOCK:
                _CACHE[mint] = best
                _EXPIRY[mint] = time.time() + TTL_SECONDS
                if address:
                    _RESOLVED[mint] = address
            return address or None
    except Exception:
        with _LOCK:
            if mint not in _CACHE:
                _EXPIRY[mint] = time.time() + NEGATIVE_TTL_SECONDS
        return None
    finally:
        with _LOCK:
            _RESOLVING.discard(mint)
    with _LOCK:
        if mint not in _CACHE:
            _EXPIRY[mint] = time.time() + NEGATIVE_TTL_SECONDS
    return None


def _resolve_many(mints: list[str], deadline: Optional[float], workers: int = 4) -> None:
    now = time.time()
    with _LOCK:
        pending = [
            m for m in mints
            if m and m not in _RESOLVED and _EXPIRY.get(m, 0) < now
        ]
    if not pending:
        return
    if deadline is not None and time.time() >= deadline:
        return
    ex = ThreadPoolExecutor(max_workers=workers)
    try:
        futures = [ex.submit(resolve, m) for m in pending]
        timeout = None if deadline is None else max(0, deadline - time.time())
        wait(futures, timeout=timeout)
    finally:
        # Drop queued lookups. Keep the worker slot until in-flight calls finish
        # so timed-out pages cannot spawn unbounded CoinGecko requests.
        ex.shutdown(wait=True, cancel_futures=True)


def ensure_page(pool_hints: dict[str, Optional[str]], budget: float = 5.0) -> None:
    """Return on time even when an upstream request is still running."""
    if not pool_hints or budget <= 0 or not COINGECKO_API_KEY:
        return
    if not _PAGE_SLOTS.acquire(blocking=False):
        return
    deadline = time.time() + budget
    try:
        future = _PAGE_EXECUTOR.submit(_fill_page, pool_hints, deadline)
    except RuntimeError:
        _PAGE_SLOTS.release()
        return
    future.add_done_callback(lambda _: _PAGE_SLOTS.release())
    try:
        future.result(timeout=max(0, deadline - time.time()))
    except TimeoutError:
        # Keep serving cached data while the in-flight request finishes.
        pass


def prefetch(pool_hints: dict[str, Optional[str]], budget: float = 5.0) -> None:
    """Schedule a page fill without waiting for it.

    List and detail endpoints use this so a cold live-market cache never
    blocks the response. Cached values are served immediately; the background
    fill is available to the next request.
    """
    if not pool_hints or not COINGECKO_API_KEY:
        return
    if not _PAGE_SLOTS.acquire(blocking=False):
        return
    deadline = time.time() + max(0.5, budget)
    try:
        future = _PAGE_EXECUTOR.submit(_fill_page, pool_hints, deadline)
    except RuntimeError:
        _PAGE_SLOTS.release()
        return
    future.add_done_callback(lambda _: _PAGE_SLOTS.release())


def _fill_page(pool_hints: dict[str, Optional[str]], deadline: float) -> None:
    now = time.time()

    known: dict[str, str] = {}
    unknown: list[str] = []
    with _LOCK:
        for mint, pool in pool_hints.items():
            if not mint or _EXPIRY.get(mint, 0) >= now:
                continue
            pool = pool or _RESOLVED.get(mint)
            if pool:
                known[mint] = pool
            else:
                unknown.append(mint)

    if known and _FETCH_LOCK.acquire(blocking=False):
        try:
            _fill_pools(known, deadline)
        finally:
            _FETCH_LOCK.release()

    if unknown:
        _resolve_many(unknown, deadline)


def ensure(pool_hints: dict[str, Optional[str]]) -> None:
    """Blocking fill used by the background refresher."""
    hints = {m: p for m, p in (pool_hints or {}).items() if m and p}
    if not hints:
        return
    now = time.time()
    with _LOCK:
        needed = {m: p for m, p in hints.items() if _EXPIRY.get(m, 0) < now}
    if not needed:
        return
    with _FETCH_LOCK:
        _fill_pools(needed, None)


# ---------------------------------------------------------------------------
# background refresher
# ---------------------------------------------------------------------------

def _tracked_pairs() -> tuple[dict[str, str], list[str]]:
    schema = _schema()
    base = (
        f"FROM {schema}.tokens t "
        f"JOIN (SELECT DISTINCT launchpad, mint FROM {schema}.series) s "
        f"ON s.launchpad = t.launchpad AND s.mint = t.mint "
    )
    try:
        with engine.connect() as conn:
            pools = {
                r[0]: r[1]
                for r in conn.execute(text(
                    f"SELECT DISTINCT t.mint, t.pool {base} WHERE t.pool IS NOT NULL"
                ))
            }
            missing = [
                r[0]
                for r in conn.execute(text(
                    f"SELECT DISTINCT t.mint {base} WHERE t.pool IS NULL"
                ))
            ]
        return pools, missing
    except (ProgrammingError, OperationalError):
        return {}, []


def _loop() -> None:
    # First pass: known pools (cheap, batched). Then spend the rest of each
    # cycle resolving tokens that had no stored pool.
    while True:
        try:
            pools, missing = _tracked_pairs()
            if pools:
                ensure(pools)
            if missing:
                now = time.time()
                with _LOCK:
                    todo = [
                        m for m in missing
                        if m not in _RESOLVED and _EXPIRY.get(m, 0) < now
                    ]
                if todo:
                    _resolve_many(todo[:400], time.time() + 120.0, workers=6)
        except Exception:
            pass
        time.sleep(max(15.0, REFRESH_INTERVAL_SECONDS))


def start() -> None:
    """Start the background refresher once (no-op without an API key)."""
    global _THREAD
    if _THREAD and _THREAD.is_alive():
        return
    if not COINGECKO_API_KEY:
        return
    _THREAD = threading.Thread(target=_loop, name="market-cache", daemon=True)
    _THREAD.start()

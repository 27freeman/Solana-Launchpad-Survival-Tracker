"""CoinGecko onchain API client (Pro or free Demo plan).

Endpoints used:
  GET /onchain/networks/solana/dexes                      -> launchpad ids + names
  GET /onchain/pools/megafilter?networks=solana&...       -> pool discovery
  GET /onchain/networks/solana/pools/{address}            -> pool details / current reserve
  GET /onchain/networks/solana/pools/{address}/liquidity_events -> add/remove events
  GET /onchain/networks/solana/pools/{address}/ohlcv/hour -> price/volume candles
  GET /simple/price?ids=solana&vs_currencies=usd          -> SOL/USD price

The key header and host follow COINGECKO_PLAN (pro or demo); requests are
paced with REQUEST_DELAY_SECONDS and retried on 429.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import requests

from .config import (
    COINGECKO_API_KEY,
    COINGECKO_API_KEY_HEADER,
    COINGECKO_BASE_URL,
    NETWORK,
    REQUEST_DELAY_SECONDS,
)


class CoingeckoClient:
    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        delay: Optional[float] = None,
    ):
        self.api_key = api_key or COINGECKO_API_KEY
        self.base_url = base_url or COINGECKO_BASE_URL
        self.delay = delay if delay is not None else REQUEST_DELAY_SECONDS
        self.session = requests.Session()
        self.session.headers.update(
            {
                COINGECKO_API_KEY_HEADER: self.api_key,
                "Accept": "application/json",
            }
        )

    # ------------------------------------------------------------------ #
    # internal
    # ------------------------------------------------------------------ #
    def _get(self, path: str, params: Optional[Dict[str, Any]] = None) -> Any:
        url = f"{self.base_url}{path}"
        last: Optional[Exception] = None
        for attempt in range(3):
            resp = self.session.get(url, params=params, timeout=30)
            if resp.status_code == 429:
                last = requests.HTTPError(
                    f"GET {path} rate limited: {resp.text[:200]}", response=resp
                )
                time.sleep(1.5 * (attempt + 1))
                continue
            resp.raise_for_status()
            time.sleep(self.delay)
            return resp.json()
        raise last  # type: ignore[misc]

    @staticmethod
    def _parse_ts(value: Any) -> Optional[datetime]:
        if value is None:
            return None
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(value, tz=timezone.utc)
        if isinstance(value, str):
            try:
                return datetime.fromisoformat(value.replace("Z", "+00:00"))
            except ValueError:
                return None
        return None

    # ------------------------------------------------------------------ #
    # public API
    # ------------------------------------------------------------------ #
    def get_dexes(self) -> List[Dict[str, Any]]:
        """Return the list of Solana launchpad / dex entries (ids + names).

        Real shape: data[].{id, attributes:{name}}
        """
        data = self._get(f"/onchain/networks/{NETWORK}/dexes") or []
        items = data if isinstance(data, list) else (data.get("data") or [])
        out: List[Dict[str, Any]] = []
        for entry in items:
            if not isinstance(entry, dict):
                continue
            dex_id = entry.get("id")
            attributes = entry.get("attributes") or {}
            name = attributes.get("name") or dex_id
            if dex_id:
                out.append({"id": str(dex_id), "name": str(name)})
        return out

    def discover_pools(
        self,
        page: int = 1,
        sort: str = "pool_created_at_desc",
        include: str = "dex",
    ) -> Dict[str, Any]:
        """Page through the CoinGecko megafilter for Solana pools."""
        params = {
            "networks": NETWORK,
            "sort": sort,
            "include": include,
            "page": page,
        }
        return self._get("/onchain/pools/megafilter", params=params) or {}

    def get_tokens_multi(self, addresses: List[str]) -> List[Dict[str, Any]]:
        """Batch token metadata (name/symbol) for up to 30 addresses.

        Real shape: {data:[{id, type:"token", attributes:{address,name,symbol,
        image_url, ...}}]}
        """
        addresses = [a for a in (addresses or []) if a]
        if not addresses:
            return []
        path = f"/onchain/networks/{NETWORK}/tokens/multi/" + ",".join(addresses)
        data = self._get(path) or {}
        items = data.get("data") if isinstance(data, dict) else data
        out: List[Dict[str, Any]] = []
        for entry in items or []:
            if not isinstance(entry, dict):
                continue
            attributes = entry.get("attributes") or {}
            address = attributes.get("address")
            if not address:
                entry_id = entry.get("id")
                if isinstance(entry_id, str):
                    address = entry_id[len("solana_"):] if entry_id.startswith("solana_") else entry_id
            if not address:
                continue

            def _num(value):
                try:
                    return float(value) if value is not None else None
                except (TypeError, ValueError):
                    return None

            volume = (attributes.get("volume_usd") or {}).get("h24")
            out.append(
                {
                    "address": str(address),
                    "name": attributes.get("name"),
                    "symbol": attributes.get("symbol"),
                    "image_url": attributes.get("image_url"),
                    # Token-level market data: one call covers up to 30 mints,
                    # including those with no stored pool address.
                    "price_usd": _num(attributes.get("price_usd")),
                    "reserve_usd": _num(attributes.get("total_reserve_in_usd")),
                    "market_cap_usd": _num(attributes.get("market_cap_usd")),
                    "fdv_usd": _num(attributes.get("fdv_usd")),
                    "volume_24h": _num(volume),
                }
            )
        return out

    def get_pools_multi(self, addresses: List[str]) -> List[Dict[str, Any]]:
        """Batch pool details (24h volume/transactions) for up to 30 addresses."""
        addresses = [a for a in (addresses or []) if a]
        if not addresses:
            return []
        path = f"/onchain/networks/{NETWORK}/pools/multi/" + ",".join(addresses)
        data = self._get(path) or {}
        items = data.get("data") if isinstance(data, dict) else data
        out: List[Dict[str, Any]] = []
        for entry in items or []:
            if not isinstance(entry, dict):
                continue
            attributes = entry.get("attributes") or {}
            address = attributes.get("address")
            if not address:
                entry_id = entry.get("id")
                if isinstance(entry_id, str):
                    address = entry_id[len("solana_"):] if entry_id.startswith("solana_") else entry_id
            if not address:
                continue
            volume = (attributes.get("volume_usd") or {}).get("h24")
            h24 = (attributes.get("transactions") or {}).get("h24") or {}
            price = attributes.get("base_token_price_usd")
            changes = attributes.get("price_change_percentage") or {}

            def _num(value):
                try:
                    return float(value) if value is not None else None
                except (TypeError, ValueError):
                    return None

            out.append(
                {
                    "address": str(address),
                    "volume_24h": float(volume) if volume is not None else None,
                    "traders_24h": int(h24.get("unique_traders", 0) or 0) if h24 else None,
                    "transactions_24h": (
                        int(h24.get("buys", 0) or 0) + int(h24.get("sells", 0) or 0)
                    ) if h24 else None,
                    "price_usd": _num(price),
                    "price_change_1h": _num(changes.get("h1")),
                    "price_change_2h": _num(changes.get("h2")),
                    "price_change_6h": _num(changes.get("h6")),
                    "price_change_24h": _num(changes.get("h24")),
                }
            )
        return out

    def get_pool_details(self, pool_address: str) -> Dict[str, Any]:
        """Fetch a single pool's current details (incl. reserve_in_usd)."""
        return self._get(f"/onchain/networks/{NETWORK}/pools/{pool_address}") or {}

    def get_pool_created_at_and_reserve(self, pool_address: str) -> Dict[str, Any]:
        """Alias for get_pool_details (current snapshot)."""
        return self.get_pool_details(pool_address)

    def get_liquidity_events(self, pool_address: str) -> List[Dict[str, Any]]:
        """Return add/remove liquidity events for a pool.

        Real shape: a list of events, or a dict with an error (400 for launchpads
        not covered, e.g. pump-fun) — callers must handle both.
        """
        data = self._get(
            f"/onchain/networks/{NETWORK}/pools/{pool_address}/liquidity_events"
        )
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            for key in ("data", "events", "liquidity_events"):
                if isinstance(data.get(key), list):
                    return data[key]
        # Not covered (400) or empty -> caller falls back to Helius.
        return []

    def get_pool_ohlcv(
        self,
        pool_address: str,
        timeframe: str = "hour",
        aggregate: Optional[int] = None,
        before_timestamp: Optional[int] = None,
        limit: Optional[int] = None,
        currency: str = "usd",
        token: Optional[str] = None,
    ) -> List[list]:
        """Return OHLCV candles [[timestamp, open, high, low, close, volume], ...].

        Real shape: {data: {attributes: {ohlcv_list: [[ts, o, h, l, c, v], ...]}}}
        timestamps are unix seconds. ``token`` is ``base`` or ``quote``.
        """
        params: Dict[str, Any] = {}
        if aggregate is not None:
            params["aggregate"] = aggregate
        if before_timestamp is not None:
            params["before_timestamp"] = int(before_timestamp)
        if limit is not None:
            params["limit"] = int(limit)
        if currency:
            params["currency"] = currency
        if token:
            params["token"] = token
        data = self._get(
            f"/onchain/networks/{NETWORK}/pools/{pool_address}/ohlcv/{timeframe}",
            params=params or None,
        )
        ohlcv_list: List[list] = []
        if isinstance(data, dict):
            attrs = data.get("attributes")
            if not attrs and isinstance(data.get("data"), dict):
                attrs = data["data"].get("attributes") or {}
            ohlcv_list = (attrs or {}).get("ohlcv_list") or []
        elif isinstance(data, list):
            ohlcv_list = data
        cleaned: List[list] = []
        for c in ohlcv_list:
            if isinstance(c, (list, tuple)) and len(c) >= 6:
                cleaned.append([c[0], c[1], c[2], c[3], c[4], c[5]])
        return cleaned

    def get_sol_price_usd(self) -> float:
        """Fetch the current SOL/USD price (used for Helius lamport conversion)."""
        data = self._get(
            "/simple/price",
            params={"ids": "solana", "vs_currencies": "usd"},
        ) or {}
        try:
            return float(data.get("solana", {}).get("usd", 0) or 0)
        except (TypeError, ValueError):
            return 0.0

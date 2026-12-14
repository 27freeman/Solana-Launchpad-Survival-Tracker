"""Environment configuration with validation (Tombstone backend).

Copy ``backend/src/.env.example`` to ``backend/src/.env`` and fill in your own
values. Never commit real API keys to version control.
"""

from __future__ import annotations

import os
from pathlib import Path
from dotenv import load_dotenv

# One env file for the whole project: <repo>/.env. Legacy backend paths are
# kept as fallbacks (and for the Docker image, where env vars are injected).
# Existing environment variables always win (load_dotenv never overrides them).
_HERE = Path(__file__).resolve()
_SRC = _HERE.parents[1]           # backend/src
# Prefer the repo root even when the project is nested; in the container
# (code at /app) there is no repo root, so fall back to /app/.env.
_ROOT = next((p for p in _HERE.parents if (p / "backend" / "src").is_dir()), None)
_candidates = ([_ROOT / ".env"] if _ROOT else []) + [
    _SRC / ".env", _SRC / "app" / ".env",
]
for candidate in _candidates:
    if candidate.exists():
        load_dotenv(candidate, override=False)

# ---------------------------------------------------------------------------
# CoinGecko (core onchain data source)
# ---------------------------------------------------------------------------
# COINGECKO_PLAN=demo uses the free Demo key on api.coingecko.com with the
# x-cg-demo-api-key header. COINGECKO_PLAN=pro uses the paid key on
# pro-api.coingecko.com with x-cg-pro-api-key. When COINGECKO_PLAN is set it
# also selects the matching host, so a stale COINGECKO_BASE_URL in .env cannot
# point a Demo key at the Pro host (or the other way round).
COINGECKO_API_KEY: str = os.getenv("COINGECKO_API_KEY", "")
_plan_env: str = os.getenv("COINGECKO_PLAN", "").strip().lower()
COINGECKO_PLAN: str = _plan_env if _plan_env in {"demo", "pro"} else "pro"
_PLAN_BASE_URL: str = (
    "https://api.coingecko.com/api/v3"
    if COINGECKO_PLAN == "demo"
    else "https://pro-api.coingecko.com/api/v3"
)
COINGECKO_BASE_URL: str = (
    _PLAN_BASE_URL if _plan_env in {"demo", "pro"}
    else os.getenv("COINGECKO_BASE_URL", _PLAN_BASE_URL)
)
COINGECKO_API_KEY_HEADER: str = os.getenv("COINGECKO_API_KEY_HEADER", "") or (
    "x-cg-demo-api-key" if COINGECKO_PLAN == "demo" else "x-cg-pro-api-key"
)

# The Demo plan has a monthly credit cap, so background polling is off by
# default and page fills resolve only a few unknown pools per request.
MARKET_CACHE_BACKGROUND: bool = os.getenv(
    "MARKET_CACHE_BACKGROUND", "0" if COINGECKO_PLAN == "demo" else "1"
).strip().lower() not in {"0", "false", "no", "off"}
MARKET_CACHE_MAX_RESOLVE: int = int(os.getenv(
    "MARKET_CACHE_MAX_RESOLVE", "10" if COINGECKO_PLAN == "demo" else "0"
))

# ---------------------------------------------------------------------------
# Helius (Solana transactions / fallback liquidity tracking)
# ---------------------------------------------------------------------------
HELIUS_API_KEY: str = os.getenv("HELIUS_API_KEY", "")
HELIUS_BASE_URL: str = os.getenv("HELIUS_BASE_URL", "https://api.helius.xyz/v0")

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
DATABASE_URL: str = os.getenv("DATABASE_URL", "sqlite:///./survival.db")

# ---------------------------------------------------------------------------
# Survival checkpoints: D1, D7, D30 (all three are required)
# ---------------------------------------------------------------------------
NETWORK: str = "solana"
DAYS_1: int = 1
DAYS_7: int = 7
DAYS_30: int = 30

# ---------------------------------------------------------------------------
# "Alive at day N" definition (tunable via sliders; defaults from observed data)
# A pool is alive at day N when its best pool meets ALL of:
#   minimum liquidity  AND  24h volume  AND  24h transaction count
# ---------------------------------------------------------------------------
LIQUIDITY_THRESHOLD_USD: float = float(os.getenv("LIQUIDITY_THRESHOLD_USD", "500"))
# A token is "interesting" when it still has liquidity above this value at a
# checkpoint (1d/7d/14d/30d). Used to prioritise the token list.
INTERESTING_LIQUIDITY_USD: float = float(os.getenv("INTERESTING_LIQUIDITY_USD", "5000"))
VOLUME_THRESHOLD_USD: float = float(os.getenv("VOLUME_THRESHOLD_USD", "100"))
TX_COUNT_THRESHOLD: int = int(os.getenv("TX_COUNT_THRESHOLD", "5"))

# Graduation detection: a token is "graduated" once it appears on a launchpad
# other than its origin (e.g. pump.fun -> Raydium migration), or its best pool's
# current reserve exceeds this value.
GRADUATION_RESERVE_USD: float = float(os.getenv("GRADUATION_RESERVE_USD", "50000"))

# ---------------------------------------------------------------------------
# Pipeline configuration
# ---------------------------------------------------------------------------
DISCOVER_HOURS_BACK: int = int(os.getenv("DISCOVER_HOURS_BACK", "2400"))
BACKFILL_DAYS_MIN: int = int(os.getenv("BACKFILL_DAYS_MIN", "31"))
BACKFILL_DAYS_MAX: int = int(os.getenv("BACKFILL_DAYS_MAX", "60"))
REQUEST_DELAY_SECONDS: float = float(os.getenv("REQUEST_DELAY_SECONDS", "0.3"))

# Launchpads that support the CoinGecko liquidity_events endpoint.
# Confirmed working: PumpSwap + Meteora DAMM v2. pump-fun is attempted, then
# Helius is used as the fallback for every other launchpad.
_CG_EVENTS_DEFAULT = "pump-fun,pumpswap,meteora-damm-v2"
CG_EVENTS_LAUNCHPADS: set[str] = {
    s.strip() for s in os.getenv("CG_EVENTS_LAUNCHPADS", _CG_EVENTS_DEFAULT).split(",") if s.strip()
}

# Placeholder sentinel values that indicate a key has not been configured.
PLACEHOLDER_PREFIXES = (
    "your_",
    "placeholder",
    "changeme",
    "your_cg_pro_api_key_here",
    "your_helius_api_key_here",
)


def is_placeholder(value: str) -> bool:
    v = (value or "").strip().lower()
    return not v or any(v.startswith(p) for p in PLACEHOLDER_PREFIXES)


def validate_config() -> list[str]:
    """Return a list of missing/placeholder config keys (empty = OK)."""
    missing: list[str] = []
    if is_placeholder(COINGECKO_API_KEY):
        missing.append("COINGECKO_API_KEY")
    if is_placeholder(HELIUS_API_KEY):
        missing.append("HELIUS_API_KEY")
    if is_placeholder(DATABASE_URL) or DATABASE_URL.startswith(
        "postgresql://postgres:password@localhost"
    ):
        missing.append("DATABASE_URL (set a real Supabase/Postgres connection string)")
    return missing

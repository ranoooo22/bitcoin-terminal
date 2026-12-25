"""Market data jobs, run by aggregator.py. Each job writes its own JSON file; a failure in one
never stops the others.

- probe: which exchange and data APIs answer from the GitHub runner (US IPs: Binance and Bybit
  often block them) -> probe.json. Diagnostic only, not shown as market data. Refreshed hourly.
"""
import json
import time
import traceback
from datetime import datetime, timezone

import requests

HTTP_HEADERS = {"User-Agent": "Mozilla/5.0"}
REQUEST_TIMEOUT = 20  # seconds; every request has one, so a hung server cannot stall the run

PROBE_FILE = "probe.json"
PROBE_REFRESH_HOURS = 1
# one cheap public GET per API that later stages may use from the workflow
PROBE_TARGETS = {
    "okx": "https://www.okx.com/api/v5/market/index-tickers?instId=BTC-USD",
    "binance_spot": "https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT",
    "binance_futures": "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
    "bybit": "https://api.bybit.com/v5/market/tickers?category=spot&symbol=BTCUSDT",
    "coinbase_exchange": "https://api.exchange.coinbase.com/products/BTC-USD/ticker",
    "yahoo_chart": "https://query1.finance.yahoo.com/v8/finance/chart/BTC=F?interval=1h&range=1d",
    "mempool_space": "https://mempool.space/api/v1/fees/recommended",
    "defillama_stablecoins": "https://stablecoins.llama.fi/stablecoins?includePrices=false",
}


# ---------------------------------------------------------------- helpers

def utc_now_str():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))


def data_age_hours(path):
    """Age from the file's own generated_utc field (git checkouts reset file timestamps)."""
    try:
        stamp = datetime.strptime(read_json(path, {})["generated_utc"], "%Y-%m-%d %H:%M")
        return (datetime.now(timezone.utc) - stamp.replace(tzinfo=timezone.utc)).total_seconds() / 3600
    except (KeyError, TypeError, ValueError):
        return float("inf")


# ---------------------------------------------------------------- probe

def update_probe():
    if data_age_hours(PROBE_FILE) < PROBE_REFRESH_HOURS:
        return "skipped (fresh)"
    results = {}
    for name, url in PROBE_TARGETS.items():
        t0 = time.time()
        try:
            res = requests.get(url, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
            results[name] = {"http": res.status_code, "ms": round((time.time() - t0) * 1000)}
        except requests.RequestException as ex:
            results[name] = {"http": None, "error": type(ex).__name__}
    write_json(PROBE_FILE, {"generated_utc": utc_now_str(), "note": "HTTP status of one public GET from the GitHub runner",
                            "results": results})
    summary = ", ".join(f"{k} {v.get('http') or v.get('error')}" for k, v in results.items())
    print(f"Probe: {summary}")
    return "ok"


# ---------------------------------------------------------------- runner

JOBS = (update_probe,)


def run_job(job):
    """Run one job; return {"ok": bool, "info" or "error": str, "seconds": float}. Never raises."""
    t0 = time.time()
    try:
        result = {"ok": True, "info": job() or "ok"}
    except Exception as ex:  # one broken job must not stop the others
        traceback.print_exc()
        print(f"::error::{job.__name__} failed: {ex}")
        result = {"ok": False, "error": f"{type(ex).__name__}: {ex}"[:300]}
    result["seconds"] = round(time.time() - t0, 1)
    return result


def run_all():
    """Run every market data job; return {job_name: run_job() result}."""
    return {job.__name__.removeprefix("update_"): run_job(job) for job in JOBS}

"""Derivatives data of OKX's USDT perpetual swaps: BTC-USDT-SWAP -> derivs.json,
ETH-USDT-SWAP -> derivs_eth.json (same layout; amounts in the file's coin, BTC or ETH).

Run by aggregator.py every 10 minutes. Raw exchange numbers only, each with its timestamp.

- Hourly series (OKX "Rubik" statistics; not callable from a browser, no CORS):
    oi      open interest                      [ts, coin, USD]
    taker   taker (market order) volume        [ts, sell coin, buy coin]
    ls_acc  long/short ratio of accounts       [ts, ratio]
    ls_top  long/short ratio of top traders' positions (top 5% by margin)  [ts, ratio]
  OKX keeps about 30 days; the file keeps HOURLY_KEEP_DAYS and builds up history from there.
  The newest hour is still running: it is overwritten on every run.
- Funding: settled rates every 8 h [ts, rate], plus the current period's estimate.
- Liquidations: OKX publishes filled liquidation orders for about 24 hours, newest first, 100 per
  request (at busy times 100 cover only minutes). Every run pages back to where the last run
  stopped, so nothing is lost while runs are less than ~24 h apart. Stored as hourly totals
  [ts, long n, long coin, long USD, short n, short coin, short USD] plus the largest ones of the
  last 24 h. A long liquidation is a forced sell (side "sell"), a short liquidation a forced buy.
  USD value = size x bankruptcy price (the price the order was filled at is not published).
"""
import time

import requests

from extras import HTTP_HEADERS, REQUEST_TIMEOUT, read_json, utc_now_str, write_json

OKX = "https://www.okx.com/api/v5"
# ct_val: coin per contract (checked: /public/instruments ctVal 0.01 ctValCcy BTC; ctVal 0.1 ctValCcy ETH)
ASSETS = {
    "BTC": {"inst": "BTC-USDT-SWAP", "uly": "BTC-USDT", "ct_val": 0.01, "file": "derivs.json"},
    "ETH": {"inst": "ETH-USDT-SWAP", "uly": "ETH-USDT", "ct_val": 0.1, "file": "derivs_eth.json"},
}
VERSION = 1

HOURLY_KEEP_DAYS = 30
HOURLY_MAX_PAGES = 8   # 100 hours per page: 8 pages reach OKX's ~30 days on the first run
RUBIK_GAP_S = 0.45     # Rubik: 5 requests per 2 s
FUNDING_KEEP = 270     # settlements (90 days)
LIQ_KEEP_DAYS = 30
LIQ_FIRST_RUN_HOURS = 24
LIQ_MAX_PAGES = 150    # 15'000 orders per run: covers a very busy day after a pause
LIQ_OVERLAP_MS = 120_000  # re-read the last 2 minutes; duplicates are dropped by key
LIQ_LARGEST = 10

def hourly_series(inst):
    return {
        # name: (path, row -> stored row)
        "oi": (f"/rubik/stat/contracts/open-interest-history?instId={inst}&period=1H",
               lambda r: [int(r[0]), round(float(r[2]), 2), round(float(r[3]))]),
        "taker": (f"/rubik/stat/taker-volume-contract?instId={inst}&period=1H&unit=0",
                  lambda r: [int(r[0]), round(float(r[1]), 3), round(float(r[2]), 3)]),
        "ls_acc": (f"/rubik/stat/contracts/long-short-account-ratio-contract?instId={inst}&period=1H",
                   lambda r: [int(r[0]), round(float(r[1]), 4)]),
        "ls_top": (f"/rubik/stat/contracts/long-short-position-ratio-contract-top-trader?instId={inst}&period=1H",
                   lambda r: [int(r[0]), round(float(r[1]), 4)]),
    }


def okx_get(path, params=None):
    res = requests.get(OKX + path, params=params, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
    res.raise_for_status()
    j = res.json()
    if j.get("code") != "0":
        raise RuntimeError(f"OKX {path.split('?')[0]}: code {j.get('code')} {j.get('msg')}")
    return j.get("data") or []


def merge_rows(old, new, keep_from):
    """Rows keyed by ts (first column); new values win (the running hour changes)."""
    by_ts = {r[0]: r for r in old}
    by_ts.update({r[0]: r for r in new})
    return [by_ts[t] for t in sorted(by_ts) if t >= keep_from]


def update_hourly(a, data, now_ms):
    keep_from = now_ms - HOURLY_KEEP_DAYS * 86_400_000
    notes = []
    for name, (path, conv) in hourly_series(a["inst"]).items():
        old = data.get(name) or []
        last = old[-1][0] if old else keep_from
        fetched, end = [], None
        for _ in range(HOURLY_MAX_PAGES):
            rows = okx_get(path + "&limit=100" + (f"&end={end}" if end else ""))
            time.sleep(RUBIK_GAP_S)
            if not rows:
                break
            fetched += [conv(r) for r in rows]
            oldest = min(int(r[0]) for r in rows)
            if oldest <= last or oldest <= keep_from:
                break
            end = oldest
        data[name] = merge_rows(old, fetched, keep_from)
        notes.append(f"{name} {len(data[name])}h")
    return ", ".join(notes)


def update_funding(a, data):
    hist = okx_get("/public/funding-rate-history", {"instId": a["inst"], "limit": 100})
    rows = [[int(r["fundingTime"]), float(r["realizedRate"] or r["fundingRate"])] for r in hist]
    data["funding"] = merge_rows(data.get("funding") or [], rows, 0)[-FUNDING_KEEP:]
    cur = okx_get("/public/funding-rate", {"instId": a["inst"]})[0]
    data["funding_now"] = {"rate": float(cur["fundingRate"]), "funding_time": int(cur["fundingTime"]),
                           "next_time": int(cur["nextFundingTime"] or 0) or None}
    oi = okx_get("/public/open-interest", {"instType": "SWAP", "instId": a["inst"]})[0]
    # qty: open interest in the coin (BTC or ETH)
    data["oi_now"] = {"ts": int(oi["ts"]), "qty": round(float(oi["oiCcy"]), 2), "usd": round(float(oi["oiUsd"]))}


def liq_key(x):
    return f"{x['ts']}|{x['side']}|{x['sz']}|{x['bkPx']}"


def update_liquidations(a, data, now_ms):
    cursor = data.get("liq_cursor") or {}
    since = cursor.get("ts") or now_ms - LIQ_FIRST_RUN_HOURS * 3_600_000
    known = set(cursor.get("keys") or [])
    new, after, prev_after, complete = [], None, None, False
    for _ in range(LIQ_MAX_PAGES):
        params = {"instType": "SWAP", "uly": a["uly"], "state": "filled", "limit": 100}
        if after:
            params["after"] = after
        d = okx_get("/public/liquidation-orders", params)
        details = d[0]["details"] if d else []
        if not details:
            complete = True  # reached the end of what OKX keeps
            break
        for x in details:
            t = int(x["ts"])
            k = liq_key(x)
            if t >= since - LIQ_OVERLAP_MS and k not in known:
                known.add(k)
                new.append(x)
        oldest = min(int(x["ts"]) for x in details)
        if oldest < since - LIQ_OVERLAP_MS:
            complete = True
            break
        # "after" is exclusive: +1 ms re-reads orders sharing the oldest timestamp (dropped by key);
        # if a whole page shares one timestamp, step past it to avoid a loop
        after = oldest + 1 if oldest + 1 != prev_after else oldest
        prev_after = after
        time.sleep(0.12)

    # hourly totals
    buckets = {r[0]: r for r in data.get("liq") or []}
    largest = [r for r in data.get("liq_largest") or [] if r[0] >= now_ms - 86_400_000]
    for x in new:
        t = int(x["ts"])
        btc = float(x["sz"]) * a["ct_val"]  # in the coin (BTC or ETH)
        usd = btc * float(x["bkPx"])
        h = t // 3_600_000 * 3_600_000
        b = buckets.setdefault(h, [h, 0, 0.0, 0.0, 0, 0.0, 0.0])
        i = 1 if x["side"] == "sell" else 4  # sell = long position liquidated
        b[i] += 1
        b[i + 1] = round(b[i + 1] + btc, 4)
        b[i + 2] = round(b[i + 2] + usd)
        if t >= now_ms - 86_400_000:
            largest.append([t, "long" if x["side"] == "sell" else "short", round(btc, 4), round(usd), float(x["bkPx"])])
    keep_from = now_ms - LIQ_KEEP_DAYS * 86_400_000
    data["liq"] = [buckets[h] for h in sorted(buckets) if h >= keep_from]
    data["liq_largest"] = sorted(largest, key=lambda r: -r[3])[:LIQ_LARGEST]

    newest = max([int(x["ts"]) for x in new] + [since])
    data["liq_cursor"] = {"ts": newest, "keys": sorted(k for k in known if int(k.split("|")[0]) >= newest - LIQ_OVERLAP_MS)}
    if "liq_since" not in data:
        data["liq_since"] = since  # collection start: the page shows totals only from here
    gaps = [g for g in data.get("liq_gaps") or [] if g[1] >= keep_from]
    if not complete:
        # page limit hit: orders between the last run and the oldest one fetched now are missing
        gaps.append([since, min(int(x["ts"]) for x in new) if new else now_ms])
        print("::warning::liquidations: page limit reached, some orders since the last run are missing")
    data["liq_gaps"] = gaps
    return f"{len(new)} new liquidations" + ("" if complete else " (page limit hit)")


def update_derivs(coin="BTC"):
    a = ASSETS[coin]
    now_ms = int(time.time() * 1000)
    data = read_json(a["file"], {})
    if data.get("version") != VERSION:
        data = {}
    errors, info = [], []
    for name, step in (("hourly", lambda: update_hourly(a, data, now_ms)), ("funding", lambda: update_funding(a, data)),
                       ("liquidations", lambda: update_liquidations(a, data, now_ms))):
        try:
            info.append(step() or name)
        except Exception as ex:  # keep the other parts and the old data of this one
            print(f"::error::derivs {coin} {name}: {type(ex).__name__}: {ex}")
            errors.append(f"{name}: {type(ex).__name__}: {ex}"[:200])
    data.update({"version": VERSION, "generated_utc": utc_now_str(), "coin": coin, "inst": a["inst"], "ct_val": a["ct_val"],
                 "errors": errors})
    write_json(a["file"], data)
    summary = "; ".join(i for i in info if i)
    print(f"Derivs {coin}: {summary}")
    if errors:
        raise RuntimeError("; ".join(errors))
    return summary


def update_derivs_eth():
    return update_derivs("ETH")

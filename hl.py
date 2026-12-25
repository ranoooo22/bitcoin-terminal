"""Hyperliquid BTC positions and their exact liquidation prices -> hl_liq.json (+ hl_wallets.json).

Hyperliquid is an on-chain perpetual exchange: every account's positions, entry prices and
liquidation prices are public. There is no request that lists all positions, so this job builds
a list of wallets that trade BTC and asks for each wallet's positions, using only the documented
public API (https://api.hyperliquid.xyz/info and the trades WebSocket):

- While a run scans, it listens to the public BTC trade stream; every trade names its buyer's and
  seller's wallet. New wallets are added to hl_wallets.json (one address per line).
- Each run first refreshes every wallet that held BTC last time, then wallets not checked yet,
  then the oldest checks, within SCAN_BUDGET_S at most MAX_RPS requests per second.
- hl_wallets.json keeps each wallet's last check and BTC position. It stays out of the repo (the
  workflow keeps it in the Actions cache), so no public list of wallets is built up here.
- hl_liq.json, read by the page, holds the BTC positions found (without addresses) and the
  coverage: the found position size compared with Hyperliquid's total BTC open interest.
  Coverage is never 100%: wallets that did not trade BTC since the list was started are unknown.

Liquidation prices come from Hyperliquid itself. For cross-margin accounts they depend on the
account's other positions and move when traders add or withdraw margin.
"""
import json
import threading
import time

import requests

from extras import HTTP_HEADERS, REQUEST_TIMEOUT, read_json, utc_now_str, write_json

INFO = "https://api.hyperliquid.xyz/info"
WS_URL = "wss://api.hyperliquid.xyz/ws"
COIN = "BTC"
OUT_FILE = "hl_liq.json"
WALLETS_FILE = "hl_wallets.json"
VERSION = 1

SCAN_BUDGET_S = 150    # scanning time per run (the workflow runs every 10 minutes)
MAX_RPS = 6            # requests per second (each position request has weight 2)
LISTEN_MAX_S = 150     # trade stream listening, in parallel to the scan
MAX_WALLETS = 60_000   # oldest-seen wallets without a BTC position are dropped beyond this


def info(session, body):
    for attempt in range(3):
        res = session.post(INFO, json=body, timeout=REQUEST_TIMEOUT)
        if res.status_code == 429:
            time.sleep(5 * (attempt + 1))
            continue
        res.raise_for_status()
        return res.json()
    raise RuntimeError("Hyperliquid: rate limited (429) three times")


class TradeListener(threading.Thread):
    """Collects wallet addresses from the public BTC trade stream until stopped."""

    def __init__(self):
        super().__init__(daemon=True)
        self.users, self.trades, self.error = set(), 0, None
        self._stop = threading.Event()

    def run(self):
        try:
            import websocket  # websocket-client
            ws = websocket.create_connection(WS_URL, timeout=10)
            ws.send(json.dumps({"method": "subscribe", "subscription": {"type": "trades", "coin": COIN}}))
            t0 = time.time()
            while not self._stop.is_set() and time.time() - t0 < LISTEN_MAX_S:
                try:
                    msg = json.loads(ws.recv())
                except websocket.WebSocketTimeoutException:
                    continue
                if msg.get("channel") == "trades":
                    for t in msg.get("data", []):
                        self.trades += 1
                        self.users.update(u.lower() for u in t.get("users", []))
            ws.close()
        except Exception as ex:  # the scan still runs on the known wallets
            self.error = f"{type(ex).__name__}: {ex}"

    def stop(self):
        self._stop.set()


def load_wallets():
    """{address: [last_checked_ms, holds BTC 0/1, first_seen_ms, position or null]}
    position: [side, BTC, entry price, liquidation price, leverage, margin type]"""
    raw = read_json(WALLETS_FILE, {})
    return raw.get("wallets", {}) if isinstance(raw, dict) else {}


def save_wallets(wallets):
    lines = [f'"{a}":{json.dumps(v, separators=(",", ":"))}' for a, v in sorted(wallets.items())]
    with open(WALLETS_FILE, "w", encoding="utf-8") as f:
        f.write('{"note":"public Hyperliquid wallets seen in BTC trades: [last checked ms, holds BTC, first seen ms, '
                'BTC position: side, size, entry, liquidation price, leverage, margin type]","wallets":{\n')
        f.write(",\n".join(lines))
        f.write("\n}}\n")


def update_hl():
    now_ms = int(time.time() * 1000)
    session = requests.Session()
    session.headers.update(HTTP_HEADERS)

    meta, ctxs = info(session, {"type": "metaAndAssetCtxs"})
    i = [a["name"] for a in meta["universe"]].index(COIN)
    ctx = ctxs[i]
    oi_btc, mark = float(ctx["openInterest"]), float(ctx["markPx"])

    wallets = load_wallets()
    listener = TradeListener()
    listener.start()
    t_start = time.time()

    # holders first (oldest check first), alternating with wallets never checked; then the rest
    holders = sorted((a for a, v in wallets.items() if v[1]), key=lambda a: wallets[a][0])
    fresh = [a for a, v in wallets.items() if not v[0]]
    rest = sorted((a for a, v in wallets.items() if v[0] and not v[1]), key=lambda a: wallets[a][0])
    done, errors, n = set(), 0, 0
    next_slot = time.time()
    while time.time() - t_start < SCAN_BUDGET_S:
        for u in list(listener.users):  # wallets that just traded BTC
            if u not in wallets:
                wallets[u] = [0, 0, now_ms, None]
                fresh.append(u)
        if holders and (n % 2 == 0 or not fresh):
            addr = holders.pop(0)
        elif fresh:
            addr = fresh.pop(0)
        elif rest:
            addr = rest.pop(0)
        else:
            time.sleep(1)
            continue
        if addr in done:
            continue
        n += 1
        wait = next_slot - time.time()
        if wait > 0:
            time.sleep(wait)
        next_slot = time.time() + 1 / MAX_RPS
        try:
            st = info(session, {"type": "clearinghouseState", "user": addr})
        except Exception:
            errors += 1
            if errors > 20:
                break
            continue
        done.add(addr)
        pos = None
        for ap in st.get("assetPositions", []):
            p = ap.get("position", {})
            if p.get("coin") == COIN and float(p.get("szi") or 0) != 0:
                szi = float(p["szi"])
                lev = p.get("leverage") or {}
                pos = ["long" if szi > 0 else "short", round(abs(szi), 5), float(p["entryPx"]),
                       float(p["liquidationPx"]) if p.get("liquidationPx") else None, lev.get("value"), lev.get("type")]
        w = wallets.setdefault(addr, [0, 0, now_ms, None])
        w[0], w[1], w[3] = int(time.time() * 1000), 1 if pos else 0, pos
    listener.stop()
    listener.join(timeout=15)
    for u in listener.users:
        wallets.setdefault(u, [0, 0, now_ms, None])

    # keep the list bounded: drop the oldest-seen wallets that hold no BTC
    if len(wallets) > MAX_WALLETS:
        drop = sorted((a for a, v in wallets.items() if not v[1]), key=lambda a: wallets[a][2])[: len(wallets) - MAX_WALLETS]
        for a in drop:
            del wallets[a]

    # positions checked within the last 2 hours count; older ones are stale
    fresh_from = now_ms - 2 * 3_600_000
    pos = [v[3] + [v[0]] for v in wallets.values() if v[1] and v[3] and v[0] >= fresh_from]
    pos.sort(key=lambda p: -p[1])
    found = sum(p[1] for p in pos)
    longs = sum(p[1] for p in pos if p[0] == "long")
    holders_total = sum(1 for v in wallets.values() if v[1])
    out = {
        "version": VERSION, "generated_utc": utc_now_str(), "coin": COIN,
        "mark": mark, "oi_btc": oi_btc,
        # open interest counts one side (total longs = total shorts): coverage = found / 2 / OI
        "coverage": round(found / 2 / oi_btc, 4) if oi_btc else None,
        "found_btc": round(found, 2), "found_long_btc": round(longs, 2), "found_short_btc": round(found - longs, 2),
        "wallets_known": len(wallets), "wallets_checked_this_run": len(done),
        "holders_stale": holders_total - len(pos),
        "stream": {"trades": listener.trades, "wallets": len(listener.users), "error": listener.error},
        # [side, BTC, entry, liquidation price, leverage, margin type, checked ms]
        "positions": pos,
    }
    save_wallets(wallets)
    write_json(OUT_FILE, out)
    summary = (f"{len(pos)} BTC positions, coverage {(out['coverage'] or 0) * 100:.1f}% of OI, "
               f"{len(done)} wallets checked, {len(wallets)} known, stream {listener.trades} trades")
    print(f"Hyperliquid: {summary}" + (f", stream error {listener.error}" if listener.error else ""))
    if not done:
        raise RuntimeError(f"no wallet checked (stream: {listener.error or 'ok'})")
    return summary

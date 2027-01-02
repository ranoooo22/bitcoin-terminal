"""Hyperliquid BTC and ETH positions and their exact liquidation prices
-> hl_liq.json (BTC), hl_liq_eth.json (ETH), plus hl_wallets.json (kept out of the repo).

Hyperliquid is an on-chain perpetual exchange: every account's positions, entry prices and
liquidation prices are public. There is no request that lists all positions, so this job builds
a list of wallets that trade BTC or ETH and asks for each wallet's positions, using only the
documented public API (https://api.hyperliquid.xyz/info and the trades WebSocket):

- While a run scans, it listens to the public BTC and ETH trade streams; every trade names its
  buyer's and seller's wallet. New wallets are added to the list.
- One position request returns all of a wallet's positions, so BTC and ETH come from the same scan.
  Each run refreshes wallets that held BTC or ETH last time (oldest check first), alternating with
  wallets not checked yet, then the oldest checks, within SCAN_BUDGET_S at most MAX_RPS requests/s.
- hl_wallets.json keeps each wallet's last check and positions. It stays out of the repo (the
  workflow keeps it in the Actions cache), so no public list of wallets is built up here.
- hl_liq*.json, read by the page, hold the positions found (without addresses) whose liquidation
  price is within OUT_RANGE of the price, and the coverage: all positions found compared with
  Hyperliquid's total open interest of that coin. Coverage is never 100%: wallets that did not
  trade BTC or ETH since the list was started are unknown.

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
COINS = {"BTC": "hl_liq.json", "ETH": "hl_liq_eth.json"}
WALLETS_FILE = "hl_wallets.json"
VERSION = 1

SCAN_BUDGET_S = 210    # scanning time per run (the workflow runs every 10 minutes)
MAX_RPS = 6            # requests per second (each position request has weight 2)
LISTEN_MAX_S = 210     # trade stream listening, in parallel to the scan
MAX_WALLETS = 80_000   # oldest-seen wallets without a position are dropped beyond this
STALE_H = 3            # positions not re-checked within this many hours are left out
OUT_RANGE = 0.3        # positions in the public file: liquidation price within ±30% of the price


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
    """Collects wallet addresses from the public trade streams until stopped."""

    def __init__(self):
        super().__init__(daemon=True)
        self.users, self.trades, self.error = set(), {c: 0 for c in COINS}, None
        self._halt = threading.Event()

    def run(self):
        try:
            import websocket  # websocket-client
            ws = websocket.create_connection(WS_URL, timeout=10)
            for coin in COINS:
                ws.send(json.dumps({"method": "subscribe", "subscription": {"type": "trades", "coin": coin}}))
            t0 = time.time()
            while not self._halt.is_set() and time.time() - t0 < LISTEN_MAX_S:
                try:
                    msg = json.loads(ws.recv())
                except websocket.WebSocketTimeoutException:
                    continue
                if msg.get("channel") == "trades":
                    for t in msg.get("data", []):
                        if t.get("coin") in self.trades:
                            self.trades[t["coin"]] += 1
                        self.users.update(u.lower() for u in t.get("users", []))
            ws.close()
        except Exception as ex:  # the scan still runs on the known wallets
            self.error = f"{type(ex).__name__}: {ex}"

    def stop(self):
        self._halt.set()


def load_wallets():
    """{address: [last_checked_ms, holds BTC or ETH 0/1, first_seen_ms, {coin: position} or null]}
    position: [side, size in the coin, entry price, liquidation price, leverage, margin type]"""
    raw = read_json(WALLETS_FILE, {})
    wallets = raw.get("wallets", {}) if isinstance(raw, dict) else {}
    for v in wallets.values():  # earlier layout: the BTC position as a plain list
        if isinstance(v[3], list):
            v[3] = {"BTC": v[3]}
    return wallets


def save_wallets(wallets):
    lines = [f'"{a}":{json.dumps(v, separators=(",", ":"))}' for a, v in sorted(wallets.items())]
    with open(WALLETS_FILE, "w", encoding="utf-8") as f:
        f.write('{"note":"public Hyperliquid wallets seen in BTC/ETH trades: [last checked ms, holds BTC or ETH, first seen ms, '
                '{coin: [side, size, entry, liquidation price, leverage, margin type]}]","wallets":{\n')
        f.write(",\n".join(lines))
        f.write("\n}}\n")


def update_hl():
    now_ms = int(time.time() * 1000)
    session = requests.Session()
    session.headers.update(HTTP_HEADERS)

    meta, ctxs = info(session, {"type": "metaAndAssetCtxs"})
    names = [a["name"] for a in meta["universe"]]
    market = {c: {"oi": float(ctxs[names.index(c)]["openInterest"]), "mark": float(ctxs[names.index(c)]["markPx"])} for c in COINS}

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
        for u in list(listener.users):  # wallets that just traded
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
        pos = {}
        for ap in st.get("assetPositions", []):
            p = ap.get("position", {})
            if p.get("coin") in COINS and float(p.get("szi") or 0) != 0:
                szi = float(p["szi"])
                lev = p.get("leverage") or {}
                pos[p["coin"]] = ["long" if szi > 0 else "short", round(abs(szi), 5), float(p["entryPx"]),
                                  round(float(p["liquidationPx"]), 2) if p.get("liquidationPx") else None,
                                  lev.get("value"), lev.get("type")]
        w = wallets.setdefault(addr, [0, 0, now_ms, None])
        w[0], w[1], w[3] = int(time.time() * 1000), 1 if pos else 0, pos or None
    listener.stop()
    listener.join(timeout=15)
    for u in listener.users:
        wallets.setdefault(u, [0, 0, now_ms, None])

    # keep the list bounded: drop the oldest-seen wallets that hold nothing
    if len(wallets) > MAX_WALLETS:
        drop = sorted((a for a, v in wallets.items() if not v[1]), key=lambda a: wallets[a][2])[: len(wallets) - MAX_WALLETS]
        for a in drop:
            del wallets[a]
    save_wallets(wallets)

    fresh_from = now_ms - STALE_H * 3_600_000
    summaries = []
    for coin, out_file in COINS.items():
        oi, mark = market[coin]["oi"], market[coin]["mark"]
        held = [v for v in wallets.values() if v[1] and v[3] and coin in v[3]]
        pos = [v[3][coin] + [v[0]] for v in held if v[0] >= fresh_from]
        pos.sort(key=lambda p: -p[1])
        found = sum(p[1] for p in pos)
        longs = sum(p[1] for p in pos if p[0] == "long")
        # the page only uses liquidation prices near the price: the rest stays out of the file
        near = [p for p in pos if p[3] and abs(p[3] - mark) <= OUT_RANGE * mark]
        out = {
            "version": VERSION, "generated_utc": utc_now_str(), "coin": coin,
            "mark": mark, "oi": oi,
            # open interest counts one side (total longs = total shorts): coverage = found / 2 / OI
            "coverage": round(found / 2 / oi, 4) if oi else None,
            "positions_found": len(pos),
            "found": round(found, 2), "found_long": round(longs, 2), "found_short": round(found - longs, 2),
            "wallets_known": len(wallets), "wallets_checked_this_run": len(done),
            "holders_stale": len(held) - len(pos),
            "stream": {"trades": listener.trades[coin], "wallets": len(listener.users), "error": listener.error},
            "out_range": OUT_RANGE,
            # liquidation price within ±OUT_RANGE of the price:
            # [side, size in the coin, entry, liquidation price, leverage, margin type, checked ms]
            "positions": near,
        }
        write_json(out_file, out)
        summaries.append(f"{coin} {len(pos)} positions, coverage {(out['coverage'] or 0) * 100:.1f}% of OI")
    summary = (f"{'; '.join(summaries)}; {len(done)} wallets checked, {len(wallets)} known, "
               f"stream {', '.join(f'{c} {t}' for c, t in listener.trades.items())} trades")
    print(f"Hyperliquid: {summary}" + (f", stream error {listener.error}" if listener.error else ""))
    if not done:
        raise RuntimeError(f"no wallet checked (stream: {listener.error or 'ok'})")
    return summary

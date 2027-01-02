'use strict';

/*
 * Order book: resting limit orders, live in the browser (every BOOK_POLL_MS while the page is visible).
 *  - OKX perp and spot of the coin shown (BTC-USDT or ETH-USDT): full books, ASSET.bookSz levels per
 *    side (BTC 5000: about ±1.5% perp, ±2.5% spot; ETH 2500: about ±1.7% and ±2.5%).
 *  - Hyperliquid perp: 20 levels per side, aggregated (BTC $100 steps, about ±4%; ETH $1, about ±1.3%).
 * Zones: coins resting per price zone within the chosen range, summed over the chosen venues, with
 *   the split per venue. Only raw sizes are added up; nothing is weighted.
 * Walls: single OKX price levels of at least settings.wallMin coins, followed while the page is open:
 *   how long each has stood, and what happened when it vanished: "price reached it" (traded
 *   against or filled) or "pulled" (removed before the price got there). Large orders can be
 *   placed and cancelled at no cost, so a wall's age says more than its size.
 */

const BOOK_POLL_MS = 10 * 1000;
const ZONES_PER_SIDE = 3;
const WALL_LINES = 6;            // walls drawn on the chart (largest first)
const WALL_EVENTS = 12;
const VENUES = {
    perp: { label: 'OKX perp', rgb: RGB.info },
    spot: { label: 'OKX spot', rgb: RGB.accent },
    hl: { label: 'Hyperliquid', rgb: RGB.violet },
};

const bookState = {
    books: {},                   // venue -> { ts, mid, bids: [[px, btc]], asks, lo, hi, error }
    zones: [], maxZone: 0, lines: [],
    walls: new Map(),            // key -> { venue, side, px, btc, maxBtc, first, last, closest }
    events: [],
    wallLines: [],
    pageStart: Date.now(),
    lowSince: null, highSince: null, // index price range since the last book poll
};

// ---------------------------------------------------------------- data

async function fetchOkxBook(instId, mult) {
    const j = await getJSON(`${OKX}/market/books-full?instId=${instId}&sz=${ASSET.bookSz}`, {}, 9000);
    const d = j.data[0];
    const conv = (rows) => rows.map((r) => [Number(r[0]), Number(r[1]) * mult]);
    const bids = conv(d.bids), asks = conv(d.asks);
    return { ts: Number(d.ts), bids, asks, mid: (bids[0][0] + asks[0][0]) / 2, lo: bids[bids.length - 1][0], hi: asks[asks.length - 1][0] };
}

async function fetchHlBook() {
    const j = await getJSON('https://api.hyperliquid.xyz/info', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'l2Book', coin: ASSET.hl, nSigFigs: ASSET.hlSigFigs }),
    }, 9000);
    // aggregated levels: with $100 steps a bid level at 49,400 holds the bids from 49,400 up to
    // 49,499.9 and an ask level at 49,500 the asks above 49,400 up to 49,500: put each at the middle
    // of its step. The step is read from the levels (it depends on the price and nSigFigs).
    const pxs = j.levels[0].map((r) => Number(r.px));
    const STEP = Math.min(...pxs.slice(1).map((p, i) => Math.round((pxs[i] - p) * 1e6) / 1e6).filter((d) => d > 0));
    const bids = j.levels[0].map((r) => [Number(r.px) + STEP / 2, Number(r.sz)]);
    const asks = j.levels[1].map((r) => [Number(r.px) - STEP / 2, Number(r.sz)]);
    return { ts: Number(j.time), bids, asks, mid: (Number(j.levels[0][0].px) + Number(j.levels[1][0].px)) / 2,
        lo: bids[bids.length - 1][0] - STEP / 2, hi: asks[asks.length - 1][0] + STEP / 2 };
}

async function pollBooks() {
    const jobs = { perp: () => fetchOkxBook(ASSET.perp, ASSET.ctVal), spot: () => fetchOkxBook(ASSET.spot, 1), hl: fetchHlBook };
    await Promise.all(Object.entries(jobs).map(async ([v, fn]) => {
        try {
            bookState.books[v] = await fn();
        } catch (e) {
            bookState.books[v] = { ...(bookState.books[v] || {}), error: e.message };
        }
    }));
    trackWalls();
    computeBookZones();
}

// The index price arrives live (market.js); sample it every second to remember its range between two book polls so a
// wall that vanished can be checked against where the price went in between.
function sampleIndex() {
    if (!state.spot) return;
    bookState.lowSince = bookState.lowSince === null ? state.spot : Math.min(bookState.lowSince, state.spot);
    bookState.highSince = bookState.highSince === null ? state.spot : Math.max(bookState.highSince, state.spot);
}

// ---------------------------------------------------------------- zones

function computeBookZones() {
    const spot = state.spot || (bookState.books.perp && bookState.books.perp.mid);
    if (!spot) return;
    const W = settings.zoneWidth;
    const lo = spot * (1 - settings.zoneRange / 100), hi = spot * (1 + settings.zoneRange / 100);
    // bids and asks are summed separately: the zone holding the price can have both
    const zones = new Map();
    const zoneAt = (side, px) => {
        const key = Math.floor(px / W) * W;
        const id = `${side}|${key}`;
        if (!zones.has(id)) zones.set(id, { side, lo: key, hi: key + W, mid: key + W / 2, venues: {}, total: 0 });
        return zones.get(id);
    };
    for (const [v, b] of Object.entries(bookState.books)) {
        if (!settings.venues[v] || !b.bids) continue;
        for (const [side, rows] of [['buy', b.bids], ['sell', b.asks]]) {
            for (const [px, btc] of rows) {
                if (px < lo || px >= hi) continue;
                const z = zoneAt(side, px);
                z.venues[v] = (z.venues[v] || 0) + btc;
                z.total += btc;
            }
        }
    }
    const list = [...zones.values()];
    // venues whose book does not reach the whole zone
    list.forEach((z) => {
        z.partial = Object.entries(bookState.books).filter(([v, b]) => settings.venues[v] && b.lo && (z.lo < b.lo || z.hi > b.hi)).map(([v]) => VENUES[v].label);
    });
    const pick = (side) => list.filter((z) => z.side === side).sort((a, b) => b.total - a.total).slice(0, ZONES_PER_SIDE);
    bookState.zones = [...pick('sell'), ...pick('buy')].sort((a, b) => b.lo - a.lo || (a.side === 'sell' ? -1 : 1));
    bookState.maxZone = Math.max(0, ...bookState.zones.map((z) => z.total));
    renderZonesPanel(spot);
    updateBookLines();
}

function renderZonesPanel(spot) {
    const el = $('zones-list');
    if (!bookState.zones.length) {
        el.innerHTML = `<div class="empty">${Object.values(bookState.books).some((b) => b.error) ? 'Order books unavailable.' : 'Loading…'}</div>`;
        return;
    }
    const rows = [];
    let spotShown = false;
    const spotRow = `<div class="zone-spot">Index ${fmt(spot, ASSET.digits)}</div>`;
    for (const z of bookState.zones) {
        if (!spotShown && z.side === 'buy') { rows.push(spotRow); spotShown = true; }
        const side = z.side;
        const dist = ((z.mid - spot) / spot) * 100;
        const bar = Object.keys(VENUES).filter((v) => z.venues[v]).map((v) =>
            `<span style="width:${((z.venues[v] / z.total) * 100).toFixed(1)}%;background:rgb(${VENUES[v].rgb})" title="${VENUES[v].label}: ${fmt(z.venues[v], 1)} ${ASSET.sym}"></span>`).join('');
        const split = Object.keys(VENUES).filter((v) => z.venues[v]).map((v) =>
            `<span class="vsplit"><i style="background:rgb(${VENUES[v].rgb})"></i>${VENUES[v].label} ${fmt(z.venues[v], z.venues[v] < 10 ? 1 : 0)}</span>`).join('');
        rows.push(`<div class="zone zone-${side}">
            <div class="zone-head">
                <span class="zone-price">${fmt(z.lo, 0)} – ${fmt(z.hi, 0)}</span>
                <span class="zone-dist ${dist >= 0 ? 'up' : 'down'}">${fmtSigned(dist, 2)}%</span>
                <span class="badge zone-tag ${side}">${side === 'buy' ? 'Bids' : 'Asks'}</span>
                <span class="zone-total">${fmt(z.total, 0)} ${ASSET.sym} <span class="muted">${fmtUsd(z.total * z.mid)}</span></span>
            </div>
            <div class="zone-bar vbar">${bar}</div>
            <div class="zone-split">${split}</div>
            ${z.partial.length ? `<div class="zone-note">Beyond the book shown by ${z.partial.join(', ')}</div>` : ''}
        </div>`);
    }
    if (!spotShown) rows.push(spotRow);
    el.innerHTML = rows.join('');

    const parts = Object.entries(bookState.books).filter(([v]) => settings.venues[v]).map(([v, b]) =>
        b.error && !b.ts ? `<span class="down">${VENUES[v].label}: ${escapeHtml(b.error)}</span>`
            : `${VENUES[v].label} ${b.ts ? utcTime(b.ts / 1000) + ':' + new Date(b.ts).toISOString().slice(17, 19) : '–'}${b.error ? ' <span class="down">(last poll failed)</span>' : ''}`);
    $('zones-asof').innerHTML = parts.join(' · ') + ' UTC';
    $('zones-sub').textContent = `$${settings.zoneWidth} zones within ±${settings.zoneRange}% · resting limit orders in ${ASSET.sym}`;
}

function updateBookLines() {
    if (!state.series) return;
    bookState.lines.forEach((l) => state.series.removePriceLine(l));
    bookState.lines = [];
    if (settings.chartMode !== 'spot') return;
    const narrow = window.innerWidth < 680;
    if (settings.layers.zones) {
        for (const z of bookState.zones) {
            const above = z.side === 'sell';
            bookState.lines.push(state.series.createPriceLine({
                price: z.mid, color: above ? THEME.down : THEME.up, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed,
                axisLabelVisible: true, title: narrow ? `${fmt(z.total, 0)}` : `${above ? 'Asks' : 'Bids'} ${fmt(z.total, 0)} ${ASSET.sym}`,
            }));
        }
    }
    if (settings.layers.walls) {
        const walls = [...bookState.walls.values()].filter((w) => w.last === bookState.lastPoll).sort((a, b) => b.btc - a.btc).slice(0, WALL_LINES);
        for (const w of walls) {
            bookState.lines.push(state.series.createPriceLine({
                price: w.px, color: w.side === 'bid' ? THEME.up : THEME.down, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted,
                axisLabelVisible: !narrow, title: narrow ? '' : `Wall ${fmt(w.btc, 0)} · ${wallAge(w)}${follows(w) ? ' · moves' : ''}`,
            }));
        }
    }
}

// zones in view (the chart's autoscale, market.js)
function bookAutoscalePrices() {
    if (!settings.layers.zones || settings.chartMode !== 'spot') return [];
    return bookState.zones.flatMap((z) => [z.lo, z.hi]);
}

// translucent band per zone (chart overlay, market.js)
function drawBookZones(ctx, paneWidth, paneHeight) {
    if (!settings.layers.zones || !bookState.zones.length) return;
    for (const z of bookState.zones) {
        const yTop = state.series.priceToCoordinate(z.hi), yBot = state.series.priceToCoordinate(z.lo);
        if (yTop === null || yBot === null || yBot < 0 || yTop > paneHeight) continue;
        const a = 0.05 + 0.13 * (bookState.maxZone ? z.total / bookState.maxZone : 0);
        ctx.fillStyle = rgba(z.side === 'sell' ? 'down' : 'up', a.toFixed(3));
        ctx.fillRect(0, Math.min(yTop, yBot), paneWidth, Math.max(1, Math.abs(yBot - yTop)));
    }
}

// ---------------------------------------------------------------- walls

// age of a wall; "≥" when it was already there when the page opened (its real start is unknown)
const wallAge = (w) => {
    const m = Math.floor((w.last - w.first) / 60000);
    const atOpen = w.first <= bookState.pageStart + BOOK_POLL_MS * 1.5;
    if (m < 1) return atOpen ? 'at open' : 'new';
    const t = m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
    return atOpen ? `≥ ${t}` : t;
};

// A wall that vanished and a wall of similar size that appeared nearby on the same side in the same
// poll are taken as one wall that moved. Market makers often keep large quotes at a fixed distance
// from the price and shift them with every move; such a wall is marked "follows the price".
const WALL_MOVE_PCT = 0.15;      // how far a wall may move between two polls (10 s)
const WALL_MOVE_SIZE = 0.3;      // and how much its size may change (±30%)
const WALL_EVENT_MIN_MS = 30 * 1000; // vanished walls that stood less than this are not listed

function trackWalls() {
    const now = Date.now();
    for (const v of ['perp', 'spot']) {
        const b = bookState.books[v];
        if (!b || !b.ts || b.error || b.ts === b.trackedTs) continue;
        b.trackedTs = b.ts;
        for (const [side, rows] of [['bid', b.bids], ['ask', b.asks]]) {
            const sizes = new Map(rows);
            const old = [...bookState.walls.entries()].filter(([, w]) => w.venue === v && w.side === side);
            const candidates = new Map(rows.filter(([, btc]) => btc >= settings.wallMin));
            const keep = (w, px, btc, moved) => {
                if (moved) { w.moves += 1; w.px = px; }
                w.btc = btc;
                w.maxBtc = Math.max(w.maxBtc, btc);
                w.last = now;
                w.closest = Math.min(w.closest, (Math.abs(px - b.mid) / b.mid) * 100);
                candidates.delete(px);
            };
            const left = [];
            // 1. still at the same price (stays followed while at least half the threshold is left)
            for (const [key, w] of old) {
                const btc = sizes.get(w.px) || 0;
                if (btc >= settings.wallMin / 2) keep(w, w.px, btc, false);
                else left.push([key, w]);
            }
            // 2. moved: nearest unclaimed level of similar size within WALL_MOVE_PCT
            for (const [key, w] of left) {
                let best = null;
                for (const [px, btc] of candidates) {
                    const d = Math.abs(px - w.px) / w.px * 100;
                    if (d <= WALL_MOVE_PCT && Math.abs(btc - w.btc) <= WALL_MOVE_SIZE * w.btc && (!best || d < best.d)) best = { px, btc, d };
                }
                if (best) {
                    bookState.walls.delete(key);
                    keep(w, best.px, best.btc, true);
                    bookState.walls.set(`${v}|${side}|${best.px}`, w);
                } else {
                    wallGone(key, w, b, now);
                }
            }
            // 3. new walls
            for (const [px, btc] of candidates) {
                bookState.walls.set(`${v}|${side}|${px}`, { venue: v, side, px, btc, maxBtc: btc, first: now, last: now, moves: 0,
                    closest: (Math.abs(px - b.mid) / b.mid) * 100 });
            }
        }
    }
    bookState.events = bookState.events.slice(0, WALL_EVENTS);
    bookState.lastPoll = now;
    bookState.lowSince = bookState.highSince = state.spot || null;
    renderWallsPanel();
}

// A wall vanished: did the price get there first?
function wallGone(key, w, b, now) {
    bookState.walls.delete(key);
    if (now - w.first < WALL_EVENT_MIN_MS) return;
    // the book's mid now, and the index range since the last poll moved onto the book's prices;
    // within 0.01% (about $5) counts as reached, so a wall at the top of the book counts too
    const basis = state.spot ? b.mid - state.spot : 0;
    const low = Math.min(b.mid, (bookState.lowSince ?? Infinity) + basis);
    const high = Math.max(b.mid, (bookState.highSince ?? -Infinity) + basis);
    const reached = w.side === 'bid' ? low <= w.px * 1.0001 : high >= w.px * 0.9999;
    bookState.events.unshift({ t: now, venue: w.venue, side: w.side, px: w.px, btc: w.maxBtc, life: wallAge(w), moves: w.moves, reached, closest: w.closest });
}

const follows = (w) => w.moves >= 3;

function renderWallsPanel() {
    const cur = [...bookState.walls.values()].sort((a, b) => b.btc - a.btc).slice(0, 10);
    const ref = state.spot || 0;
    $('walls-list').innerHTML = cur.length ? cur.map((w) => `<tr>
            <td class="${w.side === 'bid' ? 'up' : 'down'}">${w.side === 'bid' ? 'Bid' : 'Ask'}<div class="sub">${w.venue}</div></td>
            <td class="num">${fmt(w.px, ASSET.digits)}</td>
            <td class="num">${fmt(w.btc, w.btc >= 100 ? 0 : 1)}</td>
            <td class="num muted">${ref ? fmtSigned(((w.px - ref) / ref) * 100, 2) + '%' : '–'}</td>
            <td class="num">${wallAge(w)}${w.moves ? `<div class="sub" title="Moved ${w.moves} times since first seen">${follows(w) ? 'follows price' : `moved ${w.moves}×`}</div>` : ''}</td></tr>`).join('')
        : `<tr><td colspan="5" class="muted">${!bookState.lastPoll ? 'Loading…'
            : ['perp', 'spot'].every((v) => !bookState.books[v] || bookState.books[v].error) ? 'OKX order books unavailable.'
            : `No single OKX level with ${fmt(settings.wallMin, 0)}+ ${ASSET.sym} right now.`}</td></tr>`;
    $('wall-events').innerHTML = bookState.events.length ? bookState.events.map((e) => `<li>
            <span class="muted">${utcTime(e.t / 1000)}</span>
            <span class="${e.side === 'bid' ? 'up' : 'down'}">${e.side === 'bid' ? 'Bid' : 'Ask'} ${fmt(e.px, ASSET.digits)}</span>
            <span>${fmt(e.btc, e.btc >= 100 ? 0 : 1)} ${ASSET.sym}, stood ${e.life === 'at open' ? '<1m since the page opened' : e.life}${e.moves ? `, moved ${e.moves}×` : ''}</span>
            <b class="${e.reached ? '' : 'ev-pulled'}">${e.reached ? 'price reached it' : `pulled, price was ${fmt(e.closest, 2)}% away at closest`}</b>
            <span class="muted">${VENUES[e.venue].label}</span></li>`).join('')
        : `<li class="muted">None yet (walls that stood at least 30 s). Followed since ${utcTime(bookState.pageStart / 1000)} UTC, when the page opened.</li>`;
    $('walls-sub').textContent = `single price levels with ${fmt(settings.wallMin, 0)}+ ${ASSET.sym} on OKX perp and spot`;
}

// ---------------------------------------------------------------- start

function startBook() {
    every(BOOK_POLL_MS, pollBooks);
    setInterval(sampleIndex, 1000);
    // zones are picked relative to the price: re-pick as it moves
    setInterval(() => { if (document.visibilityState === 'visible') computeBookZones(); }, 5000);
}

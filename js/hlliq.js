'use strict';

/*
 * Hyperliquid liquidation levels: exact liquidation prices of public BTC or ETH positions on Hyperliquid
 * (an on-chain perpetual exchange), from hl_liq.json / hl_liq_eth.json (workflow, every 10 minutes, hl.py).
 * The file holds the positions whose liquidation price is within ±30% of the price.
 * Not a model: each price is the one Hyperliquid itself reports for that position. Limits:
 *  - Coverage: only wallets the workflow has seen trading BTC or ETH; the share of Hyperliquid's open
 *    interest found is shown. Other exchanges' positions are not public.
 *  - Cross-margin positions' liquidation prices move with the account's margin and other positions.
 * Clusters: positions summed per price zone (same width as the order book zones), long positions'
 * liquidation prices below the price, short positions' above.
 */

const HL_REFRESH_MS = 5 * 60 * 1000;
const HL_RANGE_PCT = 15;         // clusters listed within ±15% of the price
const HL_CLUSTERS_PER_SIDE = 4;
const HL_LINES_PER_SIDE = 3;

const hlState = { data: null, error: '', clusters: [], max: 0, lines: [] };

async function loadHl() {
    try {
        const d = await getDataFile(ASSET.hlFile);
        if (d.version !== 1) throw new Error('unknown file version');
        hlState.data = d;
        hlState.error = '';
    } catch (e) {
        hlState.error = e.message;
    }
    computeHlClusters();
}

function computeHlClusters() {
    const d = hlState.data;
    const ref = state.spot || (d && d.mark);
    hlState.refLabel = state.spot ? 'Index' : 'Hyperliquid mark';
    if (!d || !ref) { renderHlPanel(); return; }
    const W = settings.zoneWidth;
    const lo = ref * (1 - HL_RANGE_PCT / 100), hi = ref * (1 + HL_RANGE_PCT / 100);
    const bins = new Map();
    for (const [side, btc, , liq] of d.positions) {
        if (!liq || liq < lo || liq > hi) continue;
        // a long is liquidated when the price falls to its level, a short when it rises to it
        if ((side === 'long' && liq > ref) || (side === 'short' && liq < ref)) continue;
        const key = `${side}|${Math.floor(liq / W) * W}`;
        const b = bins.get(key) || { side, lo: Math.floor(liq / W) * W, hi: Math.floor(liq / W) * W + W, btc: 0, usd: 0, n: 0 };
        b.btc += btc; b.usd += btc * liq; b.n += 1;
        bins.set(key, b);
    }
    const list = [...bins.values()];
    const pick = (side) => list.filter((b) => b.side === side).sort((a, b) => b.btc - a.btc).slice(0, HL_CLUSTERS_PER_SIDE);
    hlState.clusters = [...pick('short'), ...pick('long')].sort((a, b) => b.lo - a.lo);
    hlState.max = Math.max(0, ...hlState.clusters.map((c) => c.btc));
    renderHlPanel(ref);
    updateHlLines();
}

function renderHlPanel(ref) {
    const d = hlState.data;
    if (!d) {
        $('hl-list').innerHTML = `<div class="empty">${hlState.error ? `Unavailable (${escapeHtml(hlState.error)})` : 'Loading…'}</div>`;
        return;
    }
    const cov = d.coverage !== null ? fmt(d.coverage * 100, 1) : '–';
    // files written before ETH was added: oi_btc, and every position listed
    const nFound = d.positions_found ?? d.positions.length, oi = d.oi ?? d.oi_btc;
    $('hl-sub').innerHTML = `${fmt(nFound, 0)} positions = <b>${cov}%</b> of Hyperliquid's ${ASSET.sym} open interest (${fmt(oi, 0)} ${ASSET.sym}) · updated ${escapeHtml(d.generated_utc.slice(11))} UTC`;
    if (!hlState.clusters.length) {
        $('hl-list').innerHTML = `<div class="empty">No liquidation levels within ±${HL_RANGE_PCT}% among the positions found so far.</div>`;
    } else {
        const rows = [];
        let refShown = false;
        for (const c of hlState.clusters) {
            if (!refShown && c.side === 'long') { rows.push(`<div class="zone-spot">${hlState.refLabel} ${fmt(ref, ASSET.digits)}</div>`); refShown = true; }
            const mid = (c.lo + c.hi) / 2, dist = ((mid - ref) / ref) * 100;
            rows.push(`<div class="hl-row">
                <span class="zone-price">${fmt(c.lo, 0)} – ${fmt(c.hi, 0)}</span>
                <span class="zone-dist ${dist >= 0 ? 'up' : 'down'}">${fmtSigned(dist, 1)}%</span>
                <span class="badge zone-tag ${c.side === 'long' ? 'sell' : 'buy'}">${c.side === 'long' ? 'Longs' : 'Shorts'}</span>
                <span class="zone-total">${fmt(c.btc, c.btc < 10 ? 1 : 0)} ${ASSET.sym} <span class="muted">${fmtUsd(c.usd)} · ${c.n} pos.</span></span>
                <span class="zone-bar"><span style="width:${((c.btc / hlState.max) * 100).toFixed(0)}%;background:${c.side === 'long' ? THEME.down : THEME.up}"></span></span>
            </div>`);
        }
        if (!refShown) rows.push(`<div class="zone-spot">${hlState.refLabel} ${fmt(ref, ASSET.digits)}</div>`);
        $('hl-list').innerHTML = rows.join('');
    }
    // the largest positions with a liquidation price within 5%
    const near = d.positions.filter((p) => p[3] && Math.abs(p[3] - ref) / ref <= 0.05).slice(0, 6);
    // colours as in the liquidations tables: a liquidated long is a forced sell (red), a short a forced buy (green)
    $('hl-near').innerHTML = near.length ? near.map(([side, btc, entry, liq, lev, type]) => `<tr>
            <td class="${side === 'long' ? 'down' : 'up'}">${side === 'long' ? 'Long' : 'Short'}
                <div class="sub">${lev ? `${lev}x` : ''} ${type === 'cross' ? 'cross' : type === 'isolated' ? 'isolated' : ''}</div></td>
            <td class="num">${fmt(btc, btc < 10 ? 2 : 0)}</td>
            <td class="num">${fmt(entry, ASSET.digits > 1 ? 2 : 0)}</td>
            <td class="num"><b>${fmt(liq, ASSET.digits > 1 ? 2 : 0)}</b></td>
            <td class="num muted">${fmtSigned(((liq - ref) / ref) * 100, 1)}%</td></tr>`).join('')
        : '<tr><td colspan="5" class="muted">None within 5% of the price.</td></tr>';
}

function updateHlLines() {
    if (!state.series) return;
    hlState.lines.forEach((l) => state.series.removePriceLine(l));
    hlState.lines = [];
    if (!settings.layers.hlLiq || settings.chartMode !== 'spot') return;
    const narrow = window.innerWidth < 680;
    for (const side of ['long', 'short']) {
        hlState.clusters.filter((c) => c.side === side).sort((a, b) => b.btc - a.btc).slice(0, HL_LINES_PER_SIDE).forEach((c) => {
            hlState.lines.push(state.series.createPriceLine({
                price: (c.lo + c.hi) / 2, color: rgba('violet', 0.9), lineWidth: 1, lineStyle: LightweightCharts.LineStyle.SparseDotted,
                axisLabelVisible: true, title: narrow ? 'HL' : `HL ${side === 'long' ? 'long' : 'short'} liq. ${fmt(c.btc, c.btc < 10 ? 1 : 0)} ${ASSET.sym}`,
            }));
        });
    }
}

// a violet band per cluster (chart overlay, market.js)
function drawHlClusters(ctx, paneWidth, paneHeight) {
    if (!settings.layers.hlLiq || !hlState.clusters.length) return;
    for (const c of hlState.clusters) {
        const yTop = state.series.priceToCoordinate(c.hi), yBot = state.series.priceToCoordinate(c.lo);
        if (yTop === null || yBot === null || yBot < 0 || yTop > paneHeight) continue;
        ctx.fillStyle = rgba('violet', (0.05 + 0.17 * (c.btc / hlState.max)).toFixed(3));
        // on the right side of the chart, so the order book bands stay visible
        const w = paneWidth * 0.35;
        ctx.fillRect(paneWidth - w, Math.min(yTop, yBot), w, Math.max(2, Math.abs(yBot - yTop)));
    }
}

function startHl() {
    every(HL_REFRESH_MS, loadHl);
    // clusters are split at the price: re-split as it moves
    setInterval(() => { if (document.visibilityState === 'visible') computeHlClusters(); }, 10000);
}

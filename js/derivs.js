'use strict';

/*
 * Derivatives panel: OKX BTC-USDT or ETH-USDT perpetual swap (the coin shown). Raw exchange numbers, no interpretation.
 *  - Funding rate and open interest: live from OKX in the browser (every 60 s).
 *  - Hourly series (open interest, taker volume, long/short ratios), funding history and
 *    liquidations: derivs.json / derivs_eth.json, written by the workflow every 10 minutes (OKX's statistics
 *    endpoints can't be called from a browser, and liquidations must be collected continuously).
 * The small charts below the price chart (panes.js) use the same data.
 */

const DERIVS_REFRESH_MS = 5 * 60 * 1000;
const DERIVS_LIVE_MS = 60 * 1000;
const DERIVS_INST = ASSET.perp;
const HOUR = 3600 * 1000;

const derivState = { data: null, live: { funding: null, oi: null, ts: 0 }, error: '' };

const fmtUsd = (v) => {
    const a = Math.abs(v), s = v < 0 ? '−' : '';
    if (a >= 1e9) return `${s}$${fmt(a / 1e9, 2)}B`;
    if (a >= 1e6) return `${s}$${fmt(a / 1e6, 1)}M`;
    if (a >= 1e3) return `${s}$${fmt(a / 1e3, 0)}k`;
    return `${s}$${fmt(a, 0)}`;
};
const fmtRate = (r) => `${r >= 0 ? '+' : '−'}${fmt(Math.abs(r) * 100, 4)}%`;
const inHours = (ms) => {
    const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};
const sumRows = (rows, from, col) => rows.filter((r) => r[0] >= from).reduce((a, r) => a + r[col], 0);

async function loadDerivs() {
    try {
        const d = await getDataFile(ASSET.derivsFile);
        if (d.version !== 1) throw new Error('unknown file version');
        derivState.data = d;
        derivState.error = '';
    } catch (e) {
        derivState.error = e.message;
    }
    renderDerivs();
    if (typeof refreshPanes === 'function') refreshPanes();
}

async function pollDerivsLive() {
    try {
        const [f, o] = await Promise.all([
            getJSON(`${OKX}/public/funding-rate?instId=${DERIVS_INST}`),
            getJSON(`${OKX}/public/open-interest?instType=SWAP&instId=${DERIVS_INST}`),
        ]);
        const fr = f.data[0], oi = o.data[0];
        derivState.live = {
            funding: { rate: Number(fr.fundingRate), funding_time: Number(fr.fundingTime), next_time: Number(fr.nextFundingTime) || null },
            oi: { ts: Number(oi.ts), qty: Number(oi.oiCcy), usd: Number(oi.oiUsd) },
            ts: Date.now(),
        };
    } catch (e) {
        derivState.live.error = e.message;
    }
    renderDerivs();
}

// Totals of the running hour and the `hours - 1` whole hours before it (the data is stored per hour)
function liqTotals(d, hours) {
    const start = Math.floor(Date.now() / HOUR) * HOUR - (hours - 1) * HOUR;
    const rows = (d.liq || []).filter((r) => r[0] >= start);
    const t = rows.reduce((a, r) => ({ ln: a.ln + r[1], lu: a.lu + r[3], sn: a.sn + r[4], su: a.su + r[6] }), { ln: 0, lu: 0, sn: 0, su: 0 });
    return { ...t, start };
}

function renderDerivs() {
    const el = $('derivs-table');
    const d = derivState.data;
    const live = derivState.live;
    if (!d && !live.ts) {
        el.innerHTML = `<tr><td class="muted">${derivState.error ? `Unavailable (${escapeHtml(derivState.error)})` : 'Loading…'}</td></tr>`;
        return;
    }
    const rows = [];
    const row = (label, value, sub = '') => rows.push(`<tr><td>${label}${sub ? `<div class="sub">${sub}</div>` : ''}</td><td class="num">${value}</td></tr>`);

    const fn = live.funding || (d && d.funding_now);
    if (fn) {
        const last = d && d.funding && d.funding.length ? d.funding[d.funding.length - 1] : null;
        row('Funding rate <span class="muted">(per 8 h)</span>', `<b class="${fn.rate >= 0 ? 'up' : 'down'}">${fmtRate(fn.rate)}</b>`,
            `current period, settles ${utcTime(fn.funding_time / 1000)} UTC (in ${inHours(fn.funding_time)})` +
            (last ? ` · last settled ${fmtRate(last[1])} at ${utcTime(last[0] / 1000)}` : ''));
    }
    const oiNow = live.oi || (d && d.oi_now && { ...d.oi_now, qty: d.oi_now.qty ?? d.oi_now.btc }); // qty: in the coin
    if (oiNow) {
        let chg = '';
        const oiRows = d && d.oi;
        if (oiRows && oiRows.length > 24) {
            const ref = oiRows.find((r) => r[0] >= oiNow.ts - 24 * HOUR - HOUR / 2);
            if (ref) chg = `24 h: <span class="${oiNow.qty >= ref[1] ? 'up' : 'down'}">${fmtSigned((oiNow.qty / ref[1] - 1) * 100, 1)}%</span> (${fmtSigned(oiNow.qty - ref[1], 0)} ${ASSET.sym})`;
        }
        row('Open interest', `<b>${fmt(oiNow.qty, 0)} ${ASSET.sym}</b>`, `${fmtUsd(oiNow.usd)}${chg ? ` · ${chg}` : ''}`);
    }
    if (d && d.taker && d.taker.length) {
        const lastTs = d.taker[d.taker.length - 1][0];
        const from = lastTs - 23 * HOUR;
        const buy = sumRows(d.taker, from, 2), sell = sumRows(d.taker, from, 1);
        row('Taker volume <span class="muted">(24 h)</span>', `<b class="${buy >= sell ? 'up' : 'down'}">${fmtSigned(buy - sell, 0)} ${ASSET.sym}</b>`,
            `market buys ${fmt(buy, 0)} · market sells ${fmt(sell, 0)} ${ASSET.sym}`);
    }
    if (d && d.liq) {
        const since = d.liq_since || 0;
        for (const h of [1, 24]) {
            const t = liqTotals(d, h);
            const from = Math.max(t.start, since);
            const label = h === 1 ? `since ${utcTime(from / 1000)}` : '24 h';
            const span = h === 1 ? '' : ` · since ${utcTime(from / 1000, true)} UTC`;
            row(`Liquidations <span class="muted">(${label})</span>`, `<b>${fmtUsd(t.lu + t.su)}</b>`,
                `<span class="down">longs ${fmtUsd(t.lu)}</span> (${t.ln}) · <span class="up">shorts ${fmtUsd(t.su)}</span> (${t.sn})${span}`);
        }
    }
    if (d && d.ls_acc && d.ls_acc.length) {
        const r = d.ls_acc[d.ls_acc.length - 1][1];
        row('Long/short ratio <span class="muted">(accounts)</span>', `<b>${fmt(r, 2)}</b>`, `${fmt((r / (1 + r)) * 100, 0)}% of accounts with a position are net long`);
    }
    if (d && d.ls_top && d.ls_top.length) {
        const r = d.ls_top[d.ls_top.length - 1][1];
        row('Long/short ratio <span class="muted">(top traders)</span>', `<b>${fmt(r, 2)}</b>`, 'long vs short positions of the top 5% of traders by margin');
    }
    el.innerHTML = rows.join('');

    const parts = [];
    if (live.ts) parts.push(`Funding & open interest live, ${utcTime(live.ts / 1000)}:${new Date(live.ts).toISOString().slice(17, 19)} UTC`);
    else if (live.error) parts.push(`<span class="down">Live data unavailable (${escapeHtml(live.error)})</span>`);
    if (d) {
        const lastH = d.taker && d.taker.length ? utcTime(d.taker[d.taker.length - 1][0] / 1000) : '–';
        parts.push(`hourly data & liquidations updated ${escapeHtml(d.generated_utc.slice(11))} UTC (latest hour ${lastH}, still running)`);
        if (d.errors && d.errors.length) parts.push(`<span class="down">last update incomplete: ${escapeHtml(d.errors.join('; '))}</span>`);
    } else if (derivState.error) {
        parts.push(`<span class="down">${ASSET.derivsFile} unavailable (${escapeHtml(derivState.error)})</span>`);
    }
    $('derivs-asof').innerHTML = parts.join(' · ');

    renderLargestLiqs();
}

function renderLargestLiqs() {
    const el = $('liq-largest');
    const d = derivState.data;
    if (!d) return;
    const rows = d.liq_largest || [];
    const today = new Date().toISOString().slice(0, 10);
    const when = (ms) => (new Date(ms).toISOString().slice(0, 10) === today ? utcTime(ms / 1000) : `<span class="muted">${utcTime(ms / 1000, true).replace(/ \d\d:\d\d$/, '')}</span> ${utcTime(ms / 1000)}`);
    el.innerHTML = rows.length ? rows.slice(0, 8).map((r) => `<tr>
            <td>${when(r[0])}</td>
            <td class="${r[1] === 'long' ? 'down' : 'up'}">${r[1] === 'long' ? 'Long' : 'Short'}</td>
            <td class="num">${fmt(r[2], r[2] >= 100 ? 0 : 2)}</td>
            <td class="num">${fmtUsd(r[3])}</td>
            <td class="num muted">${fmt(r[4], ASSET.digits > 1 ? 2 : 0)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="muted">None in the last 24 h.</td></tr>';
}

function startDerivs() {
    every(DERIVS_LIVE_MS, pollDerivsLive);
    every(DERIVS_REFRESH_MS, loadDerivs);
}

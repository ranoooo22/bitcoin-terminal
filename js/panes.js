'use strict';

/*
 * Small charts below the price chart, chosen in the Layers menu (as on the gold site). They reuse
 * derivs.json / derivs_eth.json (derivs.js), no extra requests. OKX BTC-USDT or ETH-USDT perpetual swap:
 *  - flow:    taker buy minus sell volume per hour, and its running total
 *  - oi:      open interest
 *  - funding: settled funding rates
 *  - ls:      long/short ratios (accounts, top traders)
 *  - liq:     liquidations per hour (longs below zero, shorts above)
 * Hourly charts show the last PANE_DAYS days; the header gives the latest value in words.
 */

const PANE_DAYS = 7;
const FUNDING_PANE_DAYS = 30;

const paneRows = (rows, days) => {
    if (!rows || !rows.length) return [];
    const from = rows[rows.length - 1][0] - days * 86400000;
    return rows.filter((r) => r[0] > from);
};
const tsec = (ms) => ms / 1000;
const derivsReady = (key) => () => derivState.data && (derivState.data[key] || []).length > 1;

const PANE_DEFS = {
    flow: {
        title: 'Taker buy vs sell',
        source: `OKX ${instLabel(ASSET.perp)} perp, hourly`,
        ready: derivsReady('taker'),
        summary: () => {
            const rows = derivState.data.taker;
            const from = rows[rows.length - 1][0] - 23 * HOUR;
            const buy = sumRows(rows, from, 2), sell = sumRows(rows, from, 1), d = buy - sell;
            return `Last 24 h: <b class="${d >= 0 ? 'up' : 'down'}">${d >= 0 ? 'more market buying' : 'more market selling'}, ${fmtSigned(d, 0)} ${ASSET.sym}</b> (${fmt((sell / (buy + sell)) * 100, 0)}% of taker volume were sells)`;
        },
        draw: (chart) => {
            const rows = paneRows(derivState.data.taker, PANE_DAYS);
            let cum = 0;
            const bars = [], line = [];
            rows.forEach((r) => {
                const d = r[2] - r[1];
                cum += d;
                bars.push({ time: tsec(r[0]), value: d, color: d >= 0 ? rgba('up', 0.7) : rgba('down', 0.7) });
                line.push({ time: tsec(r[0]), value: cum });
            });
            chart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false }).setData(bars);
            chart.addLineSeries({ priceScaleId: 'left', color: THEME.accent, lineWidth: 2, priceLineVisible: false, lastValueVisible: false }).setData(line);
            chart.applyOptions({ leftPriceScale: { visible: false }, localization: { priceFormatter: (p) => fmt(p, 0) } });
        },
        legend: `bars: market buys minus market sells per hour (${ASSET.sym}) · orange line: running total over ${PANE_DAYS} days`,
    },
    oi: {
        title: 'Open interest',
        source: `OKX ${instLabel(ASSET.perp)} perp, hourly`,
        ready: derivsReady('oi'),
        summary: () => {
            const rows = derivState.data.oi;
            const last = rows[rows.length - 1];
            const ago = (h) => rows.find((r) => r[0] >= last[0] - h * HOUR);
            const d1 = ago(24), d7 = ago(PANE_DAYS * 24);
            const pct = (ref) => (ref ? `<span class="${last[1] >= ref[1] ? 'up' : 'down'}">${fmtSigned((last[1] / ref[1] - 1) * 100, 1)}%</span>` : '–');
            return `<b>${fmt(last[1], 0)} ${ASSET.sym}</b> (${fmtUsd(last[2])}) · 24 h ${pct(d1)} · ${PANE_DAYS} days ${pct(d7)}`;
        },
        draw: (chart) => {
            const s = chart.addAreaSeries({ lineColor: THEME.info, topColor: rgba('info', 0.18), bottomColor: rgba('info', 0.02), lineWidth: 2, priceLineVisible: false });
            s.setData(paneRows(derivState.data.oi, PANE_DAYS).map((r) => ({ time: tsec(r[0]), value: r[1] })));
        },
        legend: `open contracts in ${ASSET.sym} (not affected by the price, unlike the USD value)`,
    },
    funding: {
        title: 'Funding rate',
        source: `OKX ${instLabel(ASSET.perp)} perp, every 8 h`,
        ready: derivsReady('funding'),
        summary: () => {
            const rows = derivState.data.funding;
            const last = rows[rows.length - 1];
            const fn = derivState.live.funding || derivState.data.funding_now;
            return `Last settled <b class="${last[1] >= 0 ? 'up' : 'down'}">${fmtRate(last[1])}</b> at ${utcTime(last[0] / 1000, true)} UTC` +
                (fn ? ` · current period ${fmtRate(fn.rate)}` : '');
        },
        draw: (chart) => {
            const rows = paneRows(derivState.data.funding, FUNDING_PANE_DAYS);
            chart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } })
                .setData(rows.map((r) => ({ time: tsec(r[0]), value: r[1] * 100, color: r[1] >= 0 ? rgba('up', 0.7) : rgba('down', 0.7) })));
            chart.applyOptions({ localization: { priceFormatter: (p) => `${fmt(p, 4)}%` } });
        },
        legend: `rate per 8 h, ${FUNDING_PANE_DAYS} days · positive: longs pay shorts, negative: shorts pay longs`,
    },
    ls: {
        title: 'Long/short ratio',
        source: `OKX ${instLabel(ASSET.perp)} perp, hourly`,
        ready: derivsReady('ls_acc'),
        summary: () => {
            const a = derivState.data.ls_acc, t = derivState.data.ls_top || [];
            return `Accounts <b>${fmt(a[a.length - 1][1], 2)}</b>` + (t.length ? ` · top traders <b>${fmt(t[t.length - 1][1], 2)}</b>` : '');
        },
        draw: (chart) => {
            const acc = chart.addLineSeries({ color: THEME.info, lineWidth: 2, priceLineVisible: false });
            acc.setData(paneRows(derivState.data.ls_acc, PANE_DAYS).map((r) => ({ time: tsec(r[0]), value: r[1] })));
            acc.createPriceLine({ price: 1, color: THEME.border, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: false });
            if ((derivState.data.ls_top || []).length) {
                chart.addLineSeries({ color: THEME.accent, lineWidth: 2, priceLineVisible: false })
                    .setData(paneRows(derivState.data.ls_top, PANE_DAYS).map((r) => ({ time: tsec(r[0]), value: r[1] })));
            }
        },
        legend: 'blue: accounts long vs short · orange: top 5% of traders by margin, long vs short positions · dashed: 1 (balanced)',
    },
    liq: {
        title: 'Liquidations',
        source: `OKX ${instLabel(ASSET.perp)} perp, hourly`,
        ready: derivsReady('liq'),
        summary: () => {
            const t = liqTotals(derivState.data, 24);
            const since = derivState.data.liq_since;
            return `Last 24 h: <span class="down">longs <b>${fmtUsd(t.lu)}</b></span> · <span class="up">shorts <b>${fmtUsd(t.su)}</b></span>` +
                (since > Date.now() - PANE_DAYS * 86400000 ? ` · <span class="muted">collected since ${utcTime(since / 1000, true)} UTC</span>` : '');
        },
        draw: (chart) => {
            const rows = paneRows(derivState.data.liq, PANE_DAYS);
            chart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, color: rgba('down', 0.7) })
                .setData(rows.map((r) => ({ time: tsec(r[0]), value: -r[3] })));
            chart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, color: rgba('up', 0.7) })
                .setData(rows.map((r) => ({ time: tsec(r[0]), value: r[6] })));
            chart.applyOptions({ localization: { priceFormatter: (p) => fmtUsd(Math.abs(p)) } });
        },
        legend: 'red, below zero: long positions force-closed (forced sells) · green, above: shorts (forced buys) · USD at bankruptcy price',
    },
};
const PANE_ORDER = ['flow', 'oi', 'funding', 'ls', 'liq'];
const paneCharts = {};

function paneChartOptions() {
    return {
        autoSize: true,
        layout: chartLayout({ fontSize: 10 }),
        grid: chartGrid(false),
        timeScale: { borderColor: THEME.border, timeVisible: true, secondsVisible: false },
        rightPriceScale: { borderColor: THEME.border },
        localization: {
            priceFormatter: (p) => (Math.abs(p) >= 1000 ? fmt(p, 0) : fmt(p, 2)),
            timeFormatter: (t) => `${utcTime(t, true)} UTC`,
        },
        handleScroll: false, handleScale: false,
    };
}

function refreshPanes() {
    const host = $('panes');
    if (!host) return;
    for (const key of PANE_ORDER) {
        const def = PANE_DEFS[key];
        const on = settings.panes[key];
        let el = host.querySelector(`[data-pane-box="${key}"]`);
        if (!on) {
            if (el) { if (paneCharts[key]) paneCharts[key].remove(); delete paneCharts[key]; el.remove(); }
            continue;
        }
        if (!el) {
            el = document.createElement('div');
            el.className = 'pane';
            el.dataset.paneBox = key;
            el.innerHTML = `<div class="pane-head">
                    <span class="pane-title">${def.title}</span><span class="pane-src">${def.source}</span>
                    <button class="pane-close" title="Hide" aria-label="Hide ${def.title}">×</button>
                </div>
                <div class="pane-summary">Loading…</div>
                <div class="pane-chart"></div>
                <div class="pane-legend">${def.legend}</div>`;
            // keep the fixed order
            const next = PANE_ORDER.slice(PANE_ORDER.indexOf(key) + 1).map((k) => host.querySelector(`[data-pane-box="${k}"]`)).find(Boolean);
            host.insertBefore(el, next || null);
            el.querySelector('.pane-close').addEventListener('click', () => {
                settings.panes[key] = false;
                applyLayers();
            });
        }
        if (!def.ready()) {
            if (derivState.error) el.querySelector('.pane-summary').textContent = `Unavailable (${derivState.error})`;
            continue;
        }
        try {
            el.querySelector('.pane-summary').innerHTML = def.summary();
            if (paneCharts[key]) paneCharts[key].remove();
            const chart = LightweightCharts.createChart(el.querySelector('.pane-chart'), paneChartOptions());
            def.draw(chart);
            chart.timeScale().fitContent();
            paneCharts[key] = chart;
        } catch (e) {
            el.querySelector('.pane-summary').textContent = `Unavailable (${e.message})`;
        }
    }
}

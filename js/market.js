'use strict';

/*
 * Market tab: live price of the coin shown (BTC or ETH, see ASSET in util.js) and the main chart.
 *  - Price & candles: OKX BTC-USD / ETH-USD index (composite of spot exchange prices), live in the browser.
 *    The price comes from OKX's public WebSocket (several updates a second); while the stream is down
 *    the REST endpoint is polled every 2 s instead.
 *  - Candles load newest first; older pages follow one by one, so the chart shows at once and the
 *    browser never fires many requests together.
 *  - The TradingView widget shows the Capital.com BTC/USD or ETH/USD feed as an alternative chart (as on the gold site).
 */

const OKX = 'https://www.okx.com/api/v5';
const SPOT_INST = ASSET.index;

const TIMEFRAMES = { '1m': '1m', '5m': '5m', '15m': '15m', '1H': '1H', '4H': '4H', '1D': '1Dutc' };
const TF_SECONDS = { '1m': 60, '5m': 300, '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400 };
const HISTORY_PAGES = 4;          // older pages of 100 candles loaded after the first one (500 candles)
const HISTORY_PAGE_GAP_MS = 250;  // pause between them (OKX: 10 requests / 2 s for this endpoint)

const SPOT_POLL_MS = 2000;          // REST fallback while the stream is down
const OKX_WS = 'wss://ws.okx.com/ws/v5/public';
const STREAM_STALE_MS = 5000;        // no stream message for this long: the REST poll takes over
const CANDLE_REFRESH_MS = 60 * 1000;
const PRICE_DIGITS = ASSET.digits; // the OKX BTC-USD index has one decimal, ETH-USD two
const TV_SYMBOL = ASSET.tv;

const DEFAULT_PANES = { flow: false, oi: false, funding: false, ls: false, liq: false };
const DEFAULT_LAYERS = { zones: true, walls: false, hlLiq: false };   // drawn on the price chart
const DEFAULT_VENUES = { perp: true, spot: true, hl: true };
const settings = Object.assign({ tf: '15m', chartMode: 'spot', zoneRange: 1.5 }, store.get('bt_market_settings', {}));
for (const [key, def] of [['panes', DEFAULT_PANES], ['layers', DEFAULT_LAYERS], ['venues', DEFAULT_VENUES]]) {
    const merged = { ...def };
    for (const k of Object.keys(def)) if (settings[key] && k in settings[key]) merged[k] = Boolean(settings[key][k]);
    settings[key] = merged;
}
// zone size and wall size depend on the coin's price: kept per coin
settings.perCoin = settings.perCoin && typeof settings.perCoin === 'object' ? settings.perCoin : {};
if (!settings.perCoin.btc && (settings.zoneWidth || settings.wallMin)) {   // saved before ETH existed
    settings.perCoin.btc = { zoneWidth: settings.zoneWidth, wallMin: settings.wallMin };
}
{
    const pc = settings.perCoin[ASSET.key] || {};
    settings.zoneWidth = ASSET.zoneWidths.includes(pc.zoneWidth) ? pc.zoneWidth : ASSET.zoneDefault;
    settings.wallMin = ASSET.wallMins.includes(pc.wallMin) ? pc.wallMin : ASSET.wallDefault;
}
if (![1, 1.5, 2.5].includes(settings.zoneRange)) settings.zoneRange = 1.5;
if (!TIMEFRAMES[settings.tf]) settings.tf = '15m';
if (!['spot', 'tradingview'].includes(settings.chartMode)) settings.chartMode = 'spot';
function saveSettings() {
    settings.perCoin[ASSET.key] = { zoneWidth: settings.zoneWidth, wallMin: settings.wallMin };
    const { zoneWidth, wallMin, ...shared } = settings;
    store.set('bt_market_settings', shared);
}

const state = {
    spot: null, open24h: null, high24h: null, low24h: null, spotTs: 0,
    candles: [], chart: null, series: null,
    loadGen: 0,                   // bumped on every full reload; a stale history load stops itself
    candlesTs: 0,                 // when the candles were last refreshed (s)
    tvLoaded: false,
};

// ---------------------------------------------------------------- spot

// One index value (same fields from the stream and from REST) -> header and the latest candle.
function applySpotTick(t) {
    const ts = Number(t.ts) / 1000;
    if (state.spotTs && ts < state.spotTs) return;   // older than what is shown (a late poll answer)
    state.spot = Number(t.idxPx);
    state.open24h = Number(t.open24h);
    state.high24h = Number(t.high24h);
    state.low24h = Number(t.low24h);
    state.spotTs = ts;
    renderSpotHeader();
    applySpotToCandles();
}

// REST fallback: runs every 2 s, but only fetches while the stream is silent.
async function pollSpot() {
    if (Date.now() - stream.lastMsg < STREAM_STALE_MS) return;
    try {
        const j = await getJSON(`${OKX}/market/index-tickers?instId=${SPOT_INST}`);
        const t = j.data && j.data[0];
        if (!t) throw new Error('no data');
        applySpotTick(t);
    } catch (e) {
        $('hdr-spot-time').textContent = `price feed: ${e.message}`;
        $('hdr-spot-time').classList.add('down');
    }
}

// ---------------------------------------------------------------- live stream (OKX public WebSocket)
// Channel index-tickers: the same values as the REST endpoint, pushed as the index changes.
// Closed while the page is hidden; reconnects with a growing pause (1 s up to 60 s).
const stream = { ws: null, lastMsg: 0, retryMs: 1000, timer: null, ping: null };

function openStream() {
    if (stream.ws || !window.WebSocket || document.visibilityState !== 'visible') return;
    let ws;
    try { ws = new WebSocket(OKX_WS); } catch (e) { scheduleReconnect(); return; }
    stream.ws = ws;
    ws.onopen = () => {
        ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'index-tickers', instId: SPOT_INST }] }));
        // OKX drops a connection that is silent for 30 s; a ping keeps it open in very quiet markets
        stream.ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 20000);
    };
    ws.onmessage = (ev) => {
        if (ev.data === 'pong') return;
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        const t = m.data && m.data[0];
        if (!t || !t.idxPx) return;
        stream.lastMsg = Date.now();
        stream.retryMs = 1000;
        applySpotTick(t);
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
        clearInterval(stream.ping);
        if (stream.ws === ws) { stream.ws = null; scheduleReconnect(); }
    };
}

function scheduleReconnect() {
    clearTimeout(stream.timer);
    if (document.visibilityState !== 'visible') return;
    stream.timer = setTimeout(openStream, stream.retryMs);
    stream.retryMs = Math.min(stream.retryMs * 2, 60000);
}

function closeStream() {
    clearTimeout(stream.timer);
    clearInterval(stream.ping);
    const ws = stream.ws;
    stream.ws = null;
    stream.lastMsg = 0;
    if (ws) ws.close();
}

function startStream() {
    openStream();
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') { stream.retryMs = 1000; openStream(); }
        else closeStream();
    });
}

function renderSpotHeader() {
    $('hdr-spot').textContent = fmt(state.spot, PRICE_DIGITS);
    const chg = state.spot - state.open24h;
    const pct = state.open24h ? (chg / state.open24h) * 100 : 0;
    const el = $('hdr-change');
    el.textContent = `${fmtSigned(chg, PRICE_DIGITS)} (${fmtSigned(pct)}%) 24h`;
    el.className = 'hdr-change ' + (chg >= 0 ? 'up' : 'down');
    $('hdr-range').textContent = `H ${fmt(state.high24h, 0)} · L ${fmt(state.low24h, 0)}`;
    const t = $('hdr-spot-time');
    t.classList.remove('down');
    t.textContent = `${utcTime(state.spotTs)}:${new Date(state.spotTs * 1000).toISOString().slice(17, 19)} UTC`;
    document.title = `${fmt(state.spot, ASSET.digits > 1 ? 2 : 0)} ${ASSET.sym} · ₿ Rano`;
}

// ---------------------------------------------------------------- candles

const toCandle = (r) => ({ time: Math.floor(Number(r[0]) / 1000), open: +r[1], high: +r[2], low: +r[3], close: +r[4] });

function mergeCandles(rows) {
    const byTime = new Map(state.candles.map((c) => [c.time, c]));
    rows.forEach((r) => { const c = toCandle(r); byTime.set(c.time, c); });
    state.candles = [...byTime.values()].sort((a, b) => a.time - b.time);
}

// setData without jumping: keep the time range the user is looking at
function setSeriesData() {
    if (!state.series) return;
    const ts = state.chart.timeScale();
    const range = state.candles.length ? ts.getVisibleRange() : null;
    state.series.setData(state.candles);
    if (range) { try { ts.setVisibleRange(range); } catch (e) { /* ignore */ } }
}

function setChartStatus(text) { $('chart-status').textContent = text; }

// Full reload (start, timeframe change): newest page, then older pages one at a time.
async function loadCandles() {
    const gen = ++state.loadGen;
    const bar = TIMEFRAMES[settings.tf];
    state.candles = [];
    setChartStatus('Loading candles…');
    try {
        const rows = (await getJSONRetry(`${OKX}/market/index-candles?instId=${SPOT_INST}&bar=${bar}&limit=100`)).data || [];
        if (gen !== state.loadGen) return;
        mergeCandles(rows);
        state.series.setData(state.candles);
        state.chart.timeScale().fitContent();
        state.candlesTs = Date.now() / 1000;
        setChartStatus('');
        applySpotToCandles();
    } catch (e) {
        if (gen === state.loadGen) setChartStatus(`Candles unavailable (${e.message}). Retrying in 60 s.`);
        return;
    }
    for (let i = 0; i < HISTORY_PAGES; i++) {
        await sleep(HISTORY_PAGE_GAP_MS);
        if (gen !== state.loadGen || !state.candles.length) return;
        const oldestMs = state.candles[0].time * 1000;
        try {
            const more = (await getJSONRetry(`${OKX}/market/history-index-candles?instId=${SPOT_INST}&bar=${bar}&limit=100&after=${oldestMs}`)).data || [];
            if (gen !== state.loadGen || !more.length) return;
            mergeCandles(more);
            setSeriesData();
        } catch (e) {
            return; // older history is optional; the newest candles are shown
        }
    }
    updateCaption();
}

// Periodic refresh: only the newest page, merged in (a failed full load is retried instead).
async function refreshCandles() {
    if (!state.candles.length) return loadCandles();
    const gen = state.loadGen;
    try {
        const rows = (await getJSON(`${OKX}/market/index-candles?instId=${SPOT_INST}&bar=${TIMEFRAMES[settings.tf]}&limit=100`)).data || [];
        if (gen !== state.loadGen) return;
        mergeCandles(rows);
        setSeriesData();
        state.candlesTs = Date.now() / 1000;
        updateCaption();
    } catch (e) { /* keep what is shown; the next refresh tries again */ }
}

function applySpotToCandles() {
    if (!state.series || !state.candles.length || !state.spot) return;
    const secs = TF_SECONDS[settings.tf];
    const barTime = Math.floor(state.spotTs / secs) * secs;
    const last = state.candles[state.candles.length - 1];
    if (barTime > last.time) {
        const bar = { time: barTime, open: state.spot, high: state.spot, low: state.spot, close: state.spot };
        state.candles.push(bar);
        state.series.update(bar);
    } else if (barTime === last.time) {
        last.close = state.spot;
        last.high = Math.max(last.high, state.spot);
        last.low = Math.min(last.low, state.spot);
        state.series.update(last);
    }
}

function updateCaption() {
    if (settings.chartMode !== 'spot') return;
    const n = state.candles.length;
    const from = n ? utcTime(state.candles[0].time, true) : '–';
    const items = [`<span class="lg"><i class="lg-candle"></i>OKX ${ASSET.sym}/USD index (composite of spot exchange prices), ${settings.tf} candles, ${n} bars from ${from} UTC;
        refreshed ${state.candlesTs ? utcTime(state.candlesTs) : '–'} UTC, the latest bar follows the live index (OKX stream, several updates a second; polled every 2 s while the stream is down)</span>`];
    const L = settings.layers;
    if (L.zones) items.push(`<span class="lg"><i class="lg-zone-buy"></i><i class="lg-zone-sell"></i>Order book zones: resting bids (green) and asks (red), $${settings.zoneWidth} zones within ±${settings.zoneRange}%</span>`);
    if (L.walls) items.push(`<span class="lg"><i class="lg-walls"></i>Walls: single OKX levels with ${fmt(settings.wallMin, 0)}+ ${ASSET.sym}, with their age</span>`);
    if (L.hlLiq) items.push('<span class="lg"><i class="lg-hl"></i>Hyperliquid liquidation prices of public positions (right side), summed per zone</span>');
    $('chart-caption').innerHTML = items.join('');
}

// ---------------------------------------------------------------- chart

function initChart() {
    state.chart = LightweightCharts.createChart($('spot-chart'), {
        autoSize: true,
        layout: chartLayout(),
        grid: chartGrid(),
        timeScale: { timeVisible: true, secondsVisible: false, borderColor: THEME.border, rightOffset: 6 },
        rightPriceScale: { borderColor: THEME.border },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
        localization: { priceFormatter: (p) => fmt(p, PRICE_DIGITS), timeFormatter: (t) => `${utcTime(t, true)} UTC` },
    });
    state.series = state.chart.addCandlestickSeries({
        upColor: THEME.up, downColor: THEME.down, borderVisible: false,
        wickUpColor: THEME.up, wickDownColor: THEME.down,
        priceFormat: { type: 'price', precision: PRICE_DIGITS, minMove: ASSET.minMove },
        // zoom out far enough that the order book zones are in view
        autoscaleInfoProvider: (original) => {
            const res = original();
            const prices = typeof bookAutoscalePrices === 'function' ? bookAutoscalePrices() : [];
            if (!res || settings.chartMode !== 'spot' || !prices.length) return res;
            return {
                priceRange: { minValue: Math.min(res.priceRange.minValue, ...prices), maxValue: Math.max(res.priceRange.maxValue, ...prices) },
                margins: res.margins,
            };
        },
    });
    registerFitOnShow(state.chart);
    state.overlay = $('chart-overlay');
    requestAnimationFrame(drawOverlayLoop);
}

// Canvas on top of the chart for the order book zones and the Hyperliquid liquidation clusters.
let lastOverlayDraw = 0;
function drawOverlayLoop(t) {
    if (t - lastOverlayDraw > 150 && settings.chartMode === 'spot' && document.visibilityState === 'visible') {
        drawOverlay();
        lastOverlayDraw = t;
    }
    requestAnimationFrame(drawOverlayLoop);
}

function drawOverlay() {
    const canvas = state.overlay;
    if (!canvas || !state.series) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (!rect.width) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
        canvas.style.width = `${rect.width}px`;
        canvas.style.height = `${rect.height}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const paneWidth = state.chart.timeScale().width();
    const paneHeight = rect.height - state.chart.timeScale().height();
    if (typeof drawBookZones === 'function') drawBookZones(ctx, paneWidth, paneHeight);
    if (typeof drawHlClusters === 'function') drawHlClusters(ctx, paneWidth, paneHeight);
}

// ---------------------------------------------------------------- TradingView widget (Capital.com feed)

function loadTradingView() {
    if (state.tvLoaded) return;
    state.tvLoaded = true;
    const s = document.createElement('script');
    s.src = 'https://s3.tradingview.com/tv.js';
    s.onload = () => {
        new window.TradingView.widget({
            container_id: 'tv-widget', symbol: TV_SYMBOL, interval: '15',
            timezone: 'Etc/UTC', theme: 'light', style: '1', locale: 'en', autosize: true,
            allow_symbol_change: true, hide_side_toolbar: false, backgroundColor: '#fffbf8', gridColor: 'rgba(236, 220, 207, 0.5)',
        });
    };
    s.onerror = () => { state.tvLoaded = false; $('tv-widget').innerHTML = '<div class="empty">TradingView could not be loaded.</div>'; };
    document.head.appendChild(s);
}

// ---------------------------------------------------------------- controls

function syncControls() {
    document.querySelectorAll('[data-chart-mode]').forEach((b) => b.classList.toggle('active', b.dataset.chartMode === settings.chartMode));
    document.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('active', b.dataset.tf === settings.tf));
    const spotMode = settings.chartMode === 'spot';
    $('spot-chart-wrap').hidden = !spotMode;
    $('tv-widget').hidden = spotMode;
    $('tf-group').hidden = !spotMode;
    if (spotMode) updateCaption();
    else $('chart-caption').textContent = `TradingView chart, Capital.com ${ASSET.sym}/USD feed (a broker price, may differ slightly from the OKX index in the header).`;
    if (typeof updateBookLines === 'function') updateBookLines();
    if (typeof updateHlLines === 'function') updateHlLines();
}

function bindControls() {
    document.querySelectorAll('[data-chart-mode]').forEach((b) => b.addEventListener('click', () => {
        if (settings.chartMode === b.dataset.chartMode) return;
        settings.chartMode = b.dataset.chartMode; saveSettings(); syncControls();
        if (settings.chartMode === 'tradingview') loadTradingView();
        else { refitCharts(); refreshCandles(); }
    }));
    document.querySelectorAll('[data-tf]').forEach((b) => b.addEventListener('click', () => {
        if (settings.tf === b.dataset.tf) return;
        settings.tf = b.dataset.tf; saveSettings(); syncControls(); loadCandles();
    }));
}

// ---------------------------------------------------------------- start

async function startMarket() {
    syncControls();
    bindControls();
    initChart();
    updateCaption();
    if (settings.chartMode === 'tradingview') loadTradingView();
    startStream();
    every(SPOT_POLL_MS, pollSpot);
    await loadCandles();
    setInterval(() => { if (document.visibilityState === 'visible') refreshCandles(); }, CANDLE_REFRESH_MS);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshCandles(); });
}

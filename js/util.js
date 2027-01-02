'use strict';

const $ = (id) => document.getElementById(id);

// Colours shared by all charts and canvas overlays (keep in line with style.css)
const THEME = {
    text: '#766358', grid: '#f3e8de', border: '#ecdccf',
    font: '-apple-system, BlinkMacSystemFont, Inter, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    up: '#3d8a5e', down: '#c4473a', accent: '#e3955a', info: '#5a7a99', violet: '#7a68a6',
};
// the same colours as "r, g, b" for rgba()
const RGB = { up: '61, 138, 94', down: '196, 71, 58', accent: '227, 149, 90', info: '90, 122, 153', violet: '122, 104, 166' };
const rgba = (name, alpha) => `rgba(${RGB[name]}, ${alpha})`;
const chartLayout = (extra = {}) => ({ background: { type: 'solid', color: 'transparent' }, textColor: THEME.text, fontFamily: THEME.font, ...extra });
const chartGrid = (vert = true) => ({ vertLines: vert ? { color: THEME.grid } : { visible: false }, horzLines: { color: THEME.grid } });

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(url) {
    try {
        const u = new URL(url);
        return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '#';
    } catch (e) {
        return '#';
    }
}

function fmt(n, digits = 2) {
    if (n === null || n === undefined || !isFinite(n)) return '–';
    return Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtSigned(n, digits = 2) {
    if (n === null || n === undefined || !isFinite(n)) return '–';
    return (n >= 0 ? '+' : '') + fmt(n, digits);
}

function utcTime(tsSec, withDate = false) {
    const d = new Date(tsSec * 1000);
    const hm = d.toISOString().slice(11, 16);
    if (!withDate) return hm;
    return `${d.getUTCDate()} ${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${hm}`;
}

function timeAgo(tsSec) {
    const s = Math.max(0, Date.now() / 1000 - tsSec);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
    return `${Math.floor(s / 86400)}d ago`;
}

// "2026-12-24 19:47" (generated_utc in the data files) -> unix seconds
function parseUtcStamp(stamp) {
    const t = Date.parse(String(stamp || '').replace(' ', 'T') + ':00Z');
    return isFinite(t) ? t / 1000 : null;
}

async function getJSON(url, options = {}, timeoutMs = 7000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal: ctl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch (e) {
        if (e.name === 'AbortError') throw new Error('timeout');
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// getJSON with one retry after a short pause (flaky mobile networks, a single 5xx)
async function getJSONRetry(url, options = {}, timeoutMs = 7000) {
    try {
        return await getJSON(url, options, timeoutMs);
    } catch (e) {
        await sleep(800);
        return getJSON(url, options, timeoutMs);
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A data file from this repo (written by the workflow). no-store: GitHub Pages caches for 10 min.
function getDataFile(name) {
    return getJSONRetry(`${name}?t=${Math.floor(Date.now() / 60000)}`, { cache: 'no-store' });
}

// Run fn now, then every ms while the tab is visible, and at once when the tab becomes visible
// again. A busy lock stops overlapping calls when a request is slower than the interval.
function every(ms, fn) {
    let busy = false;
    const run = async () => {
        if (busy) return;
        busy = true;
        try { await fn(); } catch (e) { /* each fn shows its own errors */ } finally { busy = false; }
    };
    run();
    setInterval(() => { if (document.visibilityState === 'visible') run(); }, ms);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') run(); });
}

// Charts created inside a hidden tab get width 0, so their fitted time range is wrong once the
// tab is shown. Each chart registers here and is re-fitted whenever its tab becomes visible.
const fitOnShow = [];
function registerFitOnShow(chart) { fitOnShow.push(chart); }
function refitCharts() {
    setTimeout(() => {
        fitOnShow.forEach((c) => { try { c.timeScale().fitContent(); } catch (e) { /* ignore */ } });
    }, 60);
}

// localStorage can be unavailable (private mode, blocked storage): never let that break the page.
const store = {
    get(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    },
    set(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
    },
};

/*
 * The coin shown: BTC or ETH. Chosen with the switch on the Market tab, kept in this browser and in
 * the address (?asset=eth), so a link or bookmark opens the same coin. Switching reloads the page.
 * zoneWidths / wallMins: the choices in Settings (the first one marked * is the default).
 */
const ASSETS = {
    btc: {
        key: 'btc', sym: 'BTC', index: 'BTC-USD', perp: 'BTC-USDT-SWAP', spot: 'BTC-USDT', ctVal: 0.01, hl: 'BTC',
        hlSigFigs: 3, tv: 'CAPITALCOM:BTCUSD', digits: 1, minMove: 0.1, bookSz: 5000,
        zoneWidths: [100, 250, 500], zoneDefault: 100, wallMins: [10, 20, 50], wallDefault: 20,
        derivsFile: 'derivs.json', hlFile: 'hl_liq.json',
    },
    eth: {
        key: 'eth', sym: 'ETH', index: 'ETH-USD', perp: 'ETH-USDT-SWAP', spot: 'ETH-USDT', ctVal: 0.1, hl: 'ETH',
        hlSigFigs: 4, tv: 'CAPITALCOM:ETHUSD', digits: 2, minMove: 0.01, bookSz: 2500,
        zoneWidths: [2, 5, 10], zoneDefault: 5, wallMins: [250, 500, 1000], wallDefault: 500,
        derivsFile: 'derivs_eth.json', hlFile: 'hl_liq_eth.json',
    },
};
const ASSET = (() => {
    const q = (new URLSearchParams(location.search).get('asset') || '').toLowerCase();
    if (ASSETS[q]) { store.set('bt_asset', q); return ASSETS[q]; }
    return ASSETS[store.get('bt_asset', 'btc')] || ASSETS.btc;
})();
const instLabel = (inst) => inst.replace('-SWAP', '');   // BTC-USDT-SWAP -> BTC-USDT

function switchAsset(key) {
    if (!ASSETS[key] || key === ASSET.key) return;
    store.set('bt_asset', key);
    const url = new URL(location.href);
    if (key === 'btc') url.searchParams.delete('asset'); else url.searchParams.set('asset', key);
    location.href = url.href;
}

// Static texts: <span data-sym></span> gets the coin's symbol; an element with data-eth="…" shows
// that text instead of its own when ETH is shown.
function applyAssetTexts() {
    document.querySelectorAll('[data-sym]').forEach((el) => { el.textContent = ASSET.sym; });
    if (ASSET.key === 'eth') document.querySelectorAll('[data-eth]').forEach((el) => { el.innerHTML = el.dataset.eth; });
    document.querySelectorAll('[data-asset]').forEach((b) => {
        b.classList.toggle('active', b.dataset.asset === ASSET.key);
        b.addEventListener('click', () => switchAsset(b.dataset.asset));
    });
}

'use strict';

/*
 * Full screen chart: the price chart with all its layers and the small charts below it over the
 * whole window. The toolbar stays (timeframes, Layers, Settings), the side panels are hidden.
 * Where the browser allows it (desktop, Android) the window also goes into real full screen;
 * on iPhone, which has no full screen for pages, the chart fills the browser window.
 * Closed with the button, Escape, or by leaving the browser's full screen.
 */

const isExpanded = () => document.body.classList.contains('chart-expanded');
const fullscreenEl = () => document.fullscreenElement || document.webkitFullscreenElement;

function callQuietly(fn, target) {
    if (!fn) return;
    try {
        const p = fn.call(target);
        if (p && p.catch) p.catch(() => { /* refused: the window-filling view stays */ });
    } catch (e) { /* not allowed here */ }
}

function setExpanded(on) {
    if (on === isExpanded()) return;
    document.body.classList.toggle('chart-expanded', on);
    const b = $('toggle-expand');
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? 'Close' : 'Full screen';
    b.title = on ? 'Back to the normal page (Esc)' : 'Show the chart with all layers on the whole screen';
    const root = document.documentElement;
    if (on && !fullscreenEl()) callQuietly(root.requestFullscreen || root.webkitRequestFullscreen, root);
    if (!on && fullscreenEl()) callQuietly(document.exitFullscreen || document.webkitExitFullscreen, document);
    if (on) { $('tab-market').scrollTop = 0; sizeExpanded(); }
}

// The price chart fills the window below the toolbar; the small charts follow below (scroll).
function sizeExpanded() {
    if (!isExpanded()) return;
    const tab = $('tab-market');
    const wrap = settings.chartMode === 'spot' ? $('spot-chart-wrap') : $('tv-widget');
    const top = wrap.getBoundingClientRect().top - tab.getBoundingClientRect().top + tab.scrollTop;
    const panelPad = parseFloat(getComputedStyle(wrap.parentElement).paddingBottom) || 0;
    const tabPad = parseFloat(getComputedStyle(tab).paddingBottom) || 0;
    const h = Math.max(200, Math.floor(tab.clientHeight - top - panelPad - tabPad));
    document.body.style.setProperty('--x-chart-h', `${h}px`);
}

function startExpand() {
    $('toggle-expand').addEventListener('click', () => setExpanded(!isExpanded()));
    window.addEventListener('resize', sizeExpanded);
    // the toolbar changes height with the chart mode (timeframes hidden for Capital.com) and width
    if (window.ResizeObserver) new ResizeObserver(sizeExpanded).observe(document.querySelector('#tab-market .toolbar'));
    // capture: runs before the menus' own Escape handler, so Escape first closes an open menu only
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isExpanded() && !document.body.classList.contains('sheet-open')) setExpanded(false);
    }, true);
    // the browser's own way out of full screen (Esc, swipe) also leaves the full screen chart
    const onFsChange = () => { if (!fullscreenEl() && isExpanded()) setExpanded(false); };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
}

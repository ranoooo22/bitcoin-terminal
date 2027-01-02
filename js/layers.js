'use strict';

/*
 * Layers and Settings menus (as on the gold site).
 *  - Layers: what is drawn on the price chart (order book zones, walls, Hyperliquid liquidation
 *    levels) and which small charts appear below it. Presets switch the chart drawings at once.
 *  - Settings: zone size and order book range, which order books count, wall size.
 * On phones both open as a sheet from the bottom of the screen; on desktop as a side panel.
 * Choices are saved in this browser (settings in market.js).
 */

const LAYER_PRESETS = {
    clean: { zones: false, walls: false, hlLiq: false },
    book: { zones: true, walls: true, hlLiq: false },
    all: { zones: true, walls: true, hlLiq: true },
};

function openSheet(id) {
    closeSheets();
    $(id).hidden = false;
    $('sheet-backdrop').hidden = false;
    document.body.classList.add('sheet-open');
}

function closeSheets() {
    document.querySelectorAll('.sheet').forEach((s) => { s.hidden = true; });
    $('sheet-backdrop').hidden = true;
    document.body.classList.remove('sheet-open');
}

function syncLayerControls() {
    document.querySelectorAll('[data-layer]').forEach((cb) => { cb.checked = Boolean(settings.layers[cb.dataset.layer]); });
    document.querySelectorAll('[data-pane]').forEach((cb) => { cb.checked = Boolean(settings.panes[cb.dataset.pane]); });
    document.querySelectorAll('[data-venue]').forEach((cb) => { cb.checked = Boolean(settings.venues[cb.dataset.venue]); });
    const preset = Object.keys(LAYER_PRESETS).find((k) => Object.entries(LAYER_PRESETS[k]).every(([key, v]) => settings.layers[key] === v));
    document.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('active', b.dataset.preset === preset));
    const nOn = Object.values(settings.layers).filter(Boolean).length + Object.values(settings.panes).filter(Boolean).length;
    $('open-layers').querySelector('.count').textContent = nOn;
}

// Redraw everything that depends on the layer and settings choices.
function applyLayers() {
    saveSettings();
    syncLayerControls();
    computeBookZones();
    computeHlClusters();
    updateBookLines();
    updateHlLines();
    updateCaption();
    if (state.series) state.series.applyOptions({}); // re-run autoscale for the zones now shown
    refreshPanes();
}

function startLayers() {
    $('open-layers').addEventListener('click', () => openSheet('layers-sheet'));
    $('open-settings').addEventListener('click', () => openSheet('settings-sheet'));
    $('sheet-backdrop').addEventListener('click', closeSheets);
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

    for (const [attr, key] of [['layer', 'layers'], ['pane', 'panes'], ['venue', 'venues']]) {
        document.querySelectorAll(`[data-${attr}]`).forEach((cb) => cb.addEventListener('change', () => {
            settings[key][cb.dataset[attr]] = cb.checked;
            applyLayers();
        }));
    }
    document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
        Object.assign(settings.layers, LAYER_PRESETS[b.dataset.preset]);
        applyLayers();
    }));
    // zone size and wall size choices depend on the coin (ASSETS in util.js)
    $('opt-zone-width').innerHTML = ASSET.zoneWidths.map((v) => `<option value="${v}">$${v}</option>`).join('');
    $('opt-wall-min').innerHTML = ASSET.wallMins.map((v) => `<option value="${v}">${fmt(v, 0)} ${ASSET.sym}</option>`).join('');
    for (const [id, key] of [['opt-zone-width', 'zoneWidth'], ['opt-zone-range', 'zoneRange'], ['opt-wall-min', 'wallMin']]) {
        const el = $(id);
        el.value = String(settings[key]);
        el.addEventListener('change', () => {
            settings[key] = Number(el.value);
            if (key === 'wallMin') { bookState.walls.clear(); renderWallsPanel(); }
            applyLayers();
        });
    }
    syncLayerControls();
    refreshPanes();
}

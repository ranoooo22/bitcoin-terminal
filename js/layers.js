'use strict';

/*
 * Layers menu (as on the gold site): which small charts appear below the price chart.
 * Drawings on the price chart itself (order book zones, volume profile) come with stage 4.
 * On phones it opens as a sheet from the bottom of the screen, on desktop as a side panel.
 * Choices are saved in this browser (settings in market.js).
 */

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
    document.querySelectorAll('[data-pane]').forEach((cb) => { cb.checked = Boolean(settings.panes[cb.dataset.pane]); });
    $('open-layers').querySelector('.count').textContent = Object.values(settings.panes).filter(Boolean).length;
}

function applyLayers() {
    saveSettings();
    syncLayerControls();
    refreshPanes();
}

function startLayers() {
    $('open-layers').addEventListener('click', () => openSheet('layers-sheet'));
    $('sheet-backdrop').addEventListener('click', closeSheets);
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });
    document.querySelectorAll('[data-pane]').forEach((cb) => cb.addEventListener('change', () => {
        settings.panes[cb.dataset.pane] = cb.checked;
        applyLayers();
    }));
    syncLayerControls();
    refreshPanes();
}

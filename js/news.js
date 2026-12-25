'use strict';

/*
 * News tab: reads data.json (written every 10 min by news.py via the update workflow).
 * Summaries are written by an AI from the linked articles, under strict fact rules; stories the AI
 * marked off-topic are hidden by default and can be shown.
 * Pins are stored in this browser together with a copy of the story, so a pinned story stays
 * visible after it drops out of data.json.
 */

const PIN_KEY = 'bt_pins_v1';
const NEWS_SETTINGS_KEY = 'bt_news_settings';
const NEWS_REFRESH_MS = 3 * 60 * 1000;
const NEWS_RETRY_MS = 60 * 1000;       // a missing or broken data.json is retried this often
const NEWS_DEFAULTS = { topic: 'all', view: 'all', hours: 24, sort: 'updated', showFiltered: false };

const newsState = { clusters: [], feeds: [], topics: [], generated: '', expanded: new Set(), loaded: false, busy: false };

const newsSettings = Object.assign({ ...NEWS_DEFAULTS }, store.get(NEWS_SETTINGS_KEY, {}));
function saveNewsSettings() { store.set(NEWS_SETTINGS_KEY, newsSettings); }

function loadPins() { return store.get(PIN_KEY, {}); }
function savePins(p) { store.set(PIN_KEY, p); }

function clusterHeadline(c) {
    if (c.summary && c.summary.headline) return c.summary.headline;
    const newest = [...c.articles].sort((a, b) => b.ts - a.ts)[0];
    return newest ? newest.title : '(untitled)';
}

function togglePin(id) {
    const pins = loadPins();
    if (pins[id]) {
        delete pins[id];
    } else {
        const c = newsState.clusters.find((x) => x.id === id);
        if (c) pins[id] = c;
    }
    savePins(pins);
    renderNews();
}

// Pinned stories: the live version while it still exists (it may have new sources), else the copy.
function allClustersWithPins() {
    const pins = loadPins();
    const live = new Map(newsState.clusters.map((c) => [c.id, c]));
    let changed = false;
    for (const id of Object.keys(pins)) {
        if (live.has(id)) {
            pins[id] = live.get(id);
            changed = true;
        } else {
            live.set(id, { ...pins[id], archived: true });
        }
    }
    if (changed) savePins(pins);
    return { list: [...live.values()], pins };
}

// Filters that differ from the defaults (sort order is not a filter). Always shown, so a filter
// saved in this browser can never silently hide stories.
function activeNewsFilters() {
    const views = { pinned: 'Pinned only', multi: '2+ sources only' };
    const out = [];
    if (newsSettings.topic !== 'all') out.push(newsSettings.topic);
    if (newsSettings.hours !== NEWS_DEFAULTS.hours) out.push(`Last ${newsSettings.hours} h`);
    if (views[newsSettings.view]) out.push(views[newsSettings.view]);
    return out;
}

function clearNewsFilters() {
    Object.assign(newsSettings, { topic: 'all', hours: NEWS_DEFAULTS.hours, view: 'all' });
    saveNewsSettings();
    syncNewsControls();
    renderNews();
}

function renderNews() {
    if (!newsState.loaded) return;
    const container = $('news-list');
    const query = $('news-search').value.trim().toLowerCase();
    const { list, pins } = allClustersWithPins();
    const now = Date.now() / 1000;
    let filteredOut = 0;

    const shown = list.filter((c) => {
        const pinned = Boolean(pins[c.id]);
        const s = c.summary;
        if (newsSettings.view === 'pinned' && !pinned) return false;
        if (newsSettings.view === 'multi' && c.articles.length < 2) return false;
        if (!pinned && now - c.last_ts > newsSettings.hours * 3600) return false;
        if (newsSettings.topic !== 'all' && (s && s.topic) !== newsSettings.topic) return false;
        if (query) {
            const hay = [clusterHeadline(c), s?.summary, ...(s?.key_points || []),
                ...c.articles.map((a) => `${a.title} ${a.source}`)].join(' ').toLowerCase();
            if (!hay.includes(query)) return false;
        }
        // off-topic last, so its count matches the other filters
        if (!pinned && s && s.on_topic === false) {
            filteredOut++;
            if (!newsSettings.showFiltered) return false;
        }
        return true;
    });

    const sorters = {
        updated: (a, b) => b.last_ts - a.last_ts,
        first: (a, b) => b.first_ts - a.first_ts,
        sources: (a, b) => (b.articles.length - a.articles.length) || (b.last_ts - a.last_ts),
        oldest: (a, b) => a.last_ts - b.last_ts,
    };
    shown.sort((a, b) => (Boolean(pins[b.id]) - Boolean(pins[a.id])) || sorters[newsSettings.sort](a, b));

    $('pin-count').textContent = Object.keys(pins).length;
    $('news-count').textContent = `${shown.length} stor${shown.length === 1 ? 'y' : 'ies'}`;
    $('filtered-count').textContent = filteredOut;
    $('tab-news-count').textContent = shown.length;

    const active = activeNewsFilters();
    const toggle = $('news-filter-toggle');
    toggle.textContent = active.length ? `Filters · ${active.length}` : 'Filters';
    toggle.classList.toggle('active', active.length > 0);
    const note = active.length ? `<div class="news-filter-note">Only showing: <b>${escapeHtml(active.join(' · '))}</b>
        <button class="link-btn" data-action="clear-filters">Show all</button></div>` : '';

    if (!shown.length) {
        const hint = filteredOut && !newsSettings.showFiltered ? ` ${filteredOut} off-topic hidden.` : '';
        container.innerHTML = `${note}<div class="empty">No stories match these filters.${hint}</div>`;
        return;
    }
    container.innerHTML = note + shown.map((c) => renderCard(c, Boolean(pins[c.id]))).join('');
}

function renderCard(c, pinned) {
    const s = c.summary;
    const expanded = newsState.expanded.has(c.id);
    const arts = [...c.articles].sort((a, b) => b.ts - a.ts);
    const n = arts.length;
    const hasState = arts.some((a) => a.state_affiliated);
    const timeLine = n > 1
        ? `Updated ${utcTime(c.last_ts, true)} UTC (${timeAgo(c.last_ts)}) · first ${utcTime(c.first_ts, true)}`
        : `${utcTime(c.last_ts, true)} UTC (${timeAgo(c.last_ts)})`;

    const badges = [
        pinned ? `<span class="badge pin">${c.archived ? 'Pinned · expired' : 'Pinned'}</span>` : '',
        s ? `<span class="badge topic">${escapeHtml(s.topic)}</span>` : '<span class="badge pending" title="The AI summary is written within the next runs">Summary pending</span>',
        `<span class="badge">${n} source${n > 1 ? 's' : ''}</span>`,
        hasState ? '<span class="badge state" title="Includes reports from government-controlled media">State media</span>' : '',
        s && s.on_topic === false ? '<span class="badge muted">Filtered: off-topic</span>' : '',
    ].join('');

    // no summary yet: the publisher's own teaser, or nothing (never an invented text). A summary that only
    // repeats the headline (headline-only sources) is not shown twice.
    const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    let summaryText = s ? s.summary : (arts[0].description || '');
    if (norm(summaryText) === norm(clusterHeadline(c)) || norm(summaryText) === norm(arts[0].title)) summaryText = '';
    const points = s && s.key_points && s.key_points.length
        ? `<ul class="points">${s.key_points.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : '';
    const sources = arts.map((a) => `
        <li>
            <span class="src-time">${utcTime(a.ts, true)}</span>
            <span class="src-name">${escapeHtml(a.source)}</span>
            ${a.state_affiliated ? '<span class="badge state">State media</span>' : ''}
            <a href="${escapeHtml(safeUrl(a.link))}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.title)}</a>
        </li>`).join('');
    const staleNote = s && s.n_articles && s.n_articles < n
        ? `<div class="muted small">Summary covers ${s.n_articles} of ${n} sources; update pending.</div>` : '';

    return `<article class="news-card ${pinned ? 'pinned' : ''} ${expanded ? 'expanded' : ''}" data-id="${escapeHtml(c.id)}">
        <header class="card-head" data-action="expand">
            <div class="card-meta">${badges}<span class="card-time">${timeLine}</span></div>
            <button class="pin-btn ${pinned ? 'active' : ''}" data-action="pin" title="${pinned ? 'Unpin' : 'Pin to top'}">${pinned ? '★ Pinned' : '☆ Pin'}</button>
        </header>
        <h3 class="card-title" data-action="expand">${escapeHtml(clusterHeadline(c))}</h3>
        ${summaryText ? `<p class="card-summary" data-action="expand">${escapeHtml(summaryText)}</p>` : ''}
        <div class="card-body">
            ${staleNote}
            ${points}
            <div class="sources-label">Sources (newest first)</div>
            <ul class="sources">${sources}</ul>
        </div>
        <button class="card-toggle" data-action="expand">${expanded ? 'Hide details' : `Details & ${n} source${n > 1 ? 's' : ''}`}</button>
    </article>`;
}

function renderFeedHealth() {
    const ok = newsState.feeds.filter((f) => f.status === 'ok').length;
    const ts = parseUtcStamp(newsState.generated);
    $('feed-health-summary').textContent =
        `News updated ${newsState.generated} UTC${ts ? ` (${timeAgo(ts)})` : ''} · ${ok}/${newsState.feeds.length} feeds OK`;
    $('feed-health-list').innerHTML = newsState.feeds.map((f) =>
        `<li><span class="${f.status === 'ok' ? 'up' : 'down'}">${escapeHtml(f.status)}</span> ${escapeHtml(f.feed)} · ${f.kept} kept of ${f.items}</li>`).join('');
}

// Topic list comes from data.json, so the menu always matches what the backend writes.
function fillTopicOptions() {
    const sel = $('news-topic');
    const topics = newsState.topics.length ? newsState.topics : [];
    const current = newsSettings.topic;
    sel.innerHTML = '<option value="all">All topics</option>' + topics.map((t) => `<option>${escapeHtml(t)}</option>`).join('');
    if (current !== 'all' && !topics.includes(current)) { newsSettings.topic = 'all'; saveNewsSettings(); }
    sel.value = newsSettings.topic;
}

let newsRetryTimer = null;
async function loadNews() {
    if (newsState.busy) return;
    newsState.busy = true;
    clearTimeout(newsRetryTimer);
    try {
        const data = await getDataFile('data.json');
        if (!data || data.version !== 1) throw new Error('news data is in another format; it updates on the next run');
        newsState.clusters = data.clusters || [];
        newsState.feeds = data.feeds || [];
        newsState.topics = data.topics || [];
        newsState.generated = data.generated_utc || '';
        newsState.loaded = true;
        fillTopicOptions();
        renderFeedHealth();
        renderNews();
    } catch (e) {
        if (!newsState.loaded) {
            $('news-list').innerHTML = `<div class="empty">News not available yet (${escapeHtml(e.message)}). Retrying every minute.</div>`;
        }
        newsRetryTimer = setTimeout(loadNews, NEWS_RETRY_MS);
    } finally {
        newsState.busy = false;
    }
}

function syncNewsControls() {
    $('news-topic').value = newsSettings.topic;
    $('news-view').value = newsSettings.view;
    $('news-hours').value = String(newsSettings.hours);
    $('news-sort').value = newsSettings.sort;
    $('news-show-filtered').checked = newsSettings.showFiltered;
}

function bindNewsControls() {
    const bind = (id, key, cast = (v) => v) => $(id).addEventListener('change', (e) => {
        newsSettings[key] = cast(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
        saveNewsSettings();
        renderNews();
    });
    bind('news-topic', 'topic');
    bind('news-view', 'view');
    bind('news-hours', 'hours', Number);
    bind('news-sort', 'sort');
    bind('news-show-filtered', 'showFiltered');
    $('news-search').addEventListener('input', renderNews);
    // phones: the filter menus are folded away behind a button
    $('news-filter-toggle').addEventListener('click', (e) => {
        const open = document.querySelector('.news-toolbar').classList.toggle('filters-open');
        e.currentTarget.setAttribute('aria-expanded', String(open));
    });
    $('pin-filter').addEventListener('click', () => {
        newsSettings.view = newsSettings.view === 'pinned' ? 'all' : 'pinned';
        saveNewsSettings();
        syncNewsControls();
        renderNews();
    });
    $('expand-all').addEventListener('click', () => {
        document.querySelectorAll('.news-card').forEach((el) => newsState.expanded.add(el.dataset.id));
        renderNews();
    });
    $('collapse-all').addEventListener('click', () => { newsState.expanded.clear(); renderNews(); });
    $('news-list').addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        const actionEl = e.target.closest('[data-action]');
        if (actionEl && actionEl.dataset.action === 'clear-filters') { clearNewsFilters(); return; }
        const card = e.target.closest('.news-card');
        if (!actionEl || !card) return;
        const id = card.dataset.id;
        if (actionEl.dataset.action === 'pin') {
            togglePin(id);
            return;
        }
        if (newsState.expanded.has(id)) newsState.expanded.delete(id); else newsState.expanded.add(id);
        card.classList.toggle('expanded');
        const n = card.querySelectorAll('.sources li').length;
        card.querySelector('.card-toggle').textContent = card.classList.contains('expanded')
            ? 'Hide details' : `Details & ${n} source${n > 1 ? 's' : ''}`;
    });
}

function startNews() {
    syncNewsControls();
    bindNewsControls();
    every(NEWS_REFRESH_MS, loadNews);
}

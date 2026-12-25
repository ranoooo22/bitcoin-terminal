'use strict';

/*
 * Footer line: when the update workflow last ran (status.json, written by aggregator.py) and
 * whether a data job failed. A missing file is retried every 60 s.
 */

const STATUS_POLL_MS = 60 * 1000;
const STATUS_STALE_MIN = 30;   // the workflow runs every 10 min; older than this means it is stuck

async function pollStatus() {
    const el = $('backend-status');
    try {
        const s = await getDataFile('status.json');
        const ts = parseUtcStamp(s.generated_utc);
        const jobs = Object.entries(s.jobs || {});
        const failed = jobs.filter(([, j]) => !j.ok).map(([name]) => name);
        const stale = ts && (Date.now() / 1000 - ts) / 60 > STATUS_STALE_MIN;
        el.innerHTML = `Data update: last run ${ts ? `${escapeHtml(s.generated_utc)} UTC (${timeAgo(ts)})` : '–'}`
            + (failed.length ? ` · <span class="down">failed: ${escapeHtml(failed.join(', '))}</span>` : ` · ${jobs.length} ${jobs.length === 1 ? "job" : "jobs"} ok`)
            + (stale ? ' · <span class="down">no update for over 30 min</span>' : '');
    } catch (e) {
        el.textContent = `Data update: status not available yet (${e.message}), retrying every 60 s.`;
    }
}

function startStatus() { every(STATUS_POLL_MS, pollStatus); }

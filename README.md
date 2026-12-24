# bitcoin-terminal

Static Bitcoin market page (GitHub Pages): raw market data with source and timestamp, no signals or forecasts.

- **Frontend:** `index.html`, `style.css`, one script per feature in `js/` (vanilla JS, Lightweight Charts 4.1.1). Live prices come straight from the exchange APIs in the browser; everything else is read from the JSON files in this repo.
- **Backend:** `.github/workflows/update_data.yml` runs `aggregator.py` (Python 3.11), which calls `extras.run_all()`. Each data job writes its own JSON file; the workflow commits them. The workflow is started only by `workflow_dispatch` (cron-job.org every 10 min).
- **Plan and rules:** see `PROMPT.md`.

## Data files

| File | Written by | Content |
| --- | --- | --- |
| `status.json` | `aggregator.py` | Time of the last run and the result of each data job |
| `probe.json` | `extras.update_probe` | HTTP status of exchange/data APIs as seen from the GitHub runner (diagnostic, hourly) |

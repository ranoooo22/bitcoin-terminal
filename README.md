# bitcoin-terminal

Static Bitcoin market page (GitHub Pages): raw market data with source and timestamp, no signals or forecasts.

- **Frontend:** `index.html`, `style.css`, one script per feature in `js/` (vanilla JS, Lightweight Charts 4.1.1). Live prices come straight from the exchange APIs in the browser; everything else is read from the JSON files in this repo.
- **Backend:** `.github/workflows/update_data.yml` runs `aggregator.py` (Python 3.11), which runs `derivs.update_derivs`, `hl.update_hl`, `news.update_news` and `extras.run_all()`. Each data job writes its own JSON file; the workflow commits them. The workflow is started only by `workflow_dispatch` (cron-job.org every 10 min).
- **Plan and rules:** see `PROMPT.md`.

## Data files

| File | Written by | Content |
| --- | --- | --- |
| `status.json` | `aggregator.py` | Time of the last run and the result of each data job |
| `data.json` | `news.py` | News stories: clustered articles from RSS and Google News, AI summaries (Gemini) with topic and relevance |
| `derivs.json` | `derivs.py` | OKX BTC-USDT perpetual: hourly open interest, taker volume, long/short ratios (~30 days), funding history, liquidations collected every run (hourly totals, largest of 24 h) |
| `hl_liq.json` | `hl.py` | Hyperliquid BTC perpetual: public positions found so far (side, size, entry, liquidation price, leverage; no wallet addresses) and their share of Hyperliquid's BTC open interest. The wallet list behind it (`hl_wallets.json`) stays in the Actions cache, not in the repo |
| `probe.json` | `extras.update_probe` | HTTP status of exchange/data APIs as seen from the GitHub runner (diagnostic, hourly) |

Order books (OKX BTC-USDT perp and spot, Hyperliquid BTC) are read live in the browser every 10 s (`js/book.js`); nothing of them is stored.

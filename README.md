# bitcoin-terminal

Static Bitcoin and Ether market page (GitHub Pages): raw market data with source and timestamp, no signals or forecasts.

- **Frontend:** `index.html`, `style.css`, one script per feature in `js/` (vanilla JS, Lightweight Charts 4.1.1). Live prices come straight from the exchange APIs in the browser (the index price from OKX's public WebSocket, with a 2 s REST poll while the stream is down); everything else is read from the JSON files in this repo. The Full screen button shows the chart with all its layers and small charts over the whole window (`js/expand.js`).
- **Coin switch:** BTC or ETH, chosen on the Market tab (`ASSETS` in `js/util.js`). The choice is kept in the browser and in the address (`?asset=eth`); switching reloads the page. News and status are the same for both.
- **Backend:** `.github/workflows/update_data.yml` runs `aggregator.py` (Python 3.11), which runs `derivs.update_derivs` (BTC and ETH), `hl.update_hl`, `news.update_news` and `extras.run_all()`. Each data job writes its own JSON file; the workflow commits them. The workflow is started only by `workflow_dispatch` (cron-job.org every 10 min).
- **Plan and rules:** see `PROMPT.md`.

## Data files

| File | Written by | Content |
| --- | --- | --- |
| `status.json` | `aggregator.py` | Time of the last run and the result of each data job |
| `data.json` | `news.py` | News stories: clustered articles from RSS and Google News, AI summaries (Gemini) with topic and relevance |
| `derivs.json`, `derivs_eth.json` | `derivs.py` | OKX BTC-USDT / ETH-USDT perpetual: hourly open interest, taker volume, long/short ratios (~30 days), funding history, liquidations collected every run (hourly totals, largest of 24 h). Amounts in the file's coin |
| `hl_liq.json`, `hl_liq_eth.json` | `hl.py` | Hyperliquid BTC / ETH perpetual: public positions with a liquidation price within ±30% of the price (side, size, entry, liquidation price, leverage; no wallet addresses), and the share of Hyperliquid's open interest found. The wallet list behind them (`hl_wallets.json`) stays in the Actions cache, not in the repo |
| `probe.json` | `extras.update_probe` | HTTP status of exchange/data APIs as seen from the GitHub runner (diagnostic, hourly) |

Order books (OKX perp and spot, Hyperliquid) are read live in the browser every 10 s (`js/book.js`); nothing of them is stored.

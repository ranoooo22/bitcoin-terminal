"""Entry point of the update workflow (python -u aggregator.py).

Runs the derivatives jobs (derivs.py -> derivs.json for BTC, derivs_eth.json for ETH), the Hyperliquid
positions job (hl.py -> hl_liq.json, hl_liq_eth.json), the news pipeline (news.py -> data.json), then
the market data jobs in extras.py, then
writes status.json: when this run finished and which jobs worked, so the page can show how
fresh the backend data is.

A failed job never stops the others. Failed job names are written to .failed_jobs, which the
workflow reads after the push to mark the run failed (data of the other jobs is still saved).
"""
import json
import os
import time
from datetime import datetime, timezone

import derivs
import extras
import hl
import news

STATUS_FILE = "status.json"
FAILED_MARKER = ".failed_jobs"


def main():
    started = time.time()
    # derivatives first: quick, and the liquidation pages should be read as soon as possible
    results = {"derivs": extras.run_job(derivs.update_derivs)}
    results["derivs_eth"] = extras.run_job(derivs.update_derivs_eth)
    results["hyperliquid"] = extras.run_job(hl.update_hl)
    results["news"] = extras.run_job(news.update_news)
    results.update(extras.run_all())
    failed = [name for name, r in results.items() if not r["ok"]]

    status = {
        "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M"),
        "run_seconds": round(time.time() - started, 1),
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "jobs": results,
    }
    extras.write_json(STATUS_FILE, status)

    if failed:
        with open(FAILED_MARKER, "w", encoding="utf-8") as f:
            f.write(", ".join(failed))
    elif os.path.exists(FAILED_MARKER):
        os.remove(FAILED_MARKER)
    print(f"Done in {status['run_seconds']} s; failed jobs: {', '.join(failed) or 'none'}")


if __name__ == "__main__":
    main()

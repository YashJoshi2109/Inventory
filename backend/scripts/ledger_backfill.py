"""Publish the cloud app's inventory to the ledger relay, once; or report on it.

    PYTHONPATH=. python scripts/ledger_backfill.py status     # what is published, owed, stuck
    PYTHONPATH=. python scripts/ledger_backfill.py backfill   # register the cloud device, publish all
    PYTHONPATH=. python scripts/ledger_backfill.py deliver    # publish what is pending now
    PYTHONPATH=. python scripts/ledger_backfill.py resync     # compare Postgres with the relay (read-only)
    PYTHONPATH=. python scripts/ledger_backfill.py dry-run    # what ingesting devices' rows would change

The database is the one the settings name (POSTGRES_* / DATABASE_URL).
`backfill` is idempotent: a second run enqueues and publishes nothing. It
prints counts only, never row contents. The same operations are available to
an admin over HTTP: POST /api/v1/ledger/cloud/backfill, GET .../cloud/status,
GET .../cloud/resync-check, POST .../cloud/ingest/run {"dry_run": true}.
See docs/LEDGER_CLOUD_BRIDGE.md, "Production rollout".
"""
from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

from app.core.database import AsyncSessionLocal, engine
from app.services import ledger_ingest, ledger_publisher, ledger_view


def _counts_only(report: dict[str, Any]) -> dict[str, Any]:
    """A dry-run report without its per-row lines, which name items."""
    return {k: (len(v) if k in ("changes", "errors") else v) for k, v in report.items()}


async def main(command: str) -> int:
    async with AsyncSessionLocal() as session:
        async with session.begin():
            if command == "backfill":
                out = (await ledger_publisher.backfill(session)).as_dict()
            elif command == "deliver":
                out = (await ledger_publisher.deliver(session, limit=None)).as_dict()
            elif command == "status":
                out = await ledger_publisher.outbox_status(session)
            elif command == "resync":
                check = await ledger_view.resync_check(session)
                out = {**check, "differences": sorted({d["field"] for d in check["differences"]}),
                       "ledger_only_items": len(check["ledger_only_items"])}
            elif command == "dry-run":
                out = _counts_only((await ledger_ingest.ingest(session, dry_run=True)).as_dict())
            else:
                print(__doc__)
                return 2
    async with AsyncSessionLocal() as session:
        status = await ledger_publisher.outbox_status(session)
    await engine.dispose()
    print(json.dumps({"result": out, "status_after": status}, indent=2, default=str))
    return 1 if status["stuck"] else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "status")))

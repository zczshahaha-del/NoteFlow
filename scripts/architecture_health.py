"""Local report, with a separate process budget and optional restore receipt."""
import argparse
import asyncio
import json
import sys
from pathlib import Path
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from app.database import engine
from app.services.observability import architecture_snapshot


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--processes", type=int, default=1)
    parser.add_argument("--reserve", type=int, default=10)
    parser.add_argument("--restore-receipt", type=Path)
    parser.add_argument("--max-backup-hours", type=int, default=24)
    args = parser.parse_args()
    if min(args.processes, args.reserve, args.max_backup_hours) < 1:
        parser.error("use positive budgets")
    try:
        data = await architecture_snapshot(processes=args.processes, reserve=args.reserve)
        if args.restore_receipt:
            receipt = json.loads(args.restore_receipt.read_text())
            if receipt.get("restored") is not True or not receipt.get("verifiedBackupAt"):
                raise ValueError("expected verified restore receipt")
            when = datetime.fromisoformat(receipt["verifiedBackupAt"])
            data["verified_backup_at"] = when.isoformat()
            if not 0 <= (datetime.now(timezone.utc) - when).total_seconds() <= args.max_backup_hours * 3600:
                data["alerts"].append("backup_expired")
        else:
            data["alerts"].append("backup_unverified")
        print(json.dumps(data))
        return int(bool(data["alerts"]))
    finally:
        await engine.dispose()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

import csv
import yaml
from datetime import datetime, timedelta, timezone
from pathlib import Path
import aiosqlite

from .database import get_db_path

_cfg = yaml.safe_load(Path("config.yaml").read_text())["csv"]
CSV_PATH = Path(_cfg["path"])
COL_MAP: dict[str, str] = _cfg["column_map"]
SUBJECT_COLS = list(COL_MAP.keys())


def _parse_started_at(date_str: str, time_str: str) -> str:
    try:
        dt = datetime.strptime(f"{date_str} {time_str}", "%Y-%m-%d %H:%M")
        return dt.replace(tzinfo=timezone.utc).isoformat()
    except ValueError:
        try:
            dt = datetime.strptime(f"{date_str} {time_str}", "%Y-%m-%d %H:%M:%S")
            return dt.replace(tzinfo=timezone.utc).isoformat()
        except ValueError:
            return datetime.now(timezone.utc).isoformat()


def _csv_key(date_str: str, time_str: str, col: str) -> str:
    return f"{date_str}|{time_str}|{col}"


async def import_csv() -> dict:
    if not CSV_PATH.exists():
        return {"error": f"CSV not found at {CSV_PATH}"}

    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        existing = await db.execute_fetchall(
            "SELECT started_at, subject FROM study_sessions WHERE is_manual = 0"
        )
        existing_keys = {
            f"{r['started_at']}|{r['subject']}" for r in existing
        }

    added = 0
    skipped = 0
    rows_to_insert = []

    with open(CSV_PATH, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            date_str = row.get("date", "").strip()
            time_str = row.get("start_time", "").strip()
            if not date_str or not time_str:
                continue

            started_at = _parse_started_at(date_str, time_str)

            for col in SUBJECT_COLS:
                raw = row.get(col, "0").strip()
                try:
                    hours = float(raw)
                except ValueError:
                    continue
                if hours <= 0:
                    continue

                subject = COL_MAP[col]
                key = f"{started_at}|{subject}"
                if key in existing_keys:
                    skipped += 1
                    continue

                duration_mins = round(hours * 60, 2)
                ended_at = (
                    datetime.fromisoformat(started_at) + timedelta(minutes=duration_mins)
                ).isoformat()

                rows_to_insert.append(
                    (subject, "", started_at, ended_at, duration_mins, "", 0)
                )
                existing_keys.add(key)
                added += 1

    if rows_to_insert:
        async with aiosqlite.connect(get_db_path()) as db:
            await db.executemany(
                "INSERT INTO study_sessions (subject, topic, started_at, ended_at, duration_mins, notes, is_manual) VALUES (?,?,?,?,?,?,?)",
                rows_to_insert,
            )
            await db.commit()

    return {"added": added, "skipped": skipped, "total_rows": added + skipped}


def append_to_csv(subject: str, started_at: str, duration_mins: float) -> None:
    reverse_map = {v: k for k, v in COL_MAP.items()}
    col = reverse_map.get(subject)
    if not col:
        return

    try:
        dt = datetime.fromisoformat(started_at)
        date_str = dt.strftime("%Y-%m-%d")
        time_str = dt.strftime("%H:%M")
    except Exception:
        return

    hours = round(duration_mins / 60, 4)
    row = {"date": date_str, "start_time": time_str}
    for c in SUBJECT_COLS:
        row[c] = hours if c == col else 0.0

    fieldnames = ["date", "start_time"] + SUBJECT_COLS
    new_file = not CSV_PATH.exists()
    CSV_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(CSV_PATH, "a", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        if new_file:
            writer.writeheader()
        writer.writerow(row)

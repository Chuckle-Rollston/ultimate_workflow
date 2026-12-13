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


def _col_to_subject(col: str) -> str:
    """CSV column header -> subject display name. Uses the user's editable map
    first, then config, then humanises unknowns (e.g. 'biology' -> 'Biology')
    so a log from another setup still imports instead of being dropped."""
    from .subjects import col_to_name
    m = col_to_name()
    if col in m:
        return m[col]
    if col in COL_MAP:
        return COL_MAP[col]
    return col.replace("_", " ").strip().title()


def _subject_to_col(subject: str) -> str:
    """Subject display name -> CSV column header (inverse of _col_to_subject)."""
    from .subjects import name_to_col
    m = name_to_col()
    if subject in m:
        return m[subject]
    for k, v in COL_MAP.items():
        if v == subject:
            return k
    return subject.strip().lower().replace(" ", "_")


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


async def import_csv(replace: bool = False) -> dict:
    if not CSV_PATH.exists():
        return {"error": f"CSV not found at {CSV_PATH}"}

    from .subjects import sync_from_csv
    sync_from_csv()

    async with aiosqlite.connect(get_db_path()) as db:
        if replace:
            # wipe all existing study sessions so the DB reflects only this CSV
            await db.execute("DELETE FROM study_sessions")
            await db.commit()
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
        header = reader.fieldnames or []
        # Import whatever subject columns the file actually has, not just the
        # ones in config — so logs from other setups (e.g. a 'biology' column)
        # come in too, mapped to a sensible subject name.
        data_cols = [c for c in header if c not in ("date", "start_time")]
        for row in reader:
            date_str = (row.get("date") or "").strip()
            time_str = (row.get("start_time") or "").strip()
            if not date_str or not time_str:
                continue

            started_at = _parse_started_at(date_str, time_str)

            for col in data_cols:
                raw = (row.get(col) or "0").strip()
                try:
                    hours = float(raw)
                except ValueError:
                    continue
                if hours <= 0:
                    continue

                subject = _col_to_subject(col)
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


def dedupe_csv() -> dict:
    """Remove rows that share a (date, start_time) with another row, keeping the
    one with the most logged study time. Returns how many were removed."""
    if not CSV_PATH.exists():
        return {"removed": 0}

    from .subjects import sync_from_csv
    sync_from_csv()

    with open(CSV_PATH, newline="") as f:
        rows = list(csv.reader(f))
    if len(rows) <= 1 or rows[0][:2] != ["date", "start_time"]:
        return {"removed": 0}
    header, data = rows[0], rows[1:]

    def score(r):
        total = 0.0
        for v in r[2:]:
            try:
                total += float(v)
            except (ValueError, TypeError):
                pass
        return total

    groups: dict = {}
    for i, r in enumerate(data):
        if len(r) >= 2:
            groups.setdefault((r[0], r[1]), []).append(i)

    drop = set()
    for idxs in groups.values():
        if len(idxs) > 1:
            keep = max(idxs, key=lambda i: score(data[i]))
            drop.update(i for i in idxs if i != keep)

    if not drop:
        return {"removed": 0}

    kept = [r for i, r in enumerate(data) if i not in drop]
    with open(CSV_PATH, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(header)
        writer.writerows(kept)
    return {"removed": len(drop)}


def append_to_csv(subject: str, started_at: str, duration_mins: float) -> None:
    col = _subject_to_col(subject)

    try:
        dt = datetime.fromisoformat(started_at)
        date_str = dt.strftime("%Y-%m-%d")
        time_str = dt.strftime("%H:%M")
    except Exception:
        return

    hours = round(duration_mins / 60, 4)

    # Align to the columns the file already has, so we never misalign a log
    # that came from a different setup. Add a column if this subject is new.
    rows: list[dict] = []
    data_cols = list(SUBJECT_COLS)
    if CSV_PATH.exists():
        with open(CSV_PATH, newline="") as f:
            reader = csv.DictReader(f)
            hdr = reader.fieldnames or []
            if hdr[:2] == ["date", "start_time"]:
                data_cols = list(hdr[2:])
                rows = list(reader)
    if col not in data_cols:
        data_cols.append(col)

    # Same (date, start-minute, subject) as a row already in the file -- this is
    # that same session's duration growing (the once-a-minute live-progress
    # writer, then the final write at Stop) -- update it in place rather than
    # appending a duplicate that would otherwise need a dedupe pass to resolve.
    target = None
    for r in rows:
        if r.get("date") != date_str or r.get("start_time") != time_str:
            continue
        try:
            existing = float(r.get(col) or 0)
        except (ValueError, TypeError):
            existing = 0.0
        if existing > 0:
            target = r
            break

    if target is not None:
        target[col] = hours
    else:
        new_row = {"date": date_str, "start_time": time_str}
        for c in data_cols:
            new_row[c] = hours if c == col else 0.0
        rows.append(new_row)

    fieldnames = ["date", "start_time"] + data_cols
    CSV_PATH.parent.mkdir(parents=True, exist_ok=True)
    # Rewrite the whole file so a newly-added column is backfilled consistently.
    with open(CSV_PATH, "w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        for r in rows:
            out = {"date": r.get("date", ""), "start_time": r.get("start_time", "")}
            for c in data_cols:
                val = r.get(c)
                out[c] = val if val not in (None, "") else 0.0
            writer.writerow(out)

"""Runtime-editable subject map.

A single source of truth for subject display names + colors and how CSV columns
map to them. Seeded from config.yaml on first use, then editable at runtime
(stored in the app_kv table) so users can rename subjects without touching code.

Each entry: {"col": "<csv column or ''>", "name": "<display name>", "color": "<hex>",
"folder": "<Apple Notes folder or ''>"}
"""
import json
import sqlite3
import yaml
from pathlib import Path

from .database import get_db_path

_cfg = yaml.safe_load(Path("config.yaml").read_text())
_CSV_COL_MAP: dict = _cfg.get("csv", {}).get("column_map", {})
_CFG_SUBJECTS: list = _cfg.get("subjects", [])
_DEFAULT_COLORS = {s["name"]: s.get("color", "#8c9ae0") for s in _CFG_SUBJECTS}
_CFG_FOLDERS = {s["name"]: s.get("folder", "") for s in _CFG_SUBJECTS}
_FALLBACK = "#8c9ae0"
_PALETTE = ["#8c9ae0", "#9ab6c8", "#d77a7a", "#b3bd95", "#e6915d", "#c48fd1", "#7fc9a8", "#e0b95c"]


def seed_map() -> list:
    """Build the initial subject map from config.yaml."""
    out, seen = [], set()
    for col, name in _CSV_COL_MAP.items():
        out.append({
            "col": col, "name": name,
            "color": _DEFAULT_COLORS.get(name, _FALLBACK),
            "folder": _CFG_FOLDERS.get(name, ""),
        })
        seen.add(name)
    for s in _CFG_SUBJECTS:
        if s["name"] not in seen:
            out.append({"col": "", "name": s["name"], "color": s.get("color", _FALLBACK), "folder": s.get("folder", "")})
            seen.add(s["name"])
    return out


def get_subject_map() -> list:
    """Return the stored map, seeding + persisting from config on first use."""
    try:
        con = sqlite3.connect(get_db_path())
        row = con.execute("SELECT value_json FROM app_kv WHERE key='subject_map'").fetchone()
        if row:
            data = json.loads(row[0])
            con.close()
            if isinstance(data, list) and data:
                for it in data:
                    it.setdefault("folder", "")
                return data
            con = sqlite3.connect(get_db_path())
        seeded = seed_map()
        con.execute(
            "INSERT OR REPLACE INTO app_kv (key, value_json) VALUES ('subject_map', ?)",
            (json.dumps(seeded),),
        )
        con.commit()
        con.close()
        return seeded
    except Exception:
        return seed_map()


def save_subject_map(items: list) -> None:
    con = sqlite3.connect(get_db_path())
    con.execute(
        "INSERT OR REPLACE INTO app_kv (key, value_json) VALUES ('subject_map', ?)",
        (json.dumps(items),),
    )
    con.commit()
    con.close()


def col_to_name() -> dict:
    return {it["col"]: it["name"] for it in get_subject_map() if it.get("col")}


def name_to_col() -> dict:
    return {it["name"]: it["col"] for it in get_subject_map() if it.get("col")}


def notes_subjects() -> dict:
    """Subjects that have a real Apple Notes folder to sync, keyed by their
    current (possibly renamed) display name."""
    return {it["name"]: it for it in get_subject_map() if it.get("folder")}


def _next_color(existing: list) -> str:
    used = {it.get("color") for it in existing}
    for c in _PALETTE:
        if c not in used:
            return c
    return _FALLBACK


def _csv_data_columns() -> list:
    """Header columns from the study-log CSV, in file order, minus date/start_time."""
    import csv
    from .csv_sync import CSV_PATH
    if not CSV_PATH.exists():
        return []
    with open(CSV_PATH, newline="") as f:
        header = next(csv.reader(f), None) or []
    return [c.strip() for c in header if c.strip() and c.strip() not in ("date", "start_time")]


def _migrate_renames(renames: list) -> None:
    """Move every table that tags rows by subject name from old names to new
    ones, so a rename really does apply everywhere (timer history, notes,
    marked papers, assessments, goals, trackers, homework) and nothing is
    left orphaned under the stale name."""
    if not renames:
        return
    con = sqlite3.connect(get_db_path())
    for old_name, new_name in renames:
        con.execute("UPDATE study_sessions SET subject = ? WHERE subject = ?", (new_name, old_name))
        con.execute("UPDATE notes SET subject = ? WHERE subject = ?", (new_name, old_name))
        con.execute("UPDATE papers SET subject = ? WHERE subject = ?", (new_name, old_name))
        con.execute("UPDATE assessments SET subject = ? WHERE subject = ?", (new_name, old_name))
        con.execute("UPDATE homework SET subject = ? WHERE subject = ?", (new_name, old_name))
        # goals.subject and tracker_data.subject are unique/primary keys, so only
        # migrate when nothing already occupies the new name (avoids a collision).
        con.execute(
            "UPDATE goals SET subject = ? WHERE subject = ? "
            "AND NOT EXISTS (SELECT 1 FROM goals WHERE subject = ?)",
            (new_name, old_name, new_name),
        )
        con.execute(
            "UPDATE tracker_data SET subject = ? WHERE subject = ? "
            "AND NOT EXISTS (SELECT 1 FROM tracker_data WHERE subject = ?)",
            (new_name, old_name, new_name),
        )
    row = con.execute("SELECT data_json FROM marks_data WHERE key = 'all'").fetchone()
    if row:
        data = json.loads(row[0])
        changed = False
        for old_name, new_name in renames:
            if old_name in data and new_name not in data:
                data[new_name] = data.pop(old_name)
                changed = True
        if changed:
            con.execute(
                "INSERT INTO marks_data (key, data_json, updated_at) VALUES ('all', ?, CURRENT_TIMESTAMP) "
                "ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json, updated_at = CURRENT_TIMESTAMP",
                (json.dumps(data),),
            )
    con.commit()
    con.close()


def sync_from_csv() -> dict:
    """Reconcile the subject map with the CSV's current header so the site's
    class list always matches the CSV -- no manual edit or button click needed.

    Columns that still appear verbatim in the CSV are left untouched (so
    re-ordering columns is a no-op). Any column whose header text changed is
    treated as a rename of whichever existing entry it lines up with once the
    unchanged ones are set aside -- so history (sessions, marks) carries over
    to the new name instead of being orphaned under the old one. Columns with
    no prior match are appended as brand-new classes.
    """
    new_cols = _csv_data_columns()
    if not new_cols:
        return {"renamed": [], "added": 0}

    result = [dict(it) for it in get_subject_map()]
    new_col_set = set(new_cols)

    matched_cols = {it["col"] for it in result if it.get("col") and it["col"] in new_col_set}
    unmatched_entry_idx = [
        i for i, it in enumerate(result) if it.get("col") and it["col"] not in new_col_set
    ]
    leftover_cols = [c for c in new_cols if c not in matched_cols]

    renames = []
    added = 0
    for pos, col in enumerate(leftover_cols):
        if pos < len(unmatched_entry_idx):
            entry = result[unmatched_entry_idx[pos]]
            old_name = entry["name"]
            entry["col"] = col
            entry["name"] = col
            if old_name != col:
                renames.append((old_name, col))
        else:
            result.append({"col": col, "name": col, "color": _next_color(result), "folder": ""})
            added += 1

    if renames:
        _migrate_renames(renames)
    if renames or added:
        save_subject_map(result)
    return {"renamed": renames, "added": added}

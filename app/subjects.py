"""Runtime-editable subject map.

A single source of truth for subject display names + colors and how CSV columns
map to them. Seeded from config.yaml on first use, then editable at runtime
(stored in the app_kv table) so users can rename subjects without touching code.

Each entry: {"col": "<csv column or ''>", "name": "<display name>", "color": "<hex>"}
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
_FALLBACK = "#8c9ae0"


def seed_map() -> list:
    """Build the initial subject map from config.yaml."""
    out, seen = [], set()
    for col, name in _CSV_COL_MAP.items():
        out.append({"col": col, "name": name, "color": _DEFAULT_COLORS.get(name, _FALLBACK)})
        seen.add(name)
    for s in _CFG_SUBJECTS:
        if s["name"] not in seen:
            out.append({"col": "", "name": s["name"], "color": s.get("color", _FALLBACK)})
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

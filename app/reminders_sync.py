import re
import subprocess
from datetime import datetime
from pathlib import Path
import aiosqlite
from .database import get_db_path

_SUBJECT_PATTERNS = [
    (r"\bme2\b|math\s*ext\s*2|maths\s*ext\s*2", "Math Ext 2"),
    (r"\bme1\b|math\s*ext\s*1|maths\s*ext\s*1", "Math Ext 1"),
    (r"math\s*ext\b|maths\s*ext\b",              "Math Ext 1"),  # no number → default to Ext 1
    (r"\bphysics\b|\bphys\b",                    "Physics"),
    (r"\becon\b|\beconomics\b|\beconomic\b",      "Economics"),
    (r"\benglish\b|\beng\b",                      "English"),
]

# Lists whose reminders should never be imported (e.g. our own Study Plan pushes)
_SKIP_LISTS = {"Study Plan", "Scheduled Reminders"}


def _parse_subject(title: str) -> str:
    t = title.lower()
    for pattern, subject in _SUBJECT_PATTERNS:
        if re.search(pattern, t):
            return subject
    return "General"


def _parse_date(raw: str) -> str | None:
    if not raw or raw.strip() == "missing value":
        return None
    for fmt in ("%A, %d %B %Y at %H:%M:%S", "%A, %B %d, %Y at %H:%M:%S"):
        try:
            return datetime.strptime(raw.strip(), fmt).date().isoformat()
        except ValueError:
            continue
    return None


_SCRIPT_PATH = Path(__file__).parent.parent / "fetch_hw.applescript"


def fetch_hw_reminders() -> list[dict]:
    """Run the AppleScript file to get HW reminders. Returns [] on timeout/error."""
    try:
        r = subprocess.run(
            ["osascript", str(_SCRIPT_PATH)],
            capture_output=True, text=True, timeout=45
        )
        raw = r.stdout.strip()
    except subprocess.TimeoutExpired:
        return []
    except Exception:
        return []

    items = []
    for block in raw.split("###"):
        block = block.strip()
        if not block:
            continue
        parts = block.split("|||")
        if len(parts) < 4:
            continue
        items.append({
            "list": parts[0].strip(),
            "title": parts[1].strip(),
            "due_raw": parts[2].strip(),
            "completed": parts[3].strip().lower() == "true",
        })
    return items


async def sync_hw_reminders() -> dict:
    import asyncio
    reminders = await asyncio.to_thread(fetch_hw_reminders)
    added = updated = no_date = 0

    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        for r in reminders:
            # Skip our own generated lists
            if r["list"] in _SKIP_LISTS:
                continue

            title_lower = r["title"].lower()
            is_exam = "exam" in title_lower
            is_hw   = ("hw" in title_lower or "homework" in title_lower
                       or "assignment" in title_lower or "due" in title_lower)
            subject = _parse_subject(r["title"])
            has_subject = subject != "General"

            # Keep only school-relevant reminders
            if not is_exam and not is_hw and not has_subject:
                continue

            due_date = _parse_date(r["due_raw"])
            is_done = 1 if r["completed"] else 0
            item_type = "exam" if is_exam else "homework"

            existing = await db.execute_fetchall(
                "SELECT id, is_completed FROM homework WHERE reminder_title = ? AND source_list = ?",
                (r["title"], r["list"])
            )

            if existing:
                hw_id = existing[0]["id"]
                if existing[0]["is_completed"] != is_done:
                    await db.execute(
                        "UPDATE homework SET is_completed = ?, synced_at = CURRENT_TIMESTAMP WHERE id = ?",
                        (is_done, hw_id)
                    )
                    if due_date:
                        await db.execute(
                            "UPDATE assessments SET completed = ? WHERE id = (SELECT assessment_id FROM homework WHERE id = ?)",
                            (is_done, hw_id)
                        )
                    updated += 1
                continue

            if not due_date:
                no_date += 1

            assessment_id = None
            if due_date:
                cur = await db.execute(
                    "INSERT OR IGNORE INTO assessments (subject, title, type, date, weight, notes, source, completed) VALUES (?,?,?,?,?,?,?,?)",
                    (subject, r["title"], item_type, due_date, 0, "From Reminders", "reminders", is_done)
                )
                assessment_id = cur.lastrowid or None

            await db.execute(
                "INSERT INTO homework (reminder_title, subject, due_date, is_completed, source_list, assessment_id) VALUES (?,?,?,?,?,?)",
                (r["title"], subject, due_date, is_done, r["list"], assessment_id)
            )
            added += 1

        await db.commit()

    return {
        "added": added,
        "updated": updated,
        "no_date": no_date,
        "total": len(reminders),
    }


async def get_homework() -> list[dict]:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT * FROM homework ORDER BY is_completed ASC, due_date ASC NULLS LAST"
        )
        return [dict(r) for r in rows]

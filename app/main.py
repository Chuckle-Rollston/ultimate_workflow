import json
import yaml
import asyncio
import aiosqlite
from datetime import datetime, timezone
from pathlib import Path
from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel

from .database import init_db, get_db_path
from .notes import get_notes_in_folder, html_to_plain, create_note_in_folder
from .ollama_client import (
    check_ollama, extract_and_clean, convert_to_latex, classify_note, summarize_note
)
from .marker import run_marking
from .analyzer import get_weakness_data, get_subject_stats
from .csv_sync import import_csv, append_to_csv, dedupe_csv
from .reminders_sync import sync_hw_reminders, get_homework
from .planner import build_plan, get_latest_plan

app = FastAPI(title="Study Workflow")
app.mount("/static", StaticFiles(directory="static"), name="static")

_cfg = yaml.safe_load(Path("config.yaml").read_text())
LATEX_FOLDER = _cfg["notes"]["latex_folder"]
PUSH_LATEX = _cfg["notes"].get("push_latex_to_notes", True)

_sync_status = {"running": False, "progress": "", "last_run": None, "errors": [], "folders": {}, "added": 0, "updated": 0}
_ai_status = {"running": False, "progress": "", "done": 0, "total": 0, "errors": [], "current_output": ""}


async def _live_csv_writer():
    """Every minute, write the currently-running session's elapsed time to the CSV
    so the spreadsheet itself shows live progress -- independent of whether the
    browser tab is open, focused, or even on the Timer view. append_to_csv upserts
    by (date, start-minute, subject), so this updates the same row in place rather
    than piling up a duplicate per tick.

    Server and browser are the same machine here (bound to 127.0.0.1), so
    datetime.now() matches the wall-clock convention started_at is stored in
    (see start_session) -- unlike real UTC, which would be off by the local
    timezone offset. Pausing isn't known to the backend (it's client-only), so a
    session that's paused mid-run will read a few minutes ahead here until it's
    stopped, at which point stop_session's pause-aware duration corrects it.
    """
    while True:
        await asyncio.sleep(60)
        try:
            async with aiosqlite.connect(get_db_path()) as db:
                db.row_factory = aiosqlite.Row
                rows = await db.execute_fetchall(
                    "SELECT subject, started_at FROM study_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
                )
            if not rows:
                continue
            subject, started_at = rows[0]["subject"], rows[0]["started_at"]
            started = datetime.fromisoformat(started_at)
            now_wall = datetime.now().replace(tzinfo=timezone.utc)
            elapsed_mins = (now_wall - started).total_seconds() / 60
            if elapsed_mins > 0:
                append_to_csv(subject, started_at, elapsed_mins)
        except Exception:
            pass


@app.on_event("startup")
async def startup():
    await init_db()
    asyncio.create_task(_live_csv_writer())


@app.get("/")
async def index():
    return FileResponse("static/index.html")


# ── Config & Status ──────────────────────────────────────────────

@app.get("/api/config")
async def get_config():
    from .subjects import get_subject_map
    return {"subjects": get_subject_map(), "latex_folder": LATEX_FOLDER}


@app.get("/api/ollama/status")
async def ollama_status():
    return await check_ollama()


@app.get("/api/sync/status")
async def sync_status():
    return _sync_status


# ── Sync ─────────────────────────────────────────────────────────

async def _do_sync():
    _sync_status["running"] = True
    _sync_status["errors"] = []
    _sync_status["folders"] = {}
    added = updated = 0

    from .subjects import notes_subjects

    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        for subject_name, subject_cfg in notes_subjects().items():
            folder = subject_cfg["folder"]
            _sync_status["progress"] = f"Reading {folder}..."
            folder_added = folder_updated = 0

            try:
                notes = get_notes_in_folder(folder)
            except Exception as e:
                _sync_status["errors"].append(f"{folder}: {e}")
                _sync_status["folders"][subject_name] = {"error": str(e)}
                continue

            for note in notes:
                existing = await db.execute_fetchall(
                    "SELECT id, modified_at FROM notes WHERE apple_id = ?", (note["apple_id"],)
                )
                plain = html_to_plain(note["body_html"])

                if existing:
                    row = existing[0]
                    if row["modified_at"] != note["modified_at"]:
                        await db.execute(
                            "UPDATE notes SET title=?, raw_html=?, plain_text=?, modified_at=?, synced_at=CURRENT_TIMESTAMP, ai_processed=0 WHERE id=?",
                            (note["title"], note["body_html"], plain, note["modified_at"], row["id"])
                        )
                        folder_updated += 1
                        updated += 1
                else:
                    await db.execute(
                        "INSERT INTO notes (apple_id, title, subject, raw_html, plain_text, modified_at) VALUES (?,?,?,?,?,?)",
                        (note["apple_id"], note["title"], subject_name, note["body_html"], plain, note["modified_at"])
                    )
                    folder_added += 1
                    added += 1

            _sync_status["folders"][subject_name] = {
                "folder": folder,
                "total": len(notes),
                "added": folder_added,
                "updated": folder_updated,
            }

        await db.commit()

    _sync_status["added"] = added
    _sync_status["updated"] = updated
    _sync_status["progress"] = "done"
    _sync_status["last_run"] = str(datetime.now())
    _sync_status["running"] = False


@app.post("/api/sync")
async def trigger_sync(background_tasks: BackgroundTasks):
    if _sync_status["running"]:
        return {"message": "Sync already running"}
    background_tasks.add_task(_do_sync)
    return {"message": "Sync started"}


@app.get("/api/ai/status")
async def ai_status():
    return _ai_status


@app.post("/api/ai/classify-all")
async def classify_all(background_tasks: BackgroundTasks):
    if _ai_status["running"]:
        return {"message": "AI classification already running"}
    background_tasks.add_task(_do_classify_all)
    return {"message": "AI classification started"}


async def _do_classify_all():
    _ai_status["running"] = True
    _ai_status["errors"] = []
    _ai_status["done"] = 0

    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT id, title, plain_text, raw_html, subject FROM notes WHERE ai_processed = 0"
        )

    _ai_status["total"] = len(rows)
    _ai_status["progress"] = f"0 / {len(rows)} notes classified"

    def _set_output(text: str):
        _ai_status["current_output"] = text[-2000:]

    for row in rows:
        note = dict(row)
        try:
            plain = note.get("plain_text") or ""
            raw_html = note.get("raw_html", "")
            _ai_status["progress"] = f"{_ai_status['done']} / {_ai_status['total']} — classifying: {note['title'][:40]}"
            _ai_status["current_output"] = ""
            note_type = await classify_note(plain, note["title"], raw_html, on_chunk=_set_output)
            _ai_status["progress"] = f"{_ai_status['done']} / {_ai_status['total']} — summarising: {note['title'][:40]}"
            _ai_status["current_output"] = ""
            summary = await summarize_note(plain, note["title"], raw_html, on_chunk=_set_output)
            async with aiosqlite.connect(get_db_path()) as db:
                await db.execute(
                    "UPDATE notes SET note_type = ?, summary = ?, ai_processed = 1 WHERE id = ?",
                    (note_type, summary, note["id"])
                )
                if note_type == "practice_paper":
                    existing = await db.execute_fetchall(
                        "SELECT id FROM papers WHERE note_id = ?", (note["id"],)
                    )
                    if not existing:
                        await db.execute(
                            "INSERT INTO papers (note_id, subject, title) VALUES (?,?,?)",
                            (note["id"], note["subject"], note["title"])
                        )
                await db.commit()
        except Exception as e:
            _ai_status["errors"].append(f"{note['title']}: {e}")

        _ai_status["done"] += 1
        _ai_status["progress"] = f"{_ai_status['done']} / {_ai_status['total']} notes done"

    _ai_status["running"] = False
    _ai_status["progress"] = f"Done — {_ai_status['done']} notes classified"


# ── Notes ─────────────────────────────────────────────────────────

@app.get("/api/subjects")
async def list_subjects():
    from .subjects import get_subject_map
    stats = await get_subject_stats()
    stats_map = {s["subject"]: s for s in stats}
    result = []
    for name, cfg in {it["name"]: it for it in get_subject_map()}.items():
        async with aiosqlite.connect(get_db_path()) as db:
            rows = await db.execute_fetchall(
                "SELECT COUNT(*) as cnt FROM notes WHERE subject = ?", (name,)
            )
            note_count = rows[0][0] if rows else 0
        result.append({
            **cfg,
            "note_count": note_count,
            **stats_map.get(name, {"paper_count": 0, "avg_score": None}),
        })
    return result


@app.get("/api/subjects/{subject}/notes")
async def list_notes(subject: str):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT id, title, note_type, topics, summary, ai_processed, synced_at FROM notes WHERE subject = ? ORDER BY title",
            (subject,)
        )
        return [dict(r) for r in rows]


@app.get("/api/notes/{note_id}")
async def get_note(note_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT * FROM notes WHERE id = ?", (note_id,))
        if not rows:
            raise HTTPException(404, "Note not found")
        return dict(rows[0])


@app.get("/api/notes/{note_id}/preview", response_class=HTMLResponse)
async def preview_note(note_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT raw_html, title FROM notes WHERE id = ?", (note_id,))
        if not rows:
            raise HTTPException(404, "Note not found")
        note = dict(rows[0])
    raw = note.get("raw_html") or ""
    title = note.get("title", "")
    html = f"""<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  body {{ margin: 0; padding: 16px; background: #fff; font-family: -apple-system, sans-serif; }}
  img {{ max-width: 100%; height: auto; display: block; margin: 8px 0; }}
</style>
</head>
<body>{raw}</body>
</html>"""
    return HTMLResponse(content=html)


@app.post("/api/notes/{note_id}/convert-latex")
async def convert_note_to_latex(note_id: int, background_tasks: BackgroundTasks):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT * FROM notes WHERE id = ?", (note_id,))
        if not rows:
            raise HTTPException(404)
        note = dict(rows[0])

    async def _convert():
        plain = note.get("plain_text") or html_to_plain(note.get("raw_html", ""))
        latex = await convert_to_latex(plain, note["title"], note["subject"])
        async with aiosqlite.connect(get_db_path()) as db2:
            await db2.execute("UPDATE notes SET latex_content = ? WHERE id = ?", (latex, note_id))
            await db2.commit()
        if PUSH_LATEX:
            create_note_in_folder(LATEX_FOLDER, f"[{note['subject']}] {note['title']}", latex)

    background_tasks.add_task(_convert)
    return {"message": "LaTeX conversion started"}


@app.post("/api/notes/{note_id}/classify")
async def classify_note_endpoint(note_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT * FROM notes WHERE id = ?", (note_id,))
        if not rows:
            raise HTTPException(404)
        note = dict(rows[0])

    plain = note.get("plain_text") or html_to_plain(note.get("raw_html", ""))
    raw_html = note.get("raw_html", "")
    note_type, summary = await asyncio.gather(
        classify_note(plain, note["title"], raw_html),
        summarize_note(plain, note["title"], raw_html),
    )

    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "UPDATE notes SET note_type = ?, summary = ?, ai_processed = 1 WHERE id = ?",
            (note_type, summary, note_id)
        )
        if note_type == "practice_paper":
            existing = await db.execute_fetchall(
                "SELECT id FROM papers WHERE note_id = ?", (note_id,)
            )
            if not existing:
                await db.execute(
                    "INSERT INTO papers (note_id, subject, title) VALUES (?,?,?)",
                    (note_id, note["subject"], note["title"])
                )
        await db.commit()

    return {"note_type": note_type, "summary": summary}


# ── Papers ────────────────────────────────────────────────────────

@app.get("/api/papers")
async def list_papers(subject: str | None = None):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        if subject:
            rows = await db.execute_fetchall(
                "SELECT * FROM papers WHERE subject = ? ORDER BY marked_at DESC", (subject,)
            )
        else:
            rows = await db.execute_fetchall("SELECT * FROM papers ORDER BY marked_at DESC")
        return [dict(r) for r in rows]


@app.get("/api/papers/{paper_id}")
async def get_paper(paper_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        papers = await db.execute_fetchall("SELECT * FROM papers WHERE id = ?", (paper_id,))
        if not papers:
            raise HTTPException(404)
        questions = await db.execute_fetchall(
            "SELECT * FROM questions WHERE paper_id = ? ORDER BY id", (paper_id,)
        )
        return {**dict(papers[0]), "questions": [dict(q) for q in questions]}


@app.post("/api/papers/{paper_id}/mark")
async def mark_paper_endpoint(paper_id: int, background_tasks: BackgroundTasks):
    background_tasks.add_task(run_marking, paper_id)
    return {"message": "Marking started"}


# ── Analysis ──────────────────────────────────────────────────────

@app.get("/api/analysis/weaknesses")
async def weaknesses(subject: str | None = None):
    return await get_weakness_data(subject)


@app.get("/api/analysis/stats")
async def subject_stats():
    return await get_subject_stats()


# ── Study Plan ────────────────────────────────────────────────────

@app.get("/api/study-plan")
async def get_plan():
    plan = await get_latest_plan()
    if not plan:
        return {"message": "No plan generated yet. Click 'Generate Plan'."}
    return plan


@app.post("/api/study-plan/generate")
async def generate_plan_endpoint(background_tasks: BackgroundTasks):
    background_tasks.add_task(build_plan)
    return {"message": "Plan generation started (takes ~30s)"}


# ── Trackers (per-subject syllabus loggers) ───────────────────────

import json as _json

@app.get("/api/trackers/{subject}")
async def get_tracker(subject: str):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        row = await db.execute_fetchall(
            "SELECT data_json FROM tracker_data WHERE subject = ?", (subject,)
        )
        if not row:
            return {"data": None}
        return {"data": _json.loads(row[0]["data_json"])}


_TRACKER_TO_SUBJECT = {
    "ext1":      "Math Ext 1",
    "ext2":      "Math Ext 2",
    "physics":   "Physics",
    "english":   "English",
    "economics": "Economics",
}


@app.get("/api/trackers/{subject}/stats")
async def tracker_stats(subject: str):
    """Hours studied (from timer) for the subject this tracker represents."""
    full_name = _TRACKER_TO_SUBJECT.get(subject)
    if not full_name:
        return {"hours": 0.0, "sessions": 0, "subject": subject}
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT COALESCE(SUM(duration_mins), 0) AS mins, COUNT(*) AS n "
            "FROM study_sessions WHERE subject = ? AND ended_at IS NOT NULL",
            (full_name,),
        )
        mins = float(rows[0]["mins"] or 0)
        n = int(rows[0]["n"] or 0)
    return {"hours": round(mins / 60, 1), "sessions": n, "subject": full_name}


@app.put("/api/trackers/{subject}")
async def put_tracker(subject: str, payload: dict):
    blob = _json.dumps(payload)
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "INSERT INTO tracker_data (subject, data_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) "
            "ON CONFLICT(subject) DO UPDATE SET data_json = excluded.data_json, updated_at = CURRENT_TIMESTAMP",
            (subject, blob),
        )
        await db.commit()
    return {"ok": True}


# ── Subjects (editable map) ───────────────────────────────────────

@app.get("/api/subjects-config")
async def get_subjects_config():
    from .subjects import get_subject_map, sync_from_csv
    sync_from_csv()
    return {"subjects": get_subject_map()}


@app.put("/api/subjects-config")
async def put_subjects_config(payload: dict):
    from .subjects import get_subject_map, save_subject_map
    items = payload.get("subjects", [])
    # the Subjects editor UI doesn't expose a folder field, so preserve
    # whatever folder each column already had (matched by col) instead of
    # letting a plain Save wipe out the Notes-sync association.
    old_by_col = {it["col"]: it for it in get_subject_map() if it.get("col")}
    # normalise
    cleaned = []
    for it in items:
        name = (it.get("name") or "").strip()
        if not name:
            continue
        col = (it.get("col") or "").strip()
        folder = it.get("folder")
        if folder is None:
            folder = old_by_col.get(col, {}).get("folder", "")
        cleaned.append({
            "col": col,
            "name": name,
            "color": (it.get("color") or "#8c9ae0").strip(),
            "folder": folder,
        })

    # detect renames by matching CSV column, and migrate existing data
    from .subjects import _migrate_renames
    old = {it["col"]: it["name"] for it in get_subject_map() if it.get("col")}
    renames = []
    for it in cleaned:
        col = it["col"]
        if col and col in old and old[col] != it["name"]:
            renames.append((old[col], it["name"]))

    _migrate_renames(renames)
    save_subject_map(cleaned)
    return {"ok": True, "renamed": len(renames)}


@app.get("/api/csv-columns")
async def get_csv_columns():
    """Column headers present in the current study-log CSV (minus date/start_time)."""
    import csv as _csv
    from .csv_sync import CSV_PATH
    if not CSV_PATH.exists():
        return {"columns": []}
    with open(CSV_PATH, newline="") as f:
        header = next(_csv.reader(f), [])
    return {"columns": [c for c in header if c not in ("date", "start_time")]}


# ── Marks ─────────────────────────────────────────────────────────

@app.get("/api/marks")
async def get_marks():
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        row = await db.execute_fetchall("SELECT data_json FROM marks_data WHERE key = 'all'")
        return {"data": _json.loads(row[0]["data_json"]) if row else {}}


@app.put("/api/marks")
async def put_marks(payload: dict):
    blob = _json.dumps(payload)
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "INSERT INTO marks_data (key, data_json, updated_at) VALUES ('all', ?, CURRENT_TIMESTAMP) "
            "ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json, updated_at = CURRENT_TIMESTAMP",
            (blob,),
        )
        await db.commit()
    return {"ok": True}


# ── Assessments ───────────────────────────────────────────────────

class Assessment(BaseModel):
    subject: str
    title: str
    type: str
    date: str
    weight: float = 0
    notes: str = ""


@app.get("/api/assessments")
async def list_assessments():
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT * FROM assessments ORDER BY date")
        return [dict(r) for r in rows]


@app.post("/api/assessments")
async def add_assessment(a: Assessment):
    async with aiosqlite.connect(get_db_path()) as db:
        cur = await db.execute(
            "INSERT INTO assessments (subject,title,type,date,weight,notes) VALUES (?,?,?,?,?,?)",
            (a.subject, a.title, a.type, a.date, a.weight, a.notes)
        )
        await db.commit()
        return {"id": cur.lastrowid}


@app.put("/api/assessments/{assessment_id}")
async def update_assessment(assessment_id: int, a: Assessment):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "UPDATE assessments SET subject=?, title=?, type=?, date=?, weight=?, notes=? WHERE id=?",
            (a.subject, a.title, a.type, a.date, a.weight, a.notes, assessment_id),
        )
        await db.commit()
    return {"ok": True}


@app.delete("/api/assessments/{assessment_id}")
async def delete_assessment(assessment_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute("DELETE FROM assessments WHERE id = ?", (assessment_id,))
        await db.commit()
    return {"ok": True}


# ── Homework / Reminders ──────────────────────────────────────────

@app.post("/api/homework/sync")
async def sync_homework():
    return await sync_hw_reminders()

@app.get("/api/homework")
async def list_homework():
    return await get_homework()


# ── Goals ─────────────────────────────────────────────────────────

class Goal(BaseModel):
    subject: str
    target_band: int = 5
    target_mark: float = 85
    priority: int = 5
    topics: str = ""


@app.get("/api/goals")
async def list_goals():
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall("SELECT * FROM goals")
        return [dict(r) for r in rows]


@app.post("/api/goals")
async def upsert_goal(g: Goal):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            """INSERT INTO goals (subject, target_band, target_mark, priority, topics)
               VALUES (?,?,?,?,?)
               ON CONFLICT(subject) DO UPDATE SET
               target_band=excluded.target_band,
               target_mark=excluded.target_mark,
               priority=excluded.priority,
               topics=excluded.topics""",
            (g.subject, g.target_band, g.target_mark, g.priority, g.topics)
        )
        await db.commit()
    return {"ok": True}


# ── Study Sessions ────────────────────────────────────────────────

class SessionStart(BaseModel):
    subject: str
    topic: str = ""
    started_at: str = ""

class SessionStop(BaseModel):
    session_id: int
    ended_at: str = ""

class SessionLog(BaseModel):
    subject: str
    topic: str = ""
    duration_mins: float
    started_at: str = ""
    notes: str = ""

class SessionEdit(BaseModel):
    subject: str
    topic: str = ""
    duration_mins: float
    started_at: str
    notes: str = ""


@app.get("/api/sessions")
async def list_sessions(subject: str | None = None, limit: int = 50):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        if subject:
            rows = await db.execute_fetchall(
                "SELECT * FROM study_sessions WHERE subject = ? ORDER BY started_at DESC LIMIT ?",
                (subject, limit)
            )
        else:
            rows = await db.execute_fetchall(
                "SELECT * FROM study_sessions ORDER BY started_at DESC LIMIT ?", (limit,)
            )
        return [dict(r) for r in rows]


@app.get("/api/sessions/active")
async def get_active_session():
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT * FROM study_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1"
        )
        return dict(rows[0]) if rows else None


@app.post("/api/sessions/start")
async def start_session(s: SessionStart):
    # client sends the wall-clock time of the moment Start was pressed
    now = s.started_at or datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "UPDATE study_sessions SET ended_at = started_at, duration_mins = 0 WHERE ended_at IS NULL"
        )
        cur = await db.execute(
            "INSERT INTO study_sessions (subject, topic, started_at) VALUES (?,?,?)",
            (s.subject, s.topic, now)
        )
        await db.commit()
        return {"session_id": cur.lastrowid, "started_at": now}


@app.post("/api/sessions/stop")
async def stop_session(s: SessionStop):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT started_at FROM study_sessions WHERE id = ?", (s.session_id,)
        )
        if not rows:
            raise HTTPException(404, "Session not found")
        started = datetime.fromisoformat(rows[0]["started_at"])
        ended = datetime.fromisoformat(s.ended_at) if s.ended_at else datetime.now(timezone.utc)
        duration = (ended - started).total_seconds() / 60
        rows2 = await db.execute_fetchall(
            "SELECT subject FROM study_sessions WHERE id = ?", (s.session_id,)
        )
        subject = rows2[0]["subject"] if rows2 else ""
        await db.execute(
            "UPDATE study_sessions SET ended_at = ?, duration_mins = ? WHERE id = ?",
            (ended.isoformat(), round(duration, 2), s.session_id)
        )
        await db.commit()
    append_to_csv(subject, rows[0]["started_at"], round(duration, 2))
    return {"duration_mins": round(duration, 2)}


@app.post("/api/sessions/log")
async def log_session(s: SessionLog):
    started = s.started_at or datetime.now(timezone.utc).isoformat()
    try:
        started_dt = datetime.fromisoformat(started)
        from datetime import timedelta
        ended_dt = started_dt + timedelta(minutes=s.duration_mins)
        ended = ended_dt.isoformat()
    except Exception:
        ended = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(get_db_path()) as db:
        cur = await db.execute(
            "INSERT INTO study_sessions (subject, topic, started_at, ended_at, duration_mins, notes, is_manual) VALUES (?,?,?,?,?,?,1)",
            (s.subject, s.topic, started, ended, s.duration_mins, s.notes)
        )
        await db.commit()
    append_to_csv(s.subject, started, s.duration_mins)
    return {"session_id": cur.lastrowid}


@app.put("/api/sessions/{session_id}")
async def update_session(session_id: int, s: SessionEdit):
    from datetime import timedelta
    try:
        started_dt = datetime.fromisoformat(s.started_at)
        started = started_dt.isoformat()
        ended = (started_dt + timedelta(minutes=s.duration_mins)).isoformat()
    except Exception:
        raise HTTPException(400, "Invalid started_at")
    async with aiosqlite.connect(get_db_path()) as db:
        cur = await db.execute(
            "UPDATE study_sessions SET subject=?, topic=?, started_at=?, ended_at=?, duration_mins=?, notes=? WHERE id=?",
            (s.subject, s.topic, started, ended, round(s.duration_mins, 2), s.notes, session_id)
        )
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(404, "Session not found")
    return {"ok": True}


@app.delete("/api/sessions/{session_id}")
async def delete_session(session_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute("DELETE FROM study_sessions WHERE id = ?", (session_id,))
        await db.commit()
    return {"ok": True}


@app.get("/api/sessions/stats")
async def session_stats():
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            """SELECT subject,
               ROUND(SUM(duration_mins), 1) as total_mins,
               COUNT(*) as session_count,
               ROUND(AVG(duration_mins), 1) as avg_mins
               FROM study_sessions WHERE ended_at IS NOT NULL GROUP BY subject"""
        )
        return [dict(r) for r in rows]


@app.post("/api/sessions/import-csv")
async def import_csv_endpoint(replace: bool = False):
    return await import_csv(replace)


@app.post("/api/sessions/dedupe-csv")
async def dedupe_csv_endpoint():
    return dedupe_csv()


# ── Error Log ────────────────────────────────────────────────────

class ErrorLogEntry(BaseModel):
    subject: str
    error_text: str
    subtopic: str = ""

class ErrorLogUpdate(BaseModel):
    error_text: str
    subtopic: str = ""
    created_at: str


@app.get("/api/errors")
async def list_errors(subject: str | None = None):
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        if subject:
            rows = await db.execute_fetchall(
                "SELECT * FROM error_logs WHERE subject = ? ORDER BY created_at DESC", (subject,)
            )
        else:
            rows = await db.execute_fetchall("SELECT * FROM error_logs ORDER BY created_at DESC")
        return [dict(r) for r in rows]


@app.post("/api/errors")
async def log_error(e: ErrorLogEntry):
    now = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(get_db_path()) as db:
        cur = await db.execute(
            "INSERT INTO error_logs (subject, error_text, subtopic, created_at) VALUES (?,?,?,?)",
            (e.subject, e.error_text.strip(), e.subtopic.strip(), now)
        )
        await db.commit()
        return {"id": cur.lastrowid, "created_at": now}


@app.put("/api/errors/{error_id}")
async def update_error(error_id: int, e: ErrorLogUpdate):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "UPDATE error_logs SET error_text=?, subtopic=?, created_at=? WHERE id=?",
            (e.error_text.strip(), e.subtopic.strip(), e.created_at, error_id)
        )
        await db.commit()
    return {"ok": True}


@app.delete("/api/errors/{error_id}")
async def delete_error(error_id: int):
    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute("DELETE FROM error_logs WHERE id = ?", (error_id,))
        await db.commit()
    return {"ok": True}

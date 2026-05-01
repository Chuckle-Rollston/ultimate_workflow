import json
import math
from datetime import date, timedelta
from pathlib import Path
import yaml
import aiosqlite
from .database import get_db_path

_CFG = yaml.safe_load(Path("config.yaml").read_text())
_ALL_SUBJECTS = [s["name"] for s in _CFG.get("subjects", [])]

# Map planner subject names → tracker storage keys
SUBJECT_TO_TRACKER = {
    "Math Ext 1": "ext1",
    "Math Ext 2": "ext2",
    "Physics":    "physics",
    "English":    "english",
    "Economics":  "economics",
}


async def _tracker_mastery(db, subject_name: str) -> float | None:
    """Return mean raw score × 10 across all topics in the tracker for this
    subject, or None if no tracker data exists. This is the user's self-rated
    'where I'm at now' per the syllabus tracker."""
    key = SUBJECT_TO_TRACKER.get(subject_name)
    if not key:
        return None
    rows = await db.execute_fetchall(
        "SELECT data_json FROM tracker_data WHERE subject = ?", (key,)
    )
    if not rows:
        return None
    try:
        data = json.loads(rows[0]["data_json"])
        records = data.get("records") or {}
        topics = data.get("topics") or []
        if not topics:
            return None
        scores = [float((records.get(t["id"]) or {}).get("score", 0)) for t in topics]
        return (sum(scores) / len(scores)) * 10  # → 0-100
    except Exception:
        return None
from .ollama_client import generate_study_plan
from .reminders_push import push_plan_to_reminders
from .calendar_sync import get_week_availability
from .notes import push_plan_to_notes

STUDY_WINDOW_MINS = 210       # 3:30pm–7:00pm hard cap (3.5 h)
DAILY_STUDY_HOURS = 3.5       # assumed hours/day
HOURS_TO_CLOSE_GAP = 40.0     # calibration constant for log curve


def _log_curve_priority(
    subject: str,
    target: float,
    current: float,
    hours_studied: float,
    days_remaining: int,
    assessment_type: str,
) -> dict:
    """
    Compute priority score and algorithm breakdown for one subject.

    Log-curve model:
      expected_score(h) = current + gap × ln(h + 1) / ln(H + 1)
      where H = HOURS_TO_CLOSE_GAP (calibration constant)

    A score below the curve means you need to accelerate.
    """
    gap = max(0.0, target - current)
    days = max(days_remaining, 1)

    # Urgency: doubles for every halving of remaining time (1/days)
    urgency = 1.0 / days

    # Assessment type weight: exams need deeper prep
    type_weight = 1.4 if "exam" in assessment_type.lower() else 1.0

    # How far you've come on the log curve vs where you should be
    H = HOURS_TO_CLOSE_GAP
    hours_available = days * DAILY_STUDY_HOURS
    # Score you should have reached by now, given hours studied so far
    log_expected = current + gap * math.log(hours_studied + 1) / math.log(H + 1)
    # How far below the expected log curve position you are (0 if ahead)
    behind = max(0.0, log_expected - current)

    # Raw priority
    priority = (gap / 100.0) * urgency * type_weight * (1.0 + behind / 50.0)

    return {
        "subject": subject,
        "target": target,
        "current": current,
        "gap": round(gap, 1),
        "days_remaining": days_remaining,
        "assessment_type": assessment_type,
        "hours_studied": round(hours_studied, 1),
        "log_expected_score": round(log_expected, 1),
        "behind_curve": round(behind, 1),
        "urgency": round(urgency, 4),
        "type_weight": type_weight,
        "priority": priority,
        "mins": 0,  # filled in after normalisation
        "pct": 0,
    }


def _allocate_time(allocs: list[dict]) -> list[dict]:
    """Normalise priority scores into daily minutes (min 20, max 120)."""
    total_p = sum(a["priority"] for a in allocs) or 1.0
    for a in allocs:
        raw_mins = STUDY_WINDOW_MINS * a["priority"] / total_p
        a["mins"] = int(max(20, min(120, raw_mins)))
        a["pct"] = round(a["mins"] / STUDY_WINDOW_MINS * 100)

    # Renormalise after clamping
    total_mins = sum(a["mins"] for a in allocs)
    if total_mins > STUDY_WINDOW_MINS:
        scale = STUDY_WINDOW_MINS / total_mins
        for a in allocs:
            a["mins"] = max(20, int(a["mins"] * scale))
    return sorted(allocs, key=lambda x: x["priority"], reverse=True)


async def build_plan() -> dict:
    today = date.today()
    today_iso = today.isoformat()
    tomorrow = (today + timedelta(days=1)).isoformat()

    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        assessments = await db.execute_fetchall(
            "SELECT * FROM assessments WHERE date >= ? AND type != 'homework' ORDER BY date",
            (today_iso,)
        )
        homework = await db.execute_fetchall(
            "SELECT * FROM homework WHERE is_completed = 0 ORDER BY due_date ASC NULLS LAST LIMIT 10"
        )
        goals = await db.execute_fetchall("SELECT * FROM goals ORDER BY subject")
        tracker_perf: dict[str, float] = {}
        for subj_name in _ALL_SUBJECTS:
            m = await _tracker_mastery(db, subj_name)
            if m is not None:
                tracker_perf[subj_name] = m
        hours_rows = await db.execute_fetchall(
            "SELECT subject, SUM(duration_mins) / 60.0 as hours FROM study_sessions GROUP BY subject"
        )
        topic_rows = await db.execute_fetchall(
            """SELECT p.subject, q.topic,
               ROUND(AVG(q.marks_obtained * 100.0 / NULLIF(q.marks_available, 0)), 1) as avg_pct,
               COUNT(*) as attempts
               FROM questions q JOIN papers p ON q.paper_id = p.id
               WHERE q.topic != '' GROUP BY p.subject, q.topic
               HAVING avg_pct < 70 ORDER BY avg_pct ASC LIMIT 15"""
        )

    perf_map = tracker_perf  # tracker is now the single source of truth
    hours_map = {h["subject"]: float(h["hours"] or 0) for h in hours_rows}

    # Find nearest upcoming assessment per subject
    nearest_assessment: dict[str, dict] = {}
    for a in assessments:
        subj = a["subject"]
        if subj not in nearest_assessment:
            nearest_assessment[subj] = dict(a)

    topics_map = {g["subject"]: (g["topics"] or "").strip() for g in goals}

    # Fall back to all configured subjects when no goals have been set
    if not goals:
        goals = [
            {"subject": s, "target_mark": 85, "topics": ""}
            for s in _ALL_SUBJECTS
        ]

    # Run the log-curve priority algorithm for each subject with a goal
    algo_rows = []
    for g in goals:
        subj = g["subject"]
        target = float(g["target_mark"] or 85)
        current = perf_map.get(subj, 0.0)
        hours = hours_map.get(subj, 0.0)
        asmt = nearest_assessment.get(subj)
        if asmt:
            days_rem = max((date.fromisoformat(asmt["date"]) - today).days, 1)
            asmt_type = asmt.get("type", "exam")
        else:
            days_rem = 60   # no assessment — low urgency default
            asmt_type = "exam"

        row = _log_curve_priority(subj, target, current, hours, days_rem, asmt_type)
        algo_rows.append(row)

    allocs = _allocate_time(algo_rows)

    # ── Context for AI plan generation ──────────────────────────────
    context_parts = [
        f"Today: {today_iso}. Plan starts TOMORROW: {tomorrow}.",
        f"Study window: 3:30pm–7:30pm ({STUDY_WINDOW_MINS} min/day).\n",
        "TIME ALLOCATION (log-curve priority algorithm):",
    ]

    for a in allocs:
        asmt = nearest_assessment.get(a["subject"])
        asmt_info = (
            f"{asmt['type']} in {a['days_remaining']} days"
            if asmt else "no upcoming assessment"
        )
        curve_status = (
            f"BELOW curve by {a['behind_curve']:.1f}pts"
            if a["behind_curve"] > 1 else "on/above log curve"
        )
        topics_str = topics_map.get(a["subject"], "")
        topics_line = f"\n      Topics: {topics_str}" if topics_str else ""
        context_parts.append(
            f"  {a['subject']}: {a['mins']}min/day "
            f"[score {a['current']:.0f}→{a['target']:.0f}, gap {a['gap']:.0f}pts, "
            f"{asmt_info}, {curve_status}, {a['hours_studied']:.0f}h studied]{topics_line}"
        )

    context_parts.append(
        "\n  → Prioritise subjects that are below the expected log curve AND have "
        "imminent exams. Take-home tasks score 1.0x urgency; exams score 1.4x.\n"
    )

    if homework:
        context_parts.append("OUTSTANDING HOMEWORK:")
        for h in homework:
            if h["due_date"]:
                try:
                    days_away = (date.fromisoformat(h["due_date"]) - today).days
                    urg = f"due in {days_away}d" if days_away >= 0 else f"OVERDUE {abs(days_away)}d"
                except Exception:
                    urg = f"due {h['due_date']}"
            else:
                urg = "no due date"
            context_parts.append(f"  - {h['subject']}: {h['reminder_title']} [{urg}]")

    if topic_rows:
        context_parts.append("\nWEAK TOPICS (< 70% — target in practice):")
        for t in topic_rows:
            context_parts.append(f"  - {t['subject']} / {t['topic']}: {t['avg_pct']}% ({t['attempts']} questions)")

    # ── Calendar availability ─────────────────────────────────────────
    availability = get_week_availability()

    # ── Build schedule skeleton algorithmically ──────────────────────
    # Python decides subjects + minutes. AI only writes topic + activity text.
    days_of_week = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    skeleton_days = []
    for offset in range(7):
        day_date = today + timedelta(days=offset + 1)
        day_str  = day_date.isoformat()
        day_name = days_of_week[day_date.weekday()]
        cal_info = availability.get(day_str, {"available_mins": STUDY_WINDOW_MINS, "free_windows": [], "blocked": []})
        avail    = cal_info["available_mins"]

        sessions = []
        if avail >= 20:
            scale = avail / STUDY_WINDOW_MINS
            for a in allocs:
                scaled = max(15, int(a["mins"] * scale))
                sessions.append({
                    "subject":       a["subject"],
                    "duration_mins": scaled,
                    "topic":         "",
                    "activity":      "",
                    "reason":        "",
                    "date":          day_str,
                })

        cal_note = ""
        if cal_info["blocked"]:
            names = ", ".join(b["title"] for b in cal_info["blocked"])
            cal_note = f"blocked: {names}"
        if avail < STUDY_WINDOW_MINS:
            note_avail = f"{avail}min available"
            cal_note = f"{cal_note}, {note_avail}".strip(", ") if cal_note else note_avail

        skeleton_days.append({
            "day":            day_name,
            "date":           day_str,
            "available_mins": avail,
            "free_windows":   cal_info.get("free_windows", []),
            "sessions":       sessions,
            "calendar_note":  cal_note,
        })

    # Build per-subject context for the AI
    subject_notes = []
    for a in allocs:
        subj = a["subject"]
        asmt = nearest_assessment.get(subj)
        asmt_info = f"{asmt['type']} in {a['days_remaining']}d" if asmt else "no upcoming assessment"
        topics_str = topics_map.get(subj, "")
        weak = [t for t in topic_rows if t["subject"] == subj]
        weak_str = ", ".join(f"{t['topic']} ({t['avg_pct']}%)" for t in weak) if weak else "none identified"
        line = (
            f"{subj}: {asmt_info}, gap {a['gap']:.0f}pts, "
            f"topics: {topics_str or 'general'}, weak areas: {weak_str}"
        )
        subject_notes.append(line)

    hw_notes = []
    for h in homework:
        if h["due_date"]:
            try:
                days_away = (date.fromisoformat(h["due_date"]) - today).days
                urg = f"due in {days_away}d"
            except Exception:
                urg = f"due {h['due_date']}"
        else:
            urg = "no due date"
        hw_notes.append(f"{h['subject']}: {h['reminder_title']} [{urg}]")

    context = "\n".join(context_parts)
    plan = await generate_study_plan(skeleton_days, subject_notes, hw_notes)

    # Push to Reminders (non-blocking — failure doesn't break the plan)
    reminders_result = {"ok": False, "message": "skipped"}
    if isinstance(plan, dict) and "days" in plan:
        try:
            reminders_result = push_plan_to_reminders(plan)
        except Exception as e:
            reminders_result = {"ok": False, "message": str(e)}

    async with aiosqlite.connect(get_db_path()) as db:
        await db.execute(
            "INSERT INTO study_plans (plan_json) VALUES (?)", (json.dumps(plan),)
        )
        await db.commit()

    plan["_reminders"] = reminders_result
    plan["_algorithm"] = allocs

    # Push to Apple Notes (non-blocking)
    notes_result = {"ok": False, "message": "skipped"}
    if isinstance(plan, dict) and "days" in plan:
        try:
            ok = push_plan_to_notes(plan)
            notes_result = {"ok": ok, "message": "Pushed to Notes" if ok else "Notes push failed"}
        except Exception as e:
            notes_result = {"ok": False, "message": str(e)}
    plan["_notes"] = notes_result

    return plan


async def get_latest_plan() -> dict | None:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            "SELECT plan_json, generated_at FROM study_plans ORDER BY id DESC LIMIT 1"
        )
        if rows:
            return {"plan": json.loads(rows[0]["plan_json"]), "generated_at": rows[0]["generated_at"]}
    return None

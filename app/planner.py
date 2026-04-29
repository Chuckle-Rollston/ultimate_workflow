import json
from datetime import date, timedelta
import aiosqlite
from .database import get_db_path
from .ollama_client import generate_study_plan
from .reminders_push import push_plan_to_reminders

STUDY_WINDOW_MINS = 240  # 3:30pm - 7:30pm


def _compute_time_allocation(goals: list, papers: list) -> list[dict]:
    """
    For each subject, compute what % of daily study time it should get.
    Formula: share proportional to (target - current), floored at 5% for on-track subjects.
    """
    perf_map = {p["subject"]: float(p["avg"] or 0) for p in papers}
    allocs = []

    for g in goals:
        subj = g["subject"]
        target = float(g["target_mark"] or 85)
        current = perf_map.get(subj, 0.0)
        gap = max(0.0, target - current)
        allocs.append({"subject": subj, "target": target, "current": current, "gap": gap})

    # Subjects with no paper data yet get gap = target (treat as 0% current)
    total_gap = sum(a["gap"] for a in allocs) or 1.0
    for a in allocs:
        raw_pct = a["gap"] / total_gap
        a["pct"] = max(5, round(raw_pct * 100))  # floor at 5%
        a["mins"] = round(STUDY_WINDOW_MINS * a["pct"] / 100)

    # Re-normalise so total = 100
    total_pct = sum(a["pct"] for a in allocs)
    for a in allocs:
        a["pct"] = round(a["pct"] / total_pct * 100)

    return sorted(allocs, key=lambda x: x["gap"], reverse=True)


async def build_plan() -> dict:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        today = date.today().isoformat()
        tomorrow = (date.today() + timedelta(days=1)).isoformat()

        assessments = await db.execute_fetchall(
            "SELECT * FROM assessments WHERE date >= ? AND type != 'homework' ORDER BY date LIMIT 10",
            (today,)
        )
        homework = await db.execute_fetchall(
            "SELECT * FROM homework WHERE is_completed = 0 ORDER BY due_date ASC NULLS LAST LIMIT 10"
        )
        goals = await db.execute_fetchall("SELECT * FROM goals")
        papers = await db.execute_fetchall(
            "SELECT subject, AVG(percentage) as avg FROM papers GROUP BY subject"
        )
        topic_rows = await db.execute_fetchall(
            """SELECT p.subject, q.topic,
               ROUND(AVG(q.marks_obtained * 100.0 / NULLIF(q.marks_available, 0)), 1) as avg_pct,
               COUNT(*) as attempts
               FROM questions q JOIN papers p ON q.paper_id = p.id
               WHERE q.topic != '' GROUP BY p.subject, q.topic
               HAVING avg_pct < 70 ORDER BY avg_pct ASC LIMIT 15"""
        )

    goals_list = [dict(g) for g in goals]
    papers_list = [dict(p) for p in papers]
    allocs = _compute_time_allocation(goals_list, papers_list)

    context_parts = [
        f"Today: {today}. Plan starts TOMORROW: {tomorrow}.",
        f"Study window: 3:30pm–7:30pm ({STUDY_WINDOW_MINS} min/day).\n",
    ]

    if allocs:
        context_parts.append("TIME ALLOCATION (based on goal gap — how far each subject is from its target):")
        for a in allocs:
            status = "on track" if a["current"] >= a["target"] else f"{round(a['gap'], 1)}% below target"
            context_parts.append(
                f"  {a['subject']}: {a['pct']}% of daily time (~{a['mins']}min/day) "
                f"[current {a['current']:.1f}% → target {a['target']:.0f}%, {status}]"
            )
        context_parts.append(
            "  → Spend MORE time on subjects with large gaps. "
            "If a subject is on track, only maintain it with light review.\n"
        )

    if homework:
        context_parts.append("OUTSTANDING HOMEWORK (must be accounted for in the plan):")
        for h in homework:
            if h["due_date"]:
                try:
                    days_away = (date.fromisoformat(h["due_date"]) - date.today()).days
                    urgency = f"due in {days_away} days" if days_away >= 0 else f"OVERDUE by {abs(days_away)} days"
                except Exception:
                    urgency = f"due {h['due_date']}"
            else:
                urgency = "no due date"
            context_parts.append(f"  - {h['subject']}: {h['reminder_title']} [{urgency}]")

    if assessments:
        context_parts.append("\nUPCOMING ASSESSMENTS:")
        for a in assessments:
            days_away = (date.fromisoformat(a["date"]) - date.today()).days
            context_parts.append(
                f"  - {a['subject']}: {a['title']} ({a['type']}) in {days_away} days [weight: {a['weight']}%]"
            )

    if topic_rows:
        context_parts.append("\nWEAK TOPICS (< 70%, target these in practice):")
        for t in topic_rows:
            context_parts.append(
                f"  - {t['subject']} / {t['topic']}: {t['avg_pct']}% ({t['attempts']} questions)"
            )

    context = "\n".join(context_parts)
    plan = await generate_study_plan(context)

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

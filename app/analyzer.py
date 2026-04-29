import json
import aiosqlite
from .database import get_db_path
from .ollama_client import analyze_weaknesses


async def get_weakness_data(subject: str | None = None) -> dict:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        if subject:
            rows = await db.execute_fetchall(
                "SELECT topic, marks_available, marks_obtained FROM questions q "
                "JOIN papers p ON q.paper_id = p.id WHERE p.subject = ? AND topic != ''",
                (subject,)
            )
        else:
            rows = await db.execute_fetchall(
                "SELECT p.subject, q.topic, q.marks_available, q.marks_obtained "
                "FROM questions q JOIN papers p ON q.paper_id = p.id WHERE q.topic != ''"
            )

        topic_stats: dict[str, dict] = {}
        for row in rows:
            key = f"{row['subject'] if not subject else subject}::{row['topic']}"
            if key not in topic_stats:
                topic_stats[key] = {"available": 0, "obtained": 0, "count": 0}
            topic_stats[key]["available"] += row["marks_available"]
            topic_stats[key]["obtained"] += row["marks_obtained"]
            topic_stats[key]["count"] += 1

        summary_lines = []
        for key, stats in topic_stats.items():
            subj, topic = key.split("::", 1)
            pct = round(stats["obtained"] / stats["available"] * 100, 1) if stats["available"] else 0
            summary_lines.append(f"{subj} - {topic}: {pct}% ({stats['count']} questions)")

        if not summary_lines:
            return {"message": "No marked papers yet. Mark some practice papers first."}

        summary_str = "\n".join(summary_lines)
        result = await analyze_weaknesses(summary_str, subject or "all subjects")
        result["raw_stats"] = topic_stats
        return result


async def get_subject_stats() -> list[dict]:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row
        rows = await db.execute_fetchall(
            """SELECT subject,
               COUNT(*) as paper_count,
               AVG(percentage) as avg_score,
               MAX(percentage) as best_score,
               MIN(percentage) as worst_score
               FROM papers GROUP BY subject"""
        )
        return [dict(r) for r in rows]

import json
import aiosqlite
from .database import get_db_path
from .ollama_client import mark_paper


async def run_marking(paper_id: int) -> dict:
    async with aiosqlite.connect(get_db_path()) as db:
        db.row_factory = aiosqlite.Row

        row = await db.execute_fetchall(
            "SELECT p.*, n.plain_text, n.title FROM papers p JOIN notes n ON p.note_id = n.id WHERE p.id = ?",
            (paper_id,)
        )
        if not row:
            return {"error": "Paper not found"}

        paper = dict(row[0])
        result = await mark_paper(paper["plain_text"] or "", paper["subject"], paper["title"])

        if "error" in result:
            return result

        questions = result.get("questions", [])
        total = result.get("total_marks", sum(q.get("marks_available", 1) for q in questions))
        obtained = result.get("obtained_marks", sum(q.get("marks_obtained", 0) for q in questions))
        pct = round((obtained / total * 100) if total > 0 else 0, 1)
        topics = result.get("topics_covered", [])

        await db.execute(
            """UPDATE papers SET total_marks=?, obtained_marks=?, percentage=?,
               topics_covered=?, ai_summary=?, marked_at=CURRENT_TIMESTAMP WHERE id=?""",
            (total, obtained, pct, json.dumps(topics), result.get("overall_summary", ""), paper_id)
        )

        await db.execute("DELETE FROM questions WHERE paper_id = ?", (paper_id,))
        for q in questions:
            await db.execute(
                """INSERT INTO questions
                   (paper_id, question_number, question_text, student_answer, correct_answer,
                    marks_available, marks_obtained, topic, feedback)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (
                    paper_id,
                    q.get("number", ""),
                    q.get("question", ""),
                    q.get("student_answer", ""),
                    q.get("correct_answer", ""),
                    q.get("marks_available", 1),
                    q.get("marks_obtained", 0),
                    q.get("topic", "General"),
                    q.get("feedback", ""),
                )
            )
        await db.commit()

    return {
        "paper_id": paper_id,
        "total_marks": total,
        "obtained_marks": obtained,
        "percentage": pct,
        "questions_marked": len(questions),
    }

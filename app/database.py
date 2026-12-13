import aiosqlite
from pathlib import Path

DB_PATH = Path("data/workflow.db")

_CREATE = """
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    apple_id TEXT UNIQUE,
    title TEXT NOT NULL,
    subject TEXT NOT NULL,
    raw_html TEXT,
    plain_text TEXT,
    latex_content TEXT,
    note_type TEXT DEFAULT 'unclassified',
    topics TEXT DEFAULT '[]',
    ai_processed INTEGER DEFAULT 0,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    modified_at TEXT
);

CREATE TABLE IF NOT EXISTS papers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    total_marks INTEGER DEFAULT 0,
    obtained_marks INTEGER DEFAULT 0,
    percentage REAL DEFAULT 0,
    marked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    topics_covered TEXT DEFAULT '[]',
    ai_summary TEXT
);

CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER REFERENCES papers(id) ON DELETE CASCADE,
    question_number TEXT,
    question_text TEXT,
    student_answer TEXT,
    correct_answer TEXT,
    marks_available INTEGER DEFAULT 1,
    marks_obtained INTEGER DEFAULT 0,
    topic TEXT,
    feedback TEXT,
    difficulty TEXT DEFAULT 'medium'
);

CREATE TABLE IF NOT EXISTS assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    date TEXT NOT NULL,
    weight REAL DEFAULT 0,
    notes TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT UNIQUE NOT NULL,
    target_band INTEGER DEFAULT 5,
    target_mark REAL DEFAULT 85,
    current_estimate REAL DEFAULT 0,
    priority INTEGER DEFAULT 5
);

CREATE TABLE IF NOT EXISTS study_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    plan_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS study_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    topic TEXT DEFAULT '',
    started_at TEXT NOT NULL,
    ended_at TEXT,
    duration_mins REAL,
    notes TEXT DEFAULT '',
    is_manual INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS error_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject TEXT NOT NULL,
    error_text TEXT NOT NULL,
    subtopic TEXT DEFAULT '',
    created_at TEXT NOT NULL
);
"""

_MIGRATIONS = [
    "ALTER TABLE notes ADD COLUMN ai_processed INTEGER DEFAULT 0",
    "ALTER TABLE notes ADD COLUMN summary TEXT DEFAULT ''",
    "ALTER TABLE assessments ADD COLUMN source TEXT DEFAULT 'manual'",
    "ALTER TABLE assessments ADD COLUMN completed INTEGER DEFAULT 0",
    "ALTER TABLE goals ADD COLUMN topics TEXT DEFAULT ''",
    """CREATE TABLE IF NOT EXISTS tracker_data (
        subject TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )""",
    """CREATE TABLE IF NOT EXISTS marks_data (
        key TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )""",
    """CREATE TABLE IF NOT EXISTS app_kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )""",
    """CREATE TABLE IF NOT EXISTS homework (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reminder_title TEXT NOT NULL,
        subject TEXT NOT NULL,
        due_date TEXT,
        is_completed INTEGER DEFAULT 0,
        source_list TEXT DEFAULT 'Reminders',
        synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        assessment_id INTEGER REFERENCES assessments(id)
    )""",
    "ALTER TABLE error_logs RENAME COLUMN question TO subtopic",
]

async def init_db():
    DB_PATH.parent.mkdir(exist_ok=True)
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        for stmt in _CREATE.split(";"):
            s = stmt.strip()
            if s:
                await db.execute(s)
        for migration in _MIGRATIONS:
            try:
                await db.execute(migration)
            except Exception:
                pass  # column already exists
        await db.commit()

def get_db_path():
    return str(DB_PATH)

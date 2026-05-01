import os
import subprocess
import tempfile
import re
from bs4 import BeautifulSoup


def _run_script(script: str, timeout: int = 30) -> str:
    result = subprocess.run(
        ["osascript", "-e", script],
        capture_output=True, text=True, timeout=timeout
    )
    return result.stdout.strip()


def _run_script_file(script: str, timeout: int = 30) -> str:
    """Write script to a temp file and run it — avoids shell quoting limits."""
    with tempfile.NamedTemporaryFile(suffix=".applescript", mode="w",
                                     delete=False, encoding="utf-8") as f:
        f.write(script)
        path = f.name
    try:
        result = subprocess.run(
            ["osascript", path],
            capture_output=True, text=True, timeout=timeout
        )
        return result.stdout.strip() or result.stderr.strip()
    finally:
        os.unlink(path)


def get_folders() -> list[str]:
    script = """
    tell application "Notes"
        set folderNames to {}
        repeat with f in folders
            set end of folderNames to name of f
        end repeat
        return folderNames
    end tell
    """
    raw = _run_script(script)
    if not raw:
        return []
    return [f.strip() for f in raw.split(",") if f.strip()]


def get_notes_in_folder(folder_name: str) -> list[dict]:
    safe = folder_name.replace('"', '\\"')
    script = f"""
    tell application "Notes"
        set output to ""
        try
            set targetFolder to folder "{safe}"
            set noteCount to count of notes in targetFolder
            repeat with i from 1 to noteCount
                set aNote to note i of targetFolder
                set nId to id of aNote as string
                set nTitle to name of aNote as string
                set nMod to modification date of aNote as string
                set nBody to body of aNote as string
                set output to output & "<<BN>>" & nId & "<<FS>>" & nTitle & "<<FS>>" & nMod & "<<FS>>" & nBody & "<<EN>>"
            end repeat
        end try
        return output
    end tell
    """
    raw = _run_script(script, timeout=60)
    notes = []
    for block in re.findall(r"<<BN>>(.*?)<<EN>>", raw, re.DOTALL):
        parts = block.split("<<FS>>", 3)
        if len(parts) == 4:
            notes.append({
                "apple_id": parts[0].strip(),
                "title": parts[1].strip(),
                "modified_at": parts[2].strip(),
                "body_html": parts[3].strip(),
            })
    return notes


def create_note_in_folder(folder_name: str, title: str, body: str) -> bool:
    """
    Create a note in Apple Notes. Body is written to a temp file so that
    backslashes, quotes, and newlines in LaTeX content don't break AppleScript.
    """
    # Write body to a temp file — AppleScript reads it via `do shell script`
    with tempfile.NamedTemporaryFile(mode="w", suffix=".txt",
                                     delete=False, encoding="utf-8") as f:
        f.write(body)
        body_path = f.name

    safe_folder = folder_name.replace('"', '\\"')
    safe_title  = title.replace('"', '\\"')
    safe_path   = body_path.replace('"', '\\"')

    script = f"""
tell application "Notes"
    try
        set bodyText to (do shell script "cat " & quoted form of "{safe_path}")
        set targetFolder to missing value
        repeat with f in folders
            if name of f is "{safe_folder}" then
                set targetFolder to f
                exit repeat
            end if
        end repeat
        if targetFolder is missing value then
            set targetFolder to make new folder with properties {{name:"{safe_folder}"}}
        end if
        make new note at targetFolder with properties {{name:"{safe_title}", body:bodyText}}
        return "ok"
    on error errMsg
        return "error: " & errMsg
    end try
end tell
"""
    try:
        result = _run_script_file(script, timeout=20)
        return result.startswith("ok")
    finally:
        os.unlink(body_path)


def _delete_notes_in_folder(folder_name: str) -> None:
    """Delete every note in a Notes folder. Used to avoid duplicates."""
    safe = folder_name.replace('"', '\\"')
    script = f'''
    tell application "Notes"
        try
            delete every note of folder "{safe}"
        end try
    end tell
    '''
    try:
        _run_script(script, timeout=15)
    except Exception:
        pass


def push_plan_to_notes(plan: dict, folder_name: str = "Study Plan") -> bool:
    """
    Format a generated study plan as HTML and write it to Apple Notes.
    Clears the folder first so only the latest plan is present.
    """
    from datetime import date, timedelta

    days = plan.get("days") or []
    if not days:
        return False

    tomorrow = date.today() + timedelta(days=1)
    title = f"Study Plan — week of {tomorrow.isoformat()}"

    # Wipe stale notes so the user only sees the current plan
    _delete_notes_in_folder(folder_name)

    parts = [f"<h1>{title}</h1>"]

    algo = plan.get("_algorithm") or []
    if algo:
        parts.append("<h2>Priorities</h2><ul>")
        for a in algo:
            parts.append(
                f"<li><b>{a.get('subject','')}</b>: "
                f"gap {a.get('gap',0):.0f}pts, "
                f"{a.get('days_remaining','?')}d to next assessment, "
                f"{a.get('daily_mins',0)} min/day</li>"
            )
        parts.append("</ul>")

    for i, day in enumerate(days):
        real_date = tomorrow + timedelta(days=i)
        day_label = day.get("day") or real_date.strftime("%A")
        parts.append(f"<h2>{day_label} — {real_date.isoformat()}</h2>")
        sessions = day.get("sessions") or []
        if not sessions:
            parts.append("<p><i>No sessions scheduled.</i></p>")
            continue
        parts.append("<ul>")
        for s in sessions:
            subj = s.get("subject", "Study")
            topic = s.get("topic", "")
            activity = s.get("activity", "")
            dur = s.get("duration_mins", 60)
            parts.append(
                f"<li><b>{subj}</b> — {topic} ({dur} min)<br>"
                f"<span>{activity}</span></li>"
            )
        parts.append("</ul>")

    body_html = "\n".join(parts)
    return create_note_in_folder(folder_name, title, body_html)


def html_to_plain(html: str) -> str:
    soup = BeautifulSoup(html, "lxml")
    for tag in soup(["script", "style"]):
        tag.decompose()
    text = soup.get_text(separator="\n")
    lines = [l.strip() for l in text.splitlines()]
    cleaned = "\n".join(l for l in lines if l)
    return cleaned

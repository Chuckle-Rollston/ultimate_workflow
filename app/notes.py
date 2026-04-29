import subprocess
import re
from bs4 import BeautifulSoup


def _run_script(script: str, timeout: int = 30) -> str:
    result = subprocess.run(
        ["osascript", "-e", script],
        capture_output=True, text=True, timeout=timeout
    )
    return result.stdout.strip()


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
    safe_folder = folder_name.replace('"', '\\"')
    safe_title = title.replace('"', '\\"')
    safe_body = body.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    script = f"""
    tell application "Notes"
        try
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
            make new note at targetFolder with properties {{name:"{safe_title}", body:"{safe_body}"}}
            return "ok"
        on error errMsg
            return "error: " & errMsg
        end try
    end tell
    """
    result = _run_script(script, timeout=15)
    return result == "ok"


def html_to_plain(html: str) -> str:
    soup = BeautifulSoup(html, "lxml")
    for tag in soup(["script", "style"]):
        tag.decompose()
    text = soup.get_text(separator="\n")
    lines = [l.strip() for l in text.splitlines()]
    cleaned = "\n".join(l for l in lines if l)
    return cleaned

import subprocess
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path


STUDY_LIST = "Study Plan"
SESSION_START_HOUR = 15
SESSION_START_MIN = 30
BREAK_MINS = 5
SESSION_END_HOUR = 19    # hard 7pm cutoff
SESSION_END_MIN  = 0


def _run_script(script: str, timeout: int = 30) -> tuple[bool, str]:
    with tempfile.NamedTemporaryFile(suffix=".applescript", mode="w", delete=False) as f:
        f.write(script)
        path = f.name
    try:
        r = subprocess.run(
            ["osascript", path],
            capture_output=True, text=True, timeout=timeout
        )
        return r.returncode == 0, r.stdout.strip() or r.stderr.strip()
    except subprocess.TimeoutExpired:
        return False, "timeout"
    finally:
        Path(path).unlink(missing_ok=True)


def _as_date_literal(dt: datetime) -> str:
    """Build an AppleScript date literal that's locale-independent."""
    months = ["January","February","March","April","May","June",
               "July","August","September","October","November","December"]
    ampm = "AM" if dt.hour < 12 else "PM"
    hour12 = dt.hour % 12 or 12
    return f"{dt.day} {months[dt.month-1]} {dt.year} {hour12}:{dt.minute:02d}:00 {ampm}"


def _build_push_script(sessions_by_day: list[list[dict]]) -> str:
    """
    sessions_by_day: list of 7 lists (one per day), each list has dicts:
        {subject, topic, activity, duration_mins, datetime: datetime}
    """
    lines = [
        'tell application "Reminders"',
        f'    -- Ensure the Study Plan list exists',
        f'    set planList to missing value',
        f'    repeat with l in lists',
        f'        if name of l is "{STUDY_LIST}" then',
        f'            set planList to l',
        f'            exit repeat',
        f'        end if',
        f'    end repeat',
        f'    if planList is missing value then',
        f'        set planList to make new list with properties {{name:"{STUDY_LIST}"}}',
        f'    end if',
        f'    -- Clear existing study plan reminders',
        f'    delete every reminder of planList',
        f'    -- Add new reminders',
    ]

    for day_sessions in sessions_by_day:
        for s in day_sessions:
            dt: datetime = s["datetime"]
            title = f"{s['subject']} — {s['topic']} ({s['duration_mins']}min)"
            title = title.replace('"', "'")
            body = s.get("activity", "").replace('"', "'")
            date_lit = _as_date_literal(dt)
            lines.append(
                f'    make new reminder at planList with properties '
                f'{{name:"{title}", due date:date "{date_lit}", body:"{body}"}}'
            )

    lines.append("end tell")
    return "\n".join(lines)


def _schedule_sessions(plan: dict) -> list[list[dict]]:
    """
    Map plan days to real dates starting tomorrow. Each day has either
    explicit `free_windows` (from calendar 'free'/'study' markers) or falls
    back to the default 3:30pm-7pm window. Sessions are packed back-to-back
    inside the available windows.
    """
    tomorrow = date.today() + timedelta(days=1)
    days = plan.get("days", [])
    default_window = (SESSION_START_HOUR * 60 + SESSION_START_MIN,
                      SESSION_END_HOUR   * 60 + SESSION_END_MIN)
    result = []

    for i, day in enumerate(days):
        real_date = tomorrow + timedelta(days=i)
        sessions = day.get("sessions") or []

        # free_windows from planner are tuples of (start_min, end_min)
        windows = list(day.get("free_windows") or [])
        if not windows:
            windows = [default_window]
        # Sort windows in chronological order
        windows.sort(key=lambda w: w[0])

        day_sessions = []
        win_idx = 0
        cur_min = windows[0][0] if windows else default_window[0]

        for s in sessions:
            dur = int(s.get("duration_mins", 60))
            placed = False
            while win_idx < len(windows):
                ws, we = windows[win_idx]
                if cur_min < ws:
                    cur_min = ws
                remaining = we - cur_min
                if remaining < 10:
                    win_idx += 1
                    if win_idx < len(windows):
                        cur_min = windows[win_idx][0]
                    continue
                actual = min(dur, remaining)
                hour, minute = divmod(cur_min, 60)
                dt = datetime(real_date.year, real_date.month, real_date.day,
                              hour, minute)
                day_sessions.append({
                    "subject":       s.get("subject", "Study"),
                    "topic":         s.get("topic", ""),
                    "activity":      s.get("activity", ""),
                    "duration_mins": actual,
                    "datetime":      dt,
                })
                cur_min += actual + BREAK_MINS
                placed = True
                break
            if not placed:
                break  # no remaining window fits

        result.append(day_sessions)

    return result


def push_plan_to_reminders(plan: dict) -> dict:
    """
    Takes the plan dict (from generate_study_plan), creates/replaces all
    Study Plan reminders. Returns {ok, message, count}.
    """
    sessions_by_day = _schedule_sessions(plan)
    total = sum(len(d) for d in sessions_by_day)

    if total == 0:
        return {"ok": False, "message": "Plan has no sessions to push", "count": 0}

    script = _build_push_script(sessions_by_day)
    ok, msg = _run_script(script, timeout=30)

    return {
        "ok": ok,
        "message": "Pushed to Reminders" if ok else f"Reminders error: {msg}",
        "count": total if ok else 0,
    }

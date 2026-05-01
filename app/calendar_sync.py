import subprocess
from datetime import date, timedelta
from pathlib import Path

_SCRIPT = Path(__file__).parent.parent / "fetch_calendar.applescript"

STUDY_START_SECS = 15 * 3600 + 30 * 60   # 3:30 pm in seconds since midnight
STUDY_END_SECS   = 19 * 3600              # 7:00 pm
MAX_STUDY_SECS   = 3.5 * 3600            # 3.5 h cap


def _parse_events() -> list[dict]:
    try:
        r = subprocess.run(
            ["osascript", str(_SCRIPT)],
            capture_output=True, text=True, timeout=20
        )
        raw = r.stdout.strip()
    except Exception:
        return []

    events = []
    for block in raw.split("###"):
        block = block.strip()
        if not block:
            continue
        parts = block.split("|||")
        if len(parts) < 5:
            continue
        try:
            events.append({
                "calendar": parts[0].strip(),
                "title":    parts[1].strip(),
                "date":     parts[2].strip(),
                "start":    int(parts[3].strip()),
                "end":      int(parts[4].strip()),
            })
        except Exception:
            continue
    return events


def get_week_availability() -> dict[str, dict]:
    """
    Returns a dict keyed by ISO date string (next 7 days) with:
      {
        "available_mins": int,   # usable study minutes after blocking calendar events
        "free_windows":  [(start_min, end_min), ...],  # minutes since midnight
        "blocked":       [{"title", "start_min", "end_min"}, ...],
      }
    """
    events = _parse_events()

    today = date.today()
    result = {}

    for offset in range(7):
        day = today + timedelta(days=offset)
        day_str = day.isoformat()

        day_events = [e for e in events if e["date"] == day_str]

        # Marker events: "free" or "study" (case-insensitive, any whitespace).
        # Anything else on the calendar is a blocker.
        def _is_marker(t: str) -> bool:
            t = t.strip().lower()
            return t == "free" or t == "study" or t.startswith("study ") or t.startswith("free ")

        markers  = [e for e in day_events if _is_marker(e["title"])]
        blocking = [e for e in day_events if not _is_marker(e["title"])]

        # Build the study window set in seconds since midnight.
        if markers:
            # Use the FULL marker windows (don't clamp to 3:30-7pm). The user
            # explicitly told us when they want to study.
            raw_windows = [(e["start"], e["end"]) for e in markers]
        else:
            # No marker — fall back to default afternoon window
            raw_windows = [(STUDY_START_SECS, STUDY_END_SECS)]

        # Subtract blocking events from the windows
        def subtract(windows, block_start, block_end):
            result = []
            for ws, we in windows:
                if block_end <= ws or block_start >= we:
                    result.append((ws, we))          # no overlap
                else:
                    if ws < block_start:
                        result.append((ws, block_start))
                    if block_end < we:
                        result.append((block_end, we))
            return result

        windows = raw_windows
        blocked_info = []
        for ev in blocking:
            bs, be = ev["start"], ev["end"]
            if be > bs:
                windows = subtract(windows, bs, be)
                blocked_info.append({
                    "title":     ev["title"],
                    "start_min": bs // 60,
                    "end_min":   be // 60,
                })

        # Total available seconds, capped at MAX_STUDY_SECS
        avail_secs = sum(max(0, we - ws) for ws, we in windows)
        avail_secs = min(avail_secs, MAX_STUDY_SECS)

        result[day_str] = {
            "available_mins": int(avail_secs // 60),
            "free_windows": [(ws // 60, we // 60) for ws, we in windows if we > ws],
            "blocked": blocked_info,
        }

    return result

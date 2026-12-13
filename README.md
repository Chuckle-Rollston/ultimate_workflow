# Study Workflow

A local HSC study app: study timer, marks calculator, syllabus trackers,
assessments, weakness analysis, error log, and study planning. Runs entirely
on your machine in the browser.

## Quick start (macOS)

1. **Double-click `start.command`** (or run `./start.command` in Terminal).
   - The first run creates an isolated Python environment and installs
     everything it needs. This takes a minute.
   - It then opens **http://127.0.0.1:8000** in your browser.
2. Leave the Terminal window open while using the app. Press **Ctrl+C** to stop.

If macOS blocks the file the first time, right-click it → **Open**, or run
`chmod +x start.command` once in Terminal.

### Sharing this folder

Before sending it to someone (AirDrop, zip, etc.), delete the `.venv/` and
`data/` folders. A `.venv` built on one Mac won't run on another (its compiled
libraries are non-portable and get quarantined). The launcher detects an
unusable `.venv` and rebuilds it automatically, but it's cleaner not to ship
one. If you hit *"library load disallowed by system policy"*, run
`rm -rf .venv` and start again.

## Quick start (any OS, manual)

Requires **Python 3.10+**.

```bash
cd ultimate_workflow
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python run.py
```

Then open http://127.0.0.1:8000

## Notes

- **Data lives in `data/`** — `workflow.db` (SQLite) and `study_log.csv`.
  Both are recreated automatically if missing, so you can delete `data/`
  for a clean start.
- **Subjects** are configured in `config.yaml`. Edit the `subjects` list to
  match your own courses.
- Works fully offline. The **Timer, Marks, Trackers, Assessments, Error Log,
  and charts** need nothing extra.
- **Error Log**: pick a subject, then log mistakes with an optional
  comma-separated subtopic list. Both the mistake text and subtopic fields
  autocomplete against what you've already logged (arrow keys + Enter to pick
  a match) so repeat mistakes count toward the same entry instead of
  fragmenting. Browse all mistakes ranked by frequency, see a frequency-over-
  time chart per mistake, and edit or delete any individual occurrence.
- **macOS-only features:** syncing Notes, Reminders, and Calendar use macOS
  `osascript`, and the AI note processing needs a local LM Studio server.
  These are optional — the rest of the app works without them.

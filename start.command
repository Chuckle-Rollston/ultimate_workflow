#!/bin/bash
# Double-click this file (or run it from Terminal) to start Study Workflow.
# First run sets up an isolated Python environment and installs dependencies.

cd "$(dirname "$0")" || exit 1

# Need Python 3
if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required but was not found."
  echo "Install it from https://www.python.org/downloads/ and run this again."
  read -r -p "Press Enter to close."
  exit 1
fi

# Clear AirDrop/download quarantine flags so macOS doesn't block loading files
xattr -dr com.apple.quarantine . >/dev/null 2>&1 || true

# Create / repair the virtual environment.
# A venv copied from another Mac (e.g. AirDropped with the folder) will NOT
# work — its compiled libraries are non-portable and macOS quarantines them —
# so verify the venv actually runs and rebuild from scratch if it doesn't.
needs_setup=0
if [ ! -x ".venv/bin/python" ]; then
  needs_setup=1
elif ! ./.venv/bin/python -c "import fastapi, uvicorn, pydantic_core" >/dev/null 2>&1; then
  echo "Existing environment isn't usable here — rebuilding it…"
  needs_setup=1
fi
if [ "$needs_setup" = "1" ]; then
  echo "Setting up (this can take a minute)…"
  rm -rf .venv
  python3 -m venv .venv || { echo "Could not create virtual environment."; read -r -p "Press Enter to close."; exit 1; }
  ./.venv/bin/python -m pip install --upgrade pip >/dev/null
  ./.venv/bin/python -m pip install -r requirements.txt || { echo "Dependency install failed."; read -r -p "Press Enter to close."; exit 1; }
fi

echo ""
echo "Study Workflow is starting at  http://127.0.0.1:8000"
echo "Leave this window open while you use it. Press Ctrl+C here to stop."
echo ""

# Open the browser shortly after the server boots (macOS 'open'; ignore if unavailable)
( sleep 2; command -v open >/dev/null 2>&1 && open "http://127.0.0.1:8000" ) &

exec ./.venv/bin/python run.py

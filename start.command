#!/bin/bash
# Double-click this file (or run it from Terminal) to start Study Workflow.
# First run sets up an isolated Python environment and installs dependencies.

cd "$(dirname "$0")" || exit 1

# Find a Python 3.10+ interpreter. The app's code uses modern type-hint syntax
# (dict[str, str], `X | None`, etc.) that needs 3.10+, but plain "python3" on
# many Macs resolves to something older -- e.g. Xcode Command Line Tools
# bundles its own Python 3.9 on the PATH ahead of any newer install -- which
# would otherwise create a venv that crashes on startup with a confusing
# traceback instead of a clear message. Search newest-first across common
# names/locations so an already-installed newer Python is used automatically.
PYTHON_BIN=""
candidates=(python3.13 python3.12 python3.11 python3.10 \
            /opt/homebrew/bin/python3 /usr/local/bin/python3)
# python.org's macOS installer places its interpreter here; include it in case
# the installer's "update shell profile" / symlink step was skipped, newest
# version first.
while IFS= read -r fw; do
  candidates+=("$fw")
done < <(ls -d /Library/Frameworks/Python.framework/Versions/*/bin/python3 2>/dev/null | sort -rV)
candidates+=(python3)

for cand in "${candidates[@]}"; do
  if command -v "$cand" >/dev/null 2>&1 && \
     "$cand" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v "$cand")"
    break
  fi
done

if [ -z "$PYTHON_BIN" ]; then
  echo "Python 3.10 or newer is required but wasn't found."
  if found_path="$(command -v python3 2>/dev/null)"; then
    found_ver="$("$found_path" -c 'import sys; print(sys.version.split()[0])' 2>/dev/null)"
    echo "(found ${found_ver:-an older version} at ${found_path}, which is too old)"
  fi
  echo "Install the latest version from https://www.python.org/downloads/, then either"
  echo "open a new Terminal window or run this again."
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
elif ! ./.venv/bin/python -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >/dev/null 2>&1; then
  echo "Existing environment is too old (needs Python 3.10+) — rebuilding it…"
  needs_setup=1
elif ! ./.venv/bin/python -c "import fastapi, uvicorn, pydantic_core" >/dev/null 2>&1; then
  echo "Existing environment isn't usable here — rebuilding it…"
  needs_setup=1
fi
if [ "$needs_setup" = "1" ]; then
  echo "Setting up (this can take a minute)…"
  rm -rf .venv
  "$PYTHON_BIN" -m venv .venv || { echo "Could not create virtual environment."; read -r -p "Press Enter to close."; exit 1; }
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

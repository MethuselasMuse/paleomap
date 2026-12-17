#!/bin/bash
# Start PaleoMap Studio on http://127.0.0.1:8000 (or the port given as $1)
cd "$(dirname "$0")"
PORT="${1:-8000}"
echo "PaleoMap Studio: open http://127.0.0.1:${PORT} once the model has loaded (a few seconds)"
exec python3 app.py "$PORT"

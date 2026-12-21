#!/usr/bin/env python3
"""Fetch Steam Replay JSON and store in data/steam-replay-YYYY.json."""
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen


def main() -> int:
    api_key = os.environ.get("STEAM_API_KEY")
    steam_id = os.environ.get("STEAM_ID")
    year = os.environ.get("REPLAY_YEAR", "2026")

    if not api_key or not steam_id:
        print("ERROR: STEAM_API_KEY and STEAM_ID must be set.", file=sys.stderr)
        return 1

    params = {"key": api_key, "steamid": steam_id, "year": year}
    url = "https://api.steampowered.com/ISaleFeatureService/GetUserYearInReview/v1/?" + urlencode(params)

    try:
        req = Request(url, headers={"User-Agent": "steam-replay-sync/1.0"})
        with urlopen(req, timeout=30) as resp:
            raw = resp.read()
    except Exception as exc:
        print(f"ERROR: request failed: {exc}", file=sys.stderr)
        return 1

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(f"ERROR: invalid JSON: {exc}", file=sys.stderr)
        return 1

    if not data or ("total_stats" not in data and "stats" not in data and "response" not in data):
        print("WARN: response looks empty or contains an error.", file=sys.stderr)
        print(json.dumps(data, indent=2)[:500], file=sys.stderr)

    out_dir = Path("data")
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"steam-replay-{year}.json"
    out_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Saved {out_file} ({out_file.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
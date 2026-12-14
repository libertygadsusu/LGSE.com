#!/usr/bin/env python3
"""export_members.py — connect the LGSE contributor portal to real Firebase data.

Signs into the LGSE Firebase project with email/password (the SAME REST
endpoint the Godot app uses: identitytoolkit accounts:signInWithPassword),
downloads /members.json from the Realtime Database, strips every field
contributors don't need to see (loans, next-of-kin, admin data, passwords,
guarantors, updated_by...), and writes members.js next to index.html:

    window.LGSE_MEMBERS = [ {id, name, phone, cycle, weekly_amount, marks[...]}, ... ];
    window.LGSE_MEMBERS_UPDATED_AT = "2026-12-14 20:00 UTC";

Usage (run manually or from the GitHub Action):
    python3 export_members.py --email EMAIL --password PASS --api-key KEY \
        --db-url https://lgse-d2798-default-rtdb.firebaseio.com \
        --out /path/to/repo/members.js

Security notes:
  - Credentials arrive via arguments/stdin, never stored in the output.
  - Output contains only the whitelisted fields below — check that list
    before publishing: phone numbers make this personal data.
  - The page never talks to Firebase itself; the browser only ever loads
    the sanitized members.js.
"""
import argparse
import json
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

# Whitelist: ONLY these fields end up in members.js (subset of Member.to_dict()).
MEMBER_FIELDS = ("id", "name", "phone", "cycle", "weekly_amount")
MARK_FIELDS = ("symbol", "timestamp", "count", "paid", "late", "actor_name")

MARK_ALIASES = {  # marks can be a dict keyed by index or a list (app writes lists)
    "date": "timestamp", "day": "timestamp", "time": "timestamp",
    "weeks": "count", "week_no": "count", "week_number": "count",
    "is_late": "late",
}


def http_json(url, payload=None, method="GET", headers=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        sys.exit(f"HTTP {e.code} from {url}\n{body[:500]}")


def sign_in(email, password, api_key):
    resp = http_json(
        f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={api_key}",
        {"email": email, "password": password, "returnSecureToken": True},
        method="POST",
    )
    return resp.get("idToken") or sys.exit("Sign-in response had no idToken — check email/password/API key.")


def normalize_mark(raw):
    mark = {}
    for key, value in raw.items():
        key = MARK_ALIASES.get(key, key)
        if key in MARK_FIELDS:
            mark[key] = value
    if "timestamp" not in mark:  # app default: collection moment
        mark["timestamp"] = int(datetime.now(timezone.utc).timestamp())
    if "paid" not in mark:
        count = int(mark.get("count", 1) or 1)
        mark["paid"] = count  # weekly_amount is multiplied later per member
    mark.setdefault("symbol", "#")
    mark.setdefault("count", 1)
    mark.setdefault("late", False)
    mark.setdefault("actor_name", "")
    return mark


def normalize_member(key, raw):
    m = {"id": str(raw.get("id") or key)}  # Firebase key patches missing id (SyncManager does the same)
    for f in MEMBER_FIELDS:
        if f in raw:
            m[f] = raw[f]
    m.setdefault("name", "")
    m.setdefault("cycle", "january")
    m["weekly_amount"] = max(5, int(raw.get("weekly_amount", 5) or 5))
    # paid = count * weekly_amount when the record carries no explicit paid
    marks_raw = raw.get("marks", [])
    if isinstance(marks_raw, dict):  # { "0": {...}, "1": {...} } — RTDB stores lists like this sometimes
        marks_raw = [marks_raw[k] for k in sorted(marks_raw.keys(), key=str)]
    marks = []
    for item in marks_raw if isinstance(marks_raw, list) else []:
        if isinstance(item, dict):
            mk = normalize_mark(item)
            if "paid" not in item:
                mk["paid"] = int(mk.get("count", 1)) * m["weekly_amount"]
            marks.append(mk)
    m["marks"] = marks
    return m


def main():
    ap = argparse.ArgumentParser(description="Export sanitized LGSE members to members.js")
    ap.add_argument("--email", required=True)
    ap.add_argument("--password", required=True)
    ap.add_argument("--api-key", required=True, help="Firebase Web API key (AppConfig.FIREBASE_WEB_API_KEY)")
    ap.add_argument("--db-url", default="https://lgse-d2798-default-rtdb.firebaseio.com")
    ap.add_argument("--out", default="members.js")
    args = ap.parse_args()

    id_token = sign_in(args.email, args.password, args.api_key)

    data = http_json(
        f"{args.db_url.rstrip('/')}/members.json",
        headers={"Authorization": f"Bearer {id_token}"},
    )
    if data is None:
        sys.exit("Database returned null for /members — is there data under that key?")

    members = []
    if isinstance(data, dict):
        for key, raw in data.items():
            if isinstance(raw, dict):
                members.append(normalize_member(key, raw))
    elif isinstance(data, list):
        for raw in data:
            if isinstance(raw, dict):
                members.append(normalize_member("", raw))

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    payload = {
        "members": members,
        "updated_at": stamp,
        "count": len(members),
    }
    js = (
        "/* AUTO-GENERATED by export_members.py — sanitized LGSE member export.\n"
        f" * {stamp} · {len(members)} members. Do not edit by hand.\n"
        " * Contains only: " + ", ".join(MEMBER_FIELDS) + " + marks("
        + ", ".join(MARK_FIELDS) + "). */\n"
        "window.LGSE_MEMBERS = " + json.dumps(members, ensure_ascii=False).replace("</", "<\\/") + ";\n"
        f"window.LGSE_MEMBERS_UPDATED_AT = {json.dumps(stamp)};\n"
    )
    with open(args.out, "w", encoding="utf-8") as f:
        f.write(js)
    print(f"wrote {args.out}: {len(members)} members ({stamp})")


if __name__ == "__main__":
    main()

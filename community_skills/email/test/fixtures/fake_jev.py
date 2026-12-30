#!/usr/bin/env python3
"""Stand-in for engine/jev_call.py in tests: answers from the subject, no network.

importance is high when the subject mentions a portal, else low.
FAKE_JEV_EXIT=<n> makes it fail like the real helper does.
"""
import json
import os
import sys

code = int(os.environ.get("FAKE_JEV_EXIT", "0"))
if code:
    print("fake failure", file=sys.stderr)
    sys.exit(code)
body = json.load(sys.stdin)
subject = body["state"]["email"]["subject"].lower()
high = "portal" in subject
answers = {
    "importance": {"choice": "high" if high else "low",
                   "probabilities": {"high": 0.9 if high else 0.02, "normal": 0.05, "low": 0.05 if high else 0.93}},
    "action": {"choice": "collect" if high else "none"},
}
q = body["questions"]
if "intent" in q:
    label = "Action" if high else list(q["intent"]["criteria"])[0]
    answers["intent"] = {"choice": label, "probabilities": {label: 0.8}}
if "project" in q:
    answers["project"] = {"choice": "none"}
if "due" in q:
    answers["due"] = {"choice": "d0"}
json.dump({"answers": answers}, sys.stdout)

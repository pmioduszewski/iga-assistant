#!/usr/bin/env python3
"""One Jev call for the email classifier: request body on stdin, response JSON on stdout.

The key is never printed. It is read from, in order: the IGA_JEV_GATEWAY_KEY
environment variable, the same line in ~/Iga/.env, then the macOS login
Keychain (service "iga-jev-gateway").

When the jev-ledger skill is installed (~/Iga/skills/jev-ledger/engine, or
IGA_JEV_LEDGER_DIR), the call goes through it so it is logged and capped like
every other Jev call. Without it, the request is sent directly.

Exit codes: 0 ok, 2 no key, 3 budget cap reached, 4 request failed.
The reason is printed on stderr in one line.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

URL = "https://ai-gateway.vercel.sh/typesafe/v1/systemone"
MODEL = "typesafe-ai/jev"
CALLER = os.environ.get("IGA_JEV_CALLER", "email-triage")


def key() -> str:
    k = os.environ.get("IGA_JEV_GATEWAY_KEY", "").strip()
    if k:
        return k
    env = Path(os.environ.get("IGA_ENV_FILE", Path.home() / "Iga/.env"))
    if env.exists():
        for line in env.read_text().splitlines():
            if line.startswith("IGA_JEV_GATEWAY_KEY="):
                k = line.split("=", 1)[1].strip().strip('"').strip("'")
                if k:
                    return k
    try:
        out = subprocess.run(["security", "find-generic-password", "-s", "iga-jev-gateway", "-w"],
                             capture_output=True, text=True, timeout=5)
        return out.stdout.strip()
    except Exception:
        return ""


def main() -> int:
    timeout = float(os.environ.get("IGA_JEV_TIMEOUT", "30"))
    body = json.load(sys.stdin)
    body["model"] = MODEL
    k = key()
    if not k:
        print("no Jev Gateway key (IGA_JEV_GATEWAY_KEY or Keychain iga-jev-gateway)", file=sys.stderr)
        return 2
    ledger_dir = Path(os.environ.get("IGA_JEV_LEDGER_DIR", Path.home() / "Iga/skills/jev-ledger/engine"))
    if (ledger_dir / "ledger.py").exists():
        sys.path.insert(0, str(ledger_dir))
        import ledger  # type: ignore
        try:
            resp = ledger.call(body, key=k, caller=CALLER, timeout=timeout)
        except ledger.BudgetExceeded as e:
            print(str(e), file=sys.stderr)
            return 3
        except Exception as e:
            print(f"{type(e).__name__} {getattr(e, 'code', '')}".strip(), file=sys.stderr)
            return 4
    else:
        req = urllib.request.Request(URL, data=json.dumps(body).encode(), method="POST",
                                     headers={"Authorization": f"Bearer {k}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                resp = json.load(r)
        except Exception as e:
            print(f"{type(e).__name__} {getattr(e, 'code', '')}".strip(), file=sys.stderr)
            return 4
    json.dump(resp, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())

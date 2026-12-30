#!/usr/bin/env python3
"""Prove SAM accepts an FMS-signed request, before the real events arrive.

Run it on the sam-api host, from the directory holding .env:

    python3 scripts/fms-ping.py

The secret is NEVER passed as an argument: anything on a command line is
visible in `ps` to every other user on the box and is kept in shell
history. It is read, in order, from

    1. the FMS_SAM_SECRET environment variable,
    2. FMS_SAM_SECRET in ./.env — the value the container actually uses,
       which is the one worth testing,
    3. a prompt that does not echo.

Responses:

    200 {"outcome":"INVALID"}  the secret MATCHES. Nothing was stored: the
                               body is deliberately incomplete, and SAM
                               verifies the signature before parsing it.
    401 Bad signature          SAM's secret differs from this one.
    503                        SAM has no secret set — or the container was
                               restarted rather than recreated, so it is
                               still running with the old environment.
"""
import getpass
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

PATH = "/integrations/fms/degradations"


def read_secret() -> str:
    env = os.environ.get("FMS_SAM_SECRET", "").strip()
    if env:
        print("using FMS_SAM_SECRET from the environment")
        return env

    dotenv = Path(".env")
    if dotenv.is_file():
        for line in dotenv.read_text().splitlines():
            line = line.strip()
            if not line.startswith("FMS_SAM_SECRET=") or line.startswith("#"):
                continue
            value = line.split("=", 1)[1].strip()
            # Compose can pass surrounding quotes through literally, which
            # breaks the HMAC while looking fine in the file. Report it
            # rather than silently testing a value the container is not using.
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                print(f"WARNING: the value in .env is wrapped in {value[0]} quotes.")
                print("         Remove them — docker compose can keep them in the value.")
                value = value[1:-1]
            if value:
                print("using FMS_SAM_SECRET from ./.env")
                return value

    return getpass.getpass("FMS secret (not echoed): ").strip()


def main() -> int:
    host = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5500"
    secret = read_secret()
    if not secret:
        print("no secret given", file=sys.stderr)
        return 2

    # `degradation` is omitted on purpose: a 200 proves the signature, and
    # the body is then rejected as INVALID, so nothing is written and no
    # fake degradation is left behind in production.
    body = json.dumps(
        {"event_id": f"sam-selftest-{uuid.uuid4()}", "type": "ill.degradation.started"}
    )
    ts, nonce = str(int(time.time())), str(uuid.uuid4())
    digest = hashlib.sha256(body.encode()).hexdigest()
    signature = hmac.new(
        secret.encode(),
        "\n".join(["POST", PATH, "", ts, nonce, digest]).encode(),
        hashlib.sha256,
    ).hexdigest()

    result = subprocess.run(
        [
            "curl", "-s", "-o", "/dev/stdout", "-w", "\n[status %{http_code}]",
            "--max-time", "10", "-X", "POST", host + PATH,
            "-H", "Content-Type: application/json",
            "-H", f"x-sam-timestamp: {ts}",
            "-H", f"x-sam-nonce: {nonce}",
            "-H", f"x-sam-signature: {signature}",
            "--data-binary", body,
        ],
        capture_output=True,
        text=True,
    )
    print(result.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

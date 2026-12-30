#!/usr/bin/env python3
"""Prove SAM accepts an FMS-signed request. Run on the sam-api host.

  python3 fms-ping.py '<the FMS secret>'

200 {"outcome":"INVALID"} -> the secret MATCHES. Nothing was stored:
                             the body is deliberately incomplete, and SAM
                             checks the signature before the payload.
401 Bad signature    -> SAM's secret differs from what you typed.
503                  -> SAM has no secret set yet (or wasn't recreated).
"""
import hashlib, hmac, json, subprocess, sys, time, uuid

secret = sys.argv[1] if len(sys.argv) > 1 else ""
if not secret:
    sys.exit("usage: python3 fms-ping.py '<secret>'")

host = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:5500"
path = "/integrations/fms/degradations"

# Deliberately missing `degradation`. The signature is checked first, so a
# 200 proves the secret matches; the body is then rejected as INVALID and
# nothing is written — no fake degradation left behind in production.
body = json.dumps({
    "event_id": f"sam-selftest-{uuid.uuid4()}",
    "type": "ill.degradation.started",
})
ts, nonce = str(int(time.time())), str(uuid.uuid4())
digest = hashlib.sha256(body.encode()).hexdigest()
sig = hmac.new(secret.encode(),
               "\n".join(["POST", path, "", ts, nonce, digest]).encode(),
               hashlib.sha256).hexdigest()

print(subprocess.run([
    "curl", "-s", "-o", "/dev/stdout", "-w", "\n[status %{http_code}]", "--max-time", "10",
    "-X", "POST", host + path,
    "-H", "Content-Type: application/json",
    "-H", f"x-sam-timestamp: {ts}",
    "-H", f"x-sam-nonce: {nonce}",
    "-H", f"x-sam-signature: {sig}",
    "--data-binary", body,
], capture_output=True, text=True).stdout)

#!/usr/bin/env python3
"""Check what a program inside the runner can and cannot do."""
import json, pathlib, urllib.request, urllib.error

BASE = pathlib.Path('/tmp/port-url.txt').read_text().strip()
PTOK = pathlib.Path('/tmp/port-token.txt').read_text().strip()
RTOK = pathlib.Path('/tmp/runner-token.txt').read_text().strip()

CASES = [
    ('read host /etc/shadow', 'c',
     '#include <stdio.h>\nint main(){FILE*f=fopen("/etc/shadow","r");if(!f){printf("DENIED\\n");return 0;}char b[64];if(fgets(b,64,f))printf("READ: %s\\n",b);else printf("EMPTY\\n");return 0;}\n'),
    ('read the machine disk', 'python',
     'import os\ntry:\n    print("READ", os.listdir("/data")[:3])\nexcept Exception as e:\n    print("DENIED", type(e).__name__)\n'),
    ('open a network connection', 'python',
     'import socket\ntry:\n    s=socket.create_connection(("1.1.1.1",53),timeout=3)\n    print("CONNECTED")\nexcept Exception as e:\n    print("DENIED", type(e).__name__)\n'),
    ('run past the time limit', 'python', 'while True:\n    pass\n'),
    ('print a lot', 'python', 'print("x"*200000)\n'),
]


def run(lang, source, timeout_ms=20000):
    body = json.dumps({'language': lang, 'source': source, 'stdin': '', 'timeoutMs': timeout_ms}).encode()
    req = urllib.request.Request(BASE + '/run', data=body, method='POST', headers={
        'content-type': 'application/json',
        'authorization': 'Bearer ' + PTOK,
        'x-runner-token': RTOK,
    })
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors='replace')
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {'raw': raw[:200]}


for name, lang, src in CASES:
    status, payload = run(lang, src)
    out = (payload.get('output') or payload.get('raw') or '')
    print(f'{name:26s} status={status} exit={payload.get("exitCode")} timedOut={payload.get("timedOut")} '
          f'truncated={payload.get("truncated")} outLen={len(out)} head={out[:60]!r}')

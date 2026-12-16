#!/usr/bin/env python3
"""Run one program per language through the published private port and print the result."""
import json, sys, time, pathlib, urllib.request, urllib.error

BASE = pathlib.Path('/tmp/port-url.txt').read_text().strip()
TOKEN = pathlib.Path('/tmp/runner-token.txt').read_text().strip()

PROGRAMS = {
    'c': '#include <stdio.h>\nint main(){printf("Hello, Subham!\\n");return 0;}\n',
    'cpp': '#include <iostream>\nint main(){std::cout<<"Hello, Subham!"<<std::endl;}\n',
    'java': 'public class Main{public static void main(String[] a){System.out.println("Hello, Subham!");}}\n',
    'python': 'print("Hello, Subham!")\n',
    'csharp': 'using System; class P{static void Main(){Console.WriteLine("Hello, Subham!");}}\n',
}


def post(path, body, token, timeout=90):
    data = json.dumps(body).encode()
    headers = {'content-type': 'application/json'}
    if token:
        # The port gateway checks Authorization; the runner's own token is a separate header.
        headers['authorization'] = 'Bearer ' + pathlib.Path('/tmp/port-token.txt').read_text().strip()
        headers['x-runner-token'] = token
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def main():
    langs = sys.argv[1:] or list(PROGRAMS)
    results = []
    for lang in langs:
        started = time.time()
        try:
            status, body = post('/run', {'language': lang, 'source': PROGRAMS[lang], 'stdin': '', 'timeoutMs': 20000}, TOKEN)
        except Exception as err:
            print(f'{lang:7s} REQUEST FAILED {err}')
            results.append(False)
            continue
        ms = int((time.time() - started) * 1000)
        try:
            payload = json.loads(body)
        except Exception:
            payload = {'raw': body}
        output = (payload.get('output') or '').strip()
        ok = status == 200 and payload.get('exitCode') == 0 and 'Hello, Subham!' in output
        results.append(ok)
        print(f'{lang:7s} status={status} exit={payload.get("exitCode")} {ms}ms ok={ok} output={output[:200]!r}')
    print('SUMMARY', sum(results), '/', len(results), 'passed')
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())

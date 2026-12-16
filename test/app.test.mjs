import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../src/app.js';
import { LANGUAGES } from '../src/languages.js';

const PASSCODE = 'correct-horse';
const SESSION_SECRET = 'session-secret-for-tests';
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret-value';

function mockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
  };
}

// Stands in for the RUN_COUNTER namespace. Per-name queues reproduce the one-at-a-time
// behaviour the real Durable Object runtime provides.
function mockDurableObject() {
  const used = new Map();
  const queues = new Map();
  return {
    idFromName: (name) => name,
    get(id) {
      return {
        fetch(url) {
          const u = new URL(url);
          const op = u.searchParams.get('op');
          const limit = Number(u.searchParams.get('limit'));
          const previous = queues.get(id) || Promise.resolve();
          const run = previous.then(async () => {
            const current = used.get(id) || 0;
            if (op === 'take') {
              if (current >= limit) return Response.json({ allowed: false, used: current, limit });
              used.set(id, current + 1);
              return Response.json({ allowed: true, used: current + 1, limit });
            }
            if (op === 'refund') {
              const next = Math.max(0, current - 1);
              used.set(id, next);
              return Response.json({ allowed: true, used: next, limit });
            }
            return Response.json({ allowed: current < limit, used: current, limit });
          });
          queues.set(id, run.catch(() => {}));
          return run;
        },
      };
    },
  };
}

function jdoodleOk(output = 'hello\n') {
  return new Response(JSON.stringify({ output, statusCode: 200, memory: '2048', cpuTime: '0.01' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeEnv(overrides = {}) {
  return {
    POLYRUN_PASSCODE: PASSCODE,
    SESSION_SECRET,
    JDOODLE_CLIENT_ID: CLIENT_ID,
    JDOODLE_CLIENT_SECRET: CLIENT_SECRET,
    POLYRUN_KV: mockKV(),
    DAILY_LIMIT: '20',
    UPSTREAM_TIMEOUT_MS: '5000',
    ...overrides,
  };
}

function makeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    return handler(url, init, calls.length);
  };
  impl.calls = calls;
  return impl;
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

async function signIn(handle, env) {
  const res = await handle(new Request('https://demo.test/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  }), env);
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  assert.ok(cookie, 'login should set a cookie');
  return cookie.split(';')[0];
}

function runRequest(cookie, body) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  return new Request('https://demo.test/api/run', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('health lists the five languages and the daily limit', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const res = await handle(new Request('https://demo.test/api/health'), makeEnv());
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(data.languages.map((l) => l.id), ['c', 'cpp', 'java', 'python', 'csharp']);
  assert.equal(data.dailyLimit, 20);
  assert.equal(data.languages.length, 5);
});

test('a run works with no sign-in at all, because the page is open', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const res = await handle(runRequest(null, { language: 'c', script: 'int main(){}' }), makeEnv());
  assert.equal(res.status, 200);
  assert.equal(upstream.calls.length, 1);
});

test('wrong passcode is refused and sets no cookie', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const res = await handle(new Request('https://demo.test/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: 'nope' }),
  }), makeEnv());
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('login cookie is HttpOnly, Secure and SameSite=Strict', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const env = makeEnv();
  const res = await handle(new Request('https://demo.test/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  }), env);
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
});

test('one address is capped on its own, below the global daily cap', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv({ PER_IP_LIMIT: '2', RUN_COUNTER: mockDurableObject() });
  const fromVisitor = (ip) => new Request('https://demo.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ language: 'c', script: 'int main(){}' }),
  });

  assert.equal((await handle(fromVisitor('203.0.113.7'), env)).status, 200);
  assert.equal((await handle(fromVisitor('203.0.113.7'), env)).status, 200);
  const third = await handle(fromVisitor('203.0.113.7'), env);
  assert.equal(third.status, 429);
  assert.equal((await third.json()).error, 'ip_limit');
  assert.equal((await handle(fromVisitor('198.51.100.9'), env)).status, 200);
  assert.equal(upstream.calls.length, 3);
});

test('the global daily cap still refuses everyone once it is spent', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv({ DAILY_LIMIT: '1', PER_IP_LIMIT: '50', RUN_COUNTER: mockDurableObject() });
  const fromVisitor = (ip) => new Request('https://demo.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({ language: 'c', script: 'int main(){}' }),
  });
  assert.equal((await handle(fromVisitor('203.0.113.7'), env)).status, 200);
  const second = await handle(fromVisitor('198.51.100.9'), env);
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, 'daily_limit');
});

test('each of the five languages maps to the pinned JDoodle code and version index', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const expected = {
    c: ['c', '7'],
    cpp: ['cpp', '7'],
    java: ['java', '5'],
    python: ['python3', '5'],
    csharp: ['csharp', '6'],
  };
  for (const [id, [language, versionIndex]] of Object.entries(expected)) {
    const res = await handle(runRequest(cookie, { language: id, script: 'program', stdin: 'x' }), env);
    assert.equal(res.status, 200, `${id} should run`);
    const sent = upstream.calls.at(-1).body;
    assert.equal(sent.language, language, `${id} language code`);
    assert.equal(sent.versionIndex, versionIndex, `${id} version index`);
    assert.equal(sent.clientId, CLIENT_ID);
    assert.equal(sent.clientSecret, CLIENT_SECRET);
    assert.equal(sent.stdin, 'x');
  }
  assert.equal(upstream.calls.length, 5);
  assert.equal(Object.keys(LANGUAGES).length, 5);
});

test('the client secret never appears in a response', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'python', script: 'print(1)' }), env);
  const text = await res.text();
  assert.ok(!text.includes(CLIENT_SECRET));
  assert.ok(!text.includes(CLIENT_ID));
});

test('the daily cap stops the 21st run before any upstream call', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const clock = Date.now();
  const handle = createHandler({ fetch: upstream, now: () => clock });
  const env = makeEnv({ POLYRUN_KV: mockKV({ ['runs:' + utcDayKey(clock)]: '20' }) });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(res.status, 429);
  const data = await res.json();
  assert.equal(data.error, 'daily_limit');
  assert.equal(upstream.calls.length, 0);
});

test('a successful run increments the counter for the UTC day', async () => {
  const clock = Date.parse('2026-12-16T14:30:00+05:30');
  const env = makeEnv();
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()), now: () => clock });
  const cookie = await signIn(handle, env);
  await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '1');
});

test('the quota window follows the upstream UTC reset, not the local day', async () => {
  const before = Date.parse('2026-12-16T23:59:00Z');
  const after = Date.parse('2026-12-17T00:01:00Z');
  const kv = mockKV();
  const upstream = makeFetch(() => jdoodleOk());
  const cookie = await signIn(createHandler({ fetch: upstream, now: () => before }), makeEnv({ POLYRUN_KV: kv }));
  await createHandler({ fetch: upstream, now: () => before })(runRequest(cookie, { language: 'c', script: 'x' }), makeEnv({ POLYRUN_KV: kv }));
  await createHandler({ fetch: upstream, now: () => after })(runRequest(cookie, { language: 'c', script: 'x' }), makeEnv({ POLYRUN_KV: kv }));
  assert.equal(kv.store.get('runs:2026-12-16'), '1');
  assert.equal(kv.store.get('runs:2026-12-17'), '1', 'a new UTC day starts its own count');
});

test('credits already spent today are seeded into the cap', async () => {
  const clock = Date.parse('2026-12-16T10:00:00Z');
  const env = makeEnv({ CREDITS_USED_OFFSET: '6' });
  env.DAILY_LIMIT = '8';
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream, now: () => clock });
  const cookie = await signIn(handle, env);
  const first = await handle(runRequest(cookie, { language: 'c', script: 'x' }), env);
  const second = await handle(runRequest(cookie, { language: 'c', script: 'x' }), env);
  const third = await handle(runRequest(cookie, { language: 'c', script: 'x' }), env);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(third.status, 429, 'only two of eight are left after six spent credits');
  assert.equal(upstream.calls.length, 2);
  const body = await first.json();
  assert.equal(body.used, 7);
  assert.equal(body.limit, 8);
});

test('oversized source is refused without an upstream call', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'x'.repeat(70000) }), env);
  assert.equal(res.status, 413);
  assert.equal(upstream.calls.length, 0);
});

test('oversized stdin is refused without an upstream call', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}', stdin: 'y'.repeat(20000) }), env);
  assert.equal(res.status, 413);
  assert.equal(upstream.calls.length, 0);
});

test('an unsupported language is refused', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'ruby', script: 'puts 1' }), env);
  assert.equal(res.status, 400);
  assert.equal(upstream.calls.length, 0);
});

test('a prototype-polluting language name is refused', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  for (const bad of ['__proto__', 'constructor', 'toString']) {
    const res = await handle(runRequest(cookie, { language: bad, script: 'x' }), env);
    assert.equal(res.status, 400, `${bad} should be refused`);
  }
  assert.equal(upstream.calls.length, 0);
});

test('a non-JSON body is refused', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(new Request('https://demo.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: 'not json',
  }), env);
  assert.equal(res.status, 400);
});

test('upstream credential rejection is reported without detail and the credit is refunded', async () => {
  const env = makeEnv();
  const handle = createHandler({ fetch: makeFetch(() => new Response('{}', { status: 401 })), now: () => Date.parse('2026-12-16T10:00:00+05:30') });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(res.status, 502);
  const data = await res.json();
  assert.equal(data.error, 'runner_misconfigured');
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '0');
});

test('upstream quota exhaustion maps to our daily limit and refunds', async () => {
  const env = makeEnv();
  const handle = createHandler({ fetch: makeFetch(() => new Response('{}', { status: 429 })), now: () => Date.parse('2026-12-16T10:00:00+05:30') });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(res.status, 429);
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '0');
});

test('a hung runner is cut off by our own timeout and the run stays counted', async () => {
  const env = makeEnv({ UPSTREAM_TIMEOUT_MS: '60' });
  const upstream = makeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  }));
  const handle = createHandler({ fetch: upstream, now: () => Date.parse('2026-12-16T10:00:00+05:30') });
  const cookie = await signIn(handle, env);
  const started = Date.now();
  const res = await handle(runRequest(cookie, { language: 'java', script: 'class Main{}' }), env);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 504);
  assert.ok(elapsed < 2000, `should abort quickly, took ${elapsed} ms`);
  const data = await res.json();
  assert.equal(data.charged, true, 'an ambiguous timeout must stay charged');
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '1', 'no refund without upstream confirmation');
});

test('a dropped connection is ambiguous and stays charged', async () => {
  const env = makeEnv();
  const upstream = makeFetch(() => { throw new Error('socket hang up'); });
  const handle = createHandler({ fetch: upstream, now: () => Date.parse('2026-12-16T10:00:00+05:30') });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  const data = await res.json();
  assert.equal(res.status, 502);
  assert.equal(data.charged, true);
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '1');
});

test('an upstream 5xx is ambiguous and stays charged', async () => {
  const env = makeEnv();
  const handle = createHandler({ fetch: makeFetch(() => new Response('boom', { status: 503 })), now: () => Date.parse('2026-12-16T10:00:00+05:30') });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  const data = await res.json();
  assert.equal(res.status, 502);
  assert.equal(data.charged, true);
  assert.equal(env.POLYRUN_KV.store.get('runs:2026-12-16'), '1');
});

test('the durable object path is used when bound, and a full counter refuses without calling upstream', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const clock = Date.parse('2026-12-16T10:00:00+05:30');
  const env = makeEnv({ RUN_COUNTER: mockDurableObject(), POLYRUN_KV: undefined });
  env.DAILY_LIMIT = '1';
  const handle = createHandler({ fetch: upstream, now: () => clock });
  const cookie = await signIn(handle, env);
  const first = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(first.status, 200);
  const second = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env);
  assert.equal(second.status, 429);
  assert.equal(upstream.calls.length, 1);
});

test('two simultaneous runs cannot both take the last credit', async () => {
  const upstream = makeFetch(() => jdoodleOk());
  const clock = Date.parse('2026-12-16T10:00:00+05:30');
  const env = makeEnv({ RUN_COUNTER: mockDurableObject(), POLYRUN_KV: undefined });
  env.DAILY_LIMIT = '1';
  const handle = createHandler({ fetch: upstream, now: () => clock });
  const cookie = await signIn(handle, env);
  const [a, b] = await Promise.all([
    handle(runRequest(cookie, { language: 'c', script: 'int main(){}' }), env),
    handle(runRequest(cookie, { language: 'cpp', script: 'int main(){}' }), env),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 429], 'exactly one run may proceed');
  assert.equal(upstream.calls.length, 1);
});

test('a compile error comes back as output, not as a failed request', async () => {
  const compileError = 'main.c:1:1: error: expected declaration specifiers\n';
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk(compileError)) });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'bad' }), env);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.output, compileError);
});

test('an upstream error field is surfaced separately from output', async () => {
  const handle = createHandler({ fetch: makeFetch(() => new Response(JSON.stringify({ error: 'Something failed', statusCode: 400 }), { status: 200, headers: { 'content-type': 'application/json' } })) });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'bad' }), env);
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.ok, false);
  assert.equal(data.errorText, 'Something failed');
});

test('source and stdin never reach the logs', async () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const handle = createHandler({ fetch: makeFetch(() => jdoodleOk('SECRET_OUTPUT_MARKER')) });
    const env = makeEnv();
    const cookie = await signIn(handle, env);
    await handle(runRequest(cookie, {
      language: 'python',
      script: 'print("SOURCE_MARKER_ABC")',
      stdin: 'STDIN_MARKER_XYZ',
    }), env);
  } finally {
    console.log = original;
  }
  const all = lines.join('\n');
  assert.ok(all.length > 0, 'something should be logged');
  for (const marker of ['SOURCE_MARKER_ABC', 'STDIN_MARKER_XYZ', 'SECRET_OUTPUT_MARKER', CLIENT_SECRET]) {
    assert.ok(!all.includes(marker), `${marker} must not be logged`);
  }
});

test('GET on the run endpoint is refused', async () => {
  const handle = createHandler({ fetch: makeFetch(() => jdoodleOk()) });
  const env = makeEnv();
  const cookie = await signIn(handle, env);
  const res = await handle(new Request('https://demo.test/api/run', { method: 'GET', headers: { cookie } }), env);
  assert.equal(res.status, 405);
});

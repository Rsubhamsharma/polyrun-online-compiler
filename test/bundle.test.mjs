// Verifies the single-file build that would be pasted into the Cloudflare dashboard.
// Runs the real bundle with a mocked upstream and a mocked Durable Object namespace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const built = spawnSync('node', ['scripts/bundle.mjs'], { encoding: 'utf8' });
assert.equal(built.status, 0, built.stderr);

const mod = await import('../dist/worker.js');
const worker = mod.default;

function mockDurableObject() {
  const used = new Map();
  const queues = new Map();
  return {
    idFromName: (n) => n,
    get(id) {
      return { fetch(url) {
        const u = new URL(url);
        const op = u.searchParams.get('op');
        const limit = Number(u.searchParams.get('limit'));
        const prev = queues.get(id) || Promise.resolve();
        const run = prev.then(async () => {
          const cur = used.get(id) || 0;
          if (op === 'take') {
            if (cur >= limit) return Response.json({ allowed: false, used: cur, limit });
            used.set(id, cur + 1);
            return Response.json({ allowed: true, used: cur + 1, limit });
          }
          if (op === 'refund') {
            const next = Math.max(0, cur - 1);
            used.set(id, next);
            return Response.json({ allowed: true, used: next, limit });
          }
          return Response.json({ allowed: cur < limit, used: cur, limit });
        });
        queues.set(id, run.catch(() => {}));
        return run;
      } };
    },
  };
}

const PASSCODE = 'bundle-pass';
function makeEnv(overrides = {}) {
  return {
    POLYRUN_PASSCODE: PASSCODE,
    SESSION_SECRET: 'bundle-secret',
    JDOODLE_CLIENT_ID: 'bundle-id',
    JDOODLE_CLIENT_SECRET: 'bundle-secret-value',
    RUN_COUNTER: mockDurableObject(),
    DAILY_LIMIT: '20',
    UPSTREAM_TIMEOUT_MS: '5000',
    ...overrides,
  };
}

let calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ output: 'ok\n', statusCode: 200, cpuTime: '0.01', memory: '2048' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

test('the bundle serves the page itself', async () => {
  const env = makeEnv();
  const res = await worker.fetch(new Request('https://demo.test/'), env);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(text, /PolyRun/);
  assert.match(text, /JDoodle/);
});

test('the bundle serves its assets with the right content types', async () => {
  const env = makeEnv();
  const css = await worker.fetch(new Request('https://demo.test/styles.css'), env);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const js = await worker.fetch(new Request('https://demo.test/app.js'), env);
  assert.match(js.headers.get('content-type'), /javascript/);
  const missing = await worker.fetch(new Request('https://demo.test/nope.js'), env);
  assert.equal(missing.status, 404);
});

test('the bundle answers health with the five languages', async () => {
  const env = makeEnv();
  const res = await worker.fetch(new Request('https://demo.test/api/health'), env);
  const data = await res.json();
  assert.deepEqual(data.languages.map((l) => l.id), ['c', 'cpp', 'java', 'python', 'csharp']);
});

test('the bundle gates runs behind the passcode and maps all five languages', async () => {
  const env = makeEnv();
  const unauth = await worker.fetch(new Request('https://demo.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ language: 'c', script: 'int main(){}' }),
  }), env);
  assert.equal(unauth.status, 401);

  const login = await worker.fetch(new Request('https://demo.test/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  }), env);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  calls = [];
  const expected = { c: ['c', '7'], cpp: ['cpp', '7'], java: ['java', '5'], python: ['python3', '5'], csharp: ['csharp', '6'] };
  for (const [id, [language, versionIndex]] of Object.entries(expected)) {
    const res = await worker.fetch(new Request('https://demo.test/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ language: id, script: 'program', stdin: 'x' }),
    }), env);
    assert.equal(res.status, 200, id);
    const sent = calls.at(-1).body;
    assert.equal(sent.language, language);
    assert.equal(sent.versionIndex, versionIndex);
    assert.equal(sent.clientSecret, 'bundle-secret-value');
  }
  assert.equal(calls.length, 5);
});

test('the bundle enforces the daily cap through the durable object', async () => {
  const env = makeEnv({ DAILY_LIMIT: '1' });
  const login = await worker.fetch(new Request('https://demo.test/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE }),
  }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  calls = [];
  const body = (lang) => ({ method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ language: lang, script: 'x' }) });
  const first = await worker.fetch(new Request('https://demo.test/api/run', body('c')), env);
  const second = await worker.fetch(new Request('https://demo.test/api/run', body('cpp')), env);
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
  assert.equal(calls.length, 1);
});

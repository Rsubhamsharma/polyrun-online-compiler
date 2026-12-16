import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../src/app.js';
import { ensureAwake, ensureRunner, keepAlive } from '../src/keepalive.js';

const PASSCODE = 'correct-horse';
const SESSION_SECRET = 'session-secret-for-tests';
const MACHINE = 'm_testmachine0000000000000000';
const RUNNER_URL = 'https://8799-agq3dqsowghrn3l6m4s56xr32m.instabox.tech';

function mockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
  };
}

function mockDurableObject() {
  const used = new Map();
  return {
    idFromName: (name) => name,
    get(id) {
      return {
        async fetch(url) {
          const op = new URL(url).searchParams.get('op');
          const limit = Number(new URL(url).searchParams.get('limit'));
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
        },
      };
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    POLYRUN_PASSCODE: PASSCODE,
    SESSION_SECRET,
    POLYRUN_KV: mockKV(),
    RUN_COUNTER: mockDurableObject(),
    DAILY_LIMIT: '20',
    UPSTREAM_TIMEOUT_MS: '5000',
    RUNNER_URL,
    RUNNER_TOKEN: 'runner-token-value',
    RUNNER_PORT_TOKEN: 'ibp_port_token_value',
    INSTABOX_MACHINE_ID: MACHINE,
    INSTABOX_API_KEY: 'ibk_test',
    RUNNER_WAKE_WAIT_MS: '0',
    ...overrides,
  };
}

function makeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const entry = { url: String(url), method: (init && init.method) || 'GET', headers: (init && init.headers) || {}, body: init && init.body ? JSON.parse(init.body) : null };
    calls.push(entry);
    for (const [match, respond] of routes) {
      if (entry.url.includes(match)) return respond(entry, calls.length);
    }
    throw new Error('unexpected fetch ' + entry.method + ' ' + entry.url);
  };
  impl.calls = calls;
  return impl;
}

async function signIn(handle, env) {
  const res = await handle(
    new Request('https://polyrun.test/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passcode: PASSCODE }),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  return cookie.split(';')[0];
}

function runRequest(cookie, body) {
  return new Request('https://polyrun.test/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

test('a run goes to the machine through the token-gated port and reports its output', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ ttlSeconds: 180 })],
    ['/run', () => json({ output: 'Hello, Subham!\n', exitCode: 0, timedOut: false, durationMs: 420 })],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);

  const res = await handle(runRequest(cookie, { language: 'java', script: 'public class Main{}', stdin: '' }), env);
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.backEnd, 'machine');
  assert.equal(body.output, 'Hello, Subham!\n');
  assert.equal(body.charged, false);

  const run = upstream.calls.find((c) => c.url.endsWith('/run'));
  assert.ok(run, 'posted the program to the runner');
  assert.equal(run.headers.authorization, 'Bearer ibp_port_token_value');
  assert.equal(run.headers['x-runner-token'], 'runner-token-value');
  assert.equal(run.body.language, 'java');
  // A machine that is up answers straight away, so no wake calls are spent on it.
  assert.equal(upstream.calls.some((c) => c.url.includes('/activity-leases/')), false);
});

test('a cold machine is woken and the run is retried once', async () => {
  let runs = 0;
  const upstream = makeFetch([
    [
      '/run',
      () => {
        runs += 1;
        return runs === 1 ? json({ error: 'refused' }, 503) : json({ output: 'Hello, Subham!\n', exitCode: 0 });
      },
    ],
    ['/activity-leases/', () => json({ ttlSeconds: 180 })],
    ['/exec', () => json({ stdout: '200', stderr: '', exitCode: 0 })],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);

  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}', stdin: '' }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.backEnd, 'machine');
  assert.equal(runs, 2, 'the run is tried again after the wake');
  const order = upstream.calls.map((c) => (c.url.endsWith('/run') ? 'run' : c.url.includes('/activity-leases/') ? 'lease' : 'exec'));
  assert.deepEqual(order, ['run', 'lease', 'exec', 'run']);
});

test('an asleep machine answers 503 and the run is not counted', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ error: 'offline' }, 409)],
    ['/resume', () => json({ error: 'cooldown' }, 409)],
    ['/start', () => json({ error: 'cooldown' }, 409)],
    ['/run', () => json({ error: 'waking' }, 503)],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);

  const first = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}', stdin: '' }), env);
  const body = await first.json();
  assert.equal(first.status, 503);
  assert.equal(body.error, 'runner_asleep');
  assert.equal(body.charged, false);

  // The credit taken for the failed attempt is handed back, so the next attempt still fits.
  const again = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}', stdin: '' }), env);
  assert.equal(again.status, 503);
});

test('a failing program comes back as output with a non-zero status, not as an error', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ ok: true })],
    ['/run', () => json({ output: 'Traceback: boom\n', exitCode: 1, timedOut: false })],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv();
  const cookie = await signIn(handle, env);

  const res = await handle(runRequest(cookie, { language: 'python', script: 'raise SystemExit(1)', stdin: '' }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.statusCode, 1);
  assert.match(body.output, /boom/);
});

test('ensureAwake renews the lease when the machine is up', async () => {
  const upstream = makeFetch([['/activity-leases/', () => json({ ttlSeconds: 900 })]]);
  const result = await ensureAwake(makeEnv(), { fetchImpl: upstream, ttlSeconds: 900 });
  assert.equal(result.awake, true);
  assert.equal(result.via, 'lease');
  assert.equal(upstream.calls[0].body.ttlSeconds, 900);
  assert.equal(upstream.calls[0].headers['X-API-Key'], 'ibk_test');
});

test('ensureAwake resumes a machine that went offline at the end of its run', async () => {
  let leaseCalls = 0;
  const upstream = makeFetch([
    ['/resume', () => json({ status: 'running' })],
    [
      '/activity-leases/',
      () => {
        leaseCalls += 1;
        return leaseCalls === 1 ? json({ error: 'machine_offline' }, 409) : json({ ttlSeconds: 900 });
      },
    ],
  ]);
  // The machine is booting, so the first lease after the resume is refused and the retry
  // inside the wait loop is what takes.
  const result = await ensureAwake(makeEnv({ RUNNER_WAKE_WAIT_MS: '4000' }), { fetchImpl: upstream, ttlSeconds: 900 });
  assert.equal(result.awake, true);
  assert.equal(result.via, 'resume');
  assert.equal(leaseCalls, 2);
});

test('ensureAwake reports failure when lease, resume and start all fail', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ error: 'offline' }, 409)],
    ['/resume', () => json({ error: 'cooldown' }, 429)],
    ['/start', () => json({ error: 'cooldown' }, 429)],
  ]);
  const result = await ensureAwake(makeEnv(), { fetchImpl: upstream });
  assert.equal(result.awake, false);
  assert.equal(result.via, 'failed');
  assert.equal(result.leaseStatus, 409);
});

test('ensureRunner restarts the process when the health check misses', async () => {
  const upstream = makeFetch([
    ['/exec', () => json({ stdout: '000', stderr: '', exitCode: 0 })],
  ]);
  const result = await ensureRunner(makeEnv(), { fetchImpl: upstream });
  assert.equal(result.up, false);
  assert.equal(result.healthCode, '000');
  assert.match(upstream.calls[0].body.cmd, /pgrep -f polyrun-machine\/runner\.js/);
});

test('keepAlive is ready only when the machine answers and the runner is healthy', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ ttlSeconds: 900 })],
    ['/exec', () => json({ stdout: '200', stderr: '', exitCode: 0 })],
  ]);
  const result = await keepAlive(makeEnv(), { fetchImpl: upstream });
  assert.equal(result.ok, true);
  assert.equal(result.stage, 'ready');
});

test('keepAlive stops at the wake stage and does not exec a machine it could not wake', async () => {
  const upstream = makeFetch([
    ['/activity-leases/', () => json({ error: 'offline' }, 409)],
    ['/resume', () => json({ error: 'cooldown' }, 409)],
    ['/start', () => json({ error: 'cooldown' }, 409)],
  ]);
  const result = await keepAlive(makeEnv(), { fetchImpl: upstream });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'wake');
  assert.equal(upstream.calls.some((c) => c.url.includes('/exec')), false);
});

test('with no machine configured the app still uses JDoodle', async () => {
  const upstream = makeFetch([
    ['jdoodle', () => json({ output: 'hi\n', statusCode: 200, memory: '1', cpuTime: '0.01' })],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv({ RUNNER_URL: '', INSTABOX_MACHINE_ID: '', INSTABOX_API_KEY: '' });
  const cookie = await signIn(handle, env);
  const res = await handle(runRequest(cookie, { language: 'c', script: 'int main(){}', stdin: '' }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.output, 'hi\n');
  assert.equal(body.backEnd, undefined);
});

test('when the machine cannot take the run, the backup compiler does, and the answer says so', async () => {
  const upstream = makeFetch([
    ['/run', () => json({ error: 'refused' }, 503)],
    ['/activity-leases/', () => json({ error: 'offline' }, 409)],
    ['/resume', () => json({ error: 'offline' }, 409)],
    ['/start', () => json({ error: 'offline' }, 409)],
    ['jdoodle', () => json({ output: 'backup ran\n', statusCode: 200, memory: '2048', cpuTime: '0.02' })],
  ]);
  const handle = createHandler({ fetch: upstream });
  const env = makeEnv({ JDOODLE_CLIENT_ID: 'backup-id', JDOODLE_CLIENT_SECRET: 'backup-secret' });
  const cookie = await signIn(handle, env);

  const res = await handle(runRequest(cookie, { language: 'python', script: 'print(1)', stdin: '' }), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.backEnd, 'jdoodle_fallback');
  assert.equal(body.output, 'backup ran\n');
  assert.match(body.notice, /backup compiler/);
  assert.equal(upstream.calls.filter((c) => c.url.includes('jdoodle')).length, 1);
});

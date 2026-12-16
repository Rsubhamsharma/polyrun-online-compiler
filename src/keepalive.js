// Keeps the runner machine awake and reachable.
//
// What actually resets idle on this plan (free): a machine pauses after 30 minutes with
// nothing using it. An activity lease held with PUT /v1/machines/{id}/activity-leases/{task}
// counts as use and also wakes an auto-paused machine (the request waits for the resume).
// A lease does NOT extend the free plan's maximum runtime: when that run ends the machine
// goes offline, and only an explicit resume (paused) or start (stopped) brings it back.
// So the cron does both: take the lease, and if the machine is offline after a runtime
// stop, resume or start it, then make sure the runner process is up.

const API = 'https://api.instabox.sh';
const RUNNER_CMD =
  'pgrep -f polyrun-machine/runner.js >/dev/null 2>&1 || ' +
  '(setsid nohup node /data/home/polyrun-machine/runner.js > /data/home/polyrun-machine/runner.log 2>&1 </dev/null &) ; ' +
  'code=000; for i in 1 2 3 4 5 6 7 8; do ' +
  'code=$(curl -s -m 3 -o /dev/null -w "%{http_code}" http://127.0.0.1:8099/health); ' +
  '[ "$code" = "200" ] && break; sleep 1; done; echo "$code";'

function headers(env, extra) {
  return { 'X-API-Key': env.INSTABOX_API_KEY, 'content-type': 'application/json', ...extra };
}

async function call(env, fetchImpl, method, path, body, extra) {
  const init = { method, headers: headers(env, extra) };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetchImpl(API + path, init);
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  return { status: res.status, ok: res.ok, payload };
}

// Take (or renew) the lease. This is the call that wakes an auto-paused machine.
export async function holdLease(env, fetchImpl, ttlSeconds, taskId = 'polyrun-keepalive') {
  return call(env, fetchImpl, 'PUT', `/v1/machines/${env.INSTABOX_MACHINE_ID}/activity-leases/${taskId}`, {
    ttlSeconds,
  });
}

export async function releaseLease(env, fetchImpl, taskId = 'polyrun-keepalive') {
  return call(env, fetchImpl, 'DELETE', `/v1/machines/${env.INSTABOX_MACHINE_ID}/activity-leases/${taskId}`);
}

// Bring the machine back if it is offline, then hold a lease so it does not pause again.
// A stopped machine takes several seconds to boot, and a lease cannot be taken until it is
// running, so this waits rather than reporting failure on the first refusal.
export async function ensureAwake(env, { fetchImpl = fetch, ttlSeconds = 900, taskId = 'polyrun-keepalive', waitMs = null } = {}) {
  if (!env.INSTABOX_MACHINE_ID || !env.INSTABOX_API_KEY) return { awake: false, via: 'not_configured' };
  const id = env.INSTABOX_MACHINE_ID;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const budgetMs = waitMs == null ? Number(env.RUNNER_WAKE_WAIT_MS ?? 25000) : waitMs;

  const first = await holdLease(env, fetchImpl, ttlSeconds, taskId).catch((err) => ({ status: 0, ok: false, payload: { error: String(err) } }));
  if (first.ok) return { awake: true, via: 'lease', status: first.status };

  // A lease cannot bring back a machine that went offline at the end of its maximum run.
  const idem = { 'Idempotency-Key': `polyrun-keepalive-${Date.now()}` };
  const resume = await call(env, fetchImpl, 'POST', `/v1/machines/${id}/resume`, undefined, idem).catch(() => ({ status: 0, ok: false }));
  const started = Date.now();
  let via = resume.ok ? 'resume' : null;
  if (!resume.ok) {
    const start = await call(env, fetchImpl, 'POST', `/v1/machines/${id}/start`, undefined, idem).catch(() => ({ status: 0, ok: false }));
    if (start.ok) via = 'start';
  }

  // Wait for the machine to come up: keep trying the lease until it takes.
  let last = null;
  while (Date.now() - started < budgetMs) {
    await sleep(2000);
    last = await holdLease(env, fetchImpl, ttlSeconds, taskId).catch(() => ({ status: 0, ok: false }));
    if (last.ok) return { awake: true, via: via || 'lease', waitedMs: Date.now() - started, status: last.status };
  }

  return {
    awake: false,
    via: 'failed',
    leaseStatus: first.status,
    resumeStatus: resume.status,
    lastStatus: last && last.status,
    waitedMs: Date.now() - started,
    detail: first.payload,
  };
}

// The runner lives in the machine's memory, so a cold boot loses it. This makes sure the
// process is up and answers on loopback, starting it if it is missing.
export async function ensureRunner(env, { fetchImpl = fetch } = {}) {
  if (!env.INSTABOX_MACHINE_ID || !env.INSTABOX_API_KEY) return { up: false, via: 'not_configured' };
  const res = await call(env, fetchImpl, 'POST', `/v1/machines/${env.INSTABOX_MACHINE_ID}/exec`, { cmd: RUNNER_CMD }).catch((err) => ({
    status: 0,
    ok: false,
    payload: { error: String(err) },
  }));
  const out = String((res.payload && (res.payload.stdout || '')) || '').trim();
  const code = out.slice(-3);
  return { up: code === '200', healthCode: code || null, execStatus: res.status, stderr: (res.payload && res.payload.stderr) || '' };
}

// The cron entry point.
export async function keepAlive(env, { fetchImpl = fetch } = {}) {
  const awake = await ensureAwake(env, { fetchImpl, ttlSeconds: 900 });
  if (!awake.awake) return { ok: false, stage: 'wake', awake };
  const runner = await ensureRunner(env, { fetchImpl });
  return { ok: runner.up, stage: runner.up ? 'ready' : 'runner', awake, runner };
}

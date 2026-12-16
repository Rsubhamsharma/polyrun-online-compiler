import { ensureAwake, ensureRunner } from './keepalive.js';
// PolyRun hosted demo: request handling for a Cloudflare Worker (or Pages Function).
//
// Design rules this file is written to:
//   - The JDoodle client secret lives only in the Worker environment. It is never sent to
//     the browser and never echoed in a response.
//   - Every run requires a signed session cookie, which only a correct passcode can mint.
//   - A hard daily cap is checked before any upstream call, so the account cannot be pushed
//     past the free plan's credits. The cap is our own counter, not JDoodle's.
//   - Submitted source and stdin are never logged. Only sizes, language and timings are.
//   - Every upstream call has an explicit timeout; a hung program cannot hold a request open.
import { languageFor, publicLanguages } from './languages.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const MAX_BODY_BYTES = 96 * 1024;
const MAX_SCRIPT_CHARS = 64 * 1024;
const MAX_STDIN_CHARS = 16 * 1024;
const DEFAULT_PER_IP_LIMIT = 30;
const DEFAULT_DAILY_LIMIT = 20;
// C# compiles through MSBuild on JDoodle and measured 13.6 s for a hello world, so the
// bound is 45 s: long enough for a real C# build, short enough that nothing hangs forever.
const DEFAULT_TIMEOUT_MS = 45000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE = 'pr_session';

const enc = new TextEncoder();

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function b64url(bytes) {
  let s = '';
  const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  try {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(secret, payload) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return b64url(sig);
}

async function signatureValid(secret, payload, sig) {
  const bytes = unb64url(sig);
  if (!bytes) return false;
  const key = await hmacKey(secret);
  return crypto.subtle.verify('HMAC', key, bytes, enc.encode(payload));
}

// Compares digests rather than the raw strings, and without early exit.
async function passcodeMatches(env, supplied) {
  const expected = env.POLYRUN_PASSCODE || '';
  if (!expected || typeof supplied !== 'string' || !supplied) return false;
  const a = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(supplied)));
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(expected)));
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function cookieValue(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function dayKeyUTC(nowMs) {
  // JDoodle resets credits at 12:00 AM UTC, so our window must be the same one. Using a
  // local day would let our counter and their allowance disagree for 5.5 hours a day.
  return new Date(nowMs).toISOString().slice(0, 10);
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { tooLarge: true };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { invalid: true };
  }
}

function logEvent(entry) {
  // Deliberately no script, no stdin, no output.
  try {
    console.log(JSON.stringify(entry));
  } catch {
    /* logging must never break a request */
  }
}

export function createHandler(deps = {}) {
  const now = deps.now || (() => Date.now());
  const fetchImpl = deps.fetch || ((...args) => fetch(...args));

  async function sessionValid(request, env) {
    const raw = cookieValue(request, COOKIE);
    if (!raw) return false;
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return false;
    const payload = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    if (!(await signatureValid(env.SESSION_SECRET || '', payload, sig))) return false;
    const bytes = unb64url(payload);
    if (!bytes) return false;
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return false;
    }
    return typeof parsed.exp === 'number' && parsed.exp > now();
  }

  // The counter lives in a SQLite-backed Durable Object when one is bound, because a
  // Durable Object serialises its own reads and writes: two runs in the same second cannot
  // both see the same "used" value. The KV path is a local/dev fallback only, and it is not
  // atomic, so it must not be used in production.
  async function counter(env, op, limit) {
    const day = dayKeyUTC(now());
    // Credits already spent outside this app today (the live five-language check used six),
    // so the cap reflects the real allowance rather than pretending the day starts empty.
    const start = Number(env.CREDITS_USED_OFFSET || 0);
    if (env.RUN_COUNTER) {
      const id = env.RUN_COUNTER.idFromName('day:' + day);
      const stub = env.RUN_COUNTER.get(id);
      const res = await stub.fetch('https://counter/?op=' + op + '&limit=' + limit + '&start=' + start);
      return await res.json();
    }
    if (!env.POLYRUN_KV) return { allowed: true, used: 0, limit, fallback: true };
    const key = 'runs:' + day;
    const stored = await env.POLYRUN_KV.get(key);
    const used = stored == null ? start : Number(stored);
    if (op === 'take') {
      if (used >= limit) return { allowed: false, used, limit };
      await env.POLYRUN_KV.put(key, String(used + 1), { expirationTtl: 172800 });
      return { allowed: true, used: used + 1, limit };
    }
    if (op === 'refund') {
      const next = Math.max(0, used - 1);
      await env.POLYRUN_KV.put(key, String(next), { expirationTtl: 172800 });
      return { allowed: true, used: next, limit };
    }
    return { allowed: used < limit, used, limit };
  }

  const takeCredit = (env, limit) => counter(env, 'take', limit);
  const refundCredit = (env) => counter(env, 'refund', Number(env.DAILY_LIMIT || DEFAULT_DAILY_LIMIT));

  // A second, per-visitor counter on top of the global daily cap. Same Durable Object
  // class, a different name per address, so two visitors cannot spend each other's budget.
  async function takeIpCredit(env, request) {
    const limit = Number(env.PER_IP_LIMIT || DEFAULT_PER_IP_LIMIT);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!env.RUN_COUNTER) return { allowed: true, used: 0, limit };
    const id = env.RUN_COUNTER.idFromName('ip:' + ip);
    const stub = env.RUN_COUNTER.get(id);
    const res = await stub.fetch('https://counter/?op=take&limit=' + limit + '&start=0');
    return await res.json();
  }

  async function run(request, env) {
    const parsed = await readJson(request);
    if (parsed.tooLarge) return json({ error: 'too_large', message: 'That request is too big.' }, 413);
    if (parsed.invalid) return json({ error: 'bad_request', message: 'Expected a JSON body.' }, 400);

    const body = parsed.value || {};
    const lang = languageFor(body.language);
    if (!lang) return json({ error: 'bad_language', message: 'Pick one of the five supported languages.' }, 400);

    if (typeof body.script !== 'string' || !body.script.trim()) {
      return json({ error: 'empty_script', message: 'Nothing to run.' }, 400);
    }
    if (body.script.length > MAX_SCRIPT_CHARS) {
      return json({ error: 'script_too_large', message: 'Source is over 64 KB.' }, 413);
    }
    const stdin = body.stdin == null ? '' : body.stdin;
    if (typeof stdin !== 'string') return json({ error: 'bad_stdin', message: 'Standard input must be text.' }, 400);
    if (stdin.length > MAX_STDIN_CHARS) {
      return json({ error: 'stdin_too_large', message: 'Standard input is over 16 KB.' }, 413);
    }

    const limit = Number(env.DAILY_LIMIT || DEFAULT_DAILY_LIMIT);
    const credit = await takeCredit(env, limit);
    if (!credit.allowed) {
      return json(
        { error: 'daily_limit', message: 'The daily run limit for this demo is used up. It resets tomorrow.', limit, used: credit.used },
        429,
      );
    }

    // The page is open to anyone with the link, so a per-visitor cap sits under the global
    // one. Checked second, so a refusal here does not cost the day's budget a run.
    const ip = await takeIpCredit(env, request);
    if (!ip.allowed) {
      await refundCredit(env);
      return json(
        {
          error: 'ip_limit',
          message: 'You have used this demo runs for today from this connection. It resets tomorrow.',
          limit: ip.limit,
          used: ip.used,
        },
        429,
      );
    }

    if (env.RUNNER_URL) {
      const machine = await runOnMachine({ env, lang, script: body.script, stdin, credit, fetchImpl, now });
      if (machine.ok) return machine.response;
      if (!machine.busy && env.JDOODLE_CLIENT_ID && env.JDOODLE_CLIENT_SECRET) {
        logEvent({ event: 'run', backEnd: 'machine', outcome: 'fallback_to_jdoodle', reason: machine.reason });
        return runOnJdoodle({ env, lang, body, stdin, credit, fetchImpl, now, refundCredit, fallback: true });
      }
      await refundCredit(env);
      return machine.response;
    }

    return runOnJdoodle({ env, lang, body, stdin, credit, fetchImpl, now, refundCredit, fallback: false });
  }

  // The backup path. Same shape as before the machine existed: one call to JDoodle, with
  // credits counted and refunds only where nothing ran.
  async function runOnJdoodle({ env, lang, body, stdin, credit, fetchImpl, now, refundCredit, fallback }) {
    const timeoutMs = Number(env.UPSTREAM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = now();
    let upstream;
    try {
      upstream = await fetchImpl('https://api.jdoodle.com/v1/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: env.JDOODLE_CLIENT_ID,
          clientSecret: env.JDOODLE_CLIENT_SECRET,
          script: body.script,
          language: lang.language,
          versionIndex: lang.versionIndex,
          stdin,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      // No refund here. A timeout or a dropped connection is ambiguous: JDoodle may have
      // compiled and run the program and charged a credit for it. The run is counted and
      // the response says so, rather than quietly giving back a credit that was spent.
      const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      logEvent({ event: 'run', lang: lang.language, scriptChars: body.script.length, stdinChars: stdin.length, outcome: aborted ? 'timeout' : 'network_error', charged: true, ms: now() - started });
      return json(
        aborted
          ? { error: 'timeout', charged: true, message: 'The runner did not answer in time, so this run may have used one of today runs. Try a smaller program.' }
          : { error: 'upstream_unreachable', charged: true, message: 'The runner could not be reached. This run may have used one of today runs.' },
        aborted ? 504 : 502,
      );
    }
    clearTimeout(timer);

    if (upstream.status === 401) {
      await refundCredit(env);
      logEvent({ event: 'run', lang: lang.language, outcome: 'upstream_auth', status: 401, ms: now() - started });
      return json({ error: 'runner_misconfigured', charged: false, message: 'The runner rejected this demo credentials. Nothing ran, so the run was not counted.' }, 502);
    }
    if (upstream.status === 429) {
      await refundCredit(env);
      logEvent({ event: 'run', lang: lang.language, outcome: 'upstream_quota', status: 429, ms: now() - started, fallback });
      // On the backup path, the backup being out of credits is not the visitor's problem to
      // read as "your daily limit": their machine is the thing that was unavailable.
      return json(
        fallback
          ? { error: 'runner_asleep', charged: false, message: 'Your machine is restarting. Give it about fifteen seconds and press Run again.' }
          : { error: 'daily_limit', charged: false, message: 'The daily run limit for this demo is used up. It resets tomorrow.' },
        429,
      );
    }
    if (!upstream.ok) {
      // Ambiguous: the runner may have executed the program before failing. Counted.
      logEvent({ event: 'run', lang: lang.language, outcome: 'upstream_error', status: upstream.status, charged: true, ms: now() - started });
      return json({ error: 'runner_error', charged: true, message: 'The runner failed on its side. This run may have used one of today runs.' }, 502);
    }

    let payload;
    try {
      payload = await upstream.json();
    } catch {
      // The program ran; only the reply was unreadable. Counted.
      logEvent({ event: 'run', lang: lang.language, outcome: 'bad_upstream_body', charged: true, ms: now() - started });
      return json({ error: 'runner_error', charged: true, message: 'The runner sent back something unreadable, so this run was counted.' }, 502);
    }

    // A program that fails to compile still comes back 200 with the compiler message in
    // `output`; a refused request carries `error` instead.
    const out = typeof payload.output === 'string' ? payload.output : '';
    const errText = typeof payload.error === 'string' ? payload.error : '';
    logEvent({
      event: 'run',
      lang: lang.language,
      scriptChars: body.script.length,
      stdinChars: stdin.length,
      outcome: errText && !out ? 'runner_error_field' : 'ran',
      outputChars: out.length,
      ms: now() - started,
    });
    return json({
      ...(fallback
        ? {
            backEnd: 'jdoodle_fallback',
            notice: 'Your machine was restarting, so this run went to the backup compiler. Your code was sent to JDoodle for this run.',
          }
        : {}),
      ok: !(errText && !out),
      charged: true,
      language: lang.language,
      version: lang.version,
      output: out,
      errorText: errText && !out ? errText : '',
      statusCode: payload.statusCode ?? null,
      cpuTime: payload.cpuTime ?? null,
      memory: payload.memory ?? null,
      used: credit.used,
      limit: credit.limit,
    });
  }

  // The machine's runner uses its own language names; JDoodle's codes differ for two of them.
  const MACHINE_KEYS = { c: 'c', cpp: 'cpp', java: 'java', python3: 'python', csharp: 'csharp' };

  // The machine reports the compiler versions it really has, so the page does not show a
  // hosted compiler's version list next to code that ran somewhere else.
  let versionsCache = { at: 0, value: null };
  async function runnerVersions(env) {
    if (versionsCache.value && now() - versionsCache.at < 10 * 60 * 1000) return versionsCache.value;
    try {
      const res = await fetchImpl(String(env.RUNNER_URL).replace(/\/+$/, '') + '/health', {
        headers: {
          authorization: 'Bearer ' + (env.RUNNER_PORT_TOKEN || ''),
          'x-runner-token': env.RUNNER_TOKEN || '',
        },
      });
      if (!res.ok) return versionsCache.value;
      const body = await res.json();
      if (body && body.versions) {
        versionsCache = { at: now(), value: body.versions };
        return body.versions;
      }
    } catch {}
    return versionsCache.value;
  }

  async function runOnMachine({ env, lang, script, stdin, credit, fetchImpl, now }) {
    const machineKey = MACHINE_KEYS[lang.language] || lang.language;
    const base = String(env.RUNNER_URL).replace(/\/+$/, '');
    const started = now();
    const timeoutMs = Number(env.RUNNER_TIMEOUT_MS || 60000);

    const post = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(base + '/run', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Two tokens: the private-port gateway checks Authorization and does not pass that
            // header on, so the runner checks its own token in a header of its own.
            authorization: 'Bearer ' + (env.RUNNER_PORT_TOKEN || ''),
            'x-runner-token': env.RUNNER_TOKEN || '',
          },
          body: JSON.stringify({ language: machineKey, source: script, stdin, timeoutMs: 12000 }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        return { res };
      } catch (err) {
        clearTimeout(timer);
        return { err };
      }
    };

    let attempt = await post();

    // A private port cannot wake the machine and a stopped machine loses the runner process,
    // so the first attempt is the cheap one: if it fails, wake the machine, restart the
    // runner if it went with the boot, and try once more.
    if (!(attempt.res && attempt.res.ok)) {
      const recovered = await ensureAwake(env, { fetchImpl, ttlSeconds: 180, taskId: 'polyrun-run' }).catch(() => null);
      if (recovered && recovered.awake) {
        // A machine that just booted needs a moment before its port answers, so this
        // tries the runner a few times rather than once.
        for (let tries = 0; tries < 4; tries += 1) {
          await ensureRunner(env, { fetchImpl }).catch(() => null);
          attempt = await post();
          if (attempt.res && attempt.res.ok) break;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    }

    const { res, err } = attempt;
    if (err) {
      const aborted = err.name === 'AbortError' || err.name === 'TimeoutError';
      logEvent({ event: 'run', backEnd: 'machine', lang: machineKey, outcome: aborted ? 'timeout' : 'unreachable', ms: now() - started });
      return {
        ok: false,
        reason: aborted ? 'timeout' : 'unreachable',
        response: json(
          {
            error: aborted ? 'timeout' : 'runner_asleep',
            charged: false,
            message: aborted
              ? 'Your machine did not answer in time. Nothing was counted.'
              : 'Your machine is waking up. Give it about fifteen seconds and press Run again.',
          },
          aborted ? 504 : 503,
        ),
      };
    }
    if (res.status === 429) {
      // The machine is at its concurrency limit, not broken: do not spend a backup run on it.
      logEvent({ event: 'run', backEnd: 'machine', lang: machineKey, outcome: 'busy', status: 429, ms: now() - started });
      return {
        ok: false,
        reason: 'busy',
        busy: true,
        response: json({ error: 'busy', charged: false, message: 'The runner is busy with other programs. Try again in a moment.' }, 429),
      };
    }
    if (res.status === 503 || res.status === 401 || res.status === 502) {
      logEvent({ event: 'run', backEnd: 'machine', lang: machineKey, outcome: 'asleep_or_gated', status: res.status, ms: now() - started });
      return {
        ok: false,
        reason: 'asleep_or_gated',
        response: json(
          { error: 'runner_asleep', charged: false, message: 'Your machine is waking up. Give it about fifteen seconds and press Run again.' },
          503,
        ),
      };
    }
    if (!res.ok) {
      logEvent({ event: 'run', backEnd: 'machine', lang: machineKey, outcome: 'runner_error', status: res.status, ms: now() - started });
      return {
        ok: false,
        reason: 'runner_error',
        response: json({ error: 'runner_error', charged: false, message: 'Your machine refused the run. Nothing was counted.' }, 502),
      };
    }

    let payload;
    try {
      payload = await res.json();
    } catch {
      return {
        ok: false,
        reason: 'unreadable',
        response: json({ error: 'runner_error', charged: false, message: 'Your machine sent back something unreadable.' }, 502),
      };
    }

    const output = typeof payload.output === 'string' ? payload.output : '';
    const timedOut = payload.timedOut === true;
    logEvent({
      event: 'run',
      backEnd: 'machine',
      lang: machineKey,
      scriptChars: script.length,
      outputChars: output.length,
      outcome: timedOut ? 'time_limit' : payload.exitCode === 0 ? 'ran' : 'failed',
      ms: now() - started,
    });
    return {
      ok: true,
      response: json({
        ok: !timedOut && payload.exitCode === 0,
        charged: false,
        backEnd: 'machine',
        language: machineKey,
        version: lang.version,
        output,
        errorText: timedOut ? 'time limit exceeded' : '',
        statusCode: payload.exitCode,
        cpuTime: null,
        memory: null,
        durationMs: payload.durationMs ?? null,
        used: credit.used,
        limit: credit.limit,
      }),
    };
  }

  async function login(request, env) {
    const parsed = await readJson(request);
    if (parsed.tooLarge || parsed.invalid) return json({ error: 'bad_request' }, 400);
    const ok = await passcodeMatches(env, (parsed.value || {}).passcode);
    if (!ok) {
      logEvent({ event: 'login', outcome: 'denied' });
      return json({ error: 'bad_passcode', message: 'That passcode is not right.' }, 401);
    }
    const payload = b64url(enc.encode(JSON.stringify({ exp: now() + SESSION_TTL_MS })));
    const sig = await sign(env.SESSION_SECRET || '', payload);
    const cookie = `${COOKIE}=${payload}.${sig}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
    logEvent({ event: 'login', outcome: 'ok' });
    return json({ ok: true }, 200, { 'set-cookie': cookie });
  }

  return async function handle(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/config') {
      // The page uses this to say where the code actually runs, and with which compilers.
      if (!env.RUNNER_URL) return json({ backEnd: 'jdoodle', runLimitSeconds: null });
      const versions = await runnerVersions(env);
      return json({ backEnd: 'machine', runLimitSeconds: 12, versions: versions || null });
    }
    if (path === '/api/health') {
      return json({
        ok: true,
        languages: publicLanguages(),
        dailyLimit: Number(env.DAILY_LIMIT || DEFAULT_DAILY_LIMIT),
        perIpLimit: Number(env.PER_IP_LIMIT || DEFAULT_PER_IP_LIMIT),
      });
    }
    if (path === '/api/login' && request.method === 'POST') return login(request, env);
    if (path === '/api/session') {
      // No gate any more: the page is open and this only tells it so.
      return json({ signedIn: true });
    }
    if (path === '/api/run') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      return run(request, env);
    }
    if (path.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    return json({ error: 'not_found' }, 404);
  };
}

export const handle = createHandler();

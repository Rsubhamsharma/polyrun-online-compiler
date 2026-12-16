// Local development server for the hosted demo.
//
// It serves public/ and routes /api/* into the same handler the Worker uses, with an
// in-memory KV and a MOCKED runner. It never contacts JDoodle and needs no credentials,
// so the whole flow can be exercised before any account exists.
//
//   node scripts/dev-server.mjs            # http://127.0.0.1:8799 , passcode "demo-pass"
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandler } from '../src/app.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');
const PORT = Number(process.env.PORT || 8799);
const PASSCODE = process.env.DEMO_PASSCODE || 'demo-pass';

const store = new Map();
const kv = {
  async get(key) { return store.has(key) ? store.get(key) : null; },
  async put(key, value) { store.set(key, value); },
};

// FALLBACK_DEMO=1 shows what a visitor sees when the machine cannot take a run: the machine
// answers 503, and the backup compiler answers normally.
const fallbackDemo = process.env.FALLBACK_DEMO === '1';

// Mocked runner: proves the request shape and the language mapping without a network call.
const mockFetch = async (url, init) => {
  const body = JSON.parse(init.body);
  if (fallbackDemo && String(url).includes('instabox')) {
    return new Response(JSON.stringify({ error: 'offline' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  if (fallbackDemo && String(url).includes('jdoodle')) {
    return new Response(JSON.stringify({ output: 'Hello, Subham!', statusCode: 200, cpuTime: '0.01', memory: '2048' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  await new Promise((r) => setTimeout(r, 25));
  const output = `mock run\nlanguage=${body.language}\nversionIndex=${body.versionIndex}\nstdin=${JSON.stringify(body.stdin)}\n`;
  return new Response(JSON.stringify({ output, statusCode: 200, cpuTime: '0.00', memory: '1024' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

// MACHINE_ENV=/tmp/machine-env.json runs against the real machine instead of the mock.
const machineEnvPath = process.env.MACHINE_ENV;
let machineEnv = null;
if (machineEnvPath) {
  machineEnv = JSON.parse(await fs.readFile(machineEnvPath, 'utf8'));
  console.log('dev server in machine mode:', machineEnv.RUNNER_URL);
}

const env = {
  ...(machineEnv || {}),
  ...(fallbackDemo
    ? { RUNNER_URL: 'https://runner.instabox.invalid', JDOODLE_CLIENT_ID: 'demo', JDOODLE_CLIENT_SECRET: 'demo' }
    : {}),
  POLYRUN_PASSCODE: PASSCODE,
  SESSION_SECRET: 'local-dev-only-secret',
  JDOODLE_CLIENT_ID: 'mock-client-id',
  JDOODLE_CLIENT_SECRET: 'mock-client-secret',
  POLYRUN_KV: kv,
  DAILY_LIMIT: process.env.DAILY_LIMIT || '20',
  UPSTREAM_TIMEOUT_MS: '5000',
};

const handle = createHandler({ fetch: machineEnv && !fallbackDemo ? globalThis.fetch : mockFetch });

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
    const response = await handle(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(publicDir, rel);
  if (!file.startsWith(publicDir)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dev server on http://127.0.0.1:${PORT} (passcode: ${PASSCODE}, mocked runner)`);
});

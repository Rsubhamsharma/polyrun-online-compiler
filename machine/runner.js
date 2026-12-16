// PolyRun runner for the InstaBox machine.
//
// One HTTP service, one job: take a program and its input, run it in a throwaway Docker
// container with no network, and return what it printed. Every submission gets a fresh
// container, a fresh directory, a memory cap, a CPU cap, a process cap and a wall-clock
// timeout. There is no unsandboxed path: if Docker is unavailable the service refuses to
// start rather than run code on the host.
//
// It listens on loopback only; the InstaBox private port publishes it behind a token.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 8099);
const HOST = '127.0.0.1';
const IMAGE = process.env.IMAGE || 'polyrun-runner:1';
const RUNS_ROOT = process.env.RUNS_ROOT || '/data/polyrun-runs';
// The private-port gateway drops a request that runs much past twenty seconds, so the
// container is killed with margin to spare and the runner still gets to answer.
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS || 12000);
const MEMORY_MB = Number(process.env.MEMORY_MB || 512);
const CPUS = process.env.CPUS || '1';
const PIDS = Number(process.env.PIDS || 128);
const MAX_OUTPUT = Number(process.env.MAX_OUTPUT || 65536);
// The page is open to anyone with the link now, so the machine refuses to run more than a
// couple of programs at once instead of letting a crowd starve the box.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);
const MAX_SOURCE = 64 * 1024;
const MAX_STDIN = 16 * 1024;
const TOKEN = process.env.RUNNER_TOKEN || '';

// The versions the page shows are the ones actually inside the image, not the ones a
// hosted compiler advertises. Read once at startup.
const VERSIONS = (() => {
  const out = spawnSync('docker', ['run', '--rm', '--network', 'none', IMAGE, 'bash', '-lc',
    'gcc -dumpfullversion; g++ -dumpfullversion; javac -version; python3 --version; /usr/share/dotnet/dotnet --version'],
  { encoding: 'utf8', timeout: 60000 });
  const lines = String(out.stdout || '').trim().split('\n').map((l) => l.trim());
  const pick = (prefix) => lines.find((l) => l.startsWith(prefix)) || '';
  return {
    c: 'GCC ' + (lines[0] || '?'),
    cpp: 'G++ ' + (lines[1] || '?'),
    java: pick('javac').replace('javac ', 'OpenJDK ') || 'OpenJDK ?',
    python: pick('Python') || 'Python ?',
    csharp: '.NET ' + (lines[4] || '?'),
  };
})();

// ---------------------------------------------------------------- languages
//
// Each entry is one shell script run inside the container, in /work, as uid 2000.
// The image has gcc, g++, openjdk-17, python3 and the .NET 8 SDK.
const CSHARP = [
  'CSC=$(ls /usr/share/dotnet/sdk/*/Roslyn/bincore/csc.dll 2>/dev/null | head -1)',
  'REFDIR=$(ls -d /usr/share/dotnet/packs/Microsoft.NETCore.App.Ref/*/ref/net* 2>/dev/null | head -1)',
  'if [ -z "$CSC" ] || [ -z "$REFDIR" ]; then echo "csharp toolchain missing in image" >&2; exit 127; fi',
  'REFS=""',
  'for dll in "$REFDIR"/*.dll; do REFS="$REFS -r:$dll"; done',
  'export DOTNET_ROOT=/usr/share/dotnet',
  'export PATH="/usr/share/dotnet:$PATH"',
  'dotnet "$CSC" -nologo -nostdlib+ -target:exe -langversion:latest -out:prog.dll $REFS Program.cs || exit 1',
  'DOTNET_EnableWriteXorExecute=0 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 dotnet prog.dll',
].join('\n');

const LANGS = {
  c: {
    label: 'C',
    source: 'main.c',
    script: 'gcc -std=gnu11 -O2 -pipe -o prog main.c -lm && ./prog',
  },
  cpp: {
    label: 'C++',
    source: 'main.cpp',
    script: 'g++ -std=gnu++17 -O2 -pipe -o prog main.cpp -lm && ./prog',
  },
  java: {
    label: 'Java',
    source: null, // depends on the public class name
    script: (mainClass) =>
      `javac -encoding UTF-8 -nowarn -d . ${mainClass}.java && ` +
      `java -XX:+UseSerialGC -Xmx${Math.floor(MEMORY_MB * 0.6)}m -XX:ActiveProcessorCount=1 ` +
      `-Dfile.encoding=UTF-8 -cp . ${mainClass}`,
  },
  python: {
    label: 'Python',
    source: 'main.py',
    script: 'python3 -I -B main.py',
  },
  csharp: {
    label: 'C#',
    source: 'Program.cs',
    script: CSHARP,
  },
};

function javaMainClass(source) {
  const m = String(source).match(/public\s+(?:final\s+)?class\s+([A-Za-z_$][\w$]*)/);
  return m ? m[1] : 'Main';
}

function runtimeConfig(tfm = 'net8.0', version = '8.0.0') {
  return JSON.stringify(
    {
      runtimeOptions: {
        tfm,
        framework: { name: 'Microsoft.NETCore.App', version },
        configProperties: { 'System.GC.Server': false },
      },
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------- docker

function dockerAvailable() {
  const probe = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.status !== 0) {
    return { ok: false, reason: (probe.stderr || probe.error?.message || 'docker not available').trim().split('\n')[0] };
  }
  const image = spawnSync('docker', ['image', 'inspect', IMAGE, '--format', '{{.Id}}'], { encoding: 'utf8', timeout: 15000 });
  if (image.status !== 0) return { ok: false, reason: `image ${IMAGE} is not built` };
  return { ok: true, docker: probe.stdout.trim(), image: image.stdout.trim().slice(7, 19) };
}

// Prove the container is isolated before serving anything: no network route, no
// non-loopback address, and no readable /etc/shadow.
function sandboxProbe() {
  const script = [
    'set -e',
    'if head -c 1 /etc/shadow >/dev/null 2>&1; then echo "shadow readable"; exit 3; fi',
    'routes=$(ip -4 route 2>/dev/null | wc -l); [ "$routes" = "0" ] || { echo "routes: $routes"; exit 4; }',
    'nonlo=$(ip -4 addr 2>/dev/null | grep "inet " | grep -v "127.0.0.1" | wc -l); [ "$nonlo" = "0" ] || { echo "non-loopback: $nonlo"; exit 5; }',
    'echo sandbox-ok',
  ].join('\n');
  const out = spawnSync(
    'docker',
    [
      'run', '--rm', '--network', 'none', '--memory', `${MEMORY_MB}m`, '--cpus', CPUS,
      '--pids-limit', String(PIDS), '--read-only', '--tmpfs', '/tmp',
      '--user', '2000:2000', IMAGE, 'bash', '-lc', script,
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  if (out.status !== 0 || !String(out.stdout).includes('sandbox-ok')) {
    return { ok: false, reason: (out.stderr || out.stdout || 'probe failed').trim().split('\n').slice(-2).join(' ') };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- execution

async function runInContainer({ workDir, script, stdin, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = [
      // -i keeps stdin attached: without it the container's stdin is closed, so any
      // program that reads input sees end-of-file immediately.
      'run', '-i', '--rm', '--init',
      '--network', 'none',
      '--memory', `${MEMORY_MB}m`,
      '--memory-swap', `${MEMORY_MB}m`,
      '--cpus', CPUS,
      '--pids-limit', String(PIDS),
      '--read-only',
      '--tmpfs', '/tmp:rw,size=64m',
      '--user', '2000:2000',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '-v', `${workDir}:/work:rw`,
      '-w', '/work',
      '-e', 'HOME=/tmp',
      '-e', 'DOTNET_CLI_HOME=/tmp',
      '-e', 'TMPDIR=/tmp',
      IMAGE, 'bash', '-lc', script,
    ];
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
      spawnSync('docker', ['ps', '-q', '--filter', `volume=${path.basename(workDir)}`], { timeout: 5000 });
    }, timeoutMs);

    const collect = (chunk, which) => {
      const text = chunk.toString('utf8');
      const room = MAX_OUTPUT - (stdout.length + stderr.length);
      if (room <= 0) { truncated = true; return; }
      const slice = text.slice(0, room);
      if (slice.length < text.length) truncated = true;
      if (which === 'out') stdout += slice; else stderr += slice;
    };

    child.stdout.on('data', (c) => collect(c, 'out'));
    child.stderr.on('data', (c) => collect(c, 'err'));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout: '', stderr: `failed to start container: ${err.message}`, timedOut, truncated, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut, truncated, durationMs: Date.now() - started });
    });

    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

async function handleRun(body) {
  const lang = LANGS[body.language];
  if (!lang) return { status: 400, body: { error: 'bad_language', message: 'unknown language' } };
  const source = body.source;
  if (typeof source !== 'string' || !source.trim()) return { status: 400, body: { error: 'empty_source' } };
  if (source.length > MAX_SOURCE) return { status: 413, body: { error: 'source_too_large' } };
  const stdin = body.stdin == null ? '' : String(body.stdin);
  if (stdin.length > MAX_STDIN) return { status: 413, body: { error: 'stdin_too_large' } };
  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || RUN_TIMEOUT_MS, 1000), RUN_TIMEOUT_MS);

  const mainClass = body.language === 'java' ? javaMainClass(source) : null;
  const sourceName = body.language === 'java' ? `${mainClass}.java` : lang.source;
  const script = body.language === 'java' ? lang.script(mainClass) : lang.script;

  const dir = path.join(RUNS_ROOT, randomUUID());
  await fs.mkdir(dir, { recursive: true, mode: 0o777 });
  await fs.chmod(dir, 0o777);
  try {
    await fs.writeFile(path.join(dir, sourceName), source, { mode: 0o666 });
    if (body.language === 'csharp') {
      await fs.writeFile(path.join(dir, 'prog.runtimeconfig.json'), runtimeConfig(), { mode: 0o666 });
    }
    const result = await runInContainer({ workDir: dir, script, stdin, timeoutMs });
    const output = (result.stdout + (result.stderr ? (result.stdout ? '\n' : '') + result.stderr : '')).trimEnd();
    return {
      status: 200,
      body: {
        language: body.language,
        output,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        truncated: result.truncated,
        durationMs: result.durationMs,
        isolation: 'docker',
      },
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------- server

const ready = dockerAvailable();
const probe = ready.ok ? sandboxProbe() : { ok: false, reason: ready.reason };
if (!ready.ok || !probe.ok) {
  console.error(`refusing to start: ${ready.reason || probe.reason}`);
  process.exit(1);
}
console.log(`sandbox ready: docker ${ready.docker}, image ${ready.image}, ${MEMORY_MB} MB, ${CPUS} cpu, ${RUN_TIMEOUT_MS} ms`);

let inFlight = 0;

const server = http.createServer(async (req, res) => {
  const send = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  if (req.url === '/health') {
    return send(200, { ok: true, inFlight, maxConcurrent: MAX_CONCURRENT, languages: Object.keys(LANGS), isolation: 'docker', memoryMb: MEMORY_MB, timeoutMs: RUN_TIMEOUT_MS, versions: VERSIONS });
  }
  if (req.url === '/status') {
    if (TOKEN) {
      const auth = req.headers.authorization || '';
      const runnerHeader = req.headers['x-runner-token'] || '';
      if (auth !== `Bearer ${TOKEN}` && runnerHeader !== TOKEN) return send(401, { error: 'unauthorized' });
    }
    const log = await fs.readFile('/data/polyrun-uptime.log', 'utf8').catch(() => '');
    return send(200, { ok: true, uptime: (await fs.readFile('/proc/uptime', 'utf8').catch(() => '')).trim(), uptimeLog: log.trim().split('\n').slice(-40) });
  }
  if (req.url !== '/run' || req.method !== 'POST') return send(404, { error: 'not_found' });

  if (TOKEN) {
    // The private-port gateway in front of this port uses Authorization for its own token and
    // does not pass that header through, so the runner's token travels in its own header.
    const auth = req.headers.authorization || '';
    const runnerHeader = req.headers['x-runner-token'] || '';
    if (auth !== `Bearer ${TOKEN}` && runnerHeader !== TOKEN) return send(401, { error: 'unauthorized' });
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) return send(413, { error: 'request_too_large' });
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return send(400, { error: 'bad_json' });
  }

  if (inFlight >= MAX_CONCURRENT) {
    return send(429, { error: 'busy', message: 'The runner is busy with other programs. Try again in a moment.' });
  }
  inFlight += 1;
  try {
    const out = await handleRun(body);
    send(out.status, out.body);
  } catch (err) {
    send(500, { error: 'runner_error', message: String(err.message || err).slice(0, 200) });
  } finally {
    inFlight -= 1;
  }
});

server.listen(PORT, HOST, () => console.log(`polyrun runner on http://${HOST}:${PORT}`));

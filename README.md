# PolyRun

A private web page that runs C, C++, Java, Python and C# in the browser. Nothing is
installed on the visitor's machine: the page posts the program to a Cloudflare Worker, and
the Worker runs it in a throwaway Docker container on a machine of its own.

Live at <https://polyrun.polyrun.workers.dev>. There is no sign-in: anyone with the link can
run code, and the caps below are the guard.

## What runs where

```
browser  ->  Cloudflare Worker  ->  private HTTPS port  ->  runner (Node, loopback :8099)
                                                                    |
                                                              docker run, one container per program
```

- **Cloudflare Worker** (`src/`): serves the page, validates the request, counts runs, and
  forwards the program to the machine over a token-gated private port. It also runs a cron
  every ten minutes that keeps the machine awake.
- **Runner** (`machine/runner.js`): a small Node server on the machine. It listens on
  loopback only and starts one container per program with no network, a read-only root, no
  capabilities, a non-root user, 512 MB and one CPU. The work directory is deleted after.
- **Container image** (`machine/Dockerfile`): Debian slim plus gcc, g++, OpenJDK 17,
  Python 3 and the .NET 8 SDK.

## Two back ends

`RUNNER_URL` decides where a run goes.

- **Set** (how it is deployed): runs go to the machine. The page shows the machine's real
  compiler versions, which it reads from the runner.
- **Unset**: runs go to the JDoodle Compiler API, as the first version of this project did.
  Needs `JDOODLE_CLIENT_ID` and `JDOODLE_CLIENT_SECRET`.

If the machine cannot take a run (for example while it restarts at its two-hour maximum
run), that single run goes to JDoodle and the output panel says so, naming JDoodle. Nothing
else changes.

## Caps

- 200 runs a day in total, counted in a Durable Object.
- 30 runs a day per IP address, same counter, a different name per address.
- Two programs at a time on the machine; a third is refused with "the runner is busy".

## Starting the machine side

On the machine, once:

```bash
sudo docker build -t polyrun-runner:1 /data/home/polyrun-image
RUNNER_TOKEN=<long random string> setsid nohup node /data/home/polyrun-machine/runner.js \
  > /data/home/polyrun-machine/runner.log 2>&1 < /dev/null &
curl -s http://127.0.0.1:8099/health
```

The runner refuses to start unless Docker works, the image exists, and a probe confirms a
container cannot read `/etc/shadow`, has no routes, and has no non-loopback address.

Then publish the port privately and give the Worker three secrets:

```bash
curl -X POST https://api.instabox.sh/v1/machines/<machine-id>/ports \
  -H "X-API-Key: $INSTABOX_API_KEY" -H "Content-Type: application/json" \
  -d '{"port": 8099, "access": "private"}'
# -> url + token
```

- `RUNNER_PORT_TOKEN`: the port's token, sent as `Authorization: Bearer`.
- `RUNNER_TOKEN`: the runner's own token, sent as `x-runner-token`. The port gateway does
  not pass `Authorization` through, which is why there are two.
- `INSTABOX_API_KEY`: lets the Worker's cron hold an activity lease, resume or start the
  machine, and restart the runner after a boot.

`RUNNER_URL` and `INSTABOX_MACHINE_ID` are plain vars in `wrangler.toml`.

## Keeping it awake

A free InstaBox machine pauses after 30 minutes idle and stops after 120 minutes of running.
The cron in `src/worker.js` runs `keepAlive()` every ten minutes: it holds an activity lease
(which also wakes an idle-paused machine), resumes or starts the machine when a maximum run
has stopped it, and restarts the runner process if the boot took it. A run that arrives
mid-restart wakes the machine and retries instead of failing.

## Local work

```bash
npm install
node scripts/dev-server.mjs      # http://127.0.0.1:8799, mocked runner, no accounts needed
node --test 'test/*.test.mjs'    # handler, counter, machine and keep-alive tests
node test/ui.test.mjs            # headless Chrome walk through the page (needs the dev server)
```

`scripts/check-machine-live.mjs` and `scripts/check-cold-start.mjs` run against the real
machine and need `/tmp/machine-env.json` with the credentials above; `scripts/shot-machine.mjs`
screenshots the page in machine mode.

## Deploying

```bash
CLOUDFLARE_API_TOKEN=... npx wrangler deploy
npx wrangler secret put RUNNER_TOKEN      # and RUNNER_PORT_TOKEN, INSTABOX_API_KEY
```

Removing `RUNNER_URL` from `wrangler.toml` and redeploying puts the site back on JDoodle.

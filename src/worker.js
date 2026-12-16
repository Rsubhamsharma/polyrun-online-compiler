import { handle } from './app.js';
import { keepAlive } from './keepalive.js';
export { RunCounter } from './counter.js';

export default {
  fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },

  // Every ten minutes: hold an activity lease on the runner machine (which also wakes it
  // from an idle pause) and make sure the runner process answers on loopback.
  async scheduled(event, env, ctx) {
    const result = await keepAlive(env).catch((err) => ({ ok: false, stage: 'threw', error: String(err) }));
    console.log(JSON.stringify({ event: 'keepalive', cron: event.cron, ...result }));
  },
};

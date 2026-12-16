// Concurrency-safe daily run counter, as a SQLite-backed Durable Object.
//
// Cloudflare docs (https://developers.cloudflare.com/durable-objects/platform/pricing/):
// "Durable Objects are available both on Workers Free and Workers Paid plans. Workers Free
// plan: Only Durable Objects with SQLite storage backend are available." Free allowances:
// 100,000 requests/day and 13,000 GB-s/day, far above a 20-run-a-day demo.
//
// A Durable Object is single-threaded per instance, so a read-modify-write inside one fetch
// cannot interleave with another. That is what makes the cap exact: two runs landing in the
// same second cannot both see "19 used".
export class RunCounter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.searchParams.get('op') || 'status';
    const limit = Number(url.searchParams.get('limit') || 20);
    // `start` seeds a fresh day with credits already spent elsewhere, so the cap tracks the
    // real remaining allowance. Stored state always wins once the day has begun.
    const start = Number(url.searchParams.get('start') || 0);
    const stored = await this.state.storage.get('used');
    const used = stored == null ? start : Number(stored);

    if (op === 'take') {
      if (used >= limit) return Response.json({ allowed: false, used, limit });
      const next = used + 1;
      await this.state.storage.put('used', next);
      return Response.json({ allowed: true, used: next, limit });
    }
    if (op === 'refund') {
      const next = Math.max(start, used - 1);
      await this.state.storage.put('used', next);
      return Response.json({ allowed: true, used: next, limit });
    }
    return Response.json({ allowed: used < limit, used, limit });
  }
}

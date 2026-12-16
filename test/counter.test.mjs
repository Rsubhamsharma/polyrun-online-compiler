import test from 'node:test';
import assert from 'node:assert/strict';
import { RunCounter } from '../src/counter.js';

function fakeStorage() {
  const map = new Map();
  return { map, async get(k) { return map.get(k); }, async put(k, v) { map.set(k, v); } };
}

test('take increments and stops at the limit', async () => {
  const storage = fakeStorage();
  const c = new RunCounter({ storage });
  for (let i = 1; i <= 3; i++) {
    const res = await (await c.fetch(new Request('https://c/?op=take&limit=3'))).json();
    assert.equal(res.allowed, true);
    assert.equal(res.used, i);
  }
  const blocked = await (await c.fetch(new Request('https://c/?op=take&limit=3'))).json();
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.used, 3);
  assert.equal(storage.map.get('used'), 3);
});

test('refund never goes below zero', async () => {
  const storage = fakeStorage();
  const c = new RunCounter({ storage });
  const res = await (await c.fetch(new Request('https://c/?op=refund&limit=20'))).json();
  assert.equal(res.used, 0);
});

test('status reports without mutating', async () => {
  const storage = fakeStorage();
  storage.map.set('used', 7);
  const c = new RunCounter({ storage });
  const res = await (await c.fetch(new Request('https://c/?op=status&limit=20'))).json();
  assert.equal(res.used, 7);
  assert.equal(res.allowed, true);
  assert.equal(storage.map.get('used'), 7);
});

test('sequential takes past the limit never exceed it', async () => {
  const storage = fakeStorage();
  const c = new RunCounter({ storage });
  const results = [];
  for (let i = 0; i < 10; i++) {
    results.push(await (await c.fetch(new Request('https://c/?op=take&limit=4'))).json());
  }
  assert.equal(results.filter((r) => r.allowed).length, 4);
  assert.equal(storage.map.get('used'), 4);
});

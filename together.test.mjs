// node --test together.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createCompanion } from './server.mjs';
import { TOGETHER_ASKED_MS, TOGETHER_KEPT_MS, TOGETHER_QUIET_MS } from './together.mjs';

const NAMES = ['anna', 'ben', 'cara'];

async function start({ on = true } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-together-'));
  const clock = { ms: 0 };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = async (url, init) => {
    const where = new URL(url).pathname;
    if (where === '/ping') return json(200, { success: true });
    if (where === '/api/me') {
      const name = String(init.headers.authorization).replace('Bearer ', '');
      return NAMES.includes(name) ? json(200, { id: `usr_${name}`, username: name, type: name === 'anna' ? 'admin' : 'user' }) : json(401, {});
    }
    return new Response('', { status: 404 });
  };
  const running = [];
  const open = async () => {
    const server = createCompanion({
      serverUrl: 'http://books.example', dataDir, fetchFn, log: () => {}, togetherNow: () => Date.now() + clock.ms,
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    running.push(server);
    return async (token, method, where, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${where}`, {
        method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}` },
      });
      return { status: r.status, ...(await r.json()) };
    };
  };
  const call = await open();
  if (on) await call('anna', 'PUT', '/admin/features', { together: true });
  for (const n of NAMES) await call(n, 'GET', '/me');
  return {
    call, clock, restart: open,
    get: (who) => call(who, 'GET', '/together'),
    begin: (who, to, position = 100, item = 'book') => call(who, 'POST', '/together', {
      item, title: 'Dune', author: 'Herbert', position, duration: 1000, to: to.map((n) => path.join('audiobookshelf', `usr_${n}`)),
    }),
    stop: async () => {
      for (const s of running) await new Promise((done) => s.close(done));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

const scenario = (name, fn, options) => test(name, async () => {
  const c = await start(options);
  try {
    await fn(c);
  } finally {
    await c.stop();
  }
});

scenario('off until an admin says so', async (c) => {
  assert.equal((await c.get('ben')).status, 404);
  assert.equal((await c.call('ben', 'GET', '/people')).status, 404);
}, { on: false });

scenario('a place reaches only those who said yes, and survives a restart', async (c) => {
  assert.equal((await c.call('ben', 'GET', '/people')).items.length, 2);
  const { hosting } = await c.begin('ben', ['anna', 'cara']);
  assert.deepEqual(hosting.people.map((p) => [p.name, p.state]), [['anna', 'asked'], ['cara', 'asked']]);
  const [asked] = (await c.get('anna')).asked;
  assert.equal(asked.host, 'ben');
  assert.equal(asked.title, 'Dune');
  await c.call('anna', 'PUT', '/together/answer', { id: hosting.id, join: true });
  const no = await c.call('cara', 'PUT', '/together/answer', { id: hosting.id, join: false });
  assert.deepEqual([no.asked, no.following], [[], []]);

  const told = await c.call('ben', 'PUT', '/together/place', { id: hosting.id, position: 160.5, duration: 1000 });
  assert.deepEqual(told.hosting.people.map((p) => p.state), ['joined', 'no']);
  const again = await c.restart();
  const [f] = (await again('anna', 'GET', '/together')).following;
  assert.deepEqual([f.position, f.stamp, f.kept, f.ended], [160.5, 2, null, false]);
});

scenario('nobody else can move, stop, answer or see it', async (c) => {
  const { hosting: { id } } = await c.begin('ben', ['anna']);
  assert.equal((await c.call('anna', 'PUT', '/together/place', { id, position: 5 })).status, 404);
  assert.equal((await c.call('anna', 'DELETE', `/together?id=${id}`)).status, 404);
  assert.equal((await c.call('cara', 'PUT', '/together/answer', { id, join: true })).status, 404);
  assert.equal((await c.call('anna', 'PUT', '/together/kept', { id, position: 5, stamp: 1 })).status, 404, 'not joined yet');
  const cara = await c.get('cara');
  assert.deepEqual([cara.hosting, cara.following, cara.asked], [null, [], []]);
  assert.equal((await c.call('ben', 'PUT', '/together/place', { id, position: -1 })).status, 400);
  assert.equal((await c.begin('ben', ['ben'])).status, 400);
  assert.equal((await c.begin('ben', ['zoe'])).status, 400);
});

scenario('a finished book ends it, and it is kept until the last place is written', async (c) => {
  const { hosting: { id } } = await c.begin('ben', ['anna']);
  await c.call('anna', 'PUT', '/together/answer', { id, join: true });
  const done = await c.call('ben', 'PUT', '/together/place', { id, position: 1000, finished: true });
  assert.equal(done.hosting, null);
  c.clock.ms = 5 * 24 * 3600e3;
  const [f] = (await c.get('anna')).following;
  assert.deepEqual([f.finished, f.ended, f.stamp], [true, true, 2]);
  // An older place written late does not let go of the last one.
  assert.equal((await c.call('anna', 'PUT', '/together/kept', { id, position: 100, stamp: 1 })).following.length, 1);
  assert.equal((await c.call('anna', 'PUT', '/together/kept', { id, position: 1000, stamp: 2 })).following.length, 0);
});

scenario('it ends when it goes quiet, and is let go of in time', async (c) => {
  const { hosting: { id } } = await c.begin('ben', ['anna', 'cara']);
  await c.call('anna', 'PUT', '/together/answer', { id, join: true });
  await c.call('ben', 'PUT', '/together/place', { id, position: 900 });
  c.clock.ms = TOGETHER_QUIET_MS + 1000;
  assert.equal((await c.get('ben')).hosting, null);
  assert.equal((await c.call('ben', 'PUT', '/together/place', { id, position: 950 })).status, 404);
  assert.equal((await c.get('cara')).asked[0].ended, true, 'can still say they were there');
  c.clock.ms += TOGETHER_ASKED_MS;
  assert.equal((await c.get('cara')).asked.length, 0);
  assert.equal((await c.get('anna')).following[0].position, 900);
  c.clock.ms += TOGETHER_KEPT_MS;
  assert.equal((await c.get('anna')).following.length, 0);
});

scenario('stopped right away, nobody is asked about it later', async (c) => {
  const { hosting: { id } } = await c.begin('ben', ['anna']);
  await c.call('ben', 'DELETE', `/together?id=${id}`);
  assert.equal((await c.get('anna')).asked.length, 0);
});

scenario('one thing at a time, and more people can be asked along', async (c) => {
  const first = (await c.begin('ben', ['anna'])).hosting.id;
  await c.call('anna', 'PUT', '/together/answer', { id: first, join: true });
  const more = await c.begin('ben', ['cara', 'anna']);
  assert.equal(more.hosting.id, first);
  assert.deepEqual(more.hosting.people.map((p) => p.state), ['joined', 'asked']);
  // Anna starts a book of her own: she no longer follows Ben.
  await c.begin('anna', ['cara'], 0, 'other');
  assert.equal((await c.get('anna')).following.length, 0);
  assert.equal((await c.get('ben')).hosting.people[0].state, 'left');
  // Ben moves to another book: the first one is over.
  assert.notEqual((await c.begin('ben', ['anna'], 0, 'third')).hosting.id, first);
  assert.equal((await c.get('cara')).asked.filter((s) => s.id === first).length, 0);
});

// node --test server.test.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { lastDue, scanSettings } from './series.mjs';
import { VERSION, accountFrom, chownTree, createCompanion, dropRoot, limitServer, ownedElsewhere, podcastGetChanges, ratingValue, readFeatures, scrubLog, userFolder } from './server.mjs';

// A stand-in for the book server: it knows two tokens and counts how often
// it is asked who someone is.
function fakeServer(kind) {
  const people = {
    'Bearer anna': kind === 'bookorbit'
      ? { id: 7, username: 'anna', isSuperuser: true }
      : { id: 'usr_anna', username: 'anna', type: 'admin' },
    'Bearer ben': kind === 'bookorbit'
      ? { id: 8, username: 'ben', isSuperuser: false }
      : { id: '../../etc', username: 'ben', type: 'user' },
    'Bearer cara': kind === 'bookorbit'
      ? { id: 9, username: 'cara', isSuperuser: false }
      : { id: 'usr_cara', username: 'cara', type: 'user' },
  };
  const asked = { me: 0, headers: null, keyLists: 0, probes: [] };
  const json = (status, body) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
  // More of the server, for the tests that need it: path to answer.
  const routes = {};
  // BookOrbit's settings for each API key among the people, by the key. One
  // left out can make changes, and is an admin key when its owner is one.
  const grants = {};
  const keyList = (ownerId) => Object.entries(people)
    .filter(([auth, who]) => auth.startsWith('Bearer bok_') && String(who.id) === String(ownerId))
    .map(([auth, who], i) => {
      const token = auth.slice('Bearer '.length);
      return { id: 100 + i, hint: token.slice(-4), access: 'write', admin: who.isSuperuser === true, revokedAt: null, ...grants[token] };
    });
  const fetchFn = async (url, init) => {
    const where = new URL(url).pathname;
    if (routes[where]) return routes[where](init, new URL(url));
    const listOf = where === '/api/v1/api-keys' ? 'me' : /^\/api\/v1\/users\/([^/]+)\/api-keys$/.exec(where)?.[1];
    if (kind === 'bookorbit' && listOf) {
      asked.keyLists++;
      const auth = init.headers.authorization;
      const who = people[auth];
      if (!who) return json(401, { message: 'Unauthorized' });
      if (auth.startsWith('Bearer bok_')) return json(403, { message: 'API keys cannot use this route', errorCode: 'API_KEY_ROUTE_FORBIDDEN' });
      if (listOf !== 'me' && !who.isSuperuser) return json(403, { message: 'Forbidden' });
      return json(200, keyList(listOf === 'me' ? who.id : decodeURIComponent(listOf)));
    }
    // BookOrbit turns down a key that can only read before it looks at the
    // body, and an empty set of settings from anyone else.
    if (kind === 'bookorbit' && where === '/api/v1/users/me/settings') {
      const auth = init.headers.authorization;
      asked.probes.push({ auth, method: init.method, body: init.body, type: init.headers['content-type'] });
      if (!people[auth]) return json(401, { message: 'Unauthorized' });
      const token = auth.replace(/^Bearer /, '');
      if (token.startsWith('bok_') && grants[token]?.access === 'read') {
        return json(403, { statusCode: 403, message: 'This API key is read-only', errorCode: 'API_KEY_READ_ONLY' });
      }
      return json(400, { statusCode: 400, message: ['settings must be a non-empty object'] });
    }
    if (where === '/api/v1/auth/login-options') {
      return kind === 'bookorbit' ? json(200, { local: true }) : new Response('nope', { status: 404 });
    }
    if (where === '/ping') return json(200, { success: true });
    if (where === (kind === 'bookorbit' ? '/api/v1/auth/me' : '/api/me')) {
      asked.me++;
      asked.headers = init.headers;
      const who = people[init.headers.authorization];
      return who ? json(200, who) : json(401, { error: 'no' });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchFn, asked, people, routes, json, grants };
}

const syncOf = (list) => list.features.find((f) => f.id === 'sync');
const SOCIAL = ['sync', 'ratings', 'rating-names', 'announcements', 'recommendations', 'notes', 'reading', 'together', 'series'];
const json = (r) => r.json();

async function start(kind, features, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-companion-'));
  const fake = fakeServer(kind);
  const running = [];
  const open = async () => {
    const server = createCompanion({
      serverUrl: 'http://books.example/',
      dataDir,
      features: features ?? ['sync'],
      fetchFn: fake.fetchFn,
      log: () => {},
      ...options,
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    running.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    return (pathname, { token, method = 'GET', body, headers = {}, signal } = {}) => fetch(base + pathname, {
      method,
      body,
      signal,
      headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
    });
  };
  const call = await open();
  const stop = async () => {
    for (const server of running) await new Promise((done) => server.close(done));
    await rm(dataDir, { recursive: true, force: true });
  };
  // A second companion over the same folder, as after the container restarts.
  return { call, stop, restart: open, dataDir, asked: fake.asked, people: fake.people, routes: fake.routes, reply: fake.json, grants: fake.grants };
}

test('the scan schedule: daily, a day of the week, or a day of the month, by the admin\'s own clock', () => {
  const utc = (text) => Date.parse(`${text}Z`);
  const due = (settings, now) => new Date(lastDue(scanSettings(settings), utc(now))).toISOString().slice(0, 16);
  assert.equal(lastDue(scanSettings({ schedule: 'off' }), Date.now()), null);

  // 2026-12-16 is a Wednesday. Scans start at three in the morning.
  assert.equal(due({ schedule: 'daily' }, '2026-12-16T10:00'), '2026-12-16T03:00');
  assert.equal(due({ schedule: 'daily' }, '2026-12-16T02:00'), '2026-12-15T03:00');
  assert.equal(due({ schedule: 'weekly', weekday: 3 }, '2026-12-16T10:00'), '2026-12-16T03:00');
  assert.equal(due({ schedule: 'weekly', weekday: 3 }, '2026-12-16T01:00'), '2026-12-09T03:00');
  assert.equal(due({ schedule: 'weekly', weekday: 7 }, '2026-12-16T10:00'), '2026-12-13T03:00');
  assert.equal(due({ schedule: 'monthly', monthDay: 15 }, '2026-12-16T10:00'), '2026-12-15T03:00');
  assert.equal(due({ schedule: 'monthly', monthDay: 20 }, '2026-12-16T10:00'), '2026-11-20T03:00');
  // A short month uses its last day.
  assert.equal(due({ schedule: 'monthly', monthDay: 31 }, '2027-03-05T10:00'), '2027-02-28T03:00');
  assert.equal(due({ schedule: 'monthly', monthDay: 31 }, '2027-01-05T10:00'), '2026-12-31T03:00');
  // Five hours behind UTC: three in their morning is eight UTC, and their
  // Tuesday night is already Wednesday in UTC.
  assert.equal(due({ schedule: 'daily', offset: -300 }, '2026-12-16T10:00'), '2026-12-16T08:00');
  assert.equal(due({ schedule: 'weekly', weekday: 3, offset: -300 }, '2026-12-16T04:00'), '2026-12-09T08:00');
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: with a key, the companion scans every series and keeps what is coming, new and missing`, async () => {
    const c = await start(kind, SOCIAL, { seriesPauseMs: 0 });
    try {
      const bo = kind === 'bookorbit';
      const key = bo ? 'bok_scan' : `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
      c.people[`Bearer ${key}`] = c.people['Bearer anna'];
      const lib = bo ? '1' : 'lib1';
      const day = 24 * 60 * 60 * 1000;
      const date = (days) => new Date(Date.now() + days * day).toISOString().slice(0, 10);
      const asked = { details: [], library: 0 };
      const withKey = (init) => init.headers.authorization === `Bearer ${key}`;

      // The library: a series with book one (and, on BookOrbit, book two
      // under a title only), and a series Audible will not know.
      if (bo) {
        c.routes['/api/v1/libraries'] = (init) => c.reply(200,
          withKey(init) || ['Bearer ben', 'Bearer anna'].includes(init.headers.authorization) ? [{ id: 1, name: 'Books', type: 'books' }] : []);
        c.routes['/api/v1/series'] = () => c.reply(200, { items: [{ id: 5, name: 'Saga' }, { id: 6, name: 'Unknown' }], total: 2 });
        c.routes['/api/v1/series/5/books'] = () => c.reply(200, {
          items: [{ id: 11, title: 'Book One', authors: ['Ann Author'], seriesIndex: 1 }], total: 1,
        });
        c.routes['/api/v1/series/6/books'] = () => c.reply(200, { items: [{ id: 13, title: 'Lone', authors: ['X'] }], total: 1 });
        c.routes['/api/v1/books/11'] = () => c.reply(200, { providerIds: { audible: 'A1' } });
        c.routes['/api/v1/books/13'] = () => c.reply(200, { providerIds: {} });
        c.routes['/api/v1/libraries/1/books'] = (init) => {
          asked.library++;
          assert.equal(init.method, 'POST');
          return c.reply(200, { items: [
            { id: 11, title: 'Book One', authors: ['Ann Author'] },
            { id: 12, title: 'Second Book: A Saga Story', authors: ['Ann Author'] },
          ], total: 2 });
        };
      } else {
        c.people['Bearer ben'].permissions = { accessAllLibraries: true };
        c.people['Bearer cara'].permissions = { accessAllLibraries: false };
        c.people['Bearer cara'].librariesAccessible = ['other'];
        const item = (id, title, asin, sequence) => ({
          id, media: { metadata: { title, authorName: 'Ann Author', asin, ...(sequence ? { series: { id: 's1', sequence } } : {}) } },
        });
        c.routes['/api/libraries'] = (init) => (withKey(init)
          ? c.reply(200, { libraries: [{ id: 'lib1', name: 'Books', mediaType: 'book' }, { id: 'pods', name: 'Pods', mediaType: 'podcast' }] })
          : c.reply(401, {}));
        c.routes['/api/libraries/lib1/filterdata'] = () => c.reply(200, { series: [{ id: 's1', name: 'Saga' }, { id: 's2', name: 'Unknown' }] });
        c.routes['/api/libraries/lib1/items'] = (init, url) => {
          const filter = url.searchParams.get('filter');
          if (!filter) {
            asked.library++;
            return c.reply(200, { results: [item('i1', 'Book One', 'A1'), item('i9', 'Lone', 'Z1')] });
          }
          const series = Buffer.from(filter.replace('series.', ''), 'base64').toString('utf8');
          return c.reply(200, { results: series === 's1' ? [item('i1', 'Book One', 'A1', '1')] : [item('i9', 'Lone', 'Z1')] });
        };
      }

      // Audnexus and Audible: four books in the series, then a fifth.
      c.routes['/books/A1'] = () => c.reply(200, { seriesPrimary: { asin: 'SER1' } });
      c.routes['/books/Z1'] = () => c.reply(200, { title: 'Lone' });
      let listed = [['A1', '1'], ['A2', '2'], ['A3', '3'], ['A4', '4']];
      c.routes['/1.0/catalog/products/SER1'] = () => c.reply(200, {
        product: { relationships: listed.map(([asin, sequence]) => ({ asin, sequence, sort: sequence })) },
      });
      const out = { A1: ['Book One', date(-2000)], A2: ['Second Book', date(-900)], A3: ['Third Book', date(-10)], A4: ['Fourth Book', date(40)], A5: ['Fifth Book', date(300)] };
      for (const [asin, [title, release_date]] of Object.entries(out)) {
        c.routes[`/1.0/catalog/products/${asin}`] = () => {
          asked.details.push(asin);
          return c.reply(200, { product: { title, release_date, authors: [{ name: 'Ann Author' }], product_images: { 500: `https://img/${asin}` } } });
        };
      }

      const admin = (pathname, method = 'GET', body) => c.call(pathname, { token: 'anna', method, body: body && JSON.stringify(body) });
      const scanOf = (token) => c.call(`/series/scan?library=${lib}`, { token });
      const finished = async () => {
        for (let i = 0; i < 500; i++) {
          const s = await json(await admin('/admin/series'));
          if (!s.running) return s;
          await new Promise((done) => setTimeout(done, 10));
        }
        throw new Error('the scan never ended');
      };

      // Off until an admin turns it on, and it needs a key.
      assert.equal((await scanOf('ben')).status, 404);
      await admin('/admin/features', 'PUT', { series: true });
      assert.equal((await c.call('/admin/series', { token: 'ben' })).status, 403);
      assert.deepEqual(await json(await scanOf('ben')), {
        at: 0, region: '', running: false, progress: { done: 0, total: 0, name: '', deep: false }, admin: false, finishedAfterYears: 3,
        results: [], missing: [], removed: [], skipped: [], report: null, always: [], never: [],
      });
      const refused = await admin('/admin/series/scan', 'POST');
      assert.deepEqual([refused.status, (await refused.json()).code], [409, 'no-key']);
      await admin('/admin/server-key', 'PUT', { key });

      assert.equal((await admin('/admin/series', 'PUT', { region: 'mars' })).status, 400);
      const set = await json(await admin('/admin/series', 'PUT', { region: 'uk', schedule: 'weekly' }));
      assert.deepEqual([set.schedule, set.region, set.hasKey, set.at, set.finishedAfterYears], ['weekly', 'uk', true, 0, 3]);
      assert.equal((await admin('/admin/series', 'PUT', { finishedAfterYears: 9 })).status, 400);
      assert.equal((await admin('/admin/series', 'PUT', { weekday: 8 })).status, 400);
      const monthly = await json(await admin('/admin/series', 'PUT', { schedule: 'monthly', monthDay: 31, weekday: 7, offset: -300, scheduleDeep: true }));
      assert.deepEqual([monthly.schedule, monthly.monthDay, monthly.weekday, monthly.scheduleDeep], ['monthly', 31, 7, true]);
      await admin('/admin/series', 'PUT', { region: 'us' });

      assert.equal((await admin('/admin/series/scan', 'POST', { deep: true })).status, 200);
      const first = await finished();
      assert.equal(first.error, '');
      const { tookMs, ...report } = first.report;
      assert.deepEqual(report, {
        checked: 2, skipped: 0, unmatched: 1, failed: 0, upcoming: 1, recent: 1, missing: bo ? 1 : 2, libraries: 1,
      });

      const found = await json(await scanOf('ben'));
      assert.ok(found.at > 0);
      const lone = bo ? '6' : 's2';
      assert.deepEqual(found.skipped, [{ id: lone, name: 'Unknown', asin: '', newestRelease: '' }]);
      const { completedAtMs, ...told } = found.report;
      assert.deepEqual(told, {
        deep: true, checked: 2, skipped: 0, unmatchedNames: ['Unknown'], failedNames: [],
        upcoming: 1, recent: 1, missing: bo ? 1 : 2,
      });
      assert.deepEqual(found.results.map((r) => [r.seriesId, r.seriesName, r.audibleAsin]), [[bo ? '5' : 's1', 'Saga', 'SER1']]);
      assert.deepEqual(found.results[0].upcomingBooks.map((b) => [b.asin, b.title, b.sequence, b.coverUrl]), [['A4', 'Fourth Book', '4', 'https://img/A4']]);
      assert.deepEqual(found.results[0].recentBooks.map((b) => [b.asin, b._owned]), [['A3', false]]);
      // Book two is only in the BookOrbit library, under a longer title by
      // the same author: owned there, missing on Audiobookshelf.
      assert.deepEqual(found.missing[0].missingBooks.map((b) => b.asin), bo ? ['A3'] : ['A2', 'A3']);
      assert.ok(!JSON.stringify(found).includes('_new'), 'nothing is new on a first scan');

      // Someone who cannot open the library is told nothing about it.
      assert.equal((await scanOf('cara')).status, 404);
      assert.equal((await c.call('/series/scan', { token: 'ben' })).status, 404);

      // The next scan asks Audible again only about books that are not out
      // long, and marks the one that was not there before.
      listed = [...listed, ['A5', '5']];
      asked.details.length = 0;
      await admin('/admin/series/scan', 'POST');
      const second = await finished();
      assert.deepEqual(asked.details.sort(), ['A3', 'A4', 'A5']);
      assert.deepEqual([second.report.checked, second.report.unmatched, second.report.upcoming], [1, 1, 2]);
      const again = await json(await scanOf('ben'));
      assert.deepEqual(again.results[0].upcomingBooks.map((b) => [b.asin, b._new === true]), [['A4', false], ['A5', true]]);
      assert.deepEqual(again.skipped.map((s) => s.name), ['Unknown']);

      // Audible going away leaves what was found.
      const series1 = c.routes['/1.0/catalog/products/SER1'];
      c.routes['/1.0/catalog/products/SER1'] = () => c.reply(503, {});
      await admin('/admin/series/scan', 'POST');
      const third = await finished();
      assert.equal(third.report.failed, 1);
      const after = await json(await scanOf('ben'));
      assert.deepEqual(after.results[0].upcomingBooks.map((b) => b.asin), ['A4', 'A5']);
      assert.deepEqual(after.report.failedNames, ['Saga']);
      c.routes['/1.0/catalog/products/SER1'] = series1;

      // Anyone who can open the library can have one book looked at again:
      // book three is added to the library, and it leaves the lists for
      // everyone. The companion checks for itself; the app only asks.
      const one = (token, pathname, body) => c.call(pathname, { token, method: 'POST', body: JSON.stringify(body) });
      assert.equal((await one('cara', '/series/scan/book', { library: lib, asin: 'A3' })).status, 404);
      assert.equal((await one('ben', '/series/scan/book', { library: lib, asin: 'NOPE' })).status, 404);
      if (bo) {
        const before = c.routes['/api/v1/series/5/books'];
        c.routes['/api/v1/series/5/books'] = () => c.reply(200, { items: [
          { id: 11, title: 'Book One', authors: ['Ann Author'], seriesIndex: 1 },
          { id: 14, title: 'Third Book', authors: ['Ann Author'], seriesIndex: 3 },
        ], total: 2 });
        assert.ok(before);
      } else {
        const inSeries = {
          s1: [
            { id: 'i1', media: { metadata: { title: 'Book One', authorName: 'Ann Author', asin: 'A1', series: { id: 's1', sequence: '1' } } } },
            { id: 'i3', media: { metadata: { title: 'Third Book', authorName: 'Ann Author', asin: 'A3', series: { id: 's1', sequence: '3' } } } },
          ],
          s2: [{ id: 'i9', media: { metadata: { title: 'Lone', authorName: 'X', asin: 'Z1' } } }],
        };
        c.routes['/api/libraries/lib1/items'] = (init, url) => {
          const filter = url.searchParams.get('filter');
          if (!filter) return c.reply(200, { results: [] });
          const series = Buffer.from(filter.replace('series.', ''), 'base64').toString('utf8');
          return c.reply(200, { results: inSeries[series] || [] });
        };
      }
      asked.details.length = 0;
      const fresh = await json(await one('ben', '/series/scan/book', { library: lib, asin: 'A3' }));
      assert.equal(fresh.outcome, 'found');
      assert.ok(asked.details.includes('A3'), 'the book itself is asked about again');
      assert.deepEqual(fresh.results[0].recentBooks, []);
      assert.deepEqual(fresh.missing.flatMap((m) => m.missingBooks.map((b) => b.asin)), bo ? [] : ['A2']);
      assert.deepEqual((await json(await scanOf('ben'))).results[0].upcomingBooks.map((b) => b.asin), ['A4', 'A5']);

      // Only an admin links a series to Audible or says how it is scanned.
      const say = (token, body) => c.call('/admin/series/series', { token, method: 'PUT', body: JSON.stringify(body) });
      assert.equal((await say('ben', { library: lib, series: lone, asin: 'B0SERIES22' })).status, 403);
      assert.equal((await say('anna', { library: lib, series: lone, asin: 'nope' })).status, 400);
      assert.equal((await say('anna', { library: lib, series: lone, scan: 'sometimes' })).status, 400);
      c.routes['/1.0/catalog/products/B0SERIES22'] = () => c.reply(200, { product: { relationships: [{ asin: 'L1', sequence: '1' }, { asin: 'L2', sequence: '2' }] } });
      c.routes['/1.0/catalog/products/L1'] = () => c.reply(200, { product: { title: 'Lone', release_date: date(-500), authors: [{ name: 'X' }] } });
      c.routes['/1.0/catalog/products/L2'] = () => c.reply(200, { product: { title: 'Lone Two', release_date: date(90), authors: [{ name: 'X' }] } });
      const linked = await json(await say('anna', { library: lib, series: lone, name: 'Unknown', asin: 'B0SERIES22' }));
      assert.equal(linked.outcome, 'found');
      assert.deepEqual(linked.skipped, []);
      assert.deepEqual(linked.results.map((r) => [r.seriesName, r.audibleAsin, r.upcomingBooks.map((b) => b.asin)]).sort(), [
        ['Saga', 'SER1', ['A4', 'A5']],
        ['Unknown', 'B0SERIES22', ['L2']],
      ]);

      // One anyone asks to have checked again, and one that does not exist.
      assert.equal((await json(await one('ben', '/series/scan/series', { library: lib, series: lone, name: 'Unknown' }))).outcome, 'found');
      assert.equal((await one('ben', '/series/scan/series', { library: lib, series: 'made-up' })).status, 404);

      // Never scan: the next full scan leaves it alone and lists it as
      // skipped, keeping what it had. Always scan undoes that.
      const never = await json(await say('anna', { library: lib, series: lone, scan: 'never' }));
      assert.deepEqual([never.never, never.always], [[lone], []]);
      await admin('/admin/series/scan', 'POST');
      await finished();
      const left = await json(await scanOf('ben'));
      assert.deepEqual(left.skipped.map((s) => [s.id, s.asin]), [[lone, 'B0SERIES22']]);
      assert.deepEqual(left.results.map((r) => r.seriesName).sort(), ['Saga', 'Unknown']);
      const always = await json(await say('anna', { library: lib, series: lone, scan: 'always' }));
      assert.deepEqual([always.never, always.always], [[], [lone]]);
      assert.deepEqual((await json(await say('anna', { library: lib, series: lone, scan: 'default' }))).always, []);

      // A book someone takes off for good is gone for them alone. From an
      // admin it is gone for everyone, and only an admin sees it to put back.
      const take = (token, body) => c.call('/series/removed', { token, method: 'PUT', body: JSON.stringify({ library: lib, ...body }) });
      const coming = async (token) => (await json(await scanOf(token))).results
        .flatMap((r) => r.upcomingBooks.map((b) => b.asin)).sort();
      assert.equal((await take('ben', { asin: 'A5' })).status, 400);
      assert.equal((await take('cara', { asin: 'A5', removed: true })).status, 404);
      const bens = await json(await take('ben', {
        asin: 'A5', removed: true, entry: { book: { title: 'Fifth' }, seriesId: 'x', seriesName: 'Saga', from: 'upcoming' },
      }));
      assert.deepEqual(bens.removed.map((e) => [e.book.asin, e.book.title, e.seriesName, e.from]), [['A5', 'Fifth', 'Saga', 'upcoming']]);
      assert.deepEqual(await coming('ben'), ['A4', 'L2']);
      assert.deepEqual(await coming('anna'), ['A4', 'A5', 'L2']);
      assert.deepEqual((await json(await scanOf('anna'))).removed, []);
      await take('anna', { asin: 'L2', removed: true, entry: { seriesName: 'Unknown', from: 'upcoming' } });
      assert.deepEqual(await coming('ben'), ['A4']);
      assert.deepEqual((await json(await scanOf('ben'))).results.map((r) => r.seriesName), ['Saga']);
      assert.deepEqual((await json(await scanOf('ben'))).removed.map((e) => e.book.asin), ['A5']);
      assert.deepEqual((await json(await scanOf('anna'))).removed.map((e) => [e.book.asin, e.everyone]), [['L2', true]]);
      // Someone who is not an admin cannot put back what an admin took off.
      await take('ben', { asin: 'L2', removed: false });
      assert.deepEqual(await coming('ben'), ['A4']);
      await take('ben', { asin: 'A5', removed: false });
      await take('anna', { asin: 'L2', removed: false });
      assert.deepEqual(await coming('ben'), ['A4', 'A5', 'L2']);
      const brief = await json(await c.call(`/series/scan?library=${lib}&brief=1`, { token: 'ben' }));
      assert.deepEqual([brief.results, brief.missing, brief.admin, brief.never], [[], [], false, []]);

      // Finished after: with the years at 0 nothing rests for being old.
      assert.equal((await json(await admin('/admin/series', 'PUT', { finishedAfterYears: 0 }))).finishedAfterYears, 0);
    } finally {
      await c.stop();
    }
  });
}

test('audiobookshelf: with a key, the companion reads where sharers are from the server itself', async () => {
  const c = await start('audiobookshelf', SOCIAL, { readingEveryMs: 0 });
  try {
    const key = `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
    c.people[`Bearer ${key}`] = c.people['Bearer anna'];
    const asKey = (answer) => (init) => (init.headers.authorization === `Bearer ${key}` ? answer() : c.reply(401, {}));
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    let progress = [
      { libraryItemId: 'b1', progress: 0.5, currentTime: 5400, isFinished: false, lastUpdate: now - 1000 },
      { libraryItemId: 'b2', progress: 0.004, currentTime: 20, isFinished: false, lastUpdate: now - 2000 },
      { libraryItemId: 'b3', progress: 0.3, currentTime: 900, isFinished: false, lastUpdate: now - 40 * day },
      { libraryItemId: 'pod', episodeId: 'e1', progress: 0.3, currentTime: 900, isFinished: false, lastUpdate: now },
      { libraryItemId: 'b4', progress: 0, ebookProgress: 0.25, currentTime: 0, isFinished: false, lastUpdate: now - 3000 },
      { libraryItemId: 'b5', progress: 1, currentTime: 0, isFinished: true, lastUpdate: now - 4000 },
      { libraryItemId: 'lost', progress: 0.6, currentTime: 60, isFinished: false, lastUpdate: now - 500 },
    ];
    c.routes['/api/users/usr_cara'] = asKey(() => c.reply(200, { id: 'usr_cara', mediaProgress: progress }));
    const book = (title, chapters = []) => asKey(() => c.reply(200, {
      mediaType: 'book',
      media: { metadata: { title, authorName: 'Someone' }, chapters },
    }));
    c.routes['/api/items/b1'] = book('First', [
      { start: 0, end: 3600, title: 'Chapter 1' },
      { start: 3600, end: 7200, title: 'Chapter 2' },
    ]);
    c.routes['/api/items/b4'] = book('An Ebook');
    c.routes['/api/items/b5'] = book('Done One');

    const mine = (token, body) => c.call('/reading/mine', { token, method: 'PUT', body: JSON.stringify(body) });
    const shown = async (token) => (await json(await c.call('/reading', { token }))).people
      .map((p) => [p.name, p.items.map((b) => [b.id, b.title, b.progress, b.finished, b.position, b.chapter])]);

    // No key yet: what cara's app sends is what shows.
    const sent = await json(await mine('cara', { sharing: true, items: [{ id: 'b5', title: 'From the app', progress: 0.9 }] }));
    assert.equal(sent.fromServer, undefined);
    assert.deepEqual(await shown('ben'), [['cara', [['b5', 'From the app', 0.9, false, null, '']]]]);

    // With a key the server is asked: started books touched this month, no
    // podcasts, no book the server has lost, and the chapter by name. The
    // book that was being shared and is now finished stays as finished.
    assert.equal((await c.call('/admin/server-key', { token: 'anna', method: 'PUT', body: JSON.stringify({ key }) })).status, 200);
    assert.deepEqual(await shown('ben'), [['cara', [
      ['b1', 'First', 0.5, false, 5400, 'Chapter 2'],
      ['b4', 'An Ebook', 0.25, false, null, ''],
      ['b5', 'Done One', 1, true, null, ''],
    ]]]);

    // Her app is told it has nothing to send, and what it sends anyway is
    // not written over what the server said.
    const told = await json(await mine('cara', { sharing: true, items: [{ id: 'zz', title: 'Stale', progress: 0.1 }] }));
    assert.equal(told.fromServer, true);
    assert.deepEqual(told.items.map((b) => b.id), ['b1', 'b4', 'b5']);

    // It follows her as she listens, for someone only looking at the book.
    progress = [{ libraryItemId: 'b1', progress: 0.2, currentTime: 1800, isFinished: false, lastUpdate: now }];
    const onBook = (await json(await c.call('/reading/item?id=b1', { token: 'ben' }))).people;
    assert.deepEqual(onBook.map((p) => [p.name, p.position, p.chapter]), [['cara', 1800, 'Chapter 1']]);

    // Someone who starts sharing sees their books straight away, with
    // nothing sent by their app.
    c.routes['/api/users/usr_anna'] = asKey(() => c.reply(200, {
      mediaProgress: [{ libraryItemId: 'b4', progress: 0.7, currentTime: 0, isFinished: false, lastUpdate: now }],
    }));
    const joined = await json(await mine('anna', { sharing: true }));
    assert.deepEqual([joined.fromServer, joined.items.map((b) => [b.id, b.progress])], [true, [['b4', 0.7]]]);

    // A server that stops answering leaves what was there.
    c.routes['/api/users/usr_cara'] = () => c.reply(500, {});
    assert.deepEqual((await shown('ben')).find((p) => p[0] === 'cara')[1].map((b) => b[0]), ['b1']);

    // Without the key the apps are asked to send again.
    await c.call('/admin/server-key', { token: 'anna', method: 'DELETE' });
    assert.equal((await json(await c.call('/reading/mine', { token: 'cara' }))).fromServer, undefined);
    await mine('cara', { sharing: true, items: [{ id: 'b9', title: 'From the app again', progress: 0.3 }] });
    assert.deepEqual((await shown('ben')).find((p) => p[0] === 'cara')[1].map((b) => b[0]), ['b9']);
  } finally {
    await c.stop();
  }
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: a book added to a series is kept for each person until their app says they were told`, async () => {
    const c = await start(kind, SOCIAL, { arrivalsEveryMs: 0, arrivalsSettleMs: 0 });
    try {
      const bo = kind === 'bookorbit';
      const key = bo ? 'bok_scan' : `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
      c.people[`Bearer ${key}`] = c.people['Bearer anna'];
      const lib = bo ? '1' : 'lib1';
      const saga = bo ? 5 : 's1';
      const withKey = (init) => init.headers.authorization === `Bearer ${key}`;
      const start0 = Date.UTC(2026, 0, 1);
      const books = [];
      // A book on the server: where it is listed, and its own record.
      const add = (id, title, minutes, series) => {
        const b = { id, title, at: start0 + minutes * 60000, series };
        books.push(b);
        c.routes[bo ? `/api/v1/books/${id}` : `/api/items/${id}`] = () => c.reply(200, bo
          ? { seriesMemberships: b.series.map(([sid, name, n]) => ({ seriesId: sid, seriesName: name, seriesIndex: n })) }
          : { media: { metadata: { series: b.series.map(([sid, name, n]) => ({ id: sid, name, sequence: String(n) })) } } });
        return b;
      };
      const newestFirst = () => [...books].sort((a, b) => b.at - a.at);
      if (bo) {
        c.routes['/api/v1/libraries'] = (init) => c.reply(200,
          withKey(init) || ['Bearer ben', 'Bearer anna'].includes(init.headers.authorization) ? [{ id: 1, name: 'Books', type: 'books' }] : []);
        c.routes['/api/v1/libraries/1/books'] = (init) => {
          assert.deepEqual(JSON.parse(init.body).sort, [{ field: 'addedAt', dir: 'desc' }]);
          return c.reply(200, {
            items: newestFirst().map((b) => ({ id: b.id, title: b.title, authors: ['Ann Author'], addedAt: new Date(b.at).toISOString() })),
            total: books.length,
          });
        };
      } else {
        c.people['Bearer ben'].permissions = { accessAllLibraries: true };
        c.people['Bearer cara'].permissions = { accessAllLibraries: false };
        c.people['Bearer cara'].librariesAccessible = ['other'];
        c.routes['/api/libraries'] = (init) => (withKey(init)
          ? c.reply(200, { libraries: [{ id: 'lib1', name: 'Books', mediaType: 'book' }] })
          : c.reply(401, {}));
        c.routes['/api/libraries/lib1/items'] = (init, url) => {
          assert.equal(url.searchParams.get('sort'), 'addedAt');
          return c.reply(200, {
            results: newestFirst().map((b) => ({ id: b.id, addedAt: b.at, media: { metadata: { title: b.title, authorName: 'Ann Author' } } })),
          });
        };
      }
      const admin = (pathname, method, body) => c.call(pathname, { token: 'anna', method, body: JSON.stringify(body) });
      const fresh = async (token) => (await json(await c.call('/series/new', { token }))).items;
      const pause = () => new Promise((done) => setTimeout(done, 5));

      assert.equal((await c.call('/series/new', { token: 'ben' })).status, 404);
      await admin('/admin/features', 'PUT', { series: true });
      // Without a key nothing is looked at, and nothing is there.
      assert.deepEqual(await fresh('ben'), []);
      await admin('/admin/server-key', 'PUT', { key });

      // What is on the server when it is first looked at is not news.
      add(bo ? 11 : 'i1', 'Book One', 0, [[saga, 'Saga', 1]]);
      assert.deepEqual(await fresh('ben'), []);

      // Book two of the series comes, and a book with no series.
      const two = add(bo ? 12 : 'i2', 'Book Two', 10, [[saga, 'Saga', 2]]);
      const lone = add(bo ? 13 : 'i3', 'Lone', 11, []);
      const seen = await fresh('ben');
      assert.equal(seen.length, 1);
      const { at, ...told } = seen[0];
      assert.deepEqual(told, {
        id: `${lib}|${two.id}|${saga}`, library: lib, book: String(two.id), title: 'Book Two', author: 'Ann Author',
        series: String(saga), seriesName: 'Saga', number: '2',
      });
      assert.equal(typeof at, 'number');
      // Asking again does not bring it twice, and someone who cannot open
      // the library is told nothing.
      assert.equal((await fresh('ben')).length, 1);
      assert.deepEqual(await fresh('cara'), []);

      // Told once, per person.
      assert.equal((await c.call('/series/new/seen', { token: 'ben', method: 'PUT', body: '{"at":"now"}' })).status, 400);
      assert.equal((await c.call('/series/new/seen', { token: 'ben', method: 'PUT', body: JSON.stringify({ at }) })).status, 200);
      assert.deepEqual(await fresh('ben'), []);
      assert.equal((await fresh('anna')).length, 1);

      // The lone book is put in a series a little later, and is news then.
      await pause();
      lone.series = [[bo ? 6 : 's2', 'Other', 4]];
      assert.deepEqual((await fresh('ben')).map((i) => [i.title, i.seriesName, i.number]), [['Lone', 'Other', '4']]);
      assert.deepEqual((await fresh('anna')).map((i) => i.title), ['Book Two', 'Lone']);

      // Someone who turned the notes off gets none, and turned back on
      // starts from now.
      const off = (token, value) => c.call('/series/new/off', { token, method: 'PUT', body: JSON.stringify({ off: value }) });
      assert.equal((await off('anna', 'yes')).status, 400);
      assert.deepEqual(await json(await off('anna', true)), { off: true });
      assert.deepEqual(await json(await c.call('/series/new', { token: 'anna' })), { items: [], off: true });
      await off('anna', false);
      assert.deepEqual(await json(await c.call('/series/new', { token: 'anna' })), { items: [], off: false });

      // Kept over a restart, with who was told what.
      const again = await c.restart();
      assert.deepEqual((await json(await again('/series/new', { token: 'ben' }))).items.map((i) => i.title), ['Lone']);
    } finally {
      await c.stop();
    }
  });
}

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: an admin hands over a key of the server, and it is never sent back`, async () => {
    const c = await start(kind);
    try {
      // What a real key of each server looks like from outside.
      const made = (n) => kind === 'bookorbit'
        ? `bok_${n}`
        : `h.${Buffer.from(JSON.stringify({ keyId: n, type: 'api' })).toString('base64url')}.s`;
      const adminKey = made('adminkey');
      const plainKey = made('plainkey');
      c.people[`Bearer ${adminKey}`] = c.people['Bearer anna'];
      c.people[`Bearer ${plainKey}`] = c.people['Bearer ben'];
      const put = (token, body) => c.call('/admin/server-key', { token, method: 'PUT', body: JSON.stringify(body) });

      assert.equal((await c.call('/admin/server-key')).status, 401);
      assert.equal((await c.call('/admin/server-key', { token: 'ben' })).status, 403);
      assert.equal((await put('ben', { key: adminKey })).status, 403);
      assert.deepEqual(await json(await c.call('/admin/server-key', { token: 'anna' })), { set: false });

      const codeOf = async (r) => [r.status, (await r.json()).code];
      assert.deepEqual(await codeOf(await put('anna', {})), [400, 'no-key']);
      assert.deepEqual(await codeOf(await put('anna', { key: 'anna' })), [400, 'not-a-key'], 'a sign-in is not a key');
      assert.deepEqual(await codeOf(await put('anna', { key: made('unknown') })), [400, 'refused']);
      assert.deepEqual(await codeOf(await put('anna', { key: plainKey })), [400, 'not-admin']);
      assert.deepEqual(await json(await c.call('/admin/server-key', { token: 'anna' })), { set: false });

      const added = await put('anna', { key: ` ${adminKey} `, keyId: 41 });
      assert.equal(added.status, 200);
      const text = await added.text();
      assert.ok(!text.includes(adminKey), 'the key is not in the answer');
      const status = JSON.parse(text);
      assert.ok(Date.now() - status.at < 5000);
      assert.deepEqual({ ...status, at: 0 }, {
        set: true, owner: 'anna', ownerId: kind === 'bookorbit' ? '7' : 'usr_anna', by: 'anna', at: 0, keyId: '41', working: true,
      });
      assert.equal(JSON.parse(await readFile(path.join(c.dataDir, 'server-key.json'), 'utf8')).key, adminKey);

      // Still there after a restart, and the answer says when the server
      // stops taking it.
      const again = await c.restart();
      const kept = await again('/admin/server-key', { token: 'anna' });
      assert.ok(!(await kept.clone().text()).includes(adminKey));
      assert.equal((await kept.json()).working, true);
      delete c.people[`Bearer ${adminKey}`];
      assert.equal((await json(await again('/admin/server-key', { token: 'anna' }))).working, false);

      assert.equal((await again('/admin/server-key', { token: 'ben', method: 'DELETE' })).status, 403);
      assert.deepEqual(await json(await again('/admin/server-key', { token: 'anna', method: 'DELETE' })), { set: false });
      assert.ok(!(await readdir(c.dataDir)).includes('server-key.json'));
    } finally {
      await c.stop();
    }
  });

  test(`${kind}: settings go in under the person the server names, and come back`, async () => {
    const c = await start(kind);
    try {
      const caps = await (await c.call('/capabilities')).json();
      assert.deepEqual(caps, { name: 'absorb-companion', api: 1, version: VERSION, features: ['sync'], server: kind });

      const empty = await c.call('/sync/settings', { token: 'anna' });
      assert.equal(empty.status, 404);
      assert.equal(empty.headers.get('x-absorb-companion'), '1');

      const saved = await c.call('/sync/settings', {
        token: 'anna',
        method: 'PUT',
        body: JSON.stringify({ syncedAt: 5, settings: { speed: 1.5 } }),
      });
      assert.equal(saved.status, 200);

      const back = await c.call('/sync/settings', { token: 'anna' });
      assert.equal(back.status, 200);
      assert.deepEqual(await back.json(), { syncedAt: 5, settings: { speed: 1.5 } });

      const other = await c.call('/sync/settings', { token: 'ben' });
      assert.equal(other.status, 404, 'one person never sees another person\'s settings');
    } finally {
      await c.stop();
    }
  });
}

test('no sign-in, or one the server refuses, gets nothing', async () => {
  const c = await start('audiobookshelf');
  try {
    assert.equal((await c.call('/sync/settings')).status, 401);
    assert.equal((await c.call('/sync/settings', { token: 'stranger' })).status, 401);
    const put = await c.call('/sync/settings', { token: 'stranger', method: 'PUT', body: '{}' });
    assert.equal(put.status, 401);
    const written = (await readdir(c.dataDir)).filter((f) => f !== 'companion.log');
    assert.deepEqual(written, [], 'nothing was written for a refused sign-in');
  } finally {
    await c.stop();
  }
});

test('capabilities say which version of the companion this is', async () => {
  const c = await start('audiobookshelf');
  try {
    const caps = await json(await c.call('/capabilities'));
    assert.equal(caps.version, VERSION);
    assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  } finally {
    await c.stop();
  }
});

const logLines = async (c, query = '') => {
  const r = await c.call(`/admin/logs${query}`, { token: 'anna' });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.version, VERSION);
  return body.lines;
};

test('only an admin can read the companion log', async () => {
  const c = await start('audiobookshelf');
  try {
    assert.equal((await c.call('/admin/logs')).status, 401);
    assert.equal((await c.call('/admin/logs', { token: 'ben' })).status, 403);
    assert.equal((await c.call('/admin/logs', { token: 'stranger' })).status, 401);
    assert.equal((await c.call('/admin/logs', { token: 'anna', method: 'DELETE' })).status, 405);
    const lines = await logLines(c);
    assert.ok(Array.isArray(lines));
  } finally {
    await c.stop();
  }
});

const logBody = async (c, query = '', token = 'anna') => {
  const r = await c.call(`/admin/logs${query}`, { token });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.version, VERSION);
  assert.ok(Array.isArray(body.lines));
  assert.match(body.stamp, /^[\w-]+\.\d+$/);
  return body;
};
const pauseMs = (ms) => new Promise((done) => setTimeout(done, ms));

test('a wait on the log is answered with only the lines written since, soon after they are', async () => {
  const c = await start('audiobookshelf');
  try {
    const first = await logBody(c);
    assert.equal(first.added, undefined);
    const began = Date.now();
    const held = c.call(`/admin/logs?since=${first.stamp}&wait=10`, { token: 'anna' });
    await pauseMs(150);
    assert.equal((await c.call('/nowhere/at/all')).status, 404);
    assert.equal((await c.call('/nowhere/else')).status, 404);
    const r = await held;
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Date.now() - began < 5000, 'not held to the end of the wait');
    assert.equal(body.added, true);
    assert.notEqual(body.stamp, first.stamp);
    assert.ok(body.lines.some((l) => /GET \/nowhere\/at\/all 404/.test(l)), body.lines.join('\n'));
    assert.ok(!body.lines.some((l) => first.lines.includes(l)), 'nothing already sent is sent again');
    // A burst goes out in one answer, and reading the log writes nothing to it.
    const now = await logBody(c, `?since=${body.stamp}`);
    if (!body.lines.some((l) => l.includes('/nowhere/else'))) {
      assert.ok(now.lines.some((l) => l.includes('/nowhere/else')), now.lines.join('\n'));
    } else {
      assert.deepEqual(now.lines, []);
      assert.equal(now.stamp, body.stamp);
    }
    assert.equal(now.added, true);
  } finally {
    await c.stop();
  }
});

test('a wait on the log with nothing new runs out with no lines', async () => {
  const c = await start('audiobookshelf');
  try {
    const first = await logBody(c);
    const began = Date.now();
    const body = await logBody(c, `?since=${first.stamp}&wait=0.3`);
    assert.ok(Date.now() - began >= 250);
    assert.deepEqual(body.lines, []);
    assert.equal(body.added, true);
    assert.equal(body.stamp, first.stamp);
  } finally {
    await c.stop();
  }
});

test('a log stamp a few lines behind gets just those lines, one from elsewhere gets the newest lines', async () => {
  const c = await start('audiobookshelf');
  try {
    const first = await logBody(c);
    for (let i = 0; i < 3; i++) assert.equal((await c.call(`/missing-${i}`)).status, 404);
    const behind = await logBody(c, `?since=${first.stamp}`);
    assert.equal(behind.added, true);
    assert.equal(behind.lines.length, 3, behind.lines.join('\n'));
    assert.ok(behind.lines.every((l, i) => l.includes(`/missing-${i} 404`)), behind.lines.join('\n'));
    // The lines held in memory are the same lines the file has.
    const whole = await logBody(c);
    assert.deepEqual(whole.lines.slice(-3), behind.lines);
    assert.equal(whole.stamp, behind.stamp);

    const [boot, count] = first.stamp.split('.');
    for (const since of ['other.0', 'garbage', '', `${boot}.${Number(count) + 999}`, `${boot}.-1`]) {
      const body = await logBody(c, `?since=${encodeURIComponent(since)}&wait=0.2`);
      assert.notEqual(body.added, true, since);
      assert.deepEqual(body.lines, whole.lines, since);
    }
    // More new lines than were asked for: the newest of them, to replace what is shown.
    const fewer = await logBody(c, `?since=${first.stamp}&lines=2`);
    assert.notEqual(fewer.added, true);
    assert.deepEqual(fewer.lines, whole.lines.slice(-2));
  } finally {
    await c.stop();
  }
});

test('waiting on the log is for admins only, and the wait has to be a number', async () => {
  const c = await start('audiobookshelf');
  try {
    const { stamp } = await logBody(c);
    assert.equal((await c.call(`/admin/logs?since=${stamp}&wait=5`)).status, 401);
    assert.equal((await c.call(`/admin/logs?since=${stamp}&wait=5`, { token: 'ben' })).status, 403);
    const bad = await c.call(`/admin/logs?since=${stamp}&wait=soon`, { token: 'anna' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'wait is a number of seconds.');
  } finally {
    await c.stop();
  }
});

test('a wait on the log is answered when the companion closes', async () => {
  const c = await start('audiobookshelf');
  let stopped = false;
  try {
    const { stamp } = await logBody(c);
    const held = c.call(`/admin/logs?since=${stamp}&wait=20`, { token: 'anna' });
    await pauseMs(150);
    const began = Date.now();
    const [r] = await Promise.all([held, c.stop()]);
    stopped = true;
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('connection'), 'close');
    assert.equal((await r.json()).error, 'The companion is stopping.');
    assert.ok(Date.now() - began < 5000);
  } finally {
    if (!stopped) await c.stop();
  }
});

test('a wait on the log that is hung up on is dropped, and only so many are held at once', async () => {
  const c = await start('audiobookshelf');
  try {
    const { stamp } = await logBody(c);
    const quit = new AbortController();
    const gone = c.call(`/admin/logs?since=${stamp}&wait=20`, { token: 'anna', signal: quit.signal }).catch(() => null);
    await pauseMs(150);
    quit.abort();
    assert.equal(await gone, null);
    await pauseMs(100);

    const settled = [];
    const waits = [];
    for (let i = 0; i < 8; i++) {
      waits.push(c.call(`/admin/logs?since=${stamp}&wait=20`, { token: 'anna' }).then(async (r) => {
        settled.push(i);
        return { status: r.status, body: await r.json() };
      }));
      // One after another, so the first asked is the oldest one held.
      await pauseMs(40);
    }
    await pauseMs(300);
    assert.deepEqual(settled, [], 'the one hung up on does not count');

    // One more than the cap: the oldest is answered now, with nothing new.
    const ninth = c.call(`/admin/logs?since=${stamp}&wait=20`, { token: 'anna' });
    const oldest = await waits[0];
    assert.equal(oldest.status, 200);
    assert.deepEqual(oldest.body.lines, []);
    assert.equal(oldest.body.added, true);
    await pauseMs(100);
    assert.deepEqual(settled, [0]);

    assert.equal((await c.call('/nowhere')).status, 404);
    const rest = await Promise.all([...waits.slice(1), ninth.then(async (r) => ({ status: r.status, body: await r.json() }))]);
    for (const r of rest) {
      assert.equal(r.status, 200);
      assert.equal(r.body.added, true);
      assert.ok(r.body.lines.some((l) => l.includes('GET /nowhere 404')), r.body.lines.join('\n'));
    }
  } finally {
    await c.stop();
  }
});

test('standing alone, a wait on the log is not cut off by the limit on receiving a request', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-companion-'));
  const fake = fakeServer('audiobookshelf');
  const server = limitServer(createCompanion({ serverUrl: 'http://books.example', dataDir, features: ['sync'], fetchFn: fake.fetchFn, log: () => {} }));
  try {
    server.requestTimeout = 500;
    server.headersTimeout = 400;
    server.connectionsCheckingInterval = 100;
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${server.address().port}/admin/logs`;
    const headers = { authorization: 'Bearer anna' };
    const { stamp } = await (await fetch(base, { headers })).json();
    const began = Date.now();
    const r = await fetch(`${base}?since=${stamp}&wait=1.5`, { headers });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).lines, []);
    assert.ok(Date.now() - began >= 1400);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('the log keeps changes and failures with who made them, and leaves out plain reads', async () => {
  const printed = [];
  const c = await start('audiobookshelf', ['sync'], { log: (m) => printed.push(m) });
  try {
    assert.equal((await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: '{"a":1}' })).status, 200);
    assert.equal((await c.call('/sync/settings', { token: 'ben' })).status, 200);
    assert.equal((await c.call('/capabilities')).status, 200);
    assert.equal((await c.call('/nowhere/at/all')).status, 404);
    const lines = await logLines(c);
    const text = lines.join('\n');
    const folder = userFolder('audiobookshelf', '../../etc');
    assert.ok(lines.some((l) => l.includes(`saved settings for audiobookshelf user ${folder}`)), text);
    assert.ok(lines.some((l) => /PUT \/sync\/settings 200 \d+ ms by audiobookshelf user /.test(l) && l.includes(folder)), text);
    assert.ok(lines.some((l) => /GET \/nowhere\/at\/all 404 \d+ ms$/.test(l)), text);
    assert.ok(!lines.some((l) => l.includes('GET /sync/settings')), text);
    assert.ok(!lines.some((l) => l.includes('/capabilities')), text);
    assert.ok(lines.every((l) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /.test(l)), text);
    assert.ok(printed.some((l) => l.includes('saved settings for')), 'lines still go where they always went');
    assert.equal((await logLines(c, '?lines=1')).length, 1);
    assert.equal((await logLines(c, '?lines=0')).length, 1);
  } finally {
    await c.stop();
  }
});

test('the log turns over at its cap and is still read in order across both files', async () => {
  const c = await start('audiobookshelf', ['sync'], { logMaxBytes: 600 });
  try {
    for (let i = 0; i < 12; i++) assert.equal((await c.call(`/missing-${i}`)).status, 404);
    const lines = await logLines(c, '?lines=5000');
    const files = await readdir(c.dataDir);
    assert.ok(files.includes('companion.log') && files.includes('companion.log.1'), files.join(', '));
    const current = await readFile(path.join(c.dataDir, 'companion.log'), 'utf8');
    assert.ok(Buffer.byteLength(current) <= 600);
    const seen = lines.map((l) => Number((l.match(/missing-(\d+)/) || [])[1])).filter((n) => !Number.isNaN(n));
    assert.ok(seen.length >= 2, lines.join('\n'));
    assert.deepEqual(seen, [...seen].sort((a, b) => a - b), 'oldest first');
    assert.equal(seen.at(-1), 11, 'the newest is last');
    const older = await readFile(path.join(c.dataDir, 'companion.log.1'), 'utf8');
    assert.ok(lines.some((l) => older.includes(l)) && lines.some((l) => current.includes(l)));
  } finally {
    await c.stop();
  }
});

test('nothing secret from an address or a sign-in reaches the log', async () => {
  const c = await start('audiobookshelf', ['sync', 'ratings']);
  try {
    const signed = `${'eyJzIjoic2hvdyIsImUiOiJlcCJ9'}.${'A'.repeat(43)}`;
    await c.call(`/podcasts/media/stream/${signed}/episode.mp3?token=querysecret1`);
    await c.call(`/podcasts/media/file/show1/ep1/${signed}`);
    await c.call('/sync/settings?api_key=querysecret2&x=1', { token: 'bearersecret3', method: 'PUT', body: '{}' });
    await c.call('/nowhere?password=querysecret4');
    const apiKey = `bok_${'K'.repeat(12)}7${'k'.repeat(20)}`;
    await c.call(`/nowhere/${apiKey}/x`, { method: 'POST' });
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyX3NlY3JldF8xIn0', 'S'.repeat(43)];
    await c.call(`/nowhere/${jwt.join('%2E')}/y`, { method: 'POST' });
    await c.call('/nowhere/file%2Ename.txt', { method: 'POST' });
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
    await c.call('/admin/ratings/review?id=b1&who=someone%0Dforged%00line', { token: 'anna', method: 'DELETE' });
    const lines = await logLines(c);
    const text = lines.join('\n') + (await readFile(path.join(c.dataDir, 'companion.log'), 'utf8'));
    for (const secret of ['querysecret1', 'querysecret2', 'bearersecret3', 'querysecret4', 'A'.repeat(43), 'eyJzIjoic2hvdyIsImUiOiJlcCJ9', apiKey, 'k'.repeat(20), ...jwt]) {
      assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
    }
    assert.ok(lines.some((l) => l.includes('/podcasts/media/stream/[hidden]/episode.mp3 404')), text);
    assert.ok(lines.some((l) => l.includes('/podcasts/media/file/show1/ep1/[hidden] 404')), text);
    assert.ok(lines.some((l) => l.includes('PUT /sync/settings 401')), text);
    assert.ok(lines.some((l) => l.includes('POST /nowhere/[hidden]/x 404')), text);
    assert.ok(lines.some((l) => l.includes('POST /nowhere/[hidden]/y 404')), text);
    assert.ok(lines.some((l) => l.includes('POST /nowhere/file%2Ename.txt 404')), text);
    assert.ok(lines.some((l) => l.includes('review on b1 by someoneforgedline taken down')), text);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f]/.test(text), 'no control characters are kept');
    assert.ok(!text.includes('?'), 'no query is kept');
    assert.equal(scrubLog('a\rb\u0007c\r\nd'), 'abc\nd');
    assert.equal(scrubLog('bok_short stays'), 'bok_short stays');
  } finally {
    await c.stop();
  }
});

test('a log file that cannot be written does not get in the way of requests', async () => {
  const printed = [];
  const c = await start('audiobookshelf', ['sync'], { log: (m) => printed.push(m) });
  try {
    // A folder where the file should be: every write to it fails.
    await mkdir(path.join(c.dataDir, 'companion.log'));
    for (let i = 0; i < 3; i++) {
      assert.equal((await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: `{"n":${i}}` })).status, 200);
    }
    assert.equal((await c.call('/sync/settings', { token: 'ben' })).status, 200);
    const told = printed.filter((m) => m.includes('could not write'));
    assert.equal(told.length, 1, printed.join('\n'));
    assert.ok(printed.some((m) => m.includes('saved settings for')));
  } finally {
    await c.stop();
  }
});

test('the app\'s extra headers go along when the server is asked who this is', async () => {
  const c = await start('audiobookshelf');
  try {
    const put = await c.call('/sync/settings', {
      token: 'anna',
      method: 'PUT',
      body: '{"settings":{}}',
      headers: { 'cf-access-client-id': 'door-key', 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
    });
    assert.equal(put.status, 200);
    assert.equal(c.asked.headers['cf-access-client-id'], 'door-key');
    assert.equal(c.asked.headers.authorization, 'Bearer anna');
    assert.equal(c.asked.headers['content-type'], undefined);
    assert.equal(c.asked.headers['content-length'], undefined);
    assert.equal(c.asked.headers.host, undefined);
    assert.equal(c.asked.headers['x-forwarded-for'], undefined);
  } finally {
    await c.stop();
  }
});

test('a good sign-in is remembered, a refused one is asked about every time', async () => {
  const c = await start('audiobookshelf');
  try {
    await c.call('/sync/settings', { token: 'anna' });
    await c.call('/sync/settings', { token: 'anna' });
    assert.equal(c.asked.me, 1);
    await c.call('/sync/settings', { token: 'stranger' });
    await c.call('/sync/settings', { token: 'stranger' });
    assert.equal(c.asked.me, 3);
  } finally {
    await c.stop();
  }
});

test('an id with path characters cannot leave the data folder', async () => {
  const c = await start('audiobookshelf');
  try {
    const saved = await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: '{"a":1}' });
    assert.equal(saved.status, 200);
    const folders = await readdir(path.join(c.dataDir, 'users', 'audiobookshelf'));
    assert.equal(folders.length, 1);
    assert.match(folders[0], /^[0-9a-f]{40}$/);
  } finally {
    await c.stop();
  }
  assert.equal(userFolder('bookorbit', '42'), path.join('bookorbit', '42'));
});

test('only one JSON object is kept, and not a huge one', async () => {
  const c = await start('bookorbit');
  try {
    for (const body of ['not json', '[1,2]', '"text"', 'null']) {
      const res = await c.call('/sync/settings', { token: 'anna', method: 'PUT', body });
      assert.equal(res.status, 400, body);
    }
    const big = JSON.stringify({ pad: 'x'.repeat(4 * 1024 * 1024 + 10) });
    const res = await c.call('/sync/settings', { token: 'anna', method: 'PUT', body: big }).catch((e) => e);
    // The companion stops reading past its limit, which a client sees either
    // as the refusal or as the connection closing under it.
    if (res instanceof Response) assert.equal(res.status, 413);
    assert.equal((await c.call('/sync/settings', { token: 'anna' })).status, 404);
  } finally {
    await c.stop();
  }
});

test('with sync left out of the features, the sync address is not there', async () => {
  const c = await start('audiobookshelf', []);
  try {
    assert.deepEqual((await (await c.call('/capabilities')).json()).features, []);
    assert.equal((await c.call('/sync/settings', { token: 'anna' })).status, 404);
  } finally {
    await c.stop();
  }
});

test('the features setting', () => {
  const all = ['sync', 'ratings', 'rating-names', 'announcements', 'recommendations', 'notes', 'reading', 'together', 'series', 'podcasts'];
  assert.deepEqual(readFeatures(undefined), all);
  assert.deepEqual(readFeatures(''), all);
  assert.deepEqual(readFeatures('Sync, themes'), ['sync']);
  assert.deepEqual(readFeatures('ratings announcements'), ['ratings', 'announcements']);
  assert.deepEqual(readFeatures('none'), []);
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: only an admin of the server can switch a service, and the switch holds`, async () => {
    const c = await start(kind);
    try {
      assert.deepEqual(await (await c.call('/me', { token: 'anna' })).json(), { admin: true, features: ['sync'] });
      assert.deepEqual(await (await c.call('/me', { token: 'ben' })).json(), { admin: false, features: ['sync'] });

      assert.equal((await c.call('/admin/features')).status, 401);
      assert.equal((await c.call('/admin/features', { token: 'ben' })).status, 403);
      const refused = await c.call('/admin/features', { token: 'ben', method: 'PUT', body: '{"sync":false}' });
      assert.equal(refused.status, 403);
      assert.deepEqual((await (await c.call('/capabilities')).json()).features, ['sync']);

      const list = await (await c.call('/admin/features', { token: 'anna' })).json();
      assert.deepEqual(
        list.features.map((f) => f.id),
        kind === 'bookorbit' ? [...SOCIAL.filter((f) => f !== 'notes'), 'podcasts'] : SOCIAL,
        'BookOrbit keeps a note of its own and Audiobookshelf has podcasts, so neither is offered there',
      );
      assert.deepEqual(syncOf(list), { id: 'sync', on: true, allowed: true });
      assert.deepEqual(list.features.find((f) => f.id === 'ratings'), { id: 'ratings', on: false, allowed: false },
        'a service that shows people each other\'s things starts off');

      await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: '{"a":1}' });
      const off = await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"sync":false,"made-up":true}' });
      assert.deepEqual(syncOf(await off.json()), { id: 'sync', on: false, allowed: true });
      assert.deepEqual((await (await c.call('/capabilities')).json()).features, []);
      assert.equal((await c.call('/sync/settings', { token: 'ben' })).status, 404);

      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"sync":true}' });
      const kept = await c.call('/sync/settings', { token: 'ben' });
      assert.deepEqual(await kept.json(), { a: 1 }, 'switching a service off does not throw away what was saved');
    } finally {
      await c.stop();
    }
  });
}

test('a service the container leaves out stays off whatever an admin picks', async () => {
  const c = await start('audiobookshelf', []);
  try {
    const list = await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"sync":true}' });
    assert.deepEqual(syncOf(await list.json()), { id: 'sync', on: true, allowed: false });
    assert.deepEqual((await (await c.call('/capabilities')).json()).features, []);
  } finally {
    await c.stop();
  }
});

test('rating values are kept in quarter steps from a quarter to five', () => {
  assert.equal(ratingValue(4.25), 4.25);
  assert.equal(ratingValue(4.3), 4.25);
  assert.equal(ratingValue(4.4), 4.5);
  assert.equal(ratingValue(5), 5);
  assert.equal(ratingValue(0.25), 0.25);
  assert.equal(ratingValue(0.1), null);
  assert.equal(ratingValue(0), null);
  assert.equal(ratingValue(5.2), null);
  assert.equal(ratingValue('4'), null);
  assert.equal(ratingValue(NaN), null);
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: ratings are off until an admin turns them on, then everyone sees them`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      assert.equal((await c.call('/ratings', { token: 'anna' })).status, 404);
      assert.equal((await c.call('/ratings/item?id=book-1', { token: 'anna' })).status, 404);
      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
      assert.equal((await c.call('/ratings')).status, 401);

      const none = await json(await c.call('/ratings/item?id=book-1', { token: 'anna' }));
      assert.deepEqual(none, { id: 'book-1', names: true, admin: true, average: null, count: 0, mine: null, mineAt: null, latestAt: 0, mineText: '', ratings: [] });

      const first = await c.call('/ratings/item?id=book-1', {
        token: 'anna',
        method: 'PUT',
        body: JSON.stringify({ value: 4.3, title: 'A Book', author: 'Someone' }),
      });
      assert.equal(first.status, 200);
      assert.equal((await json(first)).mine, 4.25);
      await c.call('/ratings/item?id=book-1', { token: 'ben', method: 'PUT', body: '{"value":3}' });

      const seenByBen = await json(await c.call('/ratings/item?id=book-1', { token: 'ben' }));
      assert.equal(seenByBen.average, 3.63);
      assert.equal(seenByBen.count, 2);
      assert.equal(seenByBen.mine, 3);
      assert.deepEqual(
        seenByBen.ratings.map((r) => [r.name, r.value, r.mine]).sort(),
        [['anna', 4.25, false], ['ben', 3, true]],
      );

      const all = await json(await c.call('/ratings', { token: 'anna' }));
      assert.equal(all.names, true);
      assert.equal(all.items.length, 1);
      assert.deepEqual(
        { ...all.items[0], mineAt: 0, latestAt: 0 },
        { id: 'book-1', title: 'A Book', author: 'Someone', average: 3.63, count: 2, mine: 4.25, mineAt: 0, latestAt: 0 },
      );

      // A second rating from the same person replaces the first.
      await c.call('/ratings/item?id=book-1', { token: 'ben', method: 'PUT', body: '{"value":5}' });
      assert.equal((await json(await c.call('/ratings/item?id=book-1', { token: 'ben' }))).count, 2);

      const cleared = await json(await c.call('/ratings/item?id=book-1', { token: 'ben', method: 'DELETE' }));
      assert.equal(cleared.count, 1);
      assert.equal(cleared.mine, null);
      await c.call('/ratings/item?id=book-1', { token: 'anna', method: 'DELETE' });
      assert.deepEqual((await json(await c.call('/ratings', { token: 'anna' }))).items, []);
    } finally {
      await c.stop();
    }
  });
}

test('with names hidden, a book shows its average and your own rating only', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true,"rating-names":false}' });
    await c.call('/ratings/item?id=b', { token: 'anna', method: 'PUT', body: '{"value":2}' });
    await c.call('/ratings/item?id=b', { token: 'ben', method: 'PUT', body: '{"value":4}' });
    const seen = await json(await c.call('/ratings/item?id=b', { token: 'ben' }));
    assert.equal(seen.names, false);
    assert.equal(seen.average, 3);
    assert.equal(seen.mine, 4);
    assert.deepEqual(seen.ratings, []);
    assert.equal(JSON.stringify(seen).includes('anna'), false);
    assert.equal((await json(await c.call('/ratings', { token: 'ben' }))).names, false);
  } finally {
    await c.stop();
  }
});

test('a rating has to be a real one, for a real book id', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
    const put = (id, body) => c.call(`/ratings/item?id=${encodeURIComponent(id)}`, { token: 'anna', method: 'PUT', body });
    assert.equal((await put('b', '{"value":9}')).status, 400);
    assert.equal((await put('b', '{"value":"5"}')).status, 400);
    assert.equal((await put('b', 'nope')).status, 400);
    assert.equal((await put('', '{"value":4}')).status, 400);
    assert.equal((await put('__proto__', '{"value":4}')).status, 400);
    assert.equal((await put('constructor', '{"value":4}')).status, 400);
    assert.equal((await put('x'.repeat(201), '{"value":4}')).status, 400);
    assert.equal((await put('b', JSON.stringify({ value: 4, title: 'x'.repeat(70000) }))).status, 413);
    assert.equal((await c.call('/ratings/item?id=b', { token: 'stranger', method: 'PUT', body: '{"value":4}' })).status, 401);
    assert.deepEqual((await json(await c.call('/ratings', { token: 'anna' }))).items, []);
  } finally {
    await c.stop();
  }
});

test('ratings are still there after the companion restarts', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
    await c.call('/ratings/item?id=b', { token: 'anna', method: 'PUT', body: '{"value":4.75,"title":"Kept"}' });
    const again = await c.restart();
    const seen = await json(await again('/ratings', { token: 'anna' }));
    assert.equal(seen.items[0].mine, 4.75);
    assert.equal(seen.items[0].title, 'Kept');
  } finally {
    await c.stop();
  }
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: an admin posts an announcement and each person sees it until they have read it`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      assert.deepEqual((await json(await c.call('/announcements', { token: 'ben' }))).items, []);
      assert.equal((await c.call('/announcements')).status, 401);
      const refused = await c.call('/admin/announcements', { token: 'ben', method: 'POST', body: '{"text":"hi"}' });
      assert.equal(refused.status, 403);
      assert.equal((await c.call('/admin/announcements', { token: 'anna', method: 'POST', body: '{"text":"  "}' })).status, 400);
      const long = JSON.stringify({ text: 'x'.repeat(1001) });
      assert.equal((await c.call('/admin/announcements', { token: 'anna', method: 'POST', body: long })).status, 400);

      const posted = await json(await c.call('/admin/announcements', {
        token: 'anna',
        method: 'POST',
        body: JSON.stringify({ text: ' Server is moving on Friday. ' }),
      }));
      assert.equal(posted.items.length, 1);
      assert.equal(posted.items[0].text, 'Server is moving on Friday.');
      assert.equal(posted.items[0].by, 'anna');
      assert.equal(posted.items[0].seen, true, 'whoever wrote it has read it');
      const id = posted.items[0].id;

      const forBen = await json(await c.call('/announcements', { token: 'ben' }));
      assert.equal(forBen.items[0].seen, false);
      await c.call('/announcements/seen', { token: 'ben', method: 'POST', body: JSON.stringify({ ids: [id, 'made-up'] }) });
      assert.equal((await json(await c.call('/announcements', { token: 'ben' }))).items[0].seen, true);

      assert.equal((await c.call(`/admin/announcements?id=${id}`, { token: 'ben', method: 'DELETE' })).status, 403);
      const gone = await json(await c.call(`/admin/announcements?id=${id}`, { token: 'anna', method: 'DELETE' }));
      assert.deepEqual(gone.items, []);
      assert.deepEqual((await json(await c.call('/announcements', { token: 'ben' }))).items, []);

      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"announcements":false}' });
      assert.equal((await c.call('/announcements', { token: 'ben' })).status, 404);
    } finally {
      await c.stop();
    }
  });
}

test('a review goes with the stars, survives a change of stars, and an admin can take one down', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
    const put = (token, body) => c.call('/ratings/item?id=b1', { token, method: 'PUT', body: JSON.stringify(body) });
    const get = async (token) => json(await c.call('/ratings/item?id=b1', { token }));

    assert.equal((await put('ben', { value: 4, text: 7 })).status, 400);
    assert.equal((await put('ben', { value: 4, text: 'x'.repeat(5001) })).status, 400);
    const first = await json(await put('ben', { value: 4, text: '  Loved the ending.\nSlow start.  ' }));
    assert.equal(first.mineText, 'Loved the ending.\nSlow start.');
    assert.equal(first.admin, false);

    // New stars alone leave the words where they were.
    assert.equal((await json(await put('ben', { value: 4.5 }))).mineText, 'Loved the ending.\nSlow start.');

    const forCara = await get('cara');
    assert.equal(forCara.ratings[0].text, 'Loved the ending.\nSlow start.');
    assert.equal('who' in forCara.ratings[0], false, 'only an admin is told whose it is');

    const forAnna = await get('anna');
    const who = forAnna.ratings[0].who;
    assert.ok(who);
    const del = (token) => c.call(`/admin/ratings/review?id=b1&who=${encodeURIComponent(who)}`, { token, method: 'DELETE' });
    assert.equal((await del('cara')).status, 403);
    const after = await json(await del('anna'));
    assert.equal(after.ratings[0].text, '');
    assert.equal(after.ratings[0].value, 4.5, 'the stars stay');

    // Empty text takes your own away, and with names off nobody else's shows.
    await put('ben', { value: 4.5, text: 'Second go.' });
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"rating-names":false}' });
    assert.deepEqual((await get('cara')).ratings, []);
    assert.equal((await get('ben')).mineText, 'Second go.');
    assert.equal((await json(await put('ben', { value: 4.5, text: '' }))).mineText, '');
  } finally {
    await c.stop();
  }
});

test('a private note is kept for one person and one book, and nobody else gets it', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    const put = (token, id, body) => c.call(`/notes/item?id=${id}`, { token, method: 'PUT', body: JSON.stringify(body) });
    const get = async (token, id) => json(await c.call(`/notes/item?id=${id}`, { token }));
    assert.equal((await c.call('/notes/item?id=b1')).status, 401);
    assert.equal((await c.call('/notes/item', { token: 'ben' })).status, 400);
    assert.equal((await put('ben', '__proto__', { text: 'x' })).status, 400);
    assert.equal((await put('ben', 'b1', { text: 'x'.repeat(10001) })).status, 400);
    assert.equal((await put('ben', 'b1', {})).status, 400);
    assert.deepEqual(await get('ben', 'b1'), { id: 'b1', text: '', at: null });

    assert.equal((await json(await put('ben', 'b1', { text: ' Lent to Sam. ' }))).text, 'Lent to Sam.');
    assert.equal((await get('ben', 'b1')).text, 'Lent to Sam.');
    assert.equal((await get('ben', 'b2')).text, '');
    assert.equal((await get('anna', 'b1')).text, '', 'not even an admin');
    assert.equal((await get('cara', 'b1')).text, '');

    const again = await c.restart();
    assert.equal((await json(await again('/notes/item?id=b1', { token: 'ben' }))).text, 'Lent to Sam.');
    assert.equal((await json(await put('ben', 'b1', { text: '' }))).text, '');

    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"notes":false}' });
    assert.equal((await c.call('/notes/item?id=b1', { token: 'ben' })).status, 404);
  } finally {
    await c.stop();
  }
});

test('private notes are not offered on BookOrbit, which keeps its own', async () => {
  const c = await start('bookorbit', SOCIAL);
  try {
    assert.equal((await json(await c.call('/capabilities'))).features.includes('notes'), false);
    assert.equal((await c.call('/notes/item?id=b1', { token: 'ben' })).status, 404);
    // Even an admin asking for it does not bring it back.
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"notes":true}' });
    assert.equal((await c.call('/notes/item?id=b1', { token: 'ben' })).status, 404);
  } finally {
    await c.stop();
  }
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: only people who chose to share show what they are reading, and leaving takes it all out`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      const put = (token, body) => c.call('/reading/mine', { token, method: 'PUT', body: JSON.stringify(body) });
      const all = async (token) => json(await c.call('/reading', { token }));
      const onBook = async (token, id) => (await json(await c.call(`/reading/item?id=${id}`, { token }))).people;
      assert.equal((await c.call('/reading')).status, 401);
      assert.deepEqual(await json(await c.call('/reading/mine', { token: 'ben' })), { sharing: false, items: [] });
      assert.deepEqual(await all('ben'), { sharing: false, people: [] });

      assert.equal((await put('ben', {})).status, 400);
      assert.equal((await put('ben', { sharing: true, items: [{ id: 'b1', progress: 2 }] })).status, 400);
      assert.equal((await put('ben', { sharing: true, items: [{ id: '__proto__', progress: 0.1 }] })).status, 400);
      assert.equal((await put('ben', { sharing: true, items: Array.from({ length: 31 }, (_, i) => ({ id: `b${i}`, progress: 0.1 })) })).status, 400);

      const mine = await json(await put('ben', {
        sharing: true,
        items: [
          { id: 'b1', title: 'A Book', author: 'Someone', progress: 0.4267, at: Date.now() - 1000 },
          { id: 'b2', title: 'Old One', progress: 1, finished: true, at: Date.now() - 5000 },
          { id: 'b3', title: 'Long Ago', progress: 0.2, at: Date.now() - 61 * 24 * 60 * 60 * 1000 },
        ],
      }));
      assert.equal(mine.sharing, true);
      assert.equal(mine.items.length, 3);

      // Cara has not chosen to share, and still sees who has.
      const forCara = await all('cara');
      assert.equal(forCara.sharing, false);
      assert.deepEqual(forCara.people.map((p) => [p.name, p.me, p.items.map((b) => [b.id, b.progress, b.finished])]), [
        ['ben', false, [['b1', 0.427, false], ['b2', 1, true]]],
      ], 'a book not touched in two months is left out');
      assert.deepEqual((await onBook('cara', 'b1')).map((p) => [p.name, p.progress, p.finished]), [['ben', 0.427, false]]);

      // Where they are in the audio and the chapter come along when sent.
      await put('ben', { sharing: true, items: [
        { id: 'b1', title: 'A Book', progress: 0.4267, position: 5400.4, chapter: ' Chapter 12 ', at: Date.now() - 1000 },
        { id: 'b2', title: 'Old One', progress: 1, finished: true, position: -5, at: Date.now() - 5000 },
        { id: 'b3', title: 'Long Ago', progress: 0.2, at: Date.now() - 61 * 24 * 60 * 60 * 1000 },
      ] });
      assert.deepEqual((await onBook('cara', 'b1')).map((p) => [p.position, p.chapter]), [[5400, 'Chapter 12']]);
      assert.deepEqual((await all('cara')).people[0].items.map((b) => [b.position, b.chapter]), [[5400, 'Chapter 12'], [null, '']]);

      // Anna shares too, more recently. Cara pins ben, and he goes to the top
      // of her list and nobody else's.
      await put('anna', { sharing: true, items: [{ id: 'b1', progress: 0.9 }] });
      assert.deepEqual((await all('cara')).people.map((p) => [p.name, p.pinned]), [['anna', false], ['ben', false]]);
      const benId = (await all('cara')).people[1].id;
      const pin = (token, body) => c.call('/reading', { token, method: 'PUT', body: JSON.stringify(body) });
      assert.equal((await pin('cara', { id: 'nobody', pinned: true })).status, 400);
      assert.equal((await pin('cara', { id: benId })).status, 400);
      const pinnedNow = await json(await pin('cara', { id: benId, pinned: true }));
      assert.deepEqual(pinnedNow.people.map((p) => [p.name, p.pinned]), [['ben', true], ['anna', false]]);
      assert.deepEqual((await onBook('cara', 'b1')).map((p) => [p.name, p.pinned]), [['ben', true], ['anna', false]]);
      assert.deepEqual((await all('anna')).people.map((p) => p.pinned), [false, false]);
      assert.deepEqual((await json(await pin('cara', { id: benId, pinned: false }))).people.map((p) => p.pinned), [false, false]);
      await put('anna', { sharing: false });
      await put('ben', { sharing: true, items: [
        { id: 'b1', title: 'A Book', author: 'Someone', progress: 0.4267, at: Date.now() - 1000 },
        { id: 'b2', title: 'Old One', progress: 1, finished: true, at: Date.now() - 5000 },
        { id: 'b3', title: 'Long Ago', progress: 0.2, at: Date.now() - 61 * 24 * 60 * 60 * 1000 },
      ] });
      assert.deepEqual(await onBook('cara', 'b3'), []);
      assert.deepEqual(await onBook('cara', 'b9'), []);
      assert.equal((await onBook('ben', 'b1'))[0].me, true);

      // Sharing again without a list keeps what was there; a new list replaces it.
      assert.equal((await json(await put('ben', { sharing: true }))).items.length, 3);
      assert.deepEqual((await json(await put('ben', { sharing: true, items: [{ id: 'b1', progress: 0.5 }] }))).items.map((b) => b.id), ['b1']);

      const again = await c.restart();
      assert.equal((await json(await again('/reading', { token: 'cara' }))).people[0].items[0].progress, 0.5);

      // Leaving takes everything of theirs out.
      assert.deepEqual(await json(await put('ben', { sharing: false })), { sharing: false, items: [] });
      assert.deepEqual((await all('cara')).people, []);
      assert.deepEqual(await onBook('cara', 'b1'), []);

      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"reading":false}' });
      assert.equal((await c.call('/reading', { token: 'ben' })).status, 404);
    } finally {
      await c.stop();
    }
  });
}

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: a book recommended to chosen people reaches them, and each can clear their own`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      assert.equal((await c.call('/recommendations', { token: 'ben' })).status, 404, 'off until an admin says so');
      assert.equal((await c.call('/people', { token: 'ben' })).status, 404);
      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"recommendations":true}' });
      await c.call('/recommendations', { token: 'cara' });

      const people = (await json(await c.call('/people', { token: 'ben' }))).items;
      assert.deepEqual(people.map((p) => p.name), ['anna', 'cara'], 'everyone but yourself');
      const [anna, cara] = people.map((p) => p.id);
      const send = (token, body) => c.call('/recommendations', { token, method: 'POST', body: JSON.stringify(body) });
      const list = async (token) => json(await c.call('/recommendations', { token }));

      assert.equal((await send('ben', { item: 'b1', to: [] })).status, 400);
      assert.equal((await send('ben', { item: 'b1', to: ['nobody'] })).status, 400);
      assert.equal((await send('ben', { item: '', to: [cara] })).status, 400);
      assert.equal((await send('ben', { item: 'b1', to: [cara], note: 'x'.repeat(501) })).status, 400);

      const sent = await json(await send('ben', { item: 'b1', title: 'A Book', author: 'Someone', to: [cara], note: ' You will love it. ' }));
      assert.deepEqual(sent.sent.map((r) => [r.title, r.to, r.note]), [['A Book', ['cara'], 'You will love it.']]);
      assert.deepEqual(sent.received, []);
      const id = sent.sent[0].id;

      const forCara = await list('cara');
      assert.deepEqual(forCara.received.map((r) => [r.item, r.title, r.from, r.note, r.seen]), [
        ['b1', 'A Book', 'ben', 'You will love it.', false],
      ]);
      assert.deepEqual((await list('anna')).received, [], 'nobody it was not for');

      // Marked read by the person it was for, and by nobody else.
      await c.call('/recommendations/seen', { token: 'anna', method: 'POST', body: JSON.stringify({ ids: [id] }) });
      assert.equal((await list('cara')).received[0].seen, false);
      await c.call('/recommendations/seen', { token: 'cara', method: 'POST', body: JSON.stringify({ ids: [id] }) });
      assert.equal((await list('cara')).received[0].seen, true);

      // The same book again adds people to the one sent. Cara does not get it twice.
      const more = await json(await send('ben', { item: 'b1', to: [cara, anna] }));
      assert.equal(more.sent.length, 1);
      assert.deepEqual(more.sent[0].to, ['cara', 'anna']);
      assert.equal(more.sent[0].note, 'You will love it.');
      assert.equal((await list('cara')).received[0].seen, true);
      assert.equal((await list('anna')).received[0].seen, false);

      // Clearing your own leaves it for the others, and it holds after a restart.
      const cleared = await json(await c.call(`/recommendations?id=${id}`, { token: 'cara', method: 'DELETE' }));
      assert.deepEqual(cleared.received, []);
      const again = await c.restart();
      assert.equal((await json(await again('/recommendations', { token: 'anna' }))).received.length, 1);
      assert.deepEqual((await json(await again('/recommendations', { token: 'ben' }))).sent[0].to, ['anna']);

      // Whoever sent it takes it back for everyone.
      await c.call(`/recommendations?id=${id}`, { token: 'ben', method: 'DELETE' });
      assert.deepEqual((await list('anna')).received, []);
      assert.deepEqual((await list('ben')).sent, []);
    } finally {
      await c.stop();
    }
  });
}

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: a note for chosen people reaches them and nobody else`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      const post = (body) => c.call('/admin/announcements', { token: 'anna', method: 'POST', body: JSON.stringify(body) });
      // Only people who have used Absorb with the server can be picked.
      assert.equal((await c.call('/admin/people', { token: 'ben' })).status, 403);
      await c.call('/announcements', { token: 'ben' });
      await c.call('/announcements', { token: 'cara' });
      const people = (await json(await c.call('/admin/people', { token: 'anna' }))).items;
      assert.deepEqual(people.map((p) => [p.name, p.me]), [['anna', true], ['ben', false], ['cara', false]]);
      const ben = people[1].id;

      assert.equal((await post({ text: 'hi', to: [] })).status, 400, 'an empty list is not everyone');
      assert.equal((await post({ text: 'hi', to: 'ben' })).status, 400);
      assert.equal((await post({ text: 'hi', to: [ben, 'someone-else'] })).status, 400);
      assert.equal((await post({ text: 'hi', to: ['__proto__'] })).status, 400);

      const posted = await json(await post({ text: 'Your book is in.', to: [ben, ben] }));
      assert.deepEqual(posted.items[0].to, [{ id: ben, name: 'ben' }]);
      const id = posted.items[0].id;
      await post({ text: 'For all.' });

      const texts = async (token) => (await json(await c.call('/announcements', { token }))).items.map((a) => a.text);
      assert.deepEqual(await texts('ben'), ['For all.', 'Your book is in.']);
      assert.deepEqual(await texts('cara'), ['For all.']);
      assert.deepEqual(await texts('anna'), ['For all.'], 'not even the admin gets it as their own note');
      assert.equal('to' in (await json(await c.call('/announcements', { token: 'ben' }))).items[0], false);

      // Someone it was not for cannot mark it read, or learn that it exists.
      const cara = await json(await c.call('/announcements/seen', {
        token: 'cara', method: 'POST', body: JSON.stringify({ ids: [id] }),
      }));
      assert.deepEqual(cara.items.map((a) => a.text), ['For all.']);

      // Admins still see every note, with who it is for, to take it down.
      assert.equal((await c.call('/admin/announcements', { token: 'ben' })).status, 403);
      const all = (await json(await c.call('/admin/announcements', { token: 'anna' }))).items;
      assert.deepEqual(all.map((a) => [a.text, a.to && a.to.map((p) => p.name)]), [
        ['For all.', null],
        ['Your book is in.', ['ben']],
      ]);

      // And it holds after a restart.
      const again = await c.restart();
      const later = await json(await again('/announcements', { token: 'cara' }));
      assert.deepEqual(later.items.map((a) => a.text), ['For all.']);
    } finally {
      await c.stop();
    }
  });
}

test('notes posted in the same instant show the later one first', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  const clock = Date.now;
  try {
    const post = (text) => c.call('/admin/announcements', { token: 'anna', method: 'POST', body: JSON.stringify({ text }) });
    const instant = clock();
    Date.now = () => instant;
    try {
      assert.equal((await post('First.')).status, 200);
      assert.equal((await post('Second.')).status, 200);
    } finally {
      Date.now = clock;
    }
    const mine = (await json(await c.call('/announcements', { token: 'ben' }))).items;
    assert.equal(mine[0].at, mine[1].at);
    assert.deepEqual(mine.map((a) => a.text), ['Second.', 'First.']);
    const all = (await json(await c.call('/admin/announcements', { token: 'anna' }))).items;
    assert.deepEqual(all.map((a) => a.text), ['Second.', 'First.']);
  } finally {
    Date.now = clock;
    await c.stop();
  }
});

test('only the newest twenty announcements are kept', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    for (let i = 1; i <= 22; i++) {
      await c.call('/admin/announcements', { token: 'anna', method: 'POST', body: JSON.stringify({ text: `note ${i}` }) });
    }
    const items = (await json(await c.call('/announcements', { token: 'ben' }))).items;
    assert.equal(items.length, 20);
    assert.equal(items.some((a) => a.text === 'note 1' || a.text === 'note 2'), false);
    assert.equal(items.some((a) => a.text === 'note 22'), true);
  } finally {
    await c.stop();
  }
});

// A raw request, for what fetch hides: what came back, and whether the
// companion closed the line.
function rawRequest(port, head, body, { waitMs = 3000 } = {}) {
  return new Promise((done) => {
    const socket = net.connect(port, '127.0.0.1');
    const got = [];
    let closed = false;
    const timer = setTimeout(() => {
      socket.destroy();
      done({ text: Buffer.concat(got).toString('latin1'), closed });
    }, waitMs);
    socket.on('data', (d) => got.push(d));
    socket.on('error', () => {});
    socket.on('close', () => {
      closed = true;
      clearTimeout(timer);
      done({ text: Buffer.concat(got).toString('latin1'), closed });
    });
    socket.write(head);
    if (body) socket.write(body);
  });
}

test('standing alone, the companion has limits on receiving a request, but not on answering it', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-companion-'));
  const fake = fakeServer('audiobookshelf');
  const slow = fake.fetchFn;
  // The server takes longer to say who someone is than the request timeout.
  const fetchFn = async (url, init) => {
    if (new URL(url).pathname === '/api/me') await new Promise((r) => setTimeout(r, 1200));
    return slow(url, init);
  };
  const server = limitServer(createCompanion({ serverUrl: 'http://books.example', dataDir, features: ['sync'], fetchFn, log: () => {} }));
  try {
    assert.equal(server.requestTimeout, 120000);
    assert.equal(server.headersTimeout, 20000);
    assert.equal(server.maxConnections, 512);
    server.requestTimeout = 500;
    server.headersTimeout = 400;
    server.connectionsCheckingInterval = 100;
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    const answer = await rawRequest(port, 'GET /sync/settings HTTP/1.1\r\nhost: x\r\nauthorization: Bearer anna\r\nconnection: close\r\n\r\n', undefined, { waitMs: 15000 });
    assert.match(answer.text, /^HTTP\/1\.1 404 /, answer.text);
    // A body that dribbles in past the timeout is cut off.
    const dribble = await new Promise((done) => {
      const socket = net.connect(port, '127.0.0.1');
      let text = '';
      socket.write('PUT /sync/settings HTTP/1.1\r\nhost: x\r\nauthorization: Bearer anna\r\ncontent-length: 100\r\n\r\n');
      const drip = setInterval(() => socket.write('x'), 100);
      socket.on('data', (d) => (text += d));
      socket.on('error', () => {});
      socket.on('close', () => {
        clearInterval(drip);
        done(text);
      });
      setTimeout(() => socket.destroy(), 15000);
    });
    assert.match(dribble, /^HTTP\/1\.1 408 /, dribble);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a body too large is refused, and the rest of it is not waited for', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-companion-'));
  const fake = fakeServer('audiobookshelf');
  const server = createCompanion({ serverUrl: 'http://books.example', dataDir, features: ['sync'], fetchFn: fake.fetchFn, log: () => {} });
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    const most = 4 * 1024 * 1024;
    // Says more is coming than it ever sends, past the limit.
    const answer = await rawRequest(
      port,
      `PUT /sync/settings HTTP/1.1\r\nhost: x\r\nauthorization: Bearer anna\r\ncontent-length: ${most + 1024 * 1024}\r\n\r\n`,
      Buffer.alloc(most + 64 * 1024, 'x'),
    );
    assert.match(answer.text, /^HTTP\/1\.1 413 /, answer.text.slice(0, 200));
    assert.match(answer.text, /more than the companion keeps/);
    assert.equal(answer.closed, true, 'the companion closed the line');
    // A body within the limit still goes through on a line kept open.
    const fine = await fetch(`http://127.0.0.1:${port}/sync/settings`, { method: 'PUT', body: '{"a":1}', headers: { authorization: 'Bearer anna' } });
    assert.equal(fine.status, 200);
    assert.notEqual(fine.headers.get('connection'), 'close');
  } finally {
    await new Promise((done) => server.close(done));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a sign-in is remembered by every header the server is handed, not by the token alone', async () => {
  const c = await start('audiobookshelf');
  try {
    // The server takes its own cookie when the header is not a bearer token.
    c.routes['/api/me'] = (init) => {
      c.asked.me++;
      if ((init.headers.cookie || '').includes('access_token=admin-cookie')) return c.reply(200, { id: 'usr_anna', username: 'anna', type: 'admin' });
      const who = c.people[init.headers.authorization];
      return who ? c.reply(200, who) : c.reply(401, { error: 'no' });
    };
    const first = await c.call('/me', { headers: { authorization: 'Basic x', cookie: 'access_token=admin-cookie' } });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).admin, true);
    const second = await c.call('/me', { headers: { authorization: 'Basic x' } });
    assert.equal(second.status, 401);

    // The scheme in any case, and extra spacing after it, is the same sign-in.
    c.asked.me = 0;
    for (const authorization of ['Bearer anna', 'bearer anna', 'Bearer   anna', 'BEARER anna']) {
      assert.equal((await c.call('/me', { headers: { authorization } })).status, 200, authorization);
    }
    assert.equal(c.asked.me, 1);
  } finally {
    await c.stop();
  }
});

test('with the sign-ins remembered full, the oldest one goes, not all of them', async () => {
  const c = await start('audiobookshelf', ['sync'], { userCacheMax: 3 });
  try {
    c.people['Bearer dan'] = { id: 'usr_dan', username: 'dan', type: 'user' };
    for (const token of ['anna', 'ben', 'cara', 'dan']) assert.equal((await c.call('/me', { token })).status, 200);
    assert.equal(c.asked.me, 4);
    await c.call('/me', { token: 'ben' });
    await c.call('/me', { token: 'dan' });
    assert.equal(c.asked.me, 4, 'the newer ones are still remembered');
    await c.call('/me', { token: 'anna' });
    assert.equal(c.asked.me, 5, 'the oldest one was let go');
  } finally {
    await c.stop();
  }
});

test('a server that does not answer is asked once for everyone waiting, then not again for a few seconds', async () => {
  let asked = 0;
  const fetchFn = async (url) => {
    if (new URL(url).pathname === '/api/v1/auth/login-options') asked++;
    await new Promise((r) => setTimeout(r, 50));
    throw new Error('connection refused');
  };
  const c = await start('audiobookshelf', ['sync'], { fetchFn, kindRetryMs: 1000 });
  try {
    const all = await Promise.all(Array.from({ length: 5 }, () => c.call('/me', { token: 'anna' })));
    assert.deepEqual(all.map((r) => r.status), [502, 502, 502, 502, 502]);
    assert.equal(asked, 1);
    assert.equal((await c.call('/me', { token: 'anna' })).status, 502);
    assert.equal((await c.call('/capabilities')).status, 200);
    assert.equal(asked, 1, 'a failure is remembered for a while');
    await new Promise((r) => setTimeout(r, 1100));
    await c.call('/me', { token: 'anna' });
    assert.equal(asked, 2, 'and then asked again');
  } finally {
    await c.stop();
  }
});

test('bookorbit: after many refused API keys, new ones wait a minute, and known ones go on working', async () => {
  const c = await start('bookorbit', ['sync'], { keysRefusedMs: 1500 });
  try {
    const good = `bok_${'g'.repeat(40)}`;
    c.people[`Bearer ${good}`] = c.people['Bearer anna'];
    assert.equal((await c.call('/me', { token: good })).status, 200);
    assert.equal((await c.call('/me', { token: 'ben' })).status, 200);
    c.asked.me = 0;
    const junk = (i) => `bok_${String(i).padStart(40, 'j')}`;
    const refused = await Promise.all(Array.from({ length: 20 }, (_, i) => c.call('/me', { token: junk(i) })));
    assert.ok(refused.every((r) => r.status === 401));
    assert.equal(c.asked.me, 20);
    const held = await c.call('/me', { token: junk(99) });
    assert.equal(held.status, 429);
    assert.match((await held.json()).error, /Try again in a minute/);
    assert.equal(c.asked.me, 20, 'the server was not asked about it');
    // Known keys and sign-ins carry on, even where an admin is asked about every time.
    assert.equal((await c.call('/me', { token: good })).status, 200);
    assert.equal((await c.call('/admin/logs', { token: good })).status, 200);
    assert.equal((await c.call('/me', { token: 'ben' })).status, 200);
    // A sign-in that is not a key is still asked about.
    assert.equal((await c.call('/me', { token: 'cara' })).status, 200);
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal((await c.call('/me', { token: junk(99) })).status, 401, 'asked again once the minute is over');
  } finally {
    await c.stop();
  }
});

test('a book taken off the scan for everyone asks the server whether this is still an admin, and keeps only what the page shows', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"series":true}' });
    const take = (body) => c.call('/series/removed', { token: 'anna', method: 'PUT', body: JSON.stringify({ library: 'lib1', removed: true, ...body }) });
    const book = {
      title: ' First ', subtitle: 'Sub', authors: 'Ann', narrators: 'Ned', releaseDate: '2027-01-05', coverUrl: 'http://img.example/a.jpg',
      publisherSummary: 'p'.repeat(6000), sequence: '1', sort: '1', runtimeMinutes: 600, rating: 4.5, numRatings: 12, allAsins: ['B1', 'B1X', 7, 'a|b'],
      _owned: false, _new: true, extra: 'x'.repeat(5000), nested: { deep: true }, asin: 'NOTTHIS',
    };
    let r = await take({ asin: 'B1', entry: { book, seriesId: 's1', seriesName: 'Saga', from: 'upcoming' } });
    assert.equal(r.status, 200);
    const [kept] = (await r.json()).removed;
    assert.equal(kept.everyone, true);
    assert.deepEqual(Object.keys(kept.book).sort(), ['_owned', 'allAsins', 'asin', 'authors', 'coverUrl', 'narrators', 'numRatings', 'publisherSummary', 'rating', 'releaseDate', 'runtimeMinutes', 'sequence', 'sort', 'subtitle', 'title']);
    assert.equal(kept.book.asin, 'B1');
    assert.equal(kept.book.title, 'First');
    assert.equal(kept.book.publisherSummary.length, 5000);
    assert.deepEqual(kept.book.allAsins, ['B1', 'B1X']);

    // Anna stops being an admin on the server while the companion still
    // remembers her as one.
    c.people['Bearer anna'] = { id: 'usr_anna', username: 'anna', type: 'user', permissions: { accessAllLibraries: true } };
    r = await take({ asin: 'B2', entry: { book: { title: 'Second' } } });
    assert.equal(r.status, 200);
    const saved = JSON.parse(await readFile(path.join(c.dataDir, 'series-removed.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.everyone), ['B1']);
    assert.deepEqual(Object.keys(saved.by[userFolder('audiobookshelf', 'usr_anna')]), ['B2']);
  } finally {
    await c.stop();
  }
});

test('one person can only add so many ratings and notes, but can still change and take back their own', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
    const ben = userFolder('audiobookshelf', '../../etc');
    const items = {};
    const mine = {};
    for (let i = 0; i < 10000; i++) {
      items[`b${i}`] = { title: '', author: '', by: { [ben]: { v: 3, at: 1, name: 'ben' } } };
      mine[`b${i}`] = { text: 'n', at: 1 };
    }
    await writeFile(path.join(c.dataDir, 'ratings.json'), JSON.stringify({ items }));
    await writeFile(path.join(c.dataDir, 'notes.json'), JSON.stringify({ by: { [ben]: mine } }));
    const call = await c.restart();
    const rate = (id, method = 'PUT') => call(`/ratings/item?id=${id}`, { token: 'ben', method, body: method === 'PUT' ? '{"value":4}' : undefined });
    const note = (id, text) => call(`/notes/item?id=${id}`, { token: 'ben', method: 'PUT', body: JSON.stringify({ text }) });

    let r = await rate('new1');
    assert.equal(r.status, 413);
    assert.match((await r.json()).error, /as many books as one person can rate/);
    assert.equal((await rate('b5')).status, 200);
    assert.equal((await rate('b5', 'DELETE')).status, 200);
    assert.equal((await rate('new1')).status, 200);
    assert.equal((await call('/ratings/item?id=new2', { token: 'anna', method: 'PUT', body: '{"value":5}' })).status, 200, 'others are not held back');

    r = await note('new1', 'hello');
    assert.equal(r.status, 413);
    assert.match((await r.json()).error, /as many notes as one person can keep/);
    assert.equal((await note('b5', 'changed')).status, 200);
    assert.equal((await note('b5', '')).status, 200);
    assert.equal((await note('new1', 'hello')).status, 200);
    assert.equal((await call(`/notes/item?id=${'x'.repeat(201)}`, { token: 'ben', method: 'PUT', body: '{"text":"a"}' })).status, 400);
  } finally {
    await c.stop();
  }
});

test('drafts left by a stop part way through a write are cleared at start, and nothing else', async () => {
  const c = await start('audiobookshelf');
  try {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const userDir = path.join(c.dataDir, 'users', 'audiobookshelf', 'usr_x');
    const showDir = path.join(c.dataDir, 'podcasts', 'show1');
    await mkdir(userDir, { recursive: true });
    await mkdir(showDir, { recursive: true });
    const left = [
      path.join(c.dataDir, 'ratings.json.123.1700000000000.tmp'),
      path.join(c.dataDir, 'config.json.9.1700000000000.0a1b2c3d.tmp'),
      path.join(userDir, 'settings.json.44.1700000000000.deadbeef.tmp'),
      path.join(showDir, 'cover.44.1700000000000.tmp'),
    ];
    const stays = [
      path.join(c.dataDir, 'notes.tmp'),
      path.join(c.dataDir, 'mine.backup.tmp'),
      path.join(c.dataDir, 'ratings.json.unreadable-1700000000000'),
      path.join(showDir, 'ep1.part'),
    ];
    const fresh = path.join(c.dataDir, 'people.json.1.2.abcdef01.tmp');
    for (const f of [...left, ...stays, fresh]) {
      await writeFile(f, 'x');
      if (f !== fresh) await utimes(f, old, old);
    }
    await c.restart();
    const exists = async (f) => readFile(f).then(() => true, () => false);
    const end = Date.now() + 3000;
    while (Date.now() < end && (await Promise.all(left.map(exists))).some(Boolean)) await new Promise((r) => setTimeout(r, 25));
    for (const f of left) assert.equal(await exists(f), false, f);
    for (const f of [...stays, fresh]) assert.equal(await exists(f), true, f);
  } finally {
    await c.stop();
  }
});

test('bookorbit: a key that can only read, or whose settings the server will not show, is not taken', async () => {
  const c = await start('bookorbit');
  try {
    const put = (token, body) => c.call('/admin/server-key', { token, method: 'PUT', body: JSON.stringify(body) });
    const codeOf = async (r) => [r.status, (await r.json()).code];
    const readKey = 'bok_readonlyadmin';
    c.people[`Bearer ${readKey}`] = c.people['Bearer anna'];
    c.grants[readKey] = { access: 'read' };
    assert.deepEqual(await codeOf(await put('anna', { key: readKey })), [400, 'read-only']);

    // The server says the key is an admin's, but the key itself has no admin access.
    const plainAdminKey = 'bok_plainadminkey';
    c.people[`Bearer ${plainAdminKey}`] = c.people['Bearer anna'];
    c.grants[plainAdminKey] = { admin: false };
    assert.deepEqual(await codeOf(await put('anna', { key: plainAdminKey })), [400, 'not-admin']);

    // Found by the id the app made it with, even beside another key ending the same way.
    const madeKey = 'bok_madebyapp1';
    c.people[`Bearer ${madeKey}`] = c.people['Bearer anna'];
    const twin = 'bok_otherone1';
    c.people[`Bearer ${twin}`] = c.people['Bearer anna'];
    c.grants[madeKey] = { id: 55, hint: 'app1' };
    c.grants[twin] = { id: 56, hint: 'app1', access: 'read' };
    assert.deepEqual(await codeOf(await put('anna', { key: madeKey })), [400, 'read-only'], 'two keys match and one only reads');
    const added = await put('anna', { key: madeKey, keyId: 55 });
    assert.equal(added.status, 200);
    assert.equal((await added.json()).keyId, '55');

    // A key the list does not have, and an admin signed in with a key of
    // their own, cannot be checked.
    c.grants[madeKey] = { revokedAt: '2026-01-01T00:00:00Z' };
    c.grants[twin] = { revokedAt: '2026-01-01T00:00:00Z' };
    assert.deepEqual(await codeOf(await put('anna', { key: madeKey })), [400, 'unconfirmed']);
    const goodKey = 'bok_goodadminkey';
    c.people[`Bearer ${goodKey}`] = c.people['Bearer anna'];
    assert.deepEqual(await codeOf(await put(goodKey, { key: goodKey })), [400, 'unconfirmed']);

    // Someone else's key is looked up among that person's keys.
    c.people['Bearer dan'] = { id: 10, username: 'dan', isSuperuser: true };
    const dansKey = 'bok_danskey1';
    c.people[`Bearer ${dansKey}`] = c.people['Bearer dan'];
    const before = c.asked.keyLists;
    const dans = await put('anna', { key: dansKey });
    assert.equal(dans.status, 200);
    assert.equal((await dans.json()).ownerId, '10');
    assert.equal(c.asked.keyLists, before + 1);

    // A list that fails, or a server that cannot be reached, keeps the old key.
    c.routes['/api/v1/api-keys'] = () => c.reply(500, {});
    assert.deepEqual(await codeOf(await put('anna', { key: goodKey })), [502, undefined]);
    c.routes['/api/v1/api-keys'] = () => {
      throw new Error('connect ECONNREFUSED');
    };
    assert.deepEqual(await codeOf(await put('anna', { key: goodKey })), [502, undefined]);
    c.routes['/api/v1/api-keys'] = () => c.reply(200, { not: 'a list' });
    assert.deepEqual(await codeOf(await put('anna', { key: goodKey })), [502, undefined]);
    assert.equal((await json(await c.call('/admin/server-key', { token: 'anna' }))).ownerId, '10');
  } finally {
    await c.stop();
  }
});

test('audiobookshelf: a key is taken without asking for a list of keys, since every key there is its owner', async () => {
  const c = await start('audiobookshelf');
  try {
    const key = `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
    c.people[`Bearer ${key}`] = c.people['Bearer anna'];
    const r = await c.call('/admin/server-key', { token: 'anna', method: 'PUT', body: JSON.stringify({ key }) });
    assert.equal(r.status, 200);
    assert.equal(c.asked.keyLists, 0);
  } finally {
    await c.stop();
  }
});

for (const kind of ['audiobookshelf', 'bookorbit']) {
  test(`${kind}: the first name kept for a rated book stays, unless an admin or the server says otherwise`, async () => {
    const c = await start(kind, SOCIAL);
    try {
      await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' });
      const id = kind === 'bookorbit' ? '12' : 'book-1';
      const rate = (token, body) => c.call(`/ratings/item?id=${id}`, { token, method: 'PUT', body: JSON.stringify(body) });
      const named = async () => (await json(await c.call('/ratings', { token: 'ben' }))).items.map((i) => [i.title, i.author]);

      assert.equal((await rate('ben', { value: 3, title: 'Real Title', author: 'Real Author' })).status, 200);
      assert.equal((await rate('cara', { value: 4, title: 'Spam Title', author: 'Spam Author' })).status, 200);
      assert.deepEqual(await named(), [['Real Title', 'Real Author']]);
      // Nothing sent, or only one part sent, leaves the other alone.
      await rate('cara', { value: 4 });
      assert.deepEqual(await named(), [['Real Title', 'Real Author']]);

      // An admin's change goes in, checked with the server first.
      const before = c.asked.me;
      assert.equal((await rate('anna', { value: 5, title: 'Fixed Title' })).status, 200);
      assert.ok(c.asked.me > before, 'the admin was checked again');
      assert.deepEqual(await named(), [['Fixed Title', 'Real Author']]);

      // With a server key, the server's own name is kept.
      const key = kind === 'bookorbit' ? 'bok_ratingkey' : `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
      c.people[`Bearer ${key}`] = c.people['Bearer anna'];
      assert.equal((await c.call('/admin/server-key', { token: 'anna', method: 'PUT', body: JSON.stringify({ key }) })).status, 200);
      let answers = 0;
      if (kind === 'bookorbit') {
        c.routes[`/api/v1/books/${id}`] = (init) => {
          answers++;
          return init.headers.authorization === `Bearer ${key}`
            ? c.reply(200, { id: 12, title: 'Server Title', authors: [{ id: 1, name: 'One' }, 'Two'] })
            : c.reply(401, {});
        };
      } else {
        c.routes[`/api/items/${id}`] = (init) => {
          answers++;
          return init.headers.authorization === `Bearer ${key}`
            ? c.reply(200, { mediaType: 'book', media: { metadata: { title: 'Server Title', authorName: 'One, Two' }, chapters: [] } })
            : c.reply(401, {});
        };
      }
      await rate('cara', { value: 2, title: 'Spam Again' });
      assert.deepEqual(await named(), [['Server Title', 'One, Two']]);
      assert.equal(answers, 1);
      // The same name as kept does not ask the server again.
      await rate('cara', { value: 2, title: 'Server Title', author: 'One, Two' });
      assert.equal(answers, 1);

      // A server that cannot say leaves the kept name.
      c.routes[kind === 'bookorbit' ? `/api/v1/books/${id}` : `/api/items/${id}`] = () => c.reply(500, {});
      await rate('cara', { value: 2, title: 'Spam Once More', author: 'Nobody' });
      assert.deepEqual(await named(), [['Server Title', 'One, Two']]);
    } finally {
      await c.stop();
    }
  });
}

test('the account the companion becomes comes from PUID and PGID, or is the image\'s node account', () => {
  assert.deepEqual(accountFrom({}), { uid: 1000, gid: 1000 });
  assert.deepEqual(accountFrom({ PUID: ' 99 ', PGID: '100' }), { uid: 99, gid: 100 });
  assert.deepEqual(accountFrom({ PUID: '', PGID: '0' }), { uid: 1000, gid: 0 });
  for (const bad of ['-1', 'abc', '1.5', '4294967295', '12345678901']) {
    assert.match(accountFrom({ PUID: bad }).error, /^PUID has to be a number/, bad);
    assert.match(accountFrom({ PGID: bad }).error, /^PGID has to be a number/, bad);
  }
});

// A data folder held in memory: each path has an owner and is a folder, a
// file or a link. It counts what is looked at and changed.
function fakeFolder(entries, { failChown = [] } = {}) {
  const items = new Map(Object.entries(entries).map(([at, e]) => [path.normalize(at), { ...e }]));
  const done = { chowned: [], lstats: 0, readdirs: 0 };
  const missing = (at) => Object.assign(new Error(`ENOENT: ${at}`), { code: 'ENOENT' });
  const info = (at) => {
    const e = items.get(path.normalize(at));
    if (!e) throw missing(at);
    return { uid: e.uid, gid: e.gid, isDirectory: () => e.kind === 'dir' };
  };
  const fs = {
    mkdir: async (at) => {
      if (!items.has(path.normalize(at))) items.set(path.normalize(at), { kind: 'dir', uid: 0, gid: 0 });
    },
    stat: async (at) => {
      const e = items.get(path.normalize(at));
      if (e?.kind === 'link') return info(e.to);
      return info(at);
    },
    lstat: async (at) => {
      done.lstats++;
      return info(at);
    },
    readdir: async (at) => {
      done.readdirs++;
      const e = items.get(path.normalize(at));
      if (!e) throw missing(at);
      if (e.kind !== 'dir') throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
      const prefix = path.normalize(at) + path.sep;
      return [...items.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes(path.sep)).map((k) => k.slice(prefix.length));
    },
    chown: async (at, uid, gid) => fs.lchown(at, uid, gid),
    lchown: async (at, uid, gid) => {
      const key = path.normalize(at);
      if (failChown.includes(key)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      const e = items.get(key);
      if (!e) throw missing(at);
      e.uid = uid;
      e.gid = gid;
      done.chowned.push(key);
    },
  };
  return { fs, items, done };
}

function fakeProcess({ uid = 0, gid = 0, refuse = null } = {}) {
  const calls = [];
  return {
    calls,
    getuid: () => uid,
    getgid: () => gid,
    setgroups: (list) => calls.push(['setgroups', list]),
    setgid: (g) => {
      calls.push(['setgid', g]);
      if (refuse === 'setgid') throw new Error('EPERM, Operation not permitted');
      gid = g;
    },
    setuid: (u) => {
      calls.push(['setuid', u]);
      if (refuse === 'setuid') throw new Error('EPERM, Operation not permitted');
      if (refuse !== 'ignored') uid = u;
    },
  };
}

test('started as root, the companion gives an old data folder to its account and stops being root', async () => {
  const data = path.normalize('/data');
  const at = (...p) => path.join(data, ...p);
  const { fs, items, done } = fakeFolder({
    [data]: { kind: 'dir', uid: 0, gid: 0 },
    [at('config.json')]: { kind: 'file', uid: 0, gid: 0 },
    [at('podcasts')]: { kind: 'dir', uid: 0, gid: 0 },
    [at('podcasts', 'show1')]: { kind: 'dir', uid: 0, gid: 0 },
    [at('podcasts', 'show1', 'ep.mp3')]: { kind: 'file', uid: 0, gid: 0 },
    [at('elsewhere')]: { kind: 'link', uid: 0, gid: 0, to: '/etc' },
    [path.normalize('/etc')]: { kind: 'dir', uid: 0, gid: 0 },
    [path.normalize('/etc/passwd')]: { kind: 'file', uid: 0, gid: 0 },
  });
  const proc = fakeProcess();
  const said = [];
  const became = await dropRoot({ dataDir: data, env: {}, proc, fs, log: (m) => said.push(m) });
  assert.deepEqual(became, { dropped: true, uid: 1000, gid: 1000 });
  assert.deepEqual(proc.calls, [['setgroups', []], ['setgid', 1000], ['setuid', 1000]]);
  for (const p of [data, at('config.json'), at('podcasts'), at('podcasts', 'show1'), at('podcasts', 'show1', 'ep.mp3'), at('elsewhere')]) {
    assert.deepEqual([items.get(p).uid, items.get(p).gid], [1000, 1000], p);
  }
  // The link itself is changed; where it points is not followed.
  assert.equal(items.get(path.normalize('/etc')).uid, 0);
  assert.equal(items.get(path.normalize('/etc/passwd')).uid, 0);
  assert.ok(said.some((m) => m.includes('giving')), said.join('\n'));

  // Already the account's: nothing is walked or changed on the next start.
  done.chowned.length = 0;
  done.readdirs = 0;
  const again = fakeProcess();
  await dropRoot({ dataDir: data, env: {}, proc: again, fs, log: () => {} });
  assert.deepEqual(done.chowned, []);
  assert.equal(done.readdirs, 1, 'only the top folder is listed');
  assert.equal(again.calls.length, 3);
});

test('a folder whose deeper files are someone else\'s is left alone when the top of it is right', async () => {
  const data = path.normalize('/data');
  const { fs, done } = fakeFolder({
    [data]: { kind: 'dir', uid: 1000, gid: 1000 },
    [path.join(data, 'podcasts')]: { kind: 'dir', uid: 1000, gid: 1000 },
    [path.join(data, 'podcasts', 'deep.mp3')]: { kind: 'file', uid: 0, gid: 0 },
  });
  await dropRoot({ dataDir: data, env: {}, proc: fakeProcess(), fs, log: () => {} });
  assert.deepEqual(done.chowned, []);
});

test('PUID and PGID pick the account, and a folder that is not there yet is made first', async () => {
  const data = path.normalize('/fresh');
  const { fs, items } = fakeFolder({});
  const proc = fakeProcess();
  const became = await dropRoot({ dataDir: data, env: { PUID: '1234', PGID: '99' }, proc, fs, log: () => {} });
  assert.deepEqual(became, { dropped: true, uid: 1234, gid: 99 });
  assert.deepEqual([items.get(data).uid, items.get(data).gid], [1234, 99]);
});

test('not root, or nowhere with accounts, nothing is changed', async () => {
  const { fs, done } = fakeFolder({ [path.normalize('/data')]: { kind: 'dir', uid: 0, gid: 0 } });
  const proc = fakeProcess({ uid: 1000, gid: 1000 });
  assert.deepEqual(await dropRoot({ dataDir: '/data', env: {}, proc, fs, log: () => {} }), { dropped: false });
  assert.deepEqual(proc.calls, []);
  assert.deepEqual(await dropRoot({ dataDir: '/data', env: {}, proc: {}, fs, log: () => {} }), { dropped: false });
  assert.equal(done.readdirs + done.lstats + done.chowned.length, 0);
  // PUID 0 asks to stay root, and says so.
  const said = [];
  const root = fakeProcess();
  assert.deepEqual(await dropRoot({ dataDir: '/data', env: { PUID: '0' }, proc: root, fs, log: (m) => said.push(m) }), { dropped: false });
  assert.deepEqual(root.calls, []);
  assert.match(said.join('\n'), /running as root, since PUID is 0/);
});

test('when it cannot stop being root it says why and does not carry on', async () => {
  const data = path.normalize('/data');
  const folder = () => fakeFolder({ [data]: { kind: 'dir', uid: 1000, gid: 1000 } }).fs;
  await assert.rejects(dropRoot({ dataDir: data, env: { PUID: 'nobody' }, proc: fakeProcess(), fs: folder(), log: () => {} }), /PUID has to be a number/);
  await assert.rejects(
    dropRoot({ dataDir: data, env: {}, proc: fakeProcess({ refuse: 'setuid' }), fs: folder(), log: () => {} }),
    /could not stop running as root and become 1000:1000: EPERM/,
  );
  await assert.rejects(
    dropRoot({ dataDir: data, env: {}, proc: fakeProcess({ refuse: 'ignored' }), fs: folder(), log: () => {} }),
    /still 0:1000, not 1000:1000/,
  );
  const noGroups = { ...fakeProcess(), setgroups: undefined };
  await assert.rejects(dropRoot({ dataDir: data, env: {}, proc: noGroups, fs: folder(), log: () => {} }), /could not stop running as root/);
});

test('files that cannot be given away are counted and the rest still are', async () => {
  const data = path.normalize('/data');
  const stuck = path.join(data, 'stuck.json');
  const { fs, items } = fakeFolder({
    [data]: { kind: 'dir', uid: 0, gid: 0 },
    [stuck]: { kind: 'file', uid: 0, gid: 0 },
    [path.join(data, 'fine.json')]: { kind: 'file', uid: 0, gid: 0 },
  }, { failChown: [stuck] });
  const said = [];
  const became = await dropRoot({ dataDir: data, env: {}, proc: fakeProcess(), fs, log: (m) => said.push(m) });
  assert.equal(became.dropped, true);
  assert.equal(items.get(path.join(data, 'fine.json')).uid, 1000);
  assert.match(said.join('\n'), /could not give 1 files in .* to 1000:1000, the first because EPERM/);

  // A folder that cannot even be read is reported the same way.
  const { fs: broken } = fakeFolder({ [data]: { kind: 'dir', uid: 0, gid: 0 } });
  broken.readdir = async () => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  };
  const told = [];
  assert.equal((await dropRoot({ dataDir: data, env: {}, proc: fakeProcess(), fs: broken, log: (m) => told.push(m) })).dropped, true);
  assert.match(told.join('\n'), /could not give 1 files .*EACCES/);
});

test('with the real file system, a tree is given away without following links', { skip: typeof process.getuid !== 'function' || process.getuid() !== 0 ? 'needs root on Linux' : false }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'absorb-owner-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'absorb-outside-'));
  try {
    await mkdir(path.join(dir, 'podcasts', 'show1'), { recursive: true });
    await writeFile(path.join(dir, 'podcasts', 'show1', 'ep.mp3'), 'x');
    await writeFile(path.join(outside, 'secret'), 'x');
    const { symlink, lstat: lstatOf } = await import('node:fs/promises');
    await symlink(outside, path.join(dir, 'link'));
    assert.equal(await ownedElsewhere(dir, 1234, 1234), true);
    const { failed } = await chownTree(dir, 1234, 1234);
    assert.equal(failed, 0);
    assert.equal((await lstatOf(path.join(dir, 'podcasts', 'show1', 'ep.mp3'))).uid, 1234);
    assert.equal((await lstatOf(path.join(dir, 'link'))).uid, 1234);
    assert.equal((await lstatOf(path.join(outside, 'secret'))).uid, 0);
    assert.equal(await ownedElsewhere(dir, 1234, 1234), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// A BookOrbit API key for one of the fake people, set to read or write.
function keyFor(c, token, as, access) {
  c.people[`Bearer ${token}`] = c.people[`Bearer ${as}`];
  if (access) c.grants[token] = { access };
  return token;
}

test('bookorbit: an API key that can only read changes nothing through the companion, and still reads', async () => {
  const c = await start('bookorbit', SOCIAL);
  try {
    const every = JSON.stringify(Object.fromEntries(SOCIAL.map((f) => [f, true])));
    assert.equal((await c.call('/admin/features', { token: 'anna', method: 'PUT', body: every })).status, 200);
    const bens = keyFor(c, 'bok_benreadsonly1', 'ben', 'read');
    const annas = keyFor(c, 'bok_annareadsonly1', 'anna', 'read');

    assert.equal((await c.call('/me', { token: bens })).status, 200);
    assert.equal((await c.call('/sync/settings', { token: bens })).status, 404);
    assert.equal((await c.call('/admin/features', { token: annas })).status, 200);
    assert.equal(c.asked.probes.length, 0, 'reads never ask');

    const changes = [
      [bens, '/sync/settings', 'PUT', '{"a":1}'],
      [bens, '/ratings/item?id=book-1', 'PUT', '{"value":3}'],
      [bens, '/ratings/item?id=book-1', 'DELETE'],
      [bens, '/recommendations', 'POST', '{}'],
      [annas, '/admin/features', 'PUT', '{"ratings":false}'],
      [annas, '/admin/announcements', 'POST', '{"text":"hi"}'],
      [annas, '/admin/series/scan', 'POST', '{}'],
      [annas, '/admin/server-key', 'DELETE'],
    ];
    for (const [token, where, method, body] of changes) {
      const r = await c.call(where, { token, method, body });
      assert.equal(r.status, 403, `${method} ${where}`);
      const got = await r.json();
      assert.equal(got.code, 'read-only-key');
      assert.match(got.error, /can only read/);
    }
    assert.equal(c.asked.probes.length, 2, 'each key was asked about once');
    for (const probe of c.asked.probes) {
      assert.equal(probe.method, 'PATCH');
      assert.equal(probe.body, '{"settings":{}}');
      assert.equal(probe.type, 'application/json');
    }

    const features = await json(await c.call('/admin/features', { token: 'anna' }));
    assert.equal(features.features.find((f) => f.id === 'ratings').on, true, 'nothing was changed');
    assert.deepEqual(await json(await c.call('/announcements', { token: 'anna' })), { items: [] });
    assert.equal((await c.call('/sync/settings', { token: 'ben' })).status, 404, 'nothing was saved');
  } finally {
    await c.stop();
  }
});

test('bookorbit: an API key that can make changes is asked about once, and other sign-ins never', async () => {
  const c = await start('bookorbit', SOCIAL);
  try {
    const every = JSON.stringify(Object.fromEntries(SOCIAL.map((f) => [f, true])));
    assert.equal((await c.call('/admin/features', { token: 'anna', method: 'PUT', body: every })).status, 200);
    const bens = keyFor(c, 'bok_benwrites0001', 'ben');
    for (let i = 0; i < 3; i++) {
      assert.equal((await c.call('/sync/settings', { token: bens, method: 'PUT', body: `{"n":${i}}` })).status, 200);
    }
    assert.equal(c.asked.probes.length, 1);

    // Requests at the same time share the one ask.
    const other = keyFor(c, 'bok_benwrites0002', 'ben');
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => c.call(`/ratings/item?id=book-${i}`, { token: other, method: 'PUT', body: '{"value":4}' })));
    assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
    assert.equal(c.asked.probes.length, 2);

    // An admin route asks the server who this is every time, but not about the key again.
    const annas = keyFor(c, 'bok_annawrites001', 'anna');
    assert.equal((await c.call('/admin/features', { token: annas, method: 'PUT', body: '{"ratings":false}' })).status, 200);
    assert.equal((await c.call('/admin/features', { token: annas, method: 'PUT', body: '{"ratings":true}' })).status, 200);
    assert.equal(c.asked.probes.length, 3);

    // Signed in the usual way, nobody is asked about.
    assert.equal((await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: '{"a":1}' })).status, 200);
    assert.equal((await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' })).status, 200);
    assert.equal((await c.call('/admin/announcements', { token: 'anna', method: 'POST', body: '{"text":"hi"}' })).status, 200);
    assert.equal(c.asked.probes.length, 3);
  } finally {
    await c.stop();
  }
});

test('bookorbit: an API key that cannot be checked is turned down, and asked about again next time', async () => {
  const lines = [];
  const c = await start('bookorbit', SOCIAL, { log: (line) => lines.push(line) });
  try {
    const bens = keyFor(c, 'bok_benunchecked1', 'ben');
    const put = () => c.call('/sync/settings', { token: bens, method: 'PUT', body: '{"a":1}' });
    let asked = 0;
    const answers = [
      () => c.reply(500, { message: 'boom' }),
      () => { throw new Error('connect ECONNREFUSED'); },
      () => c.reply(403, { message: 'API keys cannot use this route', errorCode: 'API_KEY_ROUTE_FORBIDDEN' }),
      () => c.reply(403, { message: 'This API key is read-only' }),
      () => c.reply(404, { message: 'Not Found' }),
      () => c.reply(429, { message: 'Too many' }),
    ];
    for (const answer of answers) {
      c.routes['/api/v1/users/me/settings'] = () => {
        asked++;
        return answer();
      };
      const r = await put();
      assert.equal(r.status, 503);
      const got = await r.json();
      assert.equal(got.code, 'key-unchecked');
      assert.match(got.error, /Try again/);
    }
    assert.equal(asked, answers.length, 'no answer was kept');
    assert.ok(lines.some((l) => l.includes('could not check whether an API key can make changes')));
    assert.equal((await c.call('/sync/settings', { token: bens })).status, 404, 'nothing was saved');

    // A key the server stopped taking is forgotten, so the next request asks who this is again.
    c.routes['/api/v1/users/me/settings'] = () => c.reply(401, { message: 'Unauthorized' });
    assert.equal((await put()).status, 503);
    const before = c.asked.me;
    delete c.routes['/api/v1/users/me/settings'];
    assert.equal((await put()).status, 200);
    assert.equal(c.asked.me, before + 1);
    assert.equal(c.asked.probes.length, 1);

    // Taking the empty change would mean the server checks bodies differently now: allowed, and logged.
    const odd = keyFor(c, 'bok_benoddserver1', 'ben');
    c.routes['/api/v1/users/me/settings'] = () => c.reply(200, {});
    assert.equal((await c.call('/sync/settings', { token: odd, method: 'PUT', body: '{"b":1}' })).status, 200);
    assert.ok(lines.some((l) => l.includes('took an empty settings change')));

    // While unsure, the requests at the same time share one ask, and all are turned down.
    const shared = keyFor(c, 'bok_bensharedask1', 'ben');
    let held = 0;
    c.routes['/api/v1/users/me/settings'] = async () => {
      held++;
      await new Promise((r) => setTimeout(r, 50));
      return c.reply(502, {});
    };
    const all = await Promise.all(Array.from({ length: 4 }, () => c.call('/sync/settings', { token: shared, method: 'PUT', body: '{}' })));
    assert.deepEqual(all.map((r) => r.status), [503, 503, 503, 503]);
    assert.equal(held, 1);
  } finally {
    await c.stop();
  }
});

test('audiobookshelf: changes never ask about an API key', async () => {
  const c = await start('audiobookshelf', SOCIAL);
  try {
    let asked = 0;
    c.routes['/api/v1/users/me/settings'] = () => {
      asked++;
      return c.reply(403, { errorCode: 'API_KEY_READ_ONLY' });
    };
    const key = `h.${Buffer.from(JSON.stringify({ type: 'api' })).toString('base64url')}.s`;
    c.people[`Bearer ${key}`] = c.people['Bearer ben'];
    assert.equal((await c.call('/sync/settings', { token: key, method: 'PUT', body: '{"a":1}' })).status, 200);
    assert.equal((await c.call('/sync/settings', { token: 'ben', method: 'PUT', body: '{"a":1}' })).status, 200);
    assert.equal((await c.call('/admin/features', { token: 'anna', method: 'PUT', body: '{"ratings":true}' })).status, 200);
    assert.equal(asked, 0);
  } finally {
    await c.stop();
  }
});

test('the podcast addresses that change something on a GET are known', () => {
  assert.equal(podcastGetChanges(['api', 'podcasts', 'abc', 'checknew']), true);
  assert.equal(podcastGetChanges(['api', 'podcasts', 'abc', 'clear-queue']), true);
  assert.equal(podcastGetChanges(['api', 'me', 'progress', 'podcast-x-y', 'remove-from-continue-listening']), true);
  assert.equal(podcastGetChanges(['api', 'podcasts', 'abc']), false);
  assert.equal(podcastGetChanges(['api', 'items', 'abc', 'download-link']), false);
  assert.equal(podcastGetChanges(['api', 'me', 'progress']), false);
  assert.equal(podcastGetChanges(['media', 'podcasts', 'abc', 'checknew']), false);
});

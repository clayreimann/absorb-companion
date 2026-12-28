// node --test podcasts.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { addressFor, audioChapters, cronMatches, durationSeconds, looksLikeText, notAudioReason, notMediaType, parseChaptersJson, parseFeed, pinnedFetch, reachable, sniffAudio, validCron } from './podcasts.mjs';
import { createCompanion } from './server.mjs';

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
  <title>Night &amp; Day</title>
  <itunes:author>Some Host</itunes:author>
  <description><![CDATA[<p>A show <b>about</b> things.</p><script>alert(1)</script>]]></description>
  <language>en-us</language>
  <itunes:explicit>yes</itunes:explicit>
  <itunes:image href="http://feeds.example/cover.jpg"/>
  <itunes:category text="Arts"><itunes:category text="Books"/></itunes:category>
  <!-- a comment with <item> inside -->
  <item>
    <title>Episode two</title>
    <guid isPermaLink="false">ep-2</guid>
    <pubDate>Tue, 02 Dec 2026 10:00:00 GMT</pubDate>
    <itunes:duration>1:02:03</itunes:duration>
    <itunes:season>1</itunes:season>
    <itunes:episode>2</itunes:episode>
    <content:encoded><![CDATA[<p onclick="x()">Second</p>]]></content:encoded>
    <enclosure url="http://feeds.example/ep2.mp3" type="audio/mpeg" length="41700"/>
  </item>
  <item>
    <title>Episode one</title>
    <guid>ep-1</guid>
    <pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate>
    <itunes:duration>125</itunes:duration>
    <description>First &#8211; one</description>
    <enclosure url="http://feeds.example/ep1.mp3" type="audio/mpeg" length="41700"/>
  </item>
  <item><title>No audio</title></item>
</channel>
</rss>`;

// 100 frames of MPEG-1 Layer III at 128 kbps and 44.1 kHz: about 2.6 s.
function mp3(frames = 100) {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x64;
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

// An ID3 tag holding CHAP frames, each [startMs, endMs, title].
function id3Chapters(chapters, { v4 = false, utf16 = false } = {}) {
  const size = (n) => {
    const b = Buffer.alloc(4);
    if (v4) b.set([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    else b.writeUInt32BE(n);
    return b;
  };
  const frame = (id, body) => Buffer.concat([Buffer.from(id, 'latin1'), size(body.length), Buffer.alloc(2), body]);
  const text = (t) => utf16
    ? Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(t, 'utf16le'), Buffer.from([0, 0])])
    : Buffer.concat([Buffer.from([3]), Buffer.from(t, 'utf8'), Buffer.from([0])]);
  const body = Buffer.concat(chapters.map(([start, end, title], i) => {
    const times = Buffer.alloc(16, 0xff);
    times.writeUInt32BE(start, 0);
    times.writeUInt32BE(end, 4);
    return frame('CHAP', Buffer.concat([Buffer.from(`ch${i}\0`, 'latin1'), times, frame('TIT2', text(title))]));
  }));
  const n = body.length;
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, v4 ? 4 : 3, 0, 0, (n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]), body]);
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

// An M4A with Nero chapters, each [startSeconds, title], 60 s long.
function m4aChapters(list) {
  const entries = list.map(([start, title]) => {
    const t = Buffer.from(title, 'utf8');
    const b = Buffer.alloc(9);
    b.writeBigUInt64BE(BigInt(Math.round(start * 1e7)));
    b[8] = t.length;
    return Buffer.concat([b, t]);
  });
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(60000, 16);
  const chpl = box('chpl', Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, list.length]), ...entries);
  return Buffer.concat([box('ftyp', Buffer.from('M4A \0\0\0\0M4A ', 'latin1')), box('moov', box('mvhd', mvhd), box('udta', chpl))]);
}

function fakeWorld() {
  const people = {
    'Bearer anna': { id: 7, username: 'anna', isSuperuser: true },
    'Bearer ben': { id: 8, username: 'ben', isSuperuser: false },
    'Bearer bok_annareads': { id: 7, username: 'anna', isSuperuser: true },
    'Bearer bok_annawrites': { id: 7, username: 'anna', isSuperuser: true },
    'Bearer bok_benreads': { id: 8, username: 'ben', isSuperuser: false },
  };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const hits = { feed: 0, audio: 0, keyChecks: [] };
  let feed = FEED;
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === 'books.example') {
      if (u.pathname === '/api/v1/auth/login-options') return json(200, { local: true });
      if (u.pathname === '/api/v1/auth/me') {
        const who = people[init.headers?.authorization];
        return who ? json(200, who) : json(401, { error: 'no' });
      }
      if (u.pathname === '/api/v1/users/me/settings') {
        const auth = init.headers?.authorization;
        hits.keyChecks.push(auth);
        if (auth?.startsWith('Bearer bok_') && auth.endsWith('reads')) {
          return json(403, { statusCode: 403, message: 'This API key is read-only', errorCode: 'API_KEY_READ_ONLY' });
        }
        return json(400, { statusCode: 400, message: ['settings must be a non-empty object'] });
      }
      return new Response('not found', { status: 404 });
    }
    if (u.host === 'feeds.example') {
      if (u.pathname === '/feed.xml') {
        hits.feed++;
        return new Response(feed, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      if (u.pathname === '/cover.jpg') return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      if (u.pathname === '/ep2.png') {
        hits.art = (hits.art || 0) + 1;
        return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u.pathname === '/cover.svg') return new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
      if (u.pathname === '/chapters.json') {
        return json(200, { version: '1.2.0', chapters: [{ startTime: 0, title: 'Hello' }, { startTime: 1, title: 'Hidden', toc: false }, { startTime: 1.5, title: 'Main part' }] });
      }
      if (u.pathname === '/tagged.mp3') {
        return new Response(Buffer.concat([id3Chapters([[0, 1000, 'Cold open'], [1000, 2000, 'Story']]), mp3()]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      if (u.pathname === '/moved.xml') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/feed.xml' } });
      // Answers that look like an episode address but are not one, and real
      // audio sent with a vague type or none.
      if (u.pathname === '/note.mp3') return new Response('This episode has moved to our new site.', { status: 200, headers: { 'content-type': 'text/plain' } });
      if (u.pathname === '/short.mp3') return new Response(Buffer.from('gone'), { status: 200 });
      if (u.pathname === '/api.mp3') return new Response(Buffer.from('  {"error":"no such episode"}'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      if (u.pathname === '/jpeg.mp3') return new Response(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      if (u.pathname === '/octet.mp3') return new Response(mp3(), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      if (u.pathname === '/untyped.mp3') return new Response(mp3(), { status: 200 });
      if (u.pathname === '/mislabeled.mp3') return new Response(mp3(), { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      if (u.pathname.endsWith('.mp3')) {
        hits.audio++;
        return new Response(mp3(), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
    }
    if (u.host === 'itunes.apple.com') {
      return json(200, {
        results: [
          { collectionId: 1, artistId: 2, collectionName: 'Night & Day', artistName: 'Some Host', artworkUrl600: 'http://feeds.example/cover.jpg', feedUrl: 'http://feeds.example/feed.xml', trackCount: 2, genres: ['Arts', 'Podcasts'], collectionExplicitness: 'explicit' },
          { collectionId: 3, collectionName: 'No feed' },
        ],
      });
    }
    return new Response('nothing', { status: 404 });
  };
  return { fetchFn, hits, people, setFeed: (f) => { feed = f; } };
}

// The names the fake feeds live at, as a public address. Any other name is
// not found.
async function fakeLookup(host) {
  if (host === 'feeds.example') return [{ address: '203.0.113.10', family: 4 }];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
}

async function start(kind = 'bookorbit', options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'absorb-podcasts-'));
  const world = fakeWorld();
  const server = createCompanion({
    serverUrl: kind === 'bookorbit' ? 'http://books.example/' : 'http://abs.example/',
    dataDir,
    features: ['podcasts', 'announcements'],
    fetchFn: world.fetchFn,
    lookupFn: fakeLookup,
    log: () => {},
    ...options,
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (pathname, { token, method = 'GET', body, headers = {} } = {}) => fetch(base + pathname, {
    method,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
  });
  const stop = async () => {
    await new Promise((done) => server.close(done));
    await rm(dataDir, { recursive: true, force: true });
  };
  return { call, stop, world, dataDir, base };
}

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const got = await check();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('gave up waiting');
}

test('a feed is read into a show and its episodes, newest first', () => {
  const feed = parseFeed(FEED, 'http://feeds.example/feed.xml');
  assert.equal(feed.metadata.title, 'Night & Day');
  assert.equal(feed.metadata.author, 'Some Host');
  assert.equal(feed.metadata.imageUrl, 'http://feeds.example/cover.jpg');
  assert.equal(feed.metadata.explicit, true);
  assert.deepEqual(feed.metadata.genres, ['Arts', 'Books']);
  assert.ok(!feed.metadata.description.includes('script'));
  assert.equal(feed.metadata.descriptionPlain, 'A show about things.');
  assert.equal(feed.episodes.length, 2);
  assert.equal(feed.episodes[0].title, 'Episode two');
  assert.equal(feed.episodes[0].duration, 3723);
  assert.equal(feed.episodes[0].season, '1');
  assert.equal(feed.episodes[0].guid, 'ep-2');
  assert.ok(!feed.episodes[0].description.includes('onclick'));
  assert.equal(feed.episodes[0].enclosureUrl, 'http://feeds.example/ep2.mp3');
  assert.equal(feed.episodes[1].descriptionPlain, 'First \u2013 one');
  assert.ok(feed.episodes[0].publishedAt > feed.episodes[1].publishedAt);
  assert.throws(() => parseFeed('<html><body>hi</body></html>'), /not a podcast feed/);
  const sneaky = parseFeed(FEED.replace('<p onclick="x()">Second</p>', '<p>Second<img/onerror=alert(1) src=x><img src="x"onload="y()"><b\tonmouseover=z>.</b></p>'));
  const kept = sneaky.episodes[0].description;
  assert.ok(!/onerror|onload|onmouseover/i.test(kept), kept);
  assert.ok(kept.includes('src=x') && kept.includes('src="x"'), kept);
});

test('a feed with more in it than any real one is turned down', () => {
  const head = '<rss><channel><title>Big</title><item><title>One</title><enclosure url="http://feeds.example/1.mp3"/></item>';
  assert.throws(() => parseFeed(`${head}${'<a/>'.repeat(500000)}</channel></rss>`), /more in it than the companion reads/);
  assert.equal(parseFeed(`${head}${'<a/>'.repeat(1000)}</channel></rss>`).episodes.length, 1);
});

test('durations, schedules and audio kinds', () => {
  assert.equal(durationSeconds('3600'), 3600);
  assert.equal(durationSeconds('61:00'), 3660);
  assert.equal(durationSeconds('1:00:01'), 3601);
  assert.equal(durationSeconds('soon'), 0);
  assert.ok(validCron('0 * * * *'));
  assert.ok(validCron('*/15 6-22 * * 1-5'));
  assert.ok(!validCron('0 * * *'));
  assert.ok(!validCron('61 * * * *'));
  const monday9 = new Date(2026, 11, 14, 9, 0);
  assert.ok(cronMatches('0 * * * *', monday9));
  assert.ok(!cronMatches('30 * * * *', monday9));
  assert.ok(cronMatches('0 9 * * 1', monday9));
  assert.ok(!cronMatches('0 9 * * 2', monday9));
  assert.ok(cronMatches('0 9 * * 7', new Date(2026, 11, 13, 9, 0)));
  // Any field starting with * leaves the day open, as in cron itself.
  assert.ok(!cronMatches('0 9 */1 * 1', new Date(2026, 11, 15, 9, 0)));
  // Every other weekday from Monday stops at Saturday, so not Sunday.
  assert.ok(!cronMatches('0 9 * * 1/2', new Date(2026, 11, 13, 9, 0)));
  assert.ok(cronMatches('0 9 * * 1/2', new Date(2026, 11, 16, 9, 0)));
  // Every other day, not every day.
  assert.ok(cronMatches('0 9 */2 * *', new Date(2026, 11, 13, 9, 0)));
  assert.ok(!cronMatches('0 9 */2 * *', new Date(2026, 11, 14, 9, 0)));
  // With a weekday as well, both must match once either starts with *.
  assert.ok(!cronMatches('0 9 */2 * 1', new Date(2026, 11, 14, 9, 0)));
  assert.ok(!validCron('0 9 * * 7/2'));
  assert.equal(sniffAudio(mp3(1)), 'mp3');
  assert.equal(sniffAudio(Buffer.from('ID3\u0004\u0000')), 'mp3');
  assert.equal(sniffAudio(Buffer.from('\u0000\u0000\u0000 ftypM4A ')), 'm4a');
  assert.equal(sniffAudio(Buffer.from('OggS\u0000')), 'ogg');
});

test('podcasts are not offered beside Audiobookshelf', async () => {
  const c = await start('audiobookshelf');
  try {
    const caps = await (await c.call('/capabilities')).json();
    assert.ok(!caps.features.includes('podcasts'));
  } finally {
    await c.stop();
  }
});

test('an admin adds a show, episodes download, and each person keeps their own place', async () => {
  const c = await start();
  try {
    assert.equal((await c.call('/podcasts/api/libraries', { token: 'anna' })).status, 404);
    let r = await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    assert.equal(r.status, 200);

    // Ben is seen once so an admin can pick him, and sees nothing yet.
    r = await c.call('/podcasts/api/libraries', { token: 'ben' });
    assert.deepEqual((await r.json()).libraries, []);
    assert.equal((await c.call('/podcasts/api/libraries/companion-podcasts/items', { token: 'ben' })).status, 403);
    assert.equal((await c.call('/podcasts/api/search/podcast?term=night', { token: 'ben' })).status, 403);

    r = await c.call('/podcasts/api/libraries', { token: 'anna' });
    const lib = (await r.json()).libraries[0];
    assert.equal(lib.mediaType, 'podcast');
    assert.equal(lib.folders.length, 1);

    r = await c.call('/podcasts/api/search/podcast?term=night', { token: 'anna' });
    const found = await r.json();
    assert.equal(found.length, 1);
    assert.equal(found[0].feedUrl, 'http://feeds.example/feed.xml');
    assert.deepEqual(found[0].genres, ['Arts']);

    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    const preview = (await r.json()).podcast;
    assert.equal(preview.episodes.length, 2);

    r = await c.call('/podcasts/api/podcasts', {
      token: 'anna',
      method: 'POST',
      body: { libraryId: lib.id, folderId: lib.folders[0].id, path: '/podcasts/x', media: { metadata: { title: 'Night and Day', feedUrl: 'http://feeds.example/feed.xml', itunesId: 1 }, autoDownloadEpisodes: true } },
    });
    assert.equal(r.status, 200);
    const show = await r.json();
    assert.equal(show.id.length, 36);
    assert.equal(show.media.metadata.title, 'Night and Day');
    assert.equal(show.media.metadata.author, 'Some Host');
    assert.equal(show.media.coverPath, `/podcasts/${show.id}/cover`);
    assert.equal(show.media.autoDownloadSchedule, '0 * * * *');
    assert.equal((await c.call('/podcasts/api/podcasts', {
      token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } },
    })).status, 400);

    r = await c.call(`/podcasts/media/cover/${show.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');

    r = await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: preview.episodes });
    assert.equal(r.status, 200);
    // Asking again for what is already coming changes nothing.
    await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: preview.episodes });
    const item = await until(async () => {
      const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
      return got.media.episodes.length === 2 ? got : null;
    });
    assert.equal(c.world.hits.audio, 2);
    const [first, second] = item.media.episodes;
    assert.equal(first.title, 'Episode one');
    assert.equal(first.index, 1);
    assert.equal(second.index, 2);
    assert.ok(Math.abs(first.duration - 2.606) < 0.05, `duration ${first.duration}`);
    assert.equal(first.audioTrack.contentUrl, `/api/items/${show.id}/file/${first.id}`);
    assert.equal(first.audioFile.ino, first.id);
    // The episode is saved a moment before the download is let go of.
    const downloads = await until(async () => {
      const got = await (await c.call('/podcasts/api/libraries/companion-podcasts/episode-downloads', { token: 'anna' })).json();
      return got.currentDownload === null ? got : null;
    });
    assert.deepEqual(downloads.queue, []);

    assert.equal((await c.call(`/podcasts/media/file/${show.id}/${first.id}`)).status, 401);
    assert.equal((await c.call(`/podcasts/media/file/${show.id}/${first.id}`, { token: 'ben' })).status, 403);
    r = await c.call(`/podcasts/media/file/${show.id}/${first.id}`, { token: 'anna' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal((await r.arrayBuffer()).byteLength, 417 * 100);

    // Sharing with Ben opens it to him.
    r = await c.call('/podcasts/access', { token: 'ben', method: 'PUT', body: { users: [path.join('bookorbit', '8')] } });
    assert.equal(r.status, 403);
    r = await c.call('/podcasts/access', { token: 'anna', method: 'PUT', body: { users: [path.join('bookorbit', '8')] } });
    const shared = await r.json();
    assert.deepEqual(shared.users, [{ id: path.join('bookorbit', '8'), name: 'ben' }]);
    assert.deepEqual(shared.people, [{ id: path.join('bookorbit', '8'), name: 'ben' }]);
    r = await c.call('/podcasts/api/libraries/companion-podcasts/items?sort=media.metadata.title', { token: 'ben' });
    const list = await r.json();
    assert.equal(list.total, 1);
    assert.equal(list.results[0].numEpisodesIncomplete, 2);
    assert.equal(list.results[0].media.episodes, undefined);
    assert.equal((await c.call(`/podcasts/api/items/${show.id}`, { token: 'ben', method: 'DELETE' })).status, 403);

    // Playing: a session streams with a link of its own, no sign-in needed.
    r = await c.call(`/podcasts/api/items/${show.id}/play/${first.id}`, { token: 'ben', method: 'POST', body: {} });
    const session = await r.json();
    assert.ok(session.id.startsWith('podcast-session-'));
    assert.equal(session.episodeId, first.id);
    const stream = session.audioTracks[0].contentUrl;
    assert.ok(stream.startsWith('podcasts/media/stream/'));
    r = await c.call(`/${stream}`, { headers: { range: 'bytes=0-99' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes 0-99/${417 * 100}`);
    assert.equal((await r.arrayBuffer()).byteLength, 100);
    const [, , , token, name] = stream.split('/');
    const [body, sig] = token.split('.');
    const forged = `${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
    r = await c.call(`/podcasts/media/stream/${forged}/${name}`);
    assert.equal(r.status, 401);
    r = await c.call(`/podcasts/media/stream/nonsense/file.mp3`);
    assert.equal(r.status, 401);

    r = await c.call(`/podcasts/api/session/${session.id}/sync`, { token: 'ben', method: 'POST', body: { currentTime: 1.5, timeListened: 1.5, duration: first.duration } });
    assert.equal(r.status, 200);
    assert.equal((await c.call(`/podcasts/api/session/${session.id}/sync`, { token: 'anna', method: 'POST', body: { currentTime: 2 } })).status, 404);
    r = await c.call(`/podcasts/api/me/progress/${show.id}/${first.id}`, { token: 'ben' });
    const p = await r.json();
    assert.equal(p.currentTime, 1.5);
    assert.equal(p.id, `podcast-${show.id}-${first.id}`);
    assert.equal((await c.call(`/podcasts/api/me/progress/${show.id}/${first.id}`, { token: 'anna' })).status, 404);
    // Reading a place by its id leaves it there.
    r = await c.call(`/podcasts/api/me/progress/podcast-${show.id}-${first.id}`, { token: 'ben' });
    assert.equal((await r.json()).currentTime, 1.5);
    assert.equal((await (await c.call(`/podcasts/api/me/progress/${show.id}/${first.id}`, { token: 'ben' })).json()).currentTime, 1.5);

    // A download link for the show works without a sign-in, but only for that show.
    r = await c.call(`/podcasts/api/items/${show.id}/download-link`, { token: 'ben' });
    const link = (await r.json()).token;
    assert.equal((await c.call(`/podcasts/media/file/${show.id}/${first.id}/${link}`)).status, 200);
    assert.equal((await c.call(`/podcasts/media/file/${show.id}/${first.id}/${token}`)).status, 401);

    // Taking podcasts away from Ben closes his links at once.
    await c.call('/podcasts/access', { token: 'anna', method: 'PUT', body: { users: [] } });
    assert.equal((await c.call(`/${stream}`)).status, 403);
    assert.equal((await c.call(`/podcasts/media/file/${show.id}/${first.id}/${link}`)).status, 403);
    await c.call('/podcasts/access', { token: 'anna', method: 'PUT', body: { users: [path.join('bookorbit', '8')] } });
    assert.equal((await c.call(`/${stream}`)).status, 200);

    let shelves = await (await c.call('/podcasts/api/libraries/companion-podcasts/personalized', { token: 'ben' })).json();
    const continuing = shelves.find((s) => s.id === 'continue-listening');
    assert.equal(continuing.entities[0].recentEpisode.id, first.id);
    assert.ok(shelves.find((s) => s.id === 'newest-episodes'));

    r = await c.call(`/podcasts/api/me/progress/${show.id}/${first.id}`, { token: 'ben', method: 'PATCH', body: { isFinished: true } });
    assert.equal((await r.json()).isFinished, true);
    list.results[0] = (await (await c.call('/podcasts/api/libraries/companion-podcasts/items', { token: 'ben' })).json()).results[0];
    assert.equal(list.results[0].numEpisodesIncomplete, 1);
    r = await c.call(`/podcasts/api/me/progress/${show.id}/${first.id}`, { token: 'ben', method: 'PATCH', body: { isFinished: false } });
    const unfinished = await r.json();
    assert.equal(unfinished.isFinished, false);
    assert.equal(unfinished.currentTime, 0);

    // A listen made offline only moves the spot when it is the newer one.
    r = await c.call('/podcasts/api/session/local-all', {
      token: 'ben',
      method: 'POST',
      body: { sessions: [
        { id: 'a', libraryItemId: show.id, episodeId: second.id, currentTime: 2, duration: second.duration, updatedAt: Date.now() },
        { id: 'b', libraryItemId: show.id, episodeId: first.id, currentTime: 2, updatedAt: 1 },
        { id: 'c', libraryItemId: 'nope', episodeId: 'nope' },
      ] },
    });
    assert.deepEqual((await r.json()).results.map((x) => x.success), [true, true, false]);
    const all = (await (await c.call('/podcasts/api/me/progress', { token: 'ben' })).json()).mediaProgress;
    assert.equal(all.length, 2);
    assert.equal(all.find((x) => x.episodeId === second.id).currentTime, 2);
    assert.equal(all.find((x) => x.episodeId === first.id).currentTime, 0);

    r = await c.call(`/podcasts/api/me/progress/podcast-${show.id}-${second.id}/remove-from-continue-listening`, { token: 'ben' });
    assert.equal(r.status, 200);
    shelves = await (await c.call('/podcasts/api/libraries/companion-podcasts/personalized?shelves=continue-listening', { token: 'ben' })).json();
    assert.equal(shelves.length, 0);

    // Show settings.
    r = await c.call(`/podcasts/api/items/${show.id}/media`, { token: 'anna', method: 'PATCH', body: { autoDownloadSchedule: 'nonsense' } });
    assert.equal(r.status, 400);
    r = await c.call(`/podcasts/api/items/${show.id}/media`, { token: 'anna', method: 'PATCH', body: { autoDownloadSchedule: '0 6 * * *', maxEpisodesToKeep: 1, metadata: { title: 'Renamed' } } });
    const patched = (await r.json()).libraryItem;
    assert.equal(patched.media.autoDownloadSchedule, '0 6 * * *');
    assert.equal(patched.media.maxEpisodesToKeep, 1);
    assert.equal(patched.media.metadata.title, 'Renamed');
    assert.equal(patched.media.metadata.author, 'Some Host');

    // A new episode in the feed is found and downloaded; only the newest is kept.
    c.world.setFeed(FEED.replace('<item>\n    <title>Episode two', `<item><title>Episode three</title><guid>ep-3</guid><pubDate>${new Date(Date.now() + 60000).toUTCString()}</pubDate><enclosure url="http://feeds.example/ep3.mp3" type="audio/mpeg"/></item><item>\n    <title>Episode two`));
    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'anna' });
    assert.deepEqual((await r.json()).episodes.map((e) => e.title), ['Episode three']);
    await until(async () => (await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json()).media.episodes.length === 3);

    r = await c.call(`/podcasts/api/podcasts/${show.id}/episode/${first.id}?hard=1`, { token: 'anna', method: 'DELETE' });
    assert.equal((await r.json()).media.episodes.length, 2);
    assert.equal((await c.call(`/${stream}`)).status, 404);

    r = await c.call(`/podcasts/api/items/${show.id}?hard=1`, { token: 'anna', method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.deepEqual(await readdir(path.join(c.dataDir, 'podcasts')), []);
    assert.equal((await (await c.call('/podcasts/api/me/progress', { token: 'ben' })).json()).mediaProgress.length, 0);
  } finally {
    await c.stop();
  }
});

test('a feed cannot reach the companion\'s own machine, and covers must be real pictures', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://127.0.0.1:8787/feed.xml' } });
    assert.equal(r.status, 502);
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://localhost/feed.xml' } });
    assert.equal(r.status, 502);
    for (const sneaky of [
      'http://[::ffff:127.0.0.1]:8787/feed.xml', 'http://[::ffff:169.254.169.254]/latest', 'http://[fe90::1]/feed.xml',
      'http://[fd12:3456::1]/feed.xml', 'http://[fc00::1]/feed.xml', 'http://[fec0::1]/feed.xml', 'http://[::7f00:1]/feed.xml',
      'http://[::127.0.0.1]/feed.xml', 'http://[64:ff9b::7f00:1]/feed.xml', 'http://[64:ff9b::169.254.169.254]/latest', 'http://[::ffff:0:7f00:1]/feed.xml',
    ]) {
      r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: sneaky } });
      assert.equal(r.status, 502, sneaky);
      assert.match((await r.json()).error, /not one the companion fetches/, sneaky);
    }
    for (const blocked of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::]/', 'http://0.0.0.0/', 'http://169.254.169.254/']) {
      assert.equal(await reachable(blocked), false, blocked);
    }
    for (const allowed of ['http://192.168.1.20/', 'http://10.0.0.5/', 'http://[::ffff:10.0.0.5]/', 'http://[2001:db8::1]/', 'http://[64:ff9b::808:808]/']) {
      assert.equal(await reachable(allowed), true, allowed);
    }
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/moved.xml' } });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /not one the companion fetches/);

    c.world.setFeed(FEED.replace('http://feeds.example/cover.jpg', 'http://feeds.example/cover.svg'));
    r = await c.call('/podcasts/api/podcasts', {
      token: 'anna',
      method: 'POST',
      body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } },
    });
    assert.equal(r.status, 200);
    const show = await r.json();
    assert.equal((await c.call(`/podcasts/media/cover/${show.id}`)).status, 404);

    // An episode posted late counts as new; an old one coming back does not.
    const day = 24 * 60 * 60 * 1000;
    const late = `<item><title>Posted late</title><guid>late-1</guid><pubDate>${new Date(Date.now() - day).toUTCString()}</pubDate><enclosure url="http://feeds.example/late.mp3" type="audio/mpeg"/></item>`;
    const back = `<item><title>Old one back</title><guid>old-1</guid><pubDate>${new Date(Date.now() - 400 * day).toUTCString()}</pubDate><enclosure url="http://feeds.example/old.mp3" type="audio/mpeg"/></item>`;
    c.world.setFeed(FEED.replace('<item>\n    <title>Episode two', `${late}${back}<item>\n    <title>Episode two`));
    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'anna' });
    assert.deepEqual((await r.json()).episodes.map((e) => e.title), ['Posted late']);
    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'anna' });
    assert.deepEqual((await r.json()).episodes, []);
    await until(async () => {
      const d = await (await c.call('/podcasts/api/libraries/companion-podcasts/episode-downloads', { token: 'anna' })).json();
      return !d.currentDownload && !d.queue.length;
    });
  } finally {
    await c.stop();
  }
});

test('chapters are read from MP3 tags, M4A files and a feed\'s chapters file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'absorb-chapters-'));
  try {
    for (const opts of [{}, { v4: true }, { utf16: true }]) {
      const file = path.join(dir, 'a.mp3');
      await writeFile(file, Buffer.concat([id3Chapters([[1000, 2000, 'Two'], [0, 1000, 'One \u00e9']], opts), mp3()]));
      const got = await audioChapters(file, 'mp3', 2.6);
      assert.deepEqual(got.map((c) => [c.id, c.start, c.end, c.title]), [[0, 0, 1, 'One \u00e9'], [1, 1, 2, 'Two']], JSON.stringify(opts));
    }
    const m4a = path.join(dir, 'a.m4a');
    await writeFile(m4a, m4aChapters([[0, 'Intro'], [20, 'Middle'], [45.5, 'End']]));
    assert.deepEqual((await audioChapters(m4a, 'm4a', 60)).map((c) => [c.start, c.end, c.title]), [[0, 20, 'Intro'], [20, 45.5, 'Middle'], [45.5, 60, 'End']]);
    const plain = path.join(dir, 'b.mp3');
    await writeFile(plain, mp3());
    assert.deepEqual(await audioChapters(plain, 'mp3', 2.6), []);
    assert.deepEqual(parseChaptersJson('{"chapters":[{"startTime":0,"title":"A"},{"startTime":5,"title":"B","toc":false},{"startTime":9}]}', 12)
      .map((c) => [c.start, c.end, c.title]), [[0, 9, 'A'], [9, 12, 'Chapter 2']]);
    assert.deepEqual(parseChaptersJson('not json', 12), []);

    // Files made to trip the reader give no chapters, quickly.
    const forged = path.join(dir, 'forged.mp3');
    await writeFile(forged, Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0x80, 0x7f, 0x7f, 0x7f, 0x7f]), Buffer.alloc(50, 0xff)]));
    assert.deepEqual(await audioChapters(forged, 'mp3', 10), []);
    const flood = path.join(dir, 'flood.m4a');
    const free = box('free');
    await writeFile(flood, Buffer.concat(Array.from({ length: 20000 }, () => free)));
    const began = Date.now();
    assert.deepEqual(await audioChapters(flood, 'm4a', 10), []);
    assert.ok(Date.now() - began < 5000, 'a flood of boxes is given up on');
    const cut = path.join(dir, 'cut.m4a');
    await writeFile(cut, m4aChapters([[0, 'A'], [5, 'B']]).subarray(0, 60));
    assert.deepEqual(await audioChapters(cut, 'm4a', 10), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a downloaded episode carries its chapters to the app', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    c.world.setFeed(FEED
      .replace('http://feeds.example/ep2.mp3', 'http://feeds.example/tagged.mp3')
      .replace('<guid>ep-1</guid>', '<guid>ep-1</guid><podcast:chapters url="http://feeds.example/chapters.json" type="application/json+chapters"/>'));
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    const show = await r.json();
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    const preview = (await r.json()).podcast;
    await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: preview.episodes });
    const item = await until(async () => {
      const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
      return got.media.episodes.length === 2 ? got : null;
    });
    const [one, two] = item.media.episodes;
    assert.deepEqual(one.chapters.map((ch) => ch.title), ['Hello', 'Main part']);
    assert.deepEqual(two.chapters.map((ch) => [ch.start, ch.title]), [[0, 'Cold open'], [1, 'Story']]);
    assert.deepEqual(two.audioFile.chapters, two.chapters);
    r = await c.call(`/podcasts/media/file/${show.id}/${two.id}`, { token: 'anna' });
    assert.equal(r.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent(two.audioFile.metadata.filename)}`);
    r = await c.call(`/podcasts/api/items/${show.id}/play/${two.id}`, { token: 'anna', method: 'POST', body: {} });
    assert.deepEqual((await r.json()).chapters.map((ch) => ch.title), ['Cold open', 'Story']);
  } finally {
    await c.stop();
  }
});

test('an episode with its own picture brings it, and one that repeats the show\'s does not', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    c.world.setFeed(FEED
      .replace('<guid isPermaLink="false">ep-2</guid>', '<guid isPermaLink="false">ep-2</guid><itunes:image href="http://feeds.example/ep2.png"/>')
      .replace('<guid>ep-1</guid>', '<guid>ep-1</guid><itunes:image href="http://feeds.example/cover.jpg"/>'));
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    const show = await r.json();
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    const preview = (await r.json()).podcast;
    await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: preview.episodes });
    const item = await until(async () => {
      const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
      return got.media.episodes.length === 2 && got.media.episodes.some((e) => e.coverPath) ? got : null;
    });
    const one = item.media.episodes.find((e) => e.title === 'Episode one');
    const two = item.media.episodes.find((e) => e.title === 'Episode two');
    assert.equal(one.coverPath, undefined);
    assert.equal(two.coverPath, `/podcasts/${show.id}/${two.id}/cover`);
    r = await c.call(`/podcasts/media/cover/${show.id}/${two.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
    assert.equal((await c.call(`/podcasts/media/cover/${show.id}/${one.id}`)).status, 404);
    assert.equal(c.world.hits.art, 1);
    const folder = path.join(c.dataDir, 'podcasts', show.id);
    const art = (await readdir(folder)).filter((f) => f.startsWith('art-'));
    assert.equal(art.length, 1);
    r = await c.call(`/podcasts/api/podcasts/${show.id}/episode/${two.id}`, { token: 'anna', method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.deepEqual((await readdir(folder)).filter((f) => f.startsWith('art-')), []);
  } finally {
    await c.stop();
  }
});

test('listening time is kept only for someone who turned it on', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    const show = await r.json();
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: (await r.json()).podcast.episodes });
    const item = await until(async () => {
      const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
      return got.media.episodes.length === 2 ? got : null;
    });
    const [one, two] = item.media.episodes;
    const listen = async () => {
      const session = await (await c.call(`/podcasts/api/items/${show.id}/play/${one.id}`, { token: 'anna', method: 'POST', body: {} })).json();
      await c.call(`/podcasts/api/session/${session.id}/sync`, { token: 'anna', method: 'POST', body: { currentTime: 30, timeListened: 20 } });
      await c.call(`/podcasts/api/session/${session.id}/close`, { token: 'anna', method: 'POST', body: { currentTime: 40, timeListened: 10 } });
    };

    // Off to begin with: a listen leaves nothing behind.
    assert.deepEqual(await (await c.call('/podcasts/api/me/listening', { token: 'anna' })).json(), { record: false });
    await listen();
    r = await c.call('/podcasts/api/me/listening-sessions', { token: 'anna' });
    assert.equal((await r.json()).total, 0);

    assert.equal((await c.call('/podcasts/api/me/listening', { token: 'anna', method: 'PATCH', body: { record: 'yes' } })).status, 400);
    r = await c.call('/podcasts/api/me/listening', { token: 'anna', method: 'PATCH', body: { record: true } });
    assert.deepEqual(await r.json(), { record: true });
    await listen();
    const startedAt = Date.UTC(2026, 11, 13, 23, 30);
    const offline = { id: 'kept-offline', libraryItemId: show.id, episodeId: two.id, startTime: 0, currentTime: 50, timeListening: 40, startedAt, updatedAt: startedAt + 40000 };
    await c.call('/podcasts/api/session/local-all', { token: 'anna', method: 'POST', body: { sessions: [offline] } });
    // Sent again as it grows: the same session, not a second one.
    await c.call('/podcasts/api/session/local-all', { token: 'anna', method: 'POST', body: { sessions: [{ ...offline, timeListening: 60, currentTime: 70 }] } });

    r = await c.call('/podcasts/api/me/listening-sessions?tz=60', { token: 'anna' });
    const list = await r.json();
    assert.equal(list.total, 2);
    const live = list.sessions.find((s) => s.episodeId === one.id);
    assert.equal(live.timeListening, 30);
    assert.equal(live.currentTime, 40);
    assert.equal(live.displayTitle, one.title);
    assert.equal(live.displayAuthor, item.media.metadata.title);
    const kept = list.sessions.find((s) => s.id === 'kept-offline');
    assert.equal(kept.timeListening, 60);
    // 23:30 UTC is already the next day an hour east.
    assert.equal(kept.date, '2026-12-14');

    r = await c.call(`/podcasts/api/me/item/listening-sessions/${show.id}/${two.id}`, { token: 'anna' });
    assert.deepEqual((await r.json()).sessions.map((s) => s.id), ['kept-offline']);
    r = await c.call('/podcasts/api/me/listening-stats', { token: 'anna' });
    const stats = await r.json();
    assert.equal(stats.totalTime, 90);
    assert.equal(stats.items[show.id].timeListening, 90);
    assert.equal(stats.days['2026-12-13'], 60);

    // Someone else's listening is their own.
    r = await c.call('/podcasts/api/me/listening-sessions', { token: 'ben' });
    assert.ok(r.status !== 200 || (await r.json()).total === 0);

    // Turned off, it stops showing.
    await c.call('/podcasts/api/me/listening', { token: 'anna', method: 'PATCH', body: { record: false } });
    r = await c.call('/podcasts/api/me/listening-stats', { token: 'anna' });
    assert.equal((await r.json()).totalTime, 0);
  } finally {
    await c.stop();
  }
});

test('episode bookmarks are kept per person and per episode', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    const show = await r.json();
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: (await r.json()).podcast.episodes });
    const item = await until(async () => {
      const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
      return got.media.episodes.length === 2 ? got : null;
    });
    const [one, two] = item.media.episodes;
    const at = (ep) => `/podcasts/api/me/bookmarks/${show.id}/${ep.id}`;

    assert.equal((await c.call(at(one), { token: 'anna', method: 'POST', body: { title: 'no time' } })).status, 400);
    r = await c.call(at(one), { token: 'anna', method: 'POST', body: { time: 12.5, title: 'Good bit' } });
    assert.equal(r.status, 200);
    const made = await r.json();
    assert.equal(made.libraryItemId, `${show.id}-${one.id}`);
    assert.equal(made.time, 12.5);
    await c.call(at(one), { token: 'anna', method: 'POST', body: { time: 40, title: 'Later' } });
    await c.call(at(two), { token: 'anna', method: 'POST', body: { time: 12.5, title: 'Other episode' } });

    // The same time again is the same bookmark.
    await c.call(at(one), { token: 'anna', method: 'POST', body: { time: 12.5, title: 'Good bit - with a note' } });
    r = await c.call(at(one), { token: 'anna' });
    let list = (await r.json()).bookmarks;
    assert.deepEqual(list.map((b) => [b.time, b.title]), [[12.5, 'Good bit - with a note'], [40, 'Later']]);

    r = await c.call(at(one), { token: 'anna', method: 'PATCH', body: { time: 40, title: 'Renamed' } });
    assert.equal((await r.json()).title, 'Renamed');
    assert.equal((await c.call(at(one), { token: 'anna', method: 'PATCH', body: { time: 99, title: 'x' } })).status, 404);

    assert.equal((await c.call(`${at(one)}/40`, { token: 'anna', method: 'DELETE' })).status, 200);
    r = await c.call('/podcasts/api/me/bookmarks', { token: 'anna' });
    list = (await r.json()).bookmarks;
    assert.deepEqual(list.map((b) => b.libraryItemId).sort(), [`${show.id}-${one.id}`, `${show.id}-${two.id}`].sort());

    // Someone else's bookmarks are their own.
    r = await c.call('/podcasts/api/me/bookmarks', { token: 'ben' });
    assert.ok(r.status !== 200 || (await r.json()).bookmarks.length === 0);
  } finally {
    await c.stop();
  }
});

test('a feed too big to read is reported like any feed that cannot be read', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    assert.equal(r.status, 200);
    const show = await r.json();
    c.world.setFeed(FEED.replace('</channel>', `${'<a/>'.repeat(500001)}</channel>`));
    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'anna' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /more in it than the companion reads/);
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    assert.equal(r.status, 400);
    c.world.setFeed(FEED);
    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'anna' });
    assert.equal(r.status, 200);
  } finally {
    await c.stop();
  }
});

test('the stream secret is made once, even when two links are asked for at the same moment', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    const all = await Promise.all(Array.from({ length: 4 }, (_, i) => c.call(`/podcasts/media/stream/e30.bad${i}/episode.mp3`)));
    assert.deepEqual(all.map((r) => r.status), [401, 401, 401, 401]);
    const files = await readdir(c.dataDir);
    assert.ok(files.includes('podcasts-secret'), files.join(', '));
    assert.deepEqual(files.filter((f) => f.endsWith('.tmp')), []);
  } finally {
    await c.stop();
  }
});

test('offline listens come in as one list, capped at a sane size', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    const many = Array.from({ length: 5001 }, (_, i) => ({ id: `s${i}`, libraryItemId: 'nope', episodeId: 'nope' }));
    let r = await c.call('/podcasts/api/session/local-all', { token: 'anna', method: 'POST', body: { sessions: many } });
    assert.equal(r.status, 413);
    assert.match((await r.json()).error, /up to 5000 listens/);
    r = await c.call('/podcasts/api/session/local-all', { token: 'anna', method: 'POST', body: { sessions: many.slice(0, 5000) } });
    assert.equal(r.status, 200);
    const results = (await r.json()).results;
    assert.equal(results.length, 5000);
    assert.ok(results.every((x) => x.success === false));
  } finally {
    await c.stop();
  }
});

// A show added by anna, and Ben let in, ready for links to be asked for.
async function withShow(c) {
  await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
  await c.call('/podcasts/api/libraries', { token: 'ben' });
  let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
  const show = await r.json();
  r = await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, { token: 'anna', method: 'POST', body: [{ title: 'One', guid: 'one', enclosure: { url: 'http://feeds.example/one.mp3' } }] });
  assert.equal(r.status, 200);
  const item = await until(async () => {
    const got = await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json();
    return got.media.episodes.length === 1 ? got : null;
  });
  return { show, ep: item.media.episodes[0] };
}

const tokenBody = (token) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));

test('a stream link lasts a day and a download link three days, and neither carries whether it was made for an admin', async () => {
  const c = await start();
  try {
    const { show, ep } = await withShow(c);
    const began = Date.now();
    const session = await (await c.call(`/podcasts/api/items/${show.id}/play/${ep.id}`, { token: 'anna', method: 'POST', body: {} })).json();
    const stream = tokenBody(session.audioTracks[0].contentUrl.split('/')[3]);
    const link = tokenBody((await (await c.call(`/podcasts/api/items/${show.id}/download-link`, { token: 'anna' })).json()).token);
    const hour = 60 * 60 * 1000;
    assert.ok(Math.abs(stream.x - began - 24 * hour) < 60000, `stream ends in ${(stream.x - began) / hour} hours`);
    assert.ok(Math.abs(link.x - began - 72 * hour) < 60000, `download ends in ${(link.x - began) / hour} hours`);
    assert.equal(stream.a, undefined);
    assert.equal(link.a, undefined);
  } finally {
    await c.stop();
  }
});

test('a link made for an admin stops working once the server says they are no longer one', async () => {
  const c = await start();
  try {
    const { show, ep } = await withShow(c);
    const session = await (await c.call(`/podcasts/api/items/${show.id}/play/${ep.id}`, { token: 'anna', method: 'POST', body: {} })).json();
    const stream = `/${session.audioTracks[0].contentUrl}`;
    const link = (await (await c.call(`/podcasts/api/items/${show.id}/download-link`, { token: 'anna' })).json()).token;
    const file = `/podcasts/media/file/${show.id}/${ep.id}/${link}`;
    assert.equal((await c.call(stream)).status, 200);
    assert.equal((await c.call(file)).status, 200);

    // Anna is made a plain user on the server. The next time her sign-in is
    // checked, her links follow the same list as everyone's.
    c.world.people['Bearer anna'].isSuperuser = false;
    assert.equal((await c.call('/admin/features', { token: 'anna' })).status, 403);
    assert.equal((await c.call(stream)).status, 403);
    assert.equal((await c.call(file)).status, 403);

    // Let in by an admin, they work again.
    c.world.people['Bearer ben'].isSuperuser = true;
    assert.equal((await c.call('/admin/features', { token: 'ben' })).status, 200);
    const annaId = path.join('bookorbit', '7');
    assert.equal((await c.call('/podcasts/access', { token: 'ben', method: 'PUT', body: { users: [annaId] } })).status, 200);
    assert.equal((await c.call(stream)).status, 200);
    assert.equal((await c.call(file)).status, 200);

    // A link for someone the companion has never seen is refused.
    await c.call('/podcasts/access', { token: 'ben', method: 'PUT', body: { users: [] } });
    assert.equal((await c.call(stream)).status, 403);
  } finally {
    await c.stop();
  }
});

test('an answer that is clearly not audio is not kept as an episode, but real audio with a vague type is', async () => {
  const c = await start();
  try {
    const { show } = await withShow(c);
    const urls = ['note', 'short', 'api', 'jpeg', 'octet', 'untyped', 'mislabeled'];
    const r = await c.call(`/podcasts/api/podcasts/${show.id}/download-episodes`, {
      token: 'anna',
      method: 'POST',
      body: urls.map((u) => ({ title: u, guid: u, enclosure: { url: `http://feeds.example/${u}.mp3` } })),
    });
    assert.equal(r.status, 200);
    await until(async () => {
      const d = await (await c.call('/podcasts/api/libraries/companion-podcasts/episode-downloads', { token: 'anna' })).json();
      return !d.currentDownload && !d.queue.length;
    });
    const kept = (await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json()).media.episodes.map((e) => e.title).sort();
    assert.deepEqual(kept, ['One', 'mislabeled', 'octet', 'untyped']);
    const files = await readdir(path.join(c.dataDir, 'podcasts', show.id));
    assert.deepEqual(files.filter((f) => f.endsWith('.part')), []);
  } finally {
    await c.stop();
  }
});

test('what counts as not audio', () => {
  const mp3Head = mp3(1).subarray(0, 64);
  assert.equal(notAudioReason(mp3Head, 'text/html'), '', 'audio bytes win over a wrong type');
  assert.equal(notAudioReason(Buffer.from('ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0010'), ''), '');
  assert.match(notAudioReason(Buffer.from('<!DOCTYPE html><html>'), 'audio/mpeg'), /a page, not audio/);
  assert.match(notAudioReason(Buffer.from([0x01, 0x02, 0x03]), 'application/json; charset=utf-8'), /application\/json, not audio/);
  assert.match(notAudioReason(Buffer.from('Moved to a new home'), ''), /text, not audio/);
  assert.match(notAudioReason(Buffer.from('\ufeffNicht gefunden: \u00dcbersicht', 'utf8'), 'application/octet-stream'), /text, not audio/);
  // Unknown binary with a vague type or none may still be audio.
  for (const type of ['', 'application/octet-stream', 'binary/octet-stream', 'audio/x-unknown', 'video/mp2t']) {
    assert.equal(notAudioReason(Buffer.from([0x47, 0x40, 0x11, 0x10, 0x00, 0x42, 0xf0, 0x25]), type), '', type);
  }
  for (const type of ['text/plain', 'TEXT/HTML; charset=utf-8', 'image/png', 'application/rss+xml', 'application/problem+json', 'application/vnd.apple.mpegurl']) {
    assert.equal(notMediaType(type), true, type);
  }
  for (const type of ['', 'audio/mpeg', 'video/mp4', 'application/ogg', 'application/octet-stream', 'application/mp4']) {
    assert.equal(notMediaType(type), false, type);
  }
  assert.equal(looksLikeText(Buffer.alloc(0)), false);
  assert.equal(looksLikeText(Buffer.from([0x61, 0x62, 0xc3])), true, 'a character cut off at the end');
  assert.equal(looksLikeText(Buffer.from([0x61, 0xff, 0x62])), false);
});

// A plain web server on this machine, for requests that really connect.
async function localServer(handle) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ host: req.headers.host, url: req.url, encoding: req.headers['accept-encoding'], agent: req.headers['user-agent'] });
    handle(req, res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { port: server.address().port, seen, close: () => new Promise((done) => server.close(done)) };
}

test('a pinned request goes to the address it is given, with the name as the host', async () => {
  const local = await localServer((req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: 'http://elsewhere.test/' });
      return res.end();
    }
    if (req.url === '/packed') {
      res.writeHead(200, { 'content-type': 'application/rss+xml', 'content-encoding': 'gzip' });
      return res.end(gzipSync('<rss>packed</rss>'));
    }
    if (req.url === '/nothing') {
      res.writeHead(204);
      return res.end();
    }
    if (req.url === '/slow') return setTimeout(() => res.end('late'), 2000);
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-two': ['a', 'b'] });
    res.end('sound');
  });
  try {
    const target = { address: '127.0.0.1', family: 4 };
    // The name resolves nowhere: only the pinned address can be reached.
    let r = await pinnedFetch(`http://feeds.invalid:${local.port}/ep.mp3`, { headers: { 'user-agent': 'test' } }, target);
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal(r.headers.get('x-two'), 'a, b');
    assert.equal(await r.text(), 'sound');
    assert.deepEqual(local.seen[0], { host: `feeds.invalid:${local.port}`, url: '/ep.mp3', encoding: 'gzip, deflate, br', agent: 'test' });

    r = await pinnedFetch(`http://feeds.invalid:${local.port}/moved`, {}, target);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'http://elsewhere.test/');
    await r.body?.cancel();

    r = await pinnedFetch(`http://feeds.invalid:${local.port}/packed`, {}, target);
    assert.equal(r.headers.get('content-encoding'), null);
    assert.equal(await r.text(), '<rss>packed</rss>');

    r = await pinnedFetch(`http://feeds.invalid:${local.port}/nothing`, {}, target);
    assert.equal(r.status, 204);
    assert.equal(r.body, null);

    await assert.rejects(pinnedFetch(`http://feeds.invalid:${local.port}/slow`, { signal: AbortSignal.timeout(200) }, target), /abort/i);
    await assert.rejects(pinnedFetch('ftp://feeds.invalid/x', {}, target), /not a web address/);
    await assert.rejects(pinnedFetch('not a url', {}, target));
  } finally {
    await local.close();
  }
  // Nothing listening there any more.
  await assert.rejects(pinnedFetch(`http://feeds.invalid:${local.port}/ep.mp3`, {}, { address: '127.0.0.1', family: 4 }), /ECONNREFUSED/);
});

test('a name is looked up once, and the request goes to the address that was checked', async () => {
  // The first answer is a public address; asked again, the name points home.
  const answers = { 'feeds.example': ['203.0.113.10', '127.0.0.1'], 'next.example': ['203.0.113.20'] };
  const asked = [];
  const lookupFn = async (host) => {
    asked.push(host);
    const list = answers[host];
    if (!list) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    const address = list.length > 1 ? list.shift() : list[0];
    return [{ address, family: 4 }];
  };
  const opened = [];
  const real = fakeWorld().fetchFn;
  const outsideFetchFn = async (url, init, target) => {
    opened.push([new URL(url).host, target.address]);
    if (new URL(url).pathname === '/hop.xml') return new Response(null, { status: 301, headers: { location: 'http://next.example/feed.xml' } });
    return real(url.replace('next.example', 'feeds.example'), init);
  };
  const c = await start('bookorbit', { lookupFn, outsideFetchFn });
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    assert.equal(r.status, 200);
    assert.deepEqual(asked, ['feeds.example']);
    assert.deepEqual(opened, [['feeds.example', '203.0.113.10']]);

    // Now the name points home: refused before anything is opened.
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://feeds.example/feed.xml' } });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /not one the companion fetches/);
    assert.equal(opened.length, 1);

    // Each hop of a redirect is looked up and pinned in turn.
    answers['hop.example'] = ['203.0.113.30'];
    asked.length = 0;
    opened.length = 0;
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://hop.example/hop.xml' } });
    assert.equal(r.status, 200);
    assert.deepEqual(asked, ['hop.example', 'next.example']);
    assert.deepEqual(opened, [['hop.example', '203.0.113.30'], ['next.example', '203.0.113.20']]);

    // A name that is not found says so.
    r = await c.call('/podcasts/api/podcasts/feed', { token: 'anna', method: 'POST', body: { rssFeed: 'http://nowhere.example/feed.xml' } });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /nowhere\.example could not be looked up: ENOTFOUND/);
  } finally {
    await c.stop();
  }
});

test('an address is checked as a whole: any address of a name inside the machine refuses it, home network IPv4 is allowed', async () => {
  const lookupOf = (list) => async () => list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  assert.deepEqual(await addressFor('http://a.example/', lookupOf(['192.168.1.20'])), { address: '192.168.1.20', family: 4, all: [{ address: '192.168.1.20', family: 4 }] });
  assert.deepEqual(await addressFor('http://a.example/', lookupOf(['10.0.0.5', '203.0.113.9'])), {
    address: '10.0.0.5',
    family: 4,
    all: [{ address: '10.0.0.5', family: 4 }, { address: '203.0.113.9', family: 4 }],
  });
  assert.deepEqual(await addressFor('http://[2001:db8::1]/', lookupOf([])), { address: '2001:db8::1', family: 6, all: [{ address: '2001:db8::1', family: 6 }] });
  await assert.rejects(addressFor('http://a.example/', lookupOf(['203.0.113.9', '127.0.0.1'])), /not one the companion fetches/);
  await assert.rejects(addressFor('http://a.example/', lookupOf(['::1'])), /not one the companion fetches/);
  await assert.rejects(addressFor('http://a.example/', lookupOf([])), /could not be looked up/);
  await assert.rejects(addressFor('http://a.example/', async () => [{ address: 'garbage' }]), /could not be looked up/);
  await assert.rejects(addressFor('http://localhost/', lookupOf(['203.0.113.9'])), /not one the companion fetches/);
  assert.equal(await reachable('http://a.example/', lookupOf(['169.254.169.254'])), false);
  assert.equal(await reachable('http://a.example/', async () => {
    throw new Error('ENOTFOUND');
  }), true);
});

test('a BookOrbit API key that can only read changes no podcasts, even where a GET would', async () => {
  const c = await start();
  try {
    await c.call('/admin/features', { token: 'anna', method: 'PUT', body: { podcasts: true } });
    let r = await c.call('/podcasts/api/podcasts', { token: 'anna', method: 'POST', body: { media: { metadata: { feedUrl: 'http://feeds.example/feed.xml' } } } });
    const show = await r.json();
    await c.call('/podcasts/access', { token: 'anna', method: 'PUT', body: { users: [path.join('bookorbit', '8')] } });
    assert.equal(c.world.hits.keyChecks.length, 0, 'sign-ins that are not keys are never checked');

    assert.equal((await c.call('/podcasts/api/libraries', { token: 'bok_annareads' })).status, 200);
    assert.equal((await c.call(`/podcasts/api/items/${show.id}`, { token: 'bok_annareads' })).status, 200);
    assert.equal(c.world.hits.keyChecks.length, 0, 'reads are never checked');

    const refused = [
      ['bok_annareads', '/podcasts/api/podcasts', 'POST', { media: { metadata: { feedUrl: 'http://feeds.example/other.xml' } } }],
      ['bok_annareads', `/podcasts/api/podcasts/${show.id}/checknew`, 'GET'],
      ['bok_annareads', `/podcasts/api/podcasts/${show.id}/clear-queue`, 'GET'],
      ['bok_annareads', `/podcasts/api/items/${show.id}`, 'DELETE'],
      ['bok_annareads', '/podcasts/access', 'PUT', { users: [] }],
      ['bok_benreads', '/podcasts/api/me/listening', 'PATCH', { record: true }],
      ['bok_benreads', `/podcasts/api/me/progress/podcast-${show.id}-x/remove-from-continue-listening`, 'GET'],
    ];
    for (const [token, where, method, body] of refused) {
      r = await c.call(where, { token, method, body });
      assert.equal(r.status, 403, `${method} ${where}`);
      assert.equal((await r.json()).code, 'read-only-key');
    }
    assert.deepEqual(c.world.hits.keyChecks, ['Bearer bok_annareads', 'Bearer bok_benreads']);
    assert.equal((await (await c.call(`/podcasts/api/items/${show.id}`, { token: 'anna' })).json()).id, show.id, 'the show is still there');

    r = await c.call(`/podcasts/api/podcasts/${show.id}/checknew`, { token: 'bok_annawrites' });
    assert.equal(r.status, 200);
    assert.equal(c.world.hits.keyChecks.length, 3);
  } finally {
    await c.stop();
  }
});

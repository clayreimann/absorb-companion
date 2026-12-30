// The Absorb companion: a small store for things an Audiobookshelf or
// BookOrbit server has no place for. It has no accounts and no pages of its
// own. Every request carries the token the app already has, and that token is
// checked against the one server it was started for, so a person can only
// ever read and write what is filed under their own account there.
//
// It listens on loopback unless told otherwise. Whatever serves the address
// people sign in at hands it the requests under /absorb/companion/. Nothing
// here needs installing: it is plain Node.
import { createHash, randomBytes } from 'node:crypto';
import { appendFile, chown, lchown, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createPodcasts } from './podcasts.mjs';
import { FINISHED_YEARS, REGIONS, SCHEDULES, createArrivals, createSeriesScan, scanSettings } from './series.mjs';
import { createTogether } from './together.mjs';

export const VERSION = '0.1.0';
const API = 1;
// Every service the companion has, and whether it is on before an admin has
// chosen. One that shows a person's things to other people should start off.
// rating-names is a choice inside ratings: whether a rating carries the name
// of who gave it.
// Off until an admin says so: the ones that show people each other's names.
const FEATURE_DEFAULTS = {
  sync: true,
  ratings: false,
  'rating-names': true,
  announcements: true,
  recommendations: false,
  notes: true,
  // On, since nobody is shown until they choose to share for themselves.
  reading: true,
  // Off until an admin says so: it shows people each other's names.
  together: false,
  // Off until an admin has given the companion a key and wants it.
  series: false,
  // Off until an admin wants it: it fills the data folder with episodes.
  podcasts: false,
};
// What a kind of server already does for itself, and so is not offered there.
const NOT_OFFERED_ON = { notes: 'bookorbit', podcasts: 'audiobookshelf' };
const KNOWN_FEATURES = Object.keys(FEATURE_DEFAULTS);
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_LINES = 500;
const LOG_LINES_MOST = 5000;
const LOG_KEPT = 1000;
const LOG_WAIT_MOST_S = 25;
const LOG_WAITS_MOST = 8;
const LOG_GATHER_MS = 150;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_SMALL_BODY = 64 * 1024;
const MAX_REVIEW = 5000;
const MAX_NOTE = 10000;
const MAX_RECOMMENDATION_NOTE = 500;
const MAX_RECOMMENDATIONS = 2000;
const MAX_READING = 30;
const READING_KEPT_MS = 60 * 24 * 60 * 60 * 1000;
const READING_RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const READING_STARTED = 0.01;
const READING_SHOWN = 10;
const READING_FROM_SERVER_MS = 2 * 60 * 1000;
const READING_WAIT_MS = 3000;
const READING_SERVED_MS = 60 * 60 * 1000;
const BOOK_REMEMBERED_MS = 6 * 60 * 60 * 1000;
const BOOKS_REMEMBERED = 5000;
const MAX_PINS = 50;
const MAX_POSITION = 10 * 365 * 24 * 60 * 60;
const MAX_ID = 200;
const MAX_REMOVED = 2000;
const MAX_SERVER_KEY = 4096;
const MAX_LABEL = 300;
const MAX_ANNOUNCEMENT = 1000;
const MAX_ANNOUNCEMENTS = 20;
const MAX_RECIPIENTS = 200;
const PERSON_SEEN_AGAIN_MS = 24 * 60 * 60 * 1000;
const USER_CACHE_MS = 5 * 60 * 1000;
const USER_CACHE_MAX = 2000;
const KIND_RETRY_MS = 5000;
// BookOrbit shuts out every API key from an address after 30 refused ones in
// a minute, and every companion user comes from the companion's address.
const KEYS_REFUSED_MOST = 20;
const KEYS_REFUSED_MS = 60 * 1000;
const MAX_RATINGS_EACH = 10000;
const MAX_NOTES_EACH = 10000;
const DRAFT_KEPT_MS = 10 * 60 * 1000;
const CLOSE_AFTER_REFUSAL_MS = 1000;
const SERVER_TIMEOUT_MS = 10000;
const SERVER_LIST_TIMEOUT_MS = 60000;
const SERIES_LOOK_MS = 10 * 60 * 1000;
// An app that asks gets a fresh look when the last one is older than this.
const ARRIVALS_ASKED_MS = 60 * 1000;
// Headers that belong to one connection or one request body, not to the
// person: never handed on to the server.
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The podcast addresses that change something on a GET. They keep the shape
// of the Audiobookshelf ones the app already calls.
export function podcastGetChanges(parts) {
  if (parts[0] !== 'api') return false;
  if (parts[1] === 'podcasts' && parts.length === 4) return parts[3] === 'checknew' || parts[3] === 'clear-queue';
  return parts[1] === 'me' && parts[2] === 'progress' && parts.length === 5 && parts[4] === 'remove-from-continue-listening';
}
const NOT_PASSED_ON = new Set([
  'host', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'transfer-encoding',
  'proxy-authorization', 'proxy-connection', 'content-length', 'content-type', 'content-encoding',
  'accept', 'accept-encoding', 'expect', 'x-real-ip', 'forwarded',
  'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'range',
]);

export function readFeatures(text) {
  if (text == null || text.trim() === '') return [...KNOWN_FEATURES];
  const asked = text.split(/[\s,]+/).map((f) => f.trim().toLowerCase()).filter(Boolean);
  return KNOWN_FEATURES.filter((f) => asked.includes(f));
}

// The folder a person's files go in. An id made of plain characters is kept
// readable; anything else is hashed, so no id can name a path of its choosing.
export function userFolder(kind, id) {
  const plain = /^[A-Za-z0-9_-]{1,80}$/.test(id);
  const name = plain ? id : createHash('sha256').update(id).digest('hex').slice(0, 40);
  return path.join(kind, name);
}

// [features] is the most the container allows, from its own settings. Which
// of those are on is the admins' choice, made in Absorb and kept in the data
// folder.
// A rating as it is kept: quarter steps from a quarter of a star up to five.
// Null for anything that is not one.
export function ratingValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const stepped = Math.round(value * 4) / 4;
  return stepped >= 0.25 && stepped <= 5 ? stepped : null;
}

function label(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_LABEL) : '';
}

const HIDDEN = '[hidden]';

// Where a file is written before it is swapped in. The random part keeps two
// writes in the same millisecond apart.
export function draftOf(file) {
  return `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
}

const DRAFT_NAME = /\.\d+\.\d+(\.[0-9a-f]{8})?\.tmp$/;

// Anything that opens a door is taken out of a line before it is kept.
export function scrubLog(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, `$1 ${HIDDEN}`)
    .replace(/(\b(?:token|access_token|refresh_token|api_?key|key|sig|signature|password|secret)["']?\s*[=:]\s*["']?)[^&\s"',;}]+/gi, `$1${HIDDEN}`)
    .replace(/bok_[A-Za-z0-9]{20,}[A-Za-z0-9_-]*/g, HIDDEN)
    // A dot written as %2E in an address still splits a token into its parts.
    .replace(/[A-Za-z0-9_-]{8,}(?:(?:\.|%2e)[A-Za-z0-9_-]{8,}){1,2}/gi, (m) => (m.split(/\.|%2e/i).some((p) => p.length >= 20) ? HIDDEN : m));
}

// The address of a request as it is logged: never the query, and never the
// link token a podcast stream or download carries in its path.
export function loggedPath(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl, 'http://companion').pathname;
  } catch (_) {
    return '(unreadable address)';
  }
  const parts = pathname.split('/');
  const at = parts.indexOf('media');
  if (at > 0 && parts[at - 1] === 'podcasts') {
    if (parts[at + 1] === 'stream' && parts.length > at + 2) parts[at + 2] = HIDDEN;
    if (parts[at + 1] === 'file' && parts.length > at + 4) parts[at + 4] = HIDDEN;
  }
  return parts.join('/');
}

export function createCompanion({
  serverUrl,
  dataDir,
  features = KNOWN_FEATURES,
  fetchFn = fetch,
  log: print = console.log,
  logMaxBytes = LOG_MAX_BYTES,
  readingEveryMs = READING_FROM_SERVER_MS,
  seriesPauseMs = 250,
  arrivalsEveryMs = ARRIVALS_ASKED_MS,
  arrivalsSettleMs,
  userCacheMax = USER_CACHE_MAX,
  kindRetryMs = KIND_RETRY_MS,
  keysRefusedMs = KEYS_REFUSED_MS,
  lookupFn,
  outsideFetchFn,
  togetherNow,
}) {
  const logFile = path.join(dataDir, 'companion.log');
  let logLine = Promise.resolve();
  let logSize = null;
  let logBroken = false;
  let logClosed = false;
  // The newest lines since this start, so an admin watching the log is sent
  // only what is new. With the mark of this start the count makes the stamp
  // the app sends back, so a stamp from before a restart never matches.
  const logBoot = randomBytes(6).toString('base64url');
  let logCount = 0;
  const logRecent = [];
  const logWaiters = new Set();
  let logWake = null;
  let logStopped = false;
  const logStamp = () => `${logBoot}.${logCount}`;

  // Every line goes where it always went, and into companion.log in the data
  // folder, one write after another. A disk that will not take it is told
  // about once and the companion carries on.
  function log(message) {
    const clean = scrubLog(message);
    print(clean);
    if (logClosed) return;
    const stamp = new Date().toISOString();
    const text = `${stamp} ${clean.replace(/\r?\n/g, `\n${' '.repeat(stamp.length + 1)}`)}\n`;
    logLine = logLine.then(() => keepLine(text));
    const lines = text.split(/\r?\n/).filter((l) => l !== '');
    logCount += lines.length;
    logRecent.push(...lines.slice(-LOG_KEPT));
    if (logRecent.length > LOG_KEPT) logRecent.splice(0, logRecent.length - LOG_KEPT);
    // A burst of lines goes out together, not one answer for each.
    if (logWaiters.size && !logWake && !logStopped) logWake = setTimeout(wakeLogWaiters, LOG_GATHER_MS);
  }

  async function keepLine(text) {
    if (logClosed) return;
    const bytes = Buffer.byteLength(text);
    try {
      if (logSize === null) {
        await mkdir(dataDir, { recursive: true });
        const found = await stat(logFile).catch((e) => {
          if (e.code === 'ENOENT') return null;
          throw e;
        });
        logSize = found && found.isFile() ? found.size : 0;
      }
      if (logSize > 0 && logSize + bytes > logMaxBytes) {
        await rename(logFile, `${logFile}.1`);
        logSize = 0;
      }
      await appendFile(logFile, text);
      logSize += bytes;
      if (logBroken) {
        logBroken = false;
        print(`[companion] ${logFile} can be written again`);
      }
    } catch (e) {
      logSize = null;
      if (!logBroken) {
        logBroken = true;
        print(`[companion] could not write ${logFile}, lines only go to the console until it can: ${e.message}`);
      }
    }
  }

  // The lines of the log, oldest first, across the file before the last
  // turn-over and the current one.
  async function logFileLines() {
    let lines = [];
    for (const file of [`${logFile}.1`, logFile]) {
      try {
        lines = lines.concat((await readFile(file, 'utf8')).split(/\r?\n/).filter((l) => l !== ''));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return lines;
  }

  // The newest lines from the file, with the stamp of the last one in it.
  async function sendWholeLog(res, count) {
    const at = logCount;
    await logLine;
    const lines = await logFileLines();
    // Lines logged while the file was read may be in it already. They count
    // in the stamp, so they are not sent again as new.
    const later = logCount - at;
    let shown = 0;
    if (later > 0 && later <= logRecent.length) {
      const after = logRecent.slice(logRecent.length - later);
      for (let j = Math.min(later, lines.length); j > 0 && !shown; j--) {
        const end = lines.slice(-j);
        if (end.every((l, i) => l === after[i])) shown = j;
      }
    }
    if (res.writableEnded || res.destroyed) return;
    send(res, 200, { version: VERSION, stamp: `${logBoot}.${at + shown}`, lines: lines.slice(-count) });
  }

  // The lines after a stamp of this start, from memory, or the newest lines
  // from the file when those no longer reach back to it or are too many.
  async function sendLogSince(res, since, count) {
    const added = logCount - since;
    if (added > logRecent.length || added > count) return sendWholeLog(res, count);
    send(res, 200, { version: VERSION, stamp: logStamp(), lines: logRecent.slice(logRecent.length - added), added: true });
  }

  function sinceOf(text) {
    const m = /^([A-Za-z0-9_-]+)\.(\d{1,15})$/.exec(text ?? '');
    if (!m || m[1] !== logBoot) return null;
    const count = Number(m[2]);
    return count <= logCount ? count : null;
  }

  function holdLog(res, since, count, wait) {
    // One more than the cap: the oldest is answered now.
    if (logWaiters.size >= LOG_WAITS_MOST) answerLogWait(logWaiters.values().next().value);
    const w = { res, since, count, timer: null };
    w.timer = setTimeout(() => answerLogWait(w), wait * 1000);
    logWaiters.add(w);
    // The other side hung up: nothing left to answer.
    res.on('close', () => {
      logWaiters.delete(w);
      clearTimeout(w.timer);
    });
  }

  function answerLogWait(w) {
    logWaiters.delete(w);
    clearTimeout(w.timer);
    if (w.res.writableEnded || w.res.destroyed) return;
    if (logStopped) return send(w.res, 503, { error: 'The companion is stopping.' }, { connection: 'close' });
    sendLogSince(w.res, w.since, w.count).catch((e) => {
      if (!w.res.headersSent) send(w.res, 500, { error: 'The companion hit a problem.' });
      else w.res.end();
      log(`[companion] GET /admin/logs failed: ${e.stack || e}`);
    });
  }

  function wakeLogWaiters() {
    logWake = null;
    for (const w of [...logWaiters]) if (w.since < logCount) answerLogWait(w);
  }

  // Answers every request waiting on the log at once, so the companion can
  // close fast.
  function stopLogWaits() {
    logStopped = true;
    clearTimeout(logWake);
    logWake = null;
    for (const w of [...logWaiters]) answerLogWait(w);
  }

  // Who each request turned out to be, for its line in the log.
  const signedInAs = new WeakMap();

  function logRequest(req, res, began) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) && res.statusCode < 400) return;
    const user = signedInAs.get(req);
    const by = user ? ` by ${user.kind} user ${user.folder}` : '';
    const cut = res.writableFinished ? '' : ' (cut off)';
    log(`[companion] ${req.method} ${loggedPath(req.url)} ${res.statusCode} ${Date.now() - began} ms${by}${cut}`);
  }

  const server = serverUrl.replace(/\/+$/, '');
  const users = new Map();
  // Reads that change something all the same, kept to the address shapes
  // the app already uses.
  const changingGets = new WeakSet();
  let kind = null;
  let kindAsking = null;
  let kindFailedAt = 0;
  // When the server last refused a BookOrbit API key, oldest first.
  const keysRefused = [];
  let chosen = null;

  const choicesFile = path.join(dataDir, 'config.json');

  // One JSON file shared by everyone on the server, held in memory once read.
  // Changes run one after another and each is written beside the old copy and
  // swapped in, so two people saving at once cannot lose each other's change.
  function shared(name, empty) {
    const file = path.join(dataDir, name);
    let data = null;
    let line = Promise.resolve();
    async function read() {
      if (data) return data;
      try {
        const found = JSON.parse(await readFile(file, 'utf8'));
        if (!found || typeof found !== 'object' || Array.isArray(found)) throw new Error('not one JSON object');
        data = { ...empty(), ...found };
      } catch (e) {
        if (e.code !== 'ENOENT') {
          // Set aside, never written over: it may be all there is of it.
          const aside = `${file}.unreadable-${Date.now()}`;
          await rename(file, aside).catch(() => {});
          log(`[companion] could not read ${file} (${e.message}); it was moved to ${aside} and a new one started`);
        }
        data = empty();
      }
      return data;
    }
    function change(fn) {
      const run = line.then(async () => {
        const d = await read();
        const out = await fn(d);
        await mkdir(path.dirname(file), { recursive: true });
        const draft = draftOf(file);
        await writeFile(draft, JSON.stringify(d));
        await rename(draft, file);
        return out;
      });
      line = run.catch(() => {});
      return run;
    }
    return { read, change };
  }

  const ratings = shared('ratings.json', () => ({ items: {} }));
  const announcements = shared('announcements.json', () => ({ items: [], seen: {} }));
  const recommendations = shared('recommendations.json', () => ({ items: [] }));
  // What each person who chose to share is part way through. Being in here
  // at all is the choice: leaving takes everything of theirs out.
  const reading = shared('reading.json', () => ({ by: {}, pins: {} }));
  // Each person's own notes on books. Nobody else is ever sent them.
  const notes = shared('notes.json', () => ({ by: {} }));
  // Everyone who has used Absorb with this server, by the name the server
  // knows them as: who an admin can pick when a note is not for everyone.
  const people = shared('people.json', () => ({ items: {} }));

  const together = createTogether({ shared, ...(togetherNow ? { now: togetherNow } : {}) });

  const podcasts = createPodcasts({
    dataDir,
    shared,
    fetchFn,
    log,
    send,
    readBody,
    people,
    isOn: async () => (await featuresOn()).includes('podcasts'),
    ...(lookupFn ? { lookupFn } : {}),
    ...(outsideFetchFn ? { outsideFetchFn } : {}),
  });

  // A key of the server that an admin handed over, so the companion can do
  // work there with nobody's app open. It stays in a file only this program's
  // account can read, and no answer ever carries it.
  const keyFile = path.join(dataDir, 'server-key.json');
  let serverKey;

  async function keptKey() {
    if (serverKey !== undefined) return serverKey;
    try {
      const found = JSON.parse(await readFile(keyFile, 'utf8'));
      serverKey = found && typeof found.key === 'string' && found.key ? found : null;
    } catch (e) {
      if (e.code !== 'ENOENT') log(`[companion] could not read ${keyFile}: ${e.message}`);
      serverKey = null;
    }
    return serverKey;
  }

  async function keepKey(next) {
    if (next) {
      await mkdir(dataDir, { recursive: true });
      const draft = draftOf(keyFile);
      await writeFile(draft, JSON.stringify(next), { mode: 0o600 });
      await rename(draft, keyFile);
    } else {
      await rm(keyFile, { force: true });
    }
    serverKey = next;
  }

  // Who a key belongs to, asked of the server with nothing else sent along:
  // that is how the companion will be using it.
  async function keyOwner(key) {
    const which = await serverKind();
    if (!which) return { down: true };
    let reply;
    try {
      reply = await ask(which === 'bookorbit' ? '/api/v1/auth/me' : '/api/me', { authorization: `Bearer ${key}` });
    } catch (_) {
      return { down: true };
    }
    if (reply.status === 401 || reply.status === 403) return { refused: true };
    if (!reply.ok) return { down: true };
    const me = await reply.json().catch(() => null);
    const id = me && me.id != null ? String(me.id) : '';
    if (!id) return { down: true };
    const admin = which === 'bookorbit' ? me.isSuperuser === true : me.type === 'root' || me.type === 'admin';
    return { id, admin, name: label(me.username) || label(me.name) || label(me.email) };
  }

  // Whether a BookOrbit key may make changes and act as an admin. Asking the
  // server who the key is does not tell: isSuperuser there is the key's admin
  // power, and whether it only reads is a separate setting. Only the server's
  // list of keys says, and it only shows that list to a signed-in session, so
  // it is asked with the sign-in of the admin handing the key over. A key is
  // found there by its id when the app made it, and by its last characters.
  async function boKeyGrant(req, user, key, ownerId, keyId) {
    const list = ownerId === user.id ? '/api/v1/api-keys' : `/api/v1/users/${encodeURIComponent(ownerId)}/api-keys`;
    let reply;
    try {
      reply = await ask(list, { ...alongside(req), authorization: req.headers.authorization });
    } catch (_) {
      return { down: true };
    }
    if (reply.status === 401 || reply.status === 403 || reply.status === 404) return { unknown: true };
    if (!reply.ok) return { down: true };
    const keys = await reply.json().catch(() => null);
    if (!Array.isArray(keys)) return { down: true };
    const byHint = keys.filter((k) => k && typeof k === 'object' && !k.revokedAt && typeof k.hint === 'string' && k.hint.length >= 4 && key.endsWith(k.hint));
    const byId = keyId ? byHint.filter((k) => String(k.id) === keyId) : [];
    const found = byId.length ? byId : byHint;
    if (!found.length) return { unknown: true };
    if (found.some((k) => k.access !== 'write')) return { readOnly: true };
    if (found.some((k) => k.admin !== true)) return { notAdmin: true };
    return { ok: true };
  }

  // A sign-in token is not a key: it runs out, and it is the person.
  async function looksLikeKey(key) {
    if ((await serverKind()) === 'bookorbit') return key.startsWith('bok_');
    const parts = key.split('.');
    if (parts.length !== 3) return false;
    try {
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).type === 'api';
    } catch (_) {
      return false;
    }
  }

  async function keyStatus() {
    const kept = await keptKey();
    if (!kept) return { set: false };
    const owner = await keyOwner(kept.key);
    return {
      set: true,
      owner: kept.owner || '',
      ownerId: kept.ownerId || '',
      by: kept.by || '',
      at: kept.at || 0,
      keyId: kept.keyId || '',
      // Null when the server could not be asked just now.
      working: owner.down ? null : owner.admin === true,
    };
  }

  // One request to the server as the companion itself. Null when there is no
  // key or the server did not answer.
  async function withKey(pathname) {
    const kept = await keptKey();
    if (!kept) return null;
    try {
      return await ask(pathname, { authorization: `Bearer ${kept.key}` });
    } catch (_) {
      return null;
    }
  }

  // The same, for the long lists the series scan reads: the JSON it answered
  // with, null when the server has no such thing, and an error for anything
  // else, so a server that is down is never read as an empty library.
  async function keyRequest(pathname, { method = 'GET', body } = {}) {
    const kept = await keptKey();
    if (!kept) throw new Error('there is no server key');
    const reply = await fetchFn(server + pathname, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${kept.key}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(SERVER_LIST_TIMEOUT_MS),
    });
    if (reply.status === 404) return null;
    if (!reply.ok) throw new Error(`the server answered ${reply.status} for ${pathname.split('?')[0]}`);
    return reply.json();
  }

  // What the series scan has learned, and what it found last time.
  const seriesState = shared('series-state.json', () => ({ region: '', series: {}, books: {} }));
  const seriesFound = shared('series-scan.json', () => ({
    settings: { schedule: 'daily', region: 'us' },
    at: 0,
    startedAt: 0,
    region: '',
    libraries: {},
    report: null,
  }));
  const seriesScan = createSeriesScan({
    kind: () => serverKind(),
    request: keyRequest,
    fetchFn,
    state: seriesState,
    results: seriesFound,
    log,
    pauseMs: seriesPauseMs,
  });

  // Books in a series that were added to the server lately, and how far
  // down that list each person has been told.
  const arrivalsKept = shared('series-arrivals.json', () => ({ marks: {}, waiting: [], items: [], seen: {}, off: {} }));
  const arrivals = createArrivals({
    kind: () => serverKind(),
    request: keyRequest,
    state: arrivalsKept,
    log,
    settleMs: arrivalsSettleMs,
    askAgainMs: arrivalsSettleMs,
  });
  const arrivalsLook = () => arrivals.look().catch((e) => log(`[companion] could not look for new books: ${e.message}`));

  // What the last scan found in one library, as the Scan Series page reads
  // it, with the admin's choices for that library's series.
  // Books taken off the scan for good. An admin takes one off for everyone;
  // anyone else only for themselves.
  const seriesRemoved = shared('series-removed.json', () => ({ everyone: {}, by: {} }));

  async function seriesIn(lib, user, { brief = false } = {}) {
    const d = await seriesFound.read();
    const chosen = scanSettings(d.settings);
    const found = Object.hasOwn(d.libraries, lib) ? d.libraries[lib] : null;
    const here = (keys) => keys.filter((k) => k.startsWith(`${lib}|`)).map((k) => k.slice(lib.length + 1));
    const gone = await seriesRemoved.read();
    const own = Object.hasOwn(gone.by, user.folder) ? gone.by[user.folder] : {};
    const off = new Set([...Object.keys(gone.everyone), ...Object.keys(own)]);
    // Rows as the scan found them, less the books this person does not see.
    const rows = (from, ...lists) => ((found && found[from]) || [])
      .map((r) => {
        const one = { ...r };
        for (const list of lists) one[list] = (r[list] || []).filter((b) => b && !off.has(b.asin));
        return one;
      })
      .filter((r) => lists.some((list) => r[list].length));
    return {
      at: found ? d.at || 0 : 0,
      region: d.region || '',
      running: seriesScan.running,
      progress: seriesScan.progress,
      admin: user.admin,
      finishedAfterYears: chosen.finishedAfterYears,
      results: brief ? [] : rows('results', 'upcomingBooks', 'recentBooks'),
      missing: brief ? [] : rows('missing', 'missingBooks'),
      // An admin sees what is off for everyone, to be able to put it back.
      removed: brief ? [] : [
        ...Object.values(own),
        ...(user.admin ? Object.values(gone.everyone).map((e) => ({ ...e, everyone: true })) : []),
      ],
      skipped: (found && found.skipped) || [],
      report: (found && found.report) || null,
      always: here(chosen.always),
      never: here(chosen.never),
    };
  }

  const plainId = (v) => (typeof v === 'string' && v && v.length <= MAX_ID && !/[\u0000-\u001f|]/.test(v) ? v : '');

  // What a removed book keeps of what the app sent: what the Scan Series
  // page shows of it and needs to put it back in its list.
  function removedBook(book, asin) {
    const out = { asin };
    const texts = { title: MAX_LABEL, subtitle: MAX_LABEL, authors: MAX_LABEL, narrators: MAX_LABEL, releaseDate: 40, sequence: 40, sort: 40, coverUrl: 2000, publisherSummary: MAX_REVIEW };
    for (const [name, most] of Object.entries(texts)) {
      if (typeof book[name] === 'string') out[name] = book[name].trim().slice(0, most);
    }
    for (const name of ['runtimeMinutes', 'rating', 'numRatings']) {
      if (typeof book[name] === 'number' && Number.isFinite(book[name])) out[name] = book[name];
    }
    if (Array.isArray(book.allAsins)) out.allAsins = book.allAsins.map((a) => plainId(a)).filter(Boolean).slice(0, 50);
    if (typeof book._owned === 'boolean') out._owned = book._owned;
    return out;
  }

  async function seriesStatus() {
    const d = await seriesFound.read();
    const chosen = scanSettings(d.settings);
    return {
      schedule: chosen.schedule,
      weekday: chosen.weekday,
      monthDay: chosen.monthDay,
      scheduleDeep: chosen.scheduleDeep,
      region: chosen.region,
      finishedAfterYears: chosen.finishedAfterYears,
      hasKey: !!(await keptKey()),
      running: seriesScan.running,
      progress: seriesScan.progress,
      at: d.at || 0,
      report: d.report || null,
      error: d.error || '',
    };
  }

  // Runs the scan when its schedule says so. Looked at now and then for as
  // long as the companion is up.
  async function seriesLook() {
    if (!(await featuresOn()).includes('series') || !(await keptKey())) return;
    await arrivalsLook();
    if (!(await seriesScan.due())) return;
    seriesScan.start('the schedule', { deep: scanSettings((await seriesFound.read()).settings).scheduleDeep });
  }

  // The libraries a person can open, so nobody is told what is missing from
  // one they cannot see. Null means all of them.
  async function librariesOf(req, user) {
    if (user.libraries !== undefined) return user.libraries;
    if (user.kind !== 'bookorbit') return null;
    const reply = await ask('/api/v1/libraries', { ...alongside(req), authorization: req.headers.authorization });
    if (!reply.ok) throw new Error(`the server answered ${reply.status} when asked for libraries`);
    const list = await reply.json();
    user.libraries = (Array.isArray(list) ? list : []).map((l) => String(l && l.id));
    return user.libraries;
  }

  // With a key, the companion reads for itself where the people who chose to
  // share are, so it is right whatever app or version they listen with. Only
  // Audiobookshelf lets a key see that; on BookOrbit each person's own app
  // goes on sending it.
  const booksKnown = new Map();
  const readingServed = new Map();
  let readingAsked = 0;
  let readingRun = null;

  // A book's name and chapters. Null when the server could not be asked,
  // { gone: true } when it has no such book.
  async function bookOnServer(id) {
    const known = booksKnown.get(id);
    if (known && known.until > Date.now()) return known;
    const reply = await withKey(`/api/items/${encodeURIComponent(id)}?expanded=1`);
    if (!reply) return null;
    let found;
    if (reply.status === 404) {
      found = { gone: true };
    } else if (!reply.ok) {
      return null;
    } else {
      const item = await reply.json().catch(() => null);
      const media = item && item.media;
      if (!media || item.mediaType === 'podcast') {
        found = { gone: true };
      } else {
        const about = media.metadata || {};
        found = {
          title: label(about.title),
          author: label(about.authorName),
          chapters: (Array.isArray(media.chapters) ? media.chapters : [])
            .filter((c) => c && typeof c.start === 'number' && typeof c.end === 'number')
            .map((c) => ({ start: c.start, end: c.end, title: label(c.title) })),
        };
      }
    }
    if (booksKnown.size >= BOOKS_REMEMBERED) booksKnown.clear();
    found.until = Date.now() + BOOK_REMEMBERED_MS;
    booksKnown.set(id, found);
    return found;
  }

  // A book's title and author as the server has them, read with the server
  // key. Null when there is no key, no such book, or no answer.
  async function bookName(id) {
    const which = await serverKind();
    if (which === 'audiobookshelf') {
      const book = await bookOnServer(id);
      return book && !book.gone && book.title ? { title: book.title, author: book.author } : null;
    }
    if (which !== 'bookorbit' || !/^\d{1,15}$/.test(id)) return null;
    const reply = await withKey(`/api/v1/books/${encodeURIComponent(id)}`);
    if (!reply || !reply.ok) return null;
    const book = await reply.json().catch(() => null);
    if (!book || !label(book.title)) return null;
    const authors = (Array.isArray(book.authors) ? book.authors : [])
      .map((a) => label(typeof a === 'string' ? a : a && a.name))
      .filter(Boolean);
    return { title: label(book.title), author: label(authors.join(', ')) };
  }

  // What one person is part way through, by the same rule the app uses:
  // books started, touched in the last month, the latest few. A book that
  // was being shared and is now finished stays, as finished. Null when the
  // server would not say.
  async function readingOnServer(userId, had) {
    const reply = await withKey(`/api/users/${encodeURIComponent(userId)}`);
    if (!reply || !reply.ok) return null;
    const them = await reply.json().catch(() => null);
    if (!them || !Array.isArray(them.mediaProgress)) return null;
    const now = Date.now();
    const rows = [];
    for (const mp of them.mediaProgress) {
      if (!mp || typeof mp.libraryItemId !== 'string' || !mp.libraryItemId || mp.episodeId) continue;
      const id = mp.libraryItemId;
      if (id.length > MAX_ID || id in {}) continue;
      const heard = typeof mp.progress === 'number' ? mp.progress : 0;
      const read = typeof mp.ebookProgress === 'number' ? mp.ebookProgress : 0;
      const at = typeof mp.lastUpdate === 'number' && mp.lastUpdate > 0 ? Math.min(mp.lastUpdate, now) : 0;
      rows.push({
        id,
        p: Math.round(Math.min(1, Math.max(0, heard, read)) * 1000) / 1000,
        f: mp.isFinished === true,
        at,
        t: typeof mp.currentTime === 'number' && mp.currentTime > 0 ? Math.round(mp.currentTime) : null,
      });
    }
    const going = rows
      .filter((r) => !r.f && r.p >= READING_STARTED && now - r.at < READING_RECENT_MS)
      .sort((a, b) => b.at - a.at)
      .slice(0, READING_SHOWN);
    const done = rows.filter((r) => r.f && Object.hasOwn(had, r.id) && now - r.at < READING_KEPT_MS);
    const items = {};
    for (const r of [...going, ...done].slice(0, MAX_READING)) {
      const book = await bookOnServer(r.id);
      if (book && book.gone) continue;
      const was = Object.hasOwn(had, r.id) ? had[r.id] : null;
      if (!book && !was) continue;
      const chapter = book && !r.f && r.t != null ? book.chapters.find((c) => r.t >= c.start && r.t < c.end) : null;
      items[r.id] = {
        title: book ? book.title : was.title,
        author: book ? book.author : was.author,
        p: r.f ? 1 : r.p,
        at: r.at || now,
        ...(r.f ? { f: true } : {}),
        ...(!r.f && r.t != null ? { t: r.t } : {}),
        ...(chapter && chapter.title ? { c: chapter.title } : {}),
      };
    }
    return items;
  }

  async function readingFromServer() {
    if ((await serverKind()) !== 'audiobookshelf' || !(await keptKey())) return;
    if (!(await featuresOn()).includes('reading')) return;
    const prefix = 'audiobookshelf' + path.sep;
    const next = {};
    for (const [who, p] of Object.entries((await reading.read()).by)) {
      if (!who.startsWith(prefix)) continue;
      const items = await readingOnServer(p.uid || path.basename(who), p.items);
      if (items) next[who] = items;
    }
    const now = (await reading.read()).by;
    const moved = Object.entries(next).filter(
      ([who, items]) => Object.hasOwn(now, who) && JSON.stringify(now[who].items) !== JSON.stringify(items),
    );
    // Nothing is written when nobody moved.
    if (moved.length) {
      await reading.change((data) => {
        for (const [who, items] of moved) if (Object.hasOwn(data.by, who)) data.by[who].items = items;
      });
    }
    for (const who of Object.keys(next)) readingServed.set(who, Date.now());
  }

  // Brings shared reading up to date before it is shown, at most every so
  // often, and never keeps the person asking waiting long.
  async function readingUpToDate({ now = false } = {}) {
    if (now) readingAsked = 0;
    if (!readingRun && Date.now() - readingAsked >= readingEveryMs) {
      readingAsked = Date.now();
      readingRun = readingFromServer()
        .catch((e) => log(`[companion] could not read progress from the server: ${e.message}`))
        .finally(() => {
          readingRun = null;
        });
    }
    if (!readingRun) return;
    let timer;
    await Promise.race([readingRun, new Promise((done) => (timer = setTimeout(done, READING_WAIT_MS)))]);
    clearTimeout(timer);
  }

  const readingIsServed = (who) => Date.now() - (readingServed.get(who) || 0) < READING_SERVED_MS;

  // Whether they are an admin goes in too, as the server last said: a podcast
  // link made for an admin only works while that is still so.
  async function remember(user) {
    const known = (await people.read()).items[user.folder];
    if (known && known.name === user.name && known.admin === user.admin && Date.now() - known.at < PERSON_SEEN_AGAIN_MS) return;
    await people
      .change((data) => {
        data.items[user.folder] = { name: user.name, admin: user.admin, at: Date.now() };
      })
      .catch((e) => log(`[companion] could not note who signed in: ${e.message}`));
  }

  async function choices() {
    if (chosen) return chosen;
    let saved = {};
    try {
      const read = JSON.parse(await readFile(choicesFile, 'utf8'));
      if (read && typeof read.features === 'object' && read.features) saved = read.features;
    } catch (e) {
      if (e.code !== 'ENOENT') log(`[companion] could not read ${choicesFile}, using the defaults: ${e.message}`);
    }
    chosen = {};
    for (const f of KNOWN_FEATURES) chosen[f] = typeof saved[f] === 'boolean' ? saved[f] : FEATURE_DEFAULTS[f];
    return chosen;
  }

  async function offered() {
    const which = await serverKind();
    return KNOWN_FEATURES.filter((f) => NOT_OFFERED_ON[f] !== which);
  }

  async function featuresOn() {
    const picked = await choices();
    return (await offered()).filter((f) => features.includes(f) && picked[f]);
  }

  async function featureList() {
    const picked = await choices();
    return (await offered()).map((f) => ({ id: f, on: picked[f], allowed: features.includes(f) }));
  }

  async function ask(pathname, headers) {
    return fetchFn(server + pathname, {
      headers: { accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
    });
  }

  async function findKind() {
    try {
      const options = await ask('/api/v1/auth/login-options', {});
      if (options.ok && (options.headers.get('content-type') || '').includes('json')) return 'bookorbit';
    } catch (_) {}
    try {
      const ping = await ask('/ping', {});
      if (ping.ok) {
        const body = await ping.json().catch(() => null);
        if (body && body.success === true) return 'audiobookshelf';
      }
    } catch (_) {}
    return null;
  }

  // Which server this is, asked the same way the app asks. Only a clear
  // answer is remembered, so a server that was down at first is asked again,
  // though not more than every few seconds, and requests waiting meanwhile
  // share the one ask.
  async function serverKind() {
    if (kind) return kind;
    if (Date.now() - kindFailedAt < kindRetryMs) return null;
    if (!kindAsking) {
      kindAsking = findKind()
        .catch(() => null)
        .then((found) => {
          if (found) kind = found;
          else kindFailedAt = Date.now();
          return found;
        })
        .finally(() => {
          kindAsking = null;
        });
    }
    return kindAsking;
  }

  // What the app sent besides its sign-in, to hand on when asking the server
  // who this is. A server that sits behind something wanting its own headers
  // (an access gateway, say) only answers when they come along.
  function alongside(req) {
    const out = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value !== 'string' || NOT_PASSED_ON.has(name) || name.startsWith('x-forwarded-')) continue;
      out[name] = value;
    }
    return out;
  }

  // Every header handed on can decide who the server says this is, so all
  // of them go into what a sign-in is remembered by. The scheme's case and
  // the spacing after it do not make a new entry.
  function signInKey(req) {
    const h = req.headers;
    const authorization = String(h.authorization || '').replace(/^(\S+)\s+/, (_, scheme) => `${scheme.toLowerCase()} `);
    return createHash('sha256').update(JSON.stringify([authorization, h.cookie || '', h['x-api-key'] || ''])).digest('hex');
  }

  function sendsApiKey(req) {
    const h = req.headers;
    return String(h.authorization || '').replace(/^bearer\s+/i, '').startsWith('bok_') || String(h['x-api-key'] || '').startsWith('bok_');
  }

  function keysShutOut() {
    const since = Date.now() - keysRefusedMs;
    while (keysRefused.length && keysRefused[0] <= since) keysRefused.shift();
    return keysRefused.length >= KEYS_REFUSED_MOST;
  }

  function changes(req) {
    return !READ_METHODS.has(req.method) || changingGets.has(req);
  }

  // Who the token belongs to, and for a BookOrbit API key about to change
  // something, whether the key may make changes at all.
  async function whoIs(req, options) {
    const who = await signIn(req, options);
    if (!who.user || who.user.kind !== 'bookorbit' || !sendsApiKey(req) || !changes(req)) return who;
    const canWrite = await keyCanWrite(req, who.entry);
    if (canWrite === true) return who;
    if (canWrite === false) {
      return {
        status: 403,
        code: 'read-only-key',
        error: 'This API key can only read, so it cannot change anything here. Sign in with a key that can make changes, or sign in the usual way.',
      };
    }
    return {
      status: 503,
      code: 'key-unchecked',
      error: 'The companion could not check whether this API key can make changes. Try again in a moment.',
    };
  }

  // BookOrbit tells a key that can only read apart by refusing it any
  // request that is not a read, before it looks at what was sent. So the
  // key is asked to save an empty set of settings, which BookOrbit always
  // turns down: a key that can only read hears API_KEY_READ_ONLY, any other
  // hears that nothing was sent. Asked once per remembered sign-in, and
  // requests meanwhile share the one ask. No clear answer is not kept.
  function keyCanWrite(req, entry) {
    const check = entry.keyCheck;
    if (check.write !== undefined) return check.write;
    if (!check.asking) {
      check.asking = askKeyCanWrite(req, entry)
        .catch(() => null)
        .then((answer) => {
          if (answer !== null) check.write = answer;
          return answer;
        })
        .finally(() => {
          check.asking = null;
        });
    }
    return check.asking;
  }

  async function askKeyCanWrite(req, entry) {
    let reply;
    try {
      reply = await fetchFn(server + '/api/v1/users/me/settings', {
        method: 'PATCH',
        headers: {
          accept: 'application/json',
          ...alongside(req),
          authorization: req.headers.authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ settings: {} }),
        redirect: 'manual',
        signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
      });
    } catch (e) {
      log(`[companion] could not check whether an API key can make changes: ${e.message}`);
      return null;
    }
    const body = await reply.json().catch(() => null);
    if (reply.status === 403 && body && body.errorCode === 'API_KEY_READ_ONLY') return false;
    if (reply.status === 400) return true;
    if (reply.ok) {
      log(`[companion] the server took an empty settings change from an API key (${reply.status}), so it may check what is sent differently now`);
      return true;
    }
    if (reply.status === 401) {
      keysRefused.push(Date.now());
      if (keysRefused.length > KEYS_REFUSED_MOST * 5) keysRefused.shift();
      if (users.get(entry.key) === entry) users.delete(entry.key);
    }
    log(`[companion] could not check whether an API key can make changes: the server answered ${reply.status}`);
    return null;
  }

  // Who the token belongs to, by asking the server. A token the server
  // refuses is never remembered; a good one is remembered for a few minutes
  // so a sync does not cost the server a request every time.
  async function signIn(req, { fresh = false } = {}) {
    const authorization = req.headers.authorization;
    const key = signInKey(req);
    const known = users.get(key);
    if (!fresh && known && known.until > Date.now()) {
      signedInAs.set(req, known.user);
      return { user: known.user, entry: known };
    }
    users.delete(key);

    const which = await serverKind();
    if (!which) return { status: 502, error: 'The server behind this container did not answer.' };
    // Past that many refused keys the server would start refusing the good
    // ones too, so a key not seen before waits instead of being asked about.
    const apiKey = which === 'bookorbit' && sendsApiKey(req);
    if (apiKey && !known && keysShutOut()) {
      return { status: 429, error: 'Too many API keys were turned down in the last minute. Try again in a minute.' };
    }
    let reply;
    try {
      reply = await ask(which === 'bookorbit' ? '/api/v1/auth/me' : '/api/me', { ...alongside(req), authorization });
    } catch (e) {
      return { status: 502, error: `The server behind this container did not answer: ${e.message}` };
    }
    if (reply.status === 401 || reply.status === 403) {
      if (apiKey) {
        keysRefused.push(Date.now());
        if (keysRefused.length > KEYS_REFUSED_MOST * 5) keysRefused.shift();
      }
      return { status: 401, error: 'The server did not accept this sign-in.' };
    }
    if (!reply.ok) return { status: 502, error: `The server answered ${reply.status} when asked who this is.` };
    const me = await reply.json().catch(() => null);
    const id = me && me.id != null ? String(me.id) : '';
    if (!id) return { status: 502, error: 'The server did not say who this is.' };
    const admin = which === 'bookorbit'
      ? me.isSuperuser === true
      : me.type === 'root' || me.type === 'admin';
    const name = label(me.username) || label(me.name) || label(me.email);
    const user = { kind: which, id, admin, name, folder: userFolder(which, id) };
    if (which === 'audiobookshelf') {
      const all = admin || (me.permissions && me.permissions.accessAllLibraries === true);
      user.libraries = all ? null : (Array.isArray(me.librariesAccessible) ? me.librariesAccessible.map(String) : []);
    }
    // Asked again while still remembered, or by another request at the same
    // time, the same key keeps what was found out about it.
    const before = users.get(key) || known;
    const keyCheck = before && before.until > Date.now() && before.user.id === id && before.user.kind === which
      ? before.keyCheck
      : {};
    // The oldest go first, so nobody can push everyone else out at once.
    while (users.size && users.size >= userCacheMax) users.delete(users.keys().next().value);
    const entry = { key, user, until: Date.now() + USER_CACHE_MS, keyCheck };
    users.set(key, entry);
    signedInAs.set(req, user);
    await remember(user);
    return { user, entry };
  }

  // Requests whose body ran past what was wanted.
  const overLimit = new WeakSet();

  function send(res, status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-absorb-companion': String(API),
      ...headers,
    });
    // The rest of a body too large is not waited for. Hanging up the moment
    // the answer is out would throw the answer away with the upload still
    // coming in, so the line gets a moment first.
    const req = res.req;
    if (req && overLimit.has(req)) {
      res.on('finish', () => {
        setTimeout(() => {
          if (!req.complete) req.socket?.destroy();
        }, CLOSE_AFTER_REFUSAL_MS).unref();
      });
    }
    res.end(text);
  }

  function readBody(req, most = MAX_BODY) {
    return new Promise((resolve, reject) => {
      const parts = [];
      let size = 0;
      let over = false;
      req.on('data', (part) => {
        if (over) return;
        size += part.length;
        if (size > most) {
          // Dropped until the refusal has gone out, then the line is closed.
          // Hanging up now would cut it before the refusal could be read.
          over = true;
          overLimit.add(req);
          parts.length = 0;
          reject(Object.assign(new Error('too large'), { tooLarge: true }));
          return;
        }
        parts.push(part);
      });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }

  function refuse(res, who) {
    send(res, who.status, who.code ? { error: who.error, code: who.code } : { error: who.error });
  }

  // The person behind a request, or null once the refusal has been sent.
  async function person(req, res, options) {
    if (!req.headers.authorization) {
      send(res, 401, { error: 'No sign-in was sent.' });
      return null;
    }
    const who = await whoIs(req, options);
    if (!who.user) {
      refuse(res, who);
      return null;
    }
    return who.user;
  }

  // A small JSON object sent with a request, or null once the refusal has
  // been sent.
  async function smallBody(req, res) {
    let text;
    try {
      text = (await readBody(req, MAX_SMALL_BODY)).toString('utf8');
    } catch (e) {
      if (!e.tooLarge) throw e;
      send(res, 413, { error: 'That is more than the companion takes here.' });
      return null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      send(res, 400, { error: 'Send one JSON object.' });
      return null;
    }
    return parsed;
  }

  function summary(entry, user) {
    const given = Object.values(entry.by);
    const mine = entry.by[user.folder];
    const total = given.reduce((sum, r) => sum + r.v, 0);
    return {
      average: given.length ? Math.round((total / given.length) * 100) / 100 : null,
      count: given.length,
      mine: mine ? mine.v : null,
      mineAt: mine ? mine.at : null,
      latestAt: given.reduce((latest, r) => Math.max(latest, r.at), 0),
    };
  }

  // What people wrote goes with their names: with names off, only your own.
  // An admin is also told whose each one is, to be able to take one down.
  function ratingsOf(id, entry, user, names) {
    const blank = { by: {} };
    const e = entry || blank;
    return {
      id,
      names,
      admin: user.admin,
      ...summary(e, user),
      mineText: e.by[user.folder]?.text || '',
      ratings: names
        ? Object.entries(e.by)
            .map(([who, r]) => ({
              name: r.name || '',
              value: r.v,
              at: r.at,
              mine: who === user.folder,
              text: r.text || '',
              ...(user.admin ? { who } : {}),
            }))
            .sort((a, b) => b.at - a.at)
        : [],
    };
  }

  // A book's id as it comes in an address. __proto__ and its like would name
  // a part of the object, not a book.
  function bookId(url, name = 'id') {
    const id = url.searchParams.get(name) || '';
    return !id || id.length > MAX_ID || /[\u0000-\u001f]/.test(id) || id in {} ? '' : id;
  }

  function peopleOf(known, user) {
    const prefix = user.kind + path.sep;
    return Object.entries(known)
      .filter(([id]) => id.startsWith(prefix))
      .map(([id, p]) => ({ id, name: p.name || '', me: id === user.folder }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // The people picked in [to] without the one asking, or null when that
  // leaves nobody or someone in it has not used Absorb with this server.
  async function othersHere(to, user) {
    const known = (await people.read()).items;
    const prefix = user.kind + path.sep;
    const wanted = Array.isArray(to) ? [...new Set(to)].filter((id) => id !== user.folder) : [];
    const real = wanted.every((id) => typeof id === 'string' && id.startsWith(prefix) && Object.hasOwn(known, id));
    return wanted.length && wanted.length <= MAX_RECIPIENTS && real ? wanted : null;
  }

  async function recommendationsFor(data, user) {
    const known = (await people.read()).items;
    const newest = (a, b) => b.at - a.at;
    const book = (r) => ({ id: r.id, item: r.item, title: r.title, author: r.author, note: r.note || '', at: r.at });
    return {
      received: data.items
        .filter((r) => r.to.includes(user.folder))
        .map((r) => ({ ...book(r), from: r.fromName || '', seen: r.seen.includes(user.folder) }))
        .sort(newest),
      sent: data.items
        .filter((r) => r.from === user.folder)
        .map((r) => ({ ...book(r), to: r.to.map((id) => known[id]?.name || '') }))
        .sort(newest),
    };
  }

  // A note with a list of people is for them alone. Not even the admin who
  // wrote it gets it as a note of their own.
  function isFor(a, user) {
    return !Array.isArray(a.to) || a.to.includes(user.folder);
  }

  // Newest first. Notes posted in the same instant keep the later one on top,
  // which is why the list is turned around before the sort.
  function announcementsFor(data, user) {
    const seen = new Set(data.seen[user.folder] || []);
    return data.items
      .filter((a) => isFor(a, user))
      .map((a) => ({ id: a.id, text: a.text, at: a.at, by: a.by, seen: seen.has(a.id) }))
      .reverse()
      .sort((a, b) => b.at - a.at);
  }

  // Every note that is up, with who each is for: what an admin manages.
  async function announcementsForAdmins(data) {
    const known = (await people.read()).items;
    return data.items
      .map((a) => ({
        id: a.id,
        text: a.text,
        at: a.at,
        by: a.by,
        seen: true,
        to: Array.isArray(a.to) ? a.to.map((id) => ({ id, name: known[id]?.name || '' })) : null,
      }))
      .reverse()
      .sort((a, b) => b.at - a.at);
  }

  function forget(data, ids) {
    for (const who of Object.keys(data.seen)) {
      data.seen[who] = data.seen[who].filter((id) => !ids.has(id));
      if (!data.seen[who].length) delete data.seen[who];
    }
  }

  async function settingsFile(user) {
    const folder = path.join(dataDir, 'users', user.folder);
    await mkdir(folder, { recursive: true });
    return path.join(folder, 'settings.json');
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://companion');
    const route = url.pathname.replace(/\/+$/, '') || '/';

    if (route === '/capabilities') {
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      return send(res, 200, {
        name: 'absorb-companion',
        api: API,
        version: VERSION,
        features: await featuresOn(),
        server: await serverKind(),
      });
    }

    if (route.startsWith('/podcasts/')) {
      if (!(await featuresOn()).includes('podcasts')) {
        return send(res, 404, { error: 'Podcasts are not turned on here.' });
      }
      const parts = route.split('/').filter(Boolean).slice(1).map((p) => {
        try {
          return decodeURIComponent(p);
        } catch (_) {
          return p;
        }
      });
      if (parts[0] === 'media') return podcasts.media(req, res, parts.slice(1), () => person(req, res));
      if (podcastGetChanges(parts)) changingGets.add(req);
      const user = await person(req, res);
      if (!user) return;
      if (parts[0] === 'access' && parts.length === 1) {
        if (!user.admin || !(await whoIs(req, { fresh: true })).user?.admin) {
          return send(res, 403, { error: 'Only an admin of the server can do this.' });
        }
        return podcasts.access(req, res, user);
      }
      if (parts[0] === 'api') {
        const confirmAdmin = async () => (await whoIs(req, { fresh: true })).user?.admin === true;
        return podcasts.api(req, res, parts.slice(1), url, user, confirmAdmin);
      }
      return send(res, 404, { error: 'The companion has nothing at this address.' });
    }

    // Whether the person asking may change what the companion offers.
    if (route === '/me') {
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const authorization = req.headers.authorization;
      if (!authorization) return send(res, 401, { error: 'No sign-in was sent.' });
      const who = await whoIs(req);
      if (!who.user) return refuse(res, who);
      return send(res, 200, { admin: who.user.admin, features: await featuresOn() });
    }

    // The services an admin of the server can switch on and off. The server
    // is asked about the sign-in every time here, never from memory, so an
    // account that stopped being an admin stops at once.
    if (route === '/admin/features') {
      if (req.method !== 'GET' && req.method !== 'PUT') {
        return send(res, 405, { error: 'GET or PUT only.' }, { allow: 'GET, PUT' });
      }
      const authorization = req.headers.authorization;
      if (!authorization) return send(res, 401, { error: 'No sign-in was sent.' });
      const who = await whoIs(req, { fresh: true });
      if (!who.user) return refuse(res, who);
      if (!who.user.admin) return send(res, 403, { error: 'Only an admin of the server can change this.' });
      if (req.method === 'PUT') {
        let asked;
        try {
          asked = JSON.parse((await readBody(req)).toString('utf8'));
        } catch (_) {
          asked = null;
        }
        if (!asked || typeof asked !== 'object' || Array.isArray(asked)) {
          return send(res, 400, { error: 'Send one JSON object of service names and true or false.' });
        }
        const next = { ...(await choices()) };
        for (const f of KNOWN_FEATURES) if (typeof asked[f] === 'boolean') next[f] = asked[f];
        await mkdir(dataDir, { recursive: true });
        const draft = draftOf(choicesFile);
        await writeFile(draft, JSON.stringify({ features: next }, null, 2));
        await rename(draft, choicesFile);
        chosen = next;
        log(`[companion] services set by ${who.user.kind} admin ${who.user.folder}: ${JSON.stringify(next)}`);
      }
      return send(res, 200, { features: await featureList() });
    }

    // The companion's own log, for an admin to read in the app. With the stamp
    // of the last answer and a wait, it is held until a new line is written.
    if (route === '/admin/logs') {
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      const q = url.searchParams;
      const asked = Number.parseInt(q.get('lines') ?? '', 10);
      const count = Number.isFinite(asked) ? Math.min(LOG_LINES_MOST, Math.max(1, asked)) : LOG_LINES;
      let wait = 0;
      if (q.has('wait') && q.get('wait') !== '') {
        wait = Number(q.get('wait'));
        if (!Number.isFinite(wait)) return send(res, 400, { error: 'wait is a number of seconds.' });
        wait = Math.min(Math.max(0, wait), LOG_WAIT_MOST_S);
      }
      if (res.writableEnded || res.destroyed) return;
      const since = sinceOf(q.get('since'));
      if (since === null) return sendWholeLog(res, count);
      if (since === logCount && wait > 0 && !logStopped) return holdLog(res, since, count, wait);
      return sendLogSince(res, since, count);
    }

    if (route === '/admin/server-key') {
      if (!['GET', 'PUT', 'DELETE'].includes(req.method)) {
        return send(res, 405, { error: 'GET, PUT or DELETE only.' }, { allow: 'GET, PUT, DELETE' });
      }
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      if (req.method === 'PUT') {
        const asked = await smallBody(req, res);
        if (!asked) return;
        const key = typeof asked.key === 'string' ? asked.key.trim() : '';
        if (!key || key.length > MAX_SERVER_KEY || /\s/.test(key)) {
          return send(res, 400, { error: 'Send the key as key.', code: 'no-key' });
        }
        if (!(await looksLikeKey(key))) {
          return send(res, 400, { error: 'That is not an API key of this server.', code: 'not-a-key' });
        }
        const owner = await keyOwner(key);
        if (owner.down) return send(res, 502, { error: 'The server behind this container did not answer.' });
        if (owner.refused) return send(res, 400, { error: 'The server did not accept that key.', code: 'refused' });
        if (!owner.admin) {
          return send(res, 400, { error: 'That key does not have admin access to the server.', code: 'not-admin' });
        }
        const keyId = label(asked.keyId == null ? '' : String(asked.keyId));
        if ((await serverKind()) === 'bookorbit') {
          const grant = await boKeyGrant(req, user, key, owner.id, keyId);
          if (grant.down) return send(res, 502, { error: 'The server behind this container did not answer.' });
          if (grant.notAdmin) {
            return send(res, 400, { error: 'That key does not have admin access to the server.', code: 'not-admin' });
          }
          if (grant.readOnly) {
            return send(res, 400, { error: 'That key can only read. The companion needs a key that can make changes.', code: 'read-only' });
          }
          if (grant.unknown) {
            return send(res, 400, {
              error: 'The server would not show whether that key can make changes. Hand it over signed in the usual way, not with an API key, as an admin who can manage that key.',
              code: 'unconfirmed',
            });
          }
        }
        await keepKey({
          key,
          keyId,
          owner: owner.name,
          ownerId: owner.id,
          by: user.name,
          at: Date.now(),
        });
        readingAsked = 0;
        log(`[companion] a server key was added by ${user.kind} admin ${user.folder}`);
      } else if (req.method === 'DELETE') {
        await keepKey(null);
        readingServed.clear();
        log(`[companion] the server key was removed by ${user.kind} admin ${user.folder}`);
      }
      return send(res, 200, await keyStatus());
    }

    // What the last series scan found in one library, for anyone who can
    // open that library.
    if (route === '/series/scan') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const user = await person(req, res);
      if (!user) return;
      const lib = url.searchParams.get('library') || '';
      const mine = await librariesOf(req, user);
      if (!lib || (mine && !mine.includes(lib))) return send(res, 404, { error: 'No such library.' });
      return send(res, 200, await seriesIn(lib, user, { brief: url.searchParams.get('brief') === '1' }));
    }

    // Books of a series added to the server since this person was last
    // told, in the libraries they can open. Their app picks out the series
    // they read; the companion is never told which.
    if (route === '/series/new' || route === '/series/new/seen' || route === '/series/new/off') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      const marking = route === '/series/new/seen';
      const method = route === '/series/new' ? 'GET' : 'PUT';
      if (req.method !== method) return send(res, 405, { error: `${method} only.` }, { allow: method });
      const user = await person(req, res);
      if (!user) return;
      // Each person can turn the notes off for themselves. Turned back on,
      // they start from now, not from what came while they were off.
      if (route === '/series/new/off') {
        const asked = await smallBody(req, res);
        if (!asked) return;
        if (typeof asked.off !== 'boolean') return send(res, 400, { error: 'Send off: true or false.' });
        await arrivalsKept.change((d) => {
          if (asked.off) d.off[user.folder] = true;
          else if (Object.hasOwn(d.off, user.folder)) {
            delete d.off[user.folder];
            d.seen[user.folder] = Date.now();
          }
        });
        return send(res, 200, { off: asked.off });
      }
      if (marking) {
        const asked = await smallBody(req, res);
        if (!asked) return;
        if (typeof asked.at !== 'number' || !Number.isFinite(asked.at) || asked.at <= 0) {
          return send(res, 400, { error: 'Send at: the time of the newest book shown.' });
        }
        await arrivalsKept.change((d) => {
          const told = Object.hasOwn(d.seen, user.folder) ? d.seen[user.folder] : 0;
          d.seen[user.folder] = Math.max(told, Math.min(asked.at, Date.now()));
        });
        return send(res, 200, { ok: true });
      }
      if ((await keptKey()) && Date.now() - arrivals.lookedAt >= arrivalsEveryMs) await arrivalsLook();
      if (Object.hasOwn((await arrivalsKept.read()).off, user.folder)) return send(res, 200, { items: [], off: true });
      const mine = await librariesOf(req, user);
      const d = await arrivalsKept.read();
      const told = Object.hasOwn(d.seen, user.folder) ? d.seen[user.folder] : 0;
      const items = d.items.filter((i) => i.at > told && (!mine || mine.includes(i.library)));
      return send(res, 200, { items, off: false });
    }

    // A book taken off the scan for good, or put back. From an admin it
    // goes for everyone on the server.
    if (route === '/series/removed') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      if (req.method !== 'PUT') return send(res, 405, { error: 'PUT only.' }, { allow: 'PUT' });
      const user = await person(req, res);
      if (!user) return;
      const asked = await smallBody(req, res);
      if (!asked) return;
      const lib = plainId(asked.library);
      const mine = await librariesOf(req, user);
      if (!lib || (mine && !mine.includes(lib))) return send(res, 404, { error: 'No such library.' });
      const asin = plainId(asked.asin);
      if (!asin || typeof asked.removed !== 'boolean') {
        return send(res, 400, { error: 'Send a library, an asin and removed: true or false.' });
      }
      // For everyone only while the server still says this is an admin.
      let everyone = false;
      if (user.admin) {
        const again = await whoIs(req, { fresh: true });
        if (!again.user) return send(res, again.status, { error: again.error });
        everyone = again.user.admin;
      }
      const from = asked.entry && typeof asked.entry === 'object' ? asked.entry : {};
      const book = from.book && typeof from.book === 'object' && !Array.isArray(from.book) ? from.book : {};
      const entry = {
        book: removedBook(book, asin),
        seriesId: plainId(from.seriesId),
        seriesName: label(from.seriesName),
        audibleAsin: plainId(from.audibleAsin),
        from: ['upcoming', 'recent', 'missing'].includes(from.from) ? from.from : 'recent',
        removedAtMs: Date.now(),
      };
      let full = false;
      await seriesRemoved.change((d) => {
        const own = Object.hasOwn(d.by, user.folder) ? d.by[user.folder] : (d.by[user.folder] = {});
        delete own[asin];
        if (everyone) delete d.everyone[asin];
        if (asked.removed) {
          const into = everyone ? d.everyone : own;
          if (Object.keys(into).length >= MAX_REMOVED) full = true;
          else into[asin] = entry;
        }
        if (!Object.keys(own).length) delete d.by[user.folder];
      });
      if (full) return send(res, 413, { error: 'That is as many removed books as the companion keeps.' });
      return send(res, 200, await seriesIn(lib, { ...user, admin: everyone }));
    }

    // One series, or the series one book is in, looked at again now. Open
    // to anyone who can open the library: it only makes the result fresher.
    // The companion does the looking itself; nothing an app says about a
    // book is taken on trust.
    if (route === '/series/scan/series' || route === '/series/scan/book') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only.' }, { allow: 'POST' });
      const user = await person(req, res);
      if (!user) return;
      const asked = await smallBody(req, res);
      if (!asked) return;
      const lib = plainId(asked.library);
      const mine = await librariesOf(req, user);
      if (!lib || (mine && !mine.includes(lib))) return send(res, 404, { error: 'No such library.' });
      if (!(await keptKey())) return send(res, 409, { error: 'The scan needs a server key first.', code: 'no-key' });
      let what;
      if (route === '/series/scan/book') {
        const asin = plainId(asked.asin);
        const d = await seriesFound.read();
        const found = Object.hasOwn(d.libraries, lib) ? d.libraries[lib] : null;
        const has = (r) => [...(r.upcomingBooks || []), ...(r.recentBooks || []), ...(r.missingBooks || [])]
          .some((b) => b && b.asin === asin);
        const row = asin && found ? [...(found.results || []), ...(found.missing || [])].find(has) : null;
        if (!row) return send(res, 404, { error: 'That book is not in the scan.' });
        what = { library: lib, series: row.seriesId, name: row.seriesName, refetch: asin };
      } else {
        const series = plainId(asked.series);
        if (!series) return send(res, 400, { error: 'Say which series.' });
        what = { library: lib, series, name: label(asked.name) };
      }
      const outcome = await seriesScan.scanOne(what);
      if (outcome === 'busy') return send(res, 409, { error: 'A full scan is running.', code: 'busy' });
      if (outcome === 'unknown') return send(res, 404, { error: 'No such series.' });
      return send(res, 200, { outcome, ...(await seriesIn(lib, user)) });
    }

    // An admin's say over one series: the Audible series it is, and whether
    // the scan always checks it or leaves it alone.
    if (route === '/admin/series/series') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      if (req.method !== 'PUT') return send(res, 405, { error: 'PUT only.' }, { allow: 'PUT' });
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      const asked = await smallBody(req, res);
      if (!asked) return;
      const lib = plainId(asked.library);
      const series = plainId(asked.series);
      const asin = asked.asin === undefined ? null : asked.asin;
      const scan = asked.scan === undefined ? null : asked.scan;
      if (!lib || !series || (asin === null && scan === null) ||
          (asin !== null && !(typeof asin === 'string' && /^[A-Z0-9]{10}$/.test(asin))) ||
          (scan !== null && !['always', 'never', 'default'].includes(scan))) {
        return send(res, 400, { error: 'Send a library, a series, and an asin or a scan choice.' });
      }
      if (scan !== null) {
        const key = `${lib}|${series}`;
        await seriesFound.change((d) => {
          const chosen = scanSettings(d.settings);
          const without = (list) => list.filter((k) => k !== key);
          d.settings = {
            ...d.settings,
            always: scan === 'always' ? [...without(chosen.always), key] : without(chosen.always),
            never: scan === 'never' ? [...without(chosen.never), key] : without(chosen.never),
          };
        });
      }
      let outcome = null;
      if (asin !== null) {
        if (!(await keptKey())) return send(res, 409, { error: 'The scan needs a server key first.', code: 'no-key' });
        outcome = await seriesScan.scanOne({ library: lib, series, name: label(asked.name), linkAsin: asin });
        if (outcome === 'busy') return send(res, 409, { error: 'A full scan is running.', code: 'busy' });
        if (outcome === 'unknown') return send(res, 404, { error: 'No such series.' });
      }
      return send(res, 200, { ...(outcome ? { outcome } : {}), ...(await seriesIn(lib, user)) });
    }

    if (route === '/admin/series' || route === '/admin/series/scan') {
      if (!(await featuresOn()).includes('series')) {
        return send(res, 404, { error: 'The series scan is not turned on here.' });
      }
      const allowed = route === '/admin/series' ? ['GET', 'PUT'] : ['POST', 'DELETE'];
      if (!allowed.includes(req.method)) {
        return send(res, 405, { error: `${allowed.join(' or ')} only.` }, { allow: allowed.join(', ') });
      }
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      if (req.method === 'PUT') {
        const asked = await smallBody(req, res);
        if (!asked) return;
        // Each thing that can be set, and what it may be.
        const rules = {
          schedule: (v) => SCHEDULES.includes(v),
          weekday: (v) => Number.isInteger(v) && v >= 1 && v <= 7,
          monthDay: (v) => Number.isInteger(v) && v >= 1 && v <= 31,
          offset: (v) => Number.isInteger(v) && v >= -720 && v <= 840,
          scheduleDeep: (v) => typeof v === 'boolean',
          region: (v) => REGIONS.includes(v),
          finishedAfterYears: (v) => FINISHED_YEARS.includes(v),
        };
        const set = {};
        for (const [name, fits] of Object.entries(rules)) {
          if (asked[name] === undefined) continue;
          if (!fits(asked[name])) return send(res, 400, { error: `That is not a ${name} the scan can use.` });
          set[name] = asked[name];
        }
        await seriesFound.change((d) => {
          d.settings = { ...d.settings, ...set };
        });
      } else if (req.method === 'POST') {
        if (!(await keptKey())) {
          return send(res, 409, { error: 'The scan needs a server key first.', code: 'no-key' });
        }
        // Which kind of scan, when the app says: a deep one looks at every
        // series and reads long ones whole.
        let asked = null;
        try {
          asked = JSON.parse((await readBody(req, MAX_SMALL_BODY)).toString('utf8'));
        } catch (_) {}
        seriesScan.start(`${user.kind} admin ${user.folder}`, { deep: !!asked && asked.deep === true });
      } else if (req.method === 'DELETE') {
        seriesScan.stop();
      }
      return send(res, 200, await seriesStatus());
    }

    if (route === '/sync/settings') {
      if (!(await featuresOn()).includes('sync')) return send(res, 404, { error: 'Sync is not turned on here.' });
      if (req.method !== 'GET' && req.method !== 'PUT') {
        return send(res, 405, { error: 'GET or PUT only.' }, { allow: 'GET, PUT' });
      }
      const authorization = req.headers.authorization;
      if (!authorization) return send(res, 401, { error: 'No sign-in was sent.' });
      const who = await whoIs(req);
      if (!who.user) return refuse(res, who);
      const file = await settingsFile(who.user);

      if (req.method === 'GET') {
        let saved;
        try {
          saved = await readFile(file);
        } catch (e) {
          if (e.code === 'ENOENT') return send(res, 404, { error: 'Nothing has been saved yet.' });
          throw e;
        }
        const at = (await stat(file)).mtimeMs;
        log(`[companion] sent settings to ${who.user.kind} user ${who.user.folder} (${saved.length} bytes)`);
        return send(res, 200, saved.toString('utf8'), { 'x-saved-at': String(Math.round(at)) });
      }

      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        if (e.tooLarge) return send(res, 413, { error: 'That is more than the companion keeps.' });
        throw e;
      }
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch (_) {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return send(res, 400, { error: 'The settings have to be one JSON object.' });
      }
      // Written beside the old copy and then swapped in, so a crash part way
      // leaves the old copy and never half of a new one.
      const draft = draftOf(file);
      await writeFile(draft, body);
      await rename(draft, file);
      log(`[companion] saved settings for ${who.user.kind} user ${who.user.folder} (${body.length} bytes)`);
      return send(res, 200, { ok: true, savedAt: Date.now() });
    }

    // Everyone's ratings, one line a book, for a list of what people here
    // liked. Who gave what is only in the answer for one book.
    if (route === '/ratings') {
      const on = await featuresOn();
      if (!on.includes('ratings')) return send(res, 404, { error: 'Ratings are not turned on here.' });
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const user = await person(req, res);
      if (!user) return;
      const data = await ratings.read();
      const items = Object.entries(data.items)
        .filter(([, entry]) => Object.keys(entry.by).length)
        .map(([id, entry]) => ({ id, title: entry.title || '', author: entry.author || '', ...summary(entry, user) }));
      return send(res, 200, { names: on.includes('rating-names'), items });
    }

    if (route === '/ratings/item') {
      const on = await featuresOn();
      if (!on.includes('ratings')) return send(res, 404, { error: 'Ratings are not turned on here.' });
      if (!['GET', 'PUT', 'DELETE'].includes(req.method)) {
        return send(res, 405, { error: 'GET, PUT or DELETE only.' }, { allow: 'GET, PUT, DELETE' });
      }
      const id = bookId(url);
      if (!id) return send(res, 400, { error: 'Say which book with id.' });
      const user = await person(req, res);
      if (!user) return;
      const names = on.includes('rating-names');
      if (req.method === 'GET') {
        return send(res, 200, ratingsOf(id, (await ratings.read()).items[id], user, names));
      }
      if (req.method === 'DELETE') {
        const now = await ratings.change((data) => {
          const entry = data.items[id];
          if (entry) {
            delete entry.by[user.folder];
            if (!Object.keys(entry.by).length) delete data.items[id];
          }
          return ratingsOf(id, data.items[id], user, names);
        });
        return send(res, 200, now);
      }
      const asked = await smallBody(req, res);
      if (!asked) return;
      const value = ratingValue(asked.value);
      if (value == null) return send(res, 400, { error: 'A rating is a number from 0.25 to 5.' });
      // No text sent leaves what was written alone, so changing the stars
      // does not cost someone their review. Empty text takes it away.
      const wrote = asked.text == null ? null : typeof asked.text === 'string' ? asked.text.trim() : false;
      if (wrote === false || (wrote && wrote.length > MAX_REVIEW)) {
        return send(res, 400, { error: `A review is up to ${MAX_REVIEW} characters.` });
      }
      // The book's name comes along so a list of ratings can be shown without
      // asking the server about every book in it. The first one kept stays:
      // only an admin, or the server itself when there is a key, changes it.
      const title = label(asked.title);
      const author = label(asked.author);
      const rated = (await ratings.read()).items;
      const had = Object.hasOwn(rated, id) ? rated[id] : null;
      let renamed = null;
      if (had && ((title && had.title && title !== had.title) || (author && had.author && author !== had.author))) {
        if (user.admin && (await whoIs(req, { fresh: true })).user?.admin) renamed = { title, author };
        else if (await keptKey()) renamed = await bookName(id).catch(() => null);
      }
      const now = await ratings.change((data) => {
        if (!(data.items[id] && Object.hasOwn(data.items[id].by, user.folder))) {
          let given = 0;
          for (const e of Object.values(data.items)) if (Object.hasOwn(e.by, user.folder)) given++;
          if (given >= MAX_RATINGS_EACH) return null;
        }
        const entry = data.items[id] || (data.items[id] = { title: '', author: '', by: {} });
        if (renamed?.title) entry.title = renamed.title;
        if (renamed?.author) entry.author = renamed.author;
        if (!entry.title && title) entry.title = title;
        if (!entry.author && author) entry.author = author;
        const text = wrote == null ? entry.by[user.folder]?.text || '' : wrote;
        entry.by[user.folder] = { v: value, at: Date.now(), name: user.name, ...(text ? { text } : {}) };
        return ratingsOf(id, entry, user, names);
      });
      if (!now) return send(res, 413, { error: `That is as many books as one person can rate here (${MAX_RATINGS_EACH}).` });
      return send(res, 200, now);
    }

    // An admin takes down what someone wrote. Their stars stay.
    if (route === '/admin/ratings/review') {
      const on = await featuresOn();
      if (!on.includes('ratings')) return send(res, 404, { error: 'Ratings are not turned on here.' });
      if (req.method !== 'DELETE') return send(res, 405, { error: 'DELETE only.' }, { allow: 'DELETE' });
      const id = bookId(url);
      const who = url.searchParams.get('who') || '';
      if (!id || !who) return send(res, 400, { error: 'Say which book with id and whose review with who.' });
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      const now = await ratings.change((data) => {
        const entry = data.items[id];
        if (entry && Object.hasOwn(entry.by, who)) delete entry.by[who].text;
        return ratingsOf(id, entry, user, on.includes('rating-names'));
      });
      log(`[companion] review on ${id} by ${who.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_ID)} taken down by ${user.kind} admin ${user.folder}`);
      return send(res, 200, now);
    }

    // One person's own note on a book.
    if (route === '/notes/item') {
      if (!(await featuresOn()).includes('notes')) return send(res, 404, { error: 'Notes are not turned on here.' });
      if (req.method !== 'GET' && req.method !== 'PUT') {
        return send(res, 405, { error: 'GET or PUT only.' }, { allow: 'GET, PUT' });
      }
      const id = bookId(url);
      if (!id) return send(res, 400, { error: 'Say which book with id.' });
      const user = await person(req, res);
      if (!user) return;
      const answer = (data) => {
        const mine = Object.hasOwn(data.by, user.folder) ? data.by[user.folder][id] : null;
        return { id, text: mine?.text || '', at: mine?.at || null };
      };
      if (req.method === 'GET') return send(res, 200, answer(await notes.read()));
      const asked = await smallBody(req, res);
      if (!asked) return;
      const text = typeof asked.text === 'string' ? asked.text.trim() : null;
      if (text == null || text.length > MAX_NOTE) {
        return send(res, 400, { error: `A note is up to ${MAX_NOTE} characters.` });
      }
      const now = await notes.change((data) => {
        const mine = Object.hasOwn(data.by, user.folder) ? data.by[user.folder] : (data.by[user.folder] = {});
        if (text && !Object.hasOwn(mine, id) && Object.keys(mine).length >= MAX_NOTES_EACH) return null;
        if (text) mine[id] = { text, at: Date.now() };
        else delete mine[id];
        if (!Object.keys(mine).length) delete data.by[user.folder];
        return answer(data);
      });
      if (!now) return send(res, 413, { error: `That is as many notes as one person can keep here (${MAX_NOTES_EACH}).` });
      return send(res, 200, now);
    }

    // What the people who chose to share are reading. Anyone on the server
    // can look; only those who share are ever in it.
    if (route === '/reading' || route === '/reading/mine' || route === '/reading/item') {
      if (!(await featuresOn()).includes('reading')) {
        return send(res, 404, { error: 'Sharing what you read is not turned on here.' });
      }
      const user = await person(req, res);
      if (!user) return;
      const fresh = (b) => Date.now() - b.at < READING_KEPT_MS;
      // Where in the audio they are, and the chapter by name, when their app
      // said: enough for someone else to start listening from the same spot.
      const spot = (b) => ({ position: typeof b.t === 'number' ? b.t : null, chapter: b.c || '' });
      const book = ([id, b]) => ({ id, title: b.title || '', author: b.author || '', progress: b.p, finished: b.f === true, at: b.at, ...spot(b) });
      // fromServer tells the app the companion fills this in itself, so the
      // app has nothing to send.
      const mine = (data) => {
        const me = Object.hasOwn(data.by, user.folder) ? data.by[user.folder] : null;
        return {
          sharing: !!me,
          items: me ? Object.entries(me.items).map(book) : [],
          ...(me && readingIsServed(user.folder) ? { fromServer: true } : {}),
        };
      };

      if (route === '/reading/mine') {
        if (req.method === 'GET') return send(res, 200, mine(await reading.read()));
        if (req.method !== 'PUT') return send(res, 405, { error: 'GET or PUT only.' }, { allow: 'GET, PUT' });
        const asked = await smallBody(req, res);
        if (!asked) return;
        if (typeof asked.sharing !== 'boolean') return send(res, 400, { error: 'Say whether you are sharing.' });
        let items = null;
        if (asked.sharing && asked.items != null) {
          if (!Array.isArray(asked.items) || asked.items.length > MAX_READING) {
            return send(res, 400, { error: `Up to ${MAX_READING} books.` });
          }
          items = {};
          for (const b of asked.items) {
            const id = b && typeof b.id === 'string' ? b.id : '';
            const p = b && typeof b.progress === 'number' && Number.isFinite(b.progress) ? b.progress : -1;
            if (!id || id.length > MAX_ID || /[\u0000-\u001f]/.test(id) || id in {} || p < 0 || p > 1) {
              return send(res, 400, { error: 'Each book needs an id and a progress from 0 to 1.' });
            }
            const at = typeof b.at === 'number' && b.at > 0 && b.at <= Date.now() ? Math.round(b.at) : Date.now();
            const t = typeof b.position === 'number' && b.position >= 0 && b.position <= MAX_POSITION ? Math.round(b.position) : null;
            items[id] = {
              title: label(b.title),
              author: label(b.author),
              p: Math.round(p * 1000) / 1000,
              at,
              ...(b.finished === true ? { f: true } : {}),
              ...(t != null ? { t } : {}),
              ...(label(b.chapter) ? { c: label(b.chapter) } : {}),
            };
          }
        }
        let joined = false;
        await reading.change((data) => {
          if (!asked.sharing) {
            delete data.by[user.folder];
            readingServed.delete(user.folder);
          } else {
            joined = !Object.hasOwn(data.by, user.folder);
            const me = joined ? (data.by[user.folder] = { items: {} }) : data.by[user.folder];
            me.name = user.name;
            me.uid = user.id;
            // What the companion read from the server itself is not written
            // over by what an app thinks.
            if (items && !readingIsServed(user.folder)) me.items = items;
          }
        });
        // Someone who just started sharing sees their books right away.
        if (joined) await readingUpToDate({ now: true });
        return send(res, 200, mine(await reading.read()));
      }

      const prefix = user.kind + path.sep;
      // The people someone wants at the top of their own list. Theirs alone:
      // nobody is told who pinned them.
      if (route === '/reading' && req.method === 'PUT') {
        const asked = await smallBody(req, res);
        if (!asked) return;
        const who = typeof asked.id === 'string' ? asked.id : '';
        const known = (await people.read()).items;
        if (typeof asked.pinned !== 'boolean' || !who.startsWith(prefix) || !Object.hasOwn(known, who) || who === user.folder) {
          return send(res, 400, { error: 'Say who with id, and whether they are pinned.' });
        }
        await reading.change((data) => {
          const mine = new Set(Object.hasOwn(data.pins, user.folder) ? data.pins[user.folder] : []);
          if (asked.pinned) mine.add(who);
          else mine.delete(who);
          if (mine.size) data.pins[user.folder] = [...mine].slice(-MAX_PINS);
          else delete data.pins[user.folder];
        });
      } else if (req.method !== 'GET') {
        return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      }
      await readingUpToDate();
      const data = await reading.read();
      const sharers = Object.entries(data.by).filter(([who]) => who.startsWith(prefix));
      const pinned = new Set(Object.hasOwn(data.pins, user.folder) ? data.pins[user.folder] : []);

      if (route === '/reading/item') {
        const id = bookId(url);
        if (!id) return send(res, 400, { error: 'Say which book with id.' });
        const onIt = sharers
          .filter(([, p]) => Object.hasOwn(p.items, id) && fresh(p.items[id]))
          .map(([who, p]) => ({
            name: p.name || '',
            me: who === user.folder,
            pinned: pinned.has(who),
            progress: p.items[id].p,
            finished: p.items[id].f === true,
            at: p.items[id].at,
            ...spot(p.items[id]),
          }))
          .sort((a, b) => b.pinned - a.pinned || b.at - a.at);
        return send(res, 200, { id, people: onIt });
      }

      const everyone = sharers
        .map(([who, p]) => ({
          id: who,
          name: p.name || '',
          me: who === user.folder,
          pinned: pinned.has(who),
          items: Object.entries(p.items).filter(([, b]) => fresh(b)).map(book).sort((a, b) => b.at - a.at),
        }))
        .filter((p) => p.items.length)
        .sort((a, b) => b.pinned - a.pinned || b.items[0].at - a.items[0].at);
      return send(res, 200, { sharing: Object.hasOwn(data.by, user.folder), people: everyone });
    }

    // Listening together: one person plays, the others have their place kept.
    if (route === '/together' || route.startsWith('/together/')) {
      if (!(await featuresOn()).includes('together')) {
        return send(res, 404, { error: 'Listening together is not turned on here.' });
      }
      const allowed = {
        '/together': ['GET', 'POST', 'DELETE'],
        '/together/place': ['PUT'],
        '/together/answer': ['PUT'],
        '/together/kept': ['PUT'],
      }[route];
      if (!allowed) return send(res, 404, { error: 'The companion has nothing at this address.' });
      if (!allowed.includes(req.method)) {
        return send(res, 405, { error: `${allowed.join(', ')} only.` }, { allow: allowed.join(', ') });
      }
      const user = await person(req, res);
      if (!user) return;
      const now = async () => send(res, 200, await together.view(user.folder, (await people.read()).items));
      const gone = () => send(res, 404, { error: 'That is over.' });
      if (req.method === 'GET') return now();
      if (req.method === 'DELETE') {
        return (await together.stop(user, url.searchParams.get('id') || '')) ? now() : gone();
      }
      const asked = await smallBody(req, res);
      if (!asked) return;

      if (route === '/together/answer') {
        if (typeof asked.id !== 'string' || typeof asked.join !== 'boolean') {
          return send(res, 400, { error: 'Say which with id, and whether you join.' });
        }
        return (await together.answer(user, asked)) ? now() : gone();
      }

      const seconds = (v) => (typeof v === 'number' && v >= 0 && v <= MAX_POSITION ? Math.round(v * 1000) / 1000 : null);
      const position = seconds(asked.position);
      if (position == null) return send(res, 400, { error: 'Say where in the book with position, in seconds.' });
      const duration = asked.duration == null ? 0 : seconds(asked.duration);
      if (duration == null) return send(res, 400, { error: 'duration is in seconds.' });

      if (route === '/together/place') {
        if (typeof asked.id !== 'string') return send(res, 400, { error: 'Say which with id.' });
        const going = await together.place(user, { id: asked.id, position, duration, finished: asked.finished === true });
        return going ? now() : gone();
      }
      if (route === '/together/kept') {
        if (typeof asked.id !== 'string') return send(res, 400, { error: 'Say which with id.' });
        return (await together.caughtUp(user, { id: asked.id, position, stamp: asked.stamp })) ? now() : gone();
      }

      const item = typeof asked.item === 'string' ? asked.item : '';
      if (!item || item.length > MAX_ID || /[\u0000-\u001f]/.test(item)) {
        return send(res, 400, { error: 'Say which book with item.' });
      }
      const to = await othersHere(asked.to, user);
      if (!to) return send(res, 400, { error: 'Pick people who have used Absorb with this server.' });
      await together.start(user, { item, title: label(asked.title), author: label(asked.author), position, duration, to });
      return now();
    }

    // Who a book can be recommended to, or listened to with: everyone else
    // who uses Absorb here.
    if (route === '/people') {
      const on = await featuresOn();
      if (!on.includes('recommendations') && !on.includes('together')) {
        return send(res, 404, { error: 'Nothing here needs the people on this server.' });
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const user = await person(req, res);
      if (!user) return;
      const items = peopleOf((await people.read()).items, user)
        .filter((p) => !p.me)
        .map(({ id, name }) => ({ id, name }));
      return send(res, 200, { items });
    }

    if (route === '/recommendations' || route === '/recommendations/seen') {
      if (!(await featuresOn()).includes('recommendations')) {
        return send(res, 404, { error: 'Recommendations are not turned on here.' });
      }
      const user = await person(req, res);
      if (!user) return;

      if (route === '/recommendations/seen') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only.' }, { allow: 'POST' });
        const asked = await smallBody(req, res);
        if (!asked) return;
        const ids = new Set(Array.isArray(asked.ids) ? asked.ids.filter((id) => typeof id === 'string') : []);
        const now = await recommendations.change((data) => {
          for (const r of data.items) {
            if (ids.has(r.id) && r.to.includes(user.folder) && !r.seen.includes(user.folder)) r.seen.push(user.folder);
          }
          return recommendationsFor(data, user);
        });
        return send(res, 200, now);
      }

      if (req.method === 'GET') return send(res, 200, await recommendationsFor(await recommendations.read(), user));

      // Whoever sent it takes it back for everyone. Whoever got it only
      // takes it off their own list.
      if (req.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        const now = await recommendations.change((data) => {
          const r = data.items.find((x) => x.id === id);
          if (r && r.from === user.folder) {
            data.items = data.items.filter((x) => x !== r);
          } else if (r && r.to.includes(user.folder)) {
            r.to = r.to.filter((who) => who !== user.folder);
            r.seen = r.seen.filter((who) => who !== user.folder);
            if (!r.to.length) data.items = data.items.filter((x) => x !== r);
          }
          return recommendationsFor(data, user);
        });
        return send(res, 200, now);
      }

      if (req.method !== 'POST') {
        return send(res, 405, { error: 'GET, POST or DELETE only.' }, { allow: 'GET, POST, DELETE' });
      }
      const asked = await smallBody(req, res);
      if (!asked) return;
      const item = typeof asked.item === 'string' ? asked.item : '';
      if (!item || item.length > MAX_ID || /[\u0000-\u001f]/.test(item)) {
        return send(res, 400, { error: 'Say which book with item.' });
      }
      const note = asked.note == null ? '' : typeof asked.note === 'string' ? asked.note.trim() : null;
      if (note == null || note.length > MAX_RECOMMENDATION_NOTE) {
        return send(res, 400, { error: `A note is up to ${MAX_RECOMMENDATION_NOTE} characters.` });
      }
      const wanted = await othersHere(asked.to, user);
      if (!wanted) return send(res, 400, { error: 'Pick people who have used Absorb with this server.' });
      const now = await recommendations.change((data) => {
        // Recommending the same book again adds people to the one already
        // sent. Nobody who has it gets it a second time.
        let r = data.items.find((x) => x.from === user.folder && x.item === item);
        if (!r) {
          r = { id: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`, item, title: '', author: '', note: '', from: user.folder, to: [], seen: [] };
          data.items.push(r);
        }
        if (label(asked.title)) r.title = label(asked.title);
        if (label(asked.author)) r.author = label(asked.author);
        if (note) r.note = note;
        r.fromName = user.name;
        r.at = Date.now();
        for (const id of wanted) if (!r.to.includes(id)) r.to.push(id);
        if (data.items.length > MAX_RECOMMENDATIONS) {
          data.items.sort((a, b) => a.at - b.at).splice(0, data.items.length - MAX_RECOMMENDATIONS);
        }
        return recommendationsFor(data, user);
      });
      log(`[companion] ${user.kind} user ${user.folder} recommended a book to ${wanted.length}`);
      return send(res, 200, now);
    }

    if (route === '/announcements' || route === '/announcements/seen') {
      if (!(await featuresOn()).includes('announcements')) {
        return send(res, 404, { error: 'Announcements are not turned on here.' });
      }
      if (route === '/announcements') {
        if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
        const user = await person(req, res);
        if (!user) return;
        return send(res, 200, { items: announcementsFor(await announcements.read(), user) });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only.' }, { allow: 'POST' });
      const user = await person(req, res);
      if (!user) return;
      const asked = await smallBody(req, res);
      if (!asked) return;
      const ids = Array.isArray(asked.ids) ? asked.ids.filter((id) => typeof id === 'string') : [];
      const items = await announcements.change((data) => {
        const real = new Set(data.items.filter((a) => isFor(a, user)).map((a) => a.id));
        const seen = new Set(data.seen[user.folder] || []);
        for (const id of ids) if (real.has(id)) seen.add(id);
        if (seen.size) data.seen[user.folder] = [...seen];
        return announcementsFor(data, user);
      });
      return send(res, 200, { items });
    }

    // Written and taken down by an admin of the server. As with the services,
    // the server is asked about the sign-in every time.
    if (route === '/admin/people') {
      if (!(await featuresOn()).includes('announcements')) {
        return send(res, 404, { error: 'Announcements are not turned on here.' });
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only.' }, { allow: 'GET' });
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      return send(res, 200, { items: peopleOf((await people.read()).items, user) });
    }

    if (route === '/admin/announcements') {
      if (!(await featuresOn()).includes('announcements')) {
        return send(res, 404, { error: 'Announcements are not turned on here.' });
      }
      if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
        return send(res, 405, { error: 'GET, POST or DELETE only.' }, { allow: 'GET, POST, DELETE' });
      }
      const user = await person(req, res, { fresh: true });
      if (!user) return;
      if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
      if (req.method === 'GET') {
        return send(res, 200, { items: await announcementsForAdmins(await announcements.read()) });
      }
      if (req.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        const items = await announcements.change((data) => {
          data.items = data.items.filter((a) => a.id !== id);
          forget(data, new Set([id]));
          return announcementsForAdmins(data);
        });
        log(`[companion] announcement ${id} taken down by ${user.kind} admin ${user.folder}`);
        return send(res, 200, { items });
      }
      const asked = await smallBody(req, res);
      if (!asked) return;
      const text = typeof asked.text === 'string' ? asked.text.trim() : '';
      if (!text || text.length > MAX_ANNOUNCEMENT) {
        return send(res, 400, { error: `An announcement is 1 to ${MAX_ANNOUNCEMENT} characters.` });
      }
      // No list means everyone. An empty or doubtful list is turned down, so
      // a note meant for a few can never go out to all by mistake.
      let to = null;
      if (asked.to != null) {
        const known = (await people.read()).items;
        const wanted = Array.isArray(asked.to) ? [...new Set(asked.to)] : [];
        const real = wanted.every((id) => typeof id === 'string' && Object.hasOwn(known, id));
        if (!wanted.length || wanted.length > MAX_RECIPIENTS || !real) {
          return send(res, 400, { error: 'Pick people who have used Absorb with this server.' });
        }
        to = wanted;
      }
      const items = await announcements.change((data) => {
        const made = { id: `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`, text, at: Date.now(), by: user.name };
        if (to) made.to = to;
        data.items.push(made);
        // Whoever wrote it has read it.
        data.seen[user.folder] = [...(data.seen[user.folder] || []), made.id];
        if (data.items.length > MAX_ANNOUNCEMENTS) {
          const dropped = data.items.splice(0, data.items.length - MAX_ANNOUNCEMENTS);
          forget(data, new Set(dropped.map((a) => a.id)));
        }
        return announcementsForAdmins(data);
      });
      log(`[companion] announcement posted by ${user.kind} admin ${user.folder} (${text.length} characters, ${to ? `for ${to.length}` : 'for everyone'})`);
      return send(res, 200, { items });
    }

    return send(res, 404, { error: 'The companion has nothing at this address.' });
  }

  const listening = createServer((req, res) => {
    const began = Date.now();
    res.on('finish', () => logRequest(req, res, began));
    res.on('close', () => {
      if (!res.writableFinished) logRequest(req, res, began);
    });
    handle(req, res).catch((e) => {
      log(`[companion] ${req.method} ${loggedPath(req.url)} failed: ${e.stack || e}`);
      if (!res.headersSent) send(res, 500, { error: 'The companion hit a problem.' });
      else res.end();
    });
  });
  const look = () => seriesLook().catch((e) => log(`[companion] could not look at the series schedule: ${e.message}`));
  const first = setTimeout(look, 60 * 1000);
  const again = setInterval(look, SERIES_LOOK_MS);
  first.unref();
  again.unref();
  // Drafts left by a stop part way through a write. Only old ones, in case a
  // second companion is writing in the same folder.
  async function sweepDrafts(folder, depth) {
    let found;
    try {
      found = await readdir(folder, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const f of found) {
      const at = path.join(folder, f.name);
      if (f.isDirectory()) {
        if (depth > 0) await sweepDrafts(at, depth - 1);
      } else if (f.isFile() && DRAFT_NAME.test(f.name)) {
        const info = await stat(at).catch(() => null);
        if (info && Date.now() - info.mtimeMs > DRAFT_KEPT_MS) await rm(at, { force: true }).catch(() => {});
      }
    }
  }

  listening.on('listening', () => {
    const at = listening.address();
    log(`[companion] ${VERSION} on ${at.address}:${at.port}, checking sign-ins against ${server}, keeping files in ${dataDir}, features: ${features.join(', ') || 'none'}`);
    sweepDrafts(dataDir, 3).catch((e) => log(`[companion] could not clear old drafts: ${e.message}`));
  });
  const closeListening = listening.close.bind(listening);
  listening.close = (done) => {
    stopLogWaits();
    return closeListening(done);
  };
  listening.on('close', () => {
    logClosed = true;
    stopLogWaits();
    clearTimeout(first);
    clearInterval(again);
    seriesScan.stop();
    podcasts.stop();
  });
  return listening;
}

// Limits for when nothing stands in front of the companion. The request
// timeout covers receiving a request, never sending the answer, so an episode
// can stream for hours.
export function limitServer(server) {
  server.requestTimeout = 120000;
  server.headersTimeout = 20000;
  server.maxConnections = 512;
  return server;
}

// The node account of the image.
const DEFAULT_ACCOUNT = 1000;

// The account the companion becomes when started as root: PUID and PGID, or
// the image's own node account. An error for a value that is no account.
export function accountFrom(env) {
  const read = (name) => {
    const text = String(env[name] ?? '').trim();
    if (text === '') return DEFAULT_ACCOUNT;
    return /^\d{1,10}$/.test(text) && Number(text) < 0xffffffff ? Number(text) : null;
  };
  const uid = read('PUID');
  if (uid === null) return { error: `PUID has to be a number, not "${env.PUID}"` };
  const gid = read('PGID');
  if (gid === null) return { error: `PGID has to be a number, not "${env.PGID}"` };
  return { uid, gid };
}

const FOLDER_FS = { mkdir, stat, lstat, readdir, chown, lchown };

// Whether the data folder, or anything directly in it, belongs to another
// account. Only that far is looked at, so a normal start does not walk every
// downloaded episode.
export async function ownedElsewhere(dir, uid, gid, fs = FOLDER_FS) {
  const top = await fs.stat(dir);
  if (top.uid !== uid || top.gid !== gid) return true;
  for (const name of await fs.readdir(dir)) {
    const info = await fs.lstat(path.join(dir, name));
    if (info.uid !== uid || info.gid !== gid) return true;
  }
  return false;
}

// Gives everything in the data folder to the account. A link is changed
// itself and never followed. Says how many could not be changed.
export async function chownTree(dir, uid, gid, fs = FOLDER_FS) {
  let failed = 0;
  let error = null;
  const fail = (e) => {
    failed++;
    error ??= e;
  };
  await fs.chown(dir, uid, gid).catch(fail);
  const walk = async (folder) => {
    let names;
    try {
      names = await fs.readdir(folder);
    } catch (e) {
      fail(e);
      return;
    }
    for (const name of names) {
      const at = path.join(folder, name);
      let info;
      try {
        info = await fs.lstat(at);
      } catch (e) {
        fail(e);
        continue;
      }
      if (info.uid !== uid || info.gid !== gid) await fs.lchown(at, uid, gid).catch(fail);
      if (info.isDirectory()) await walk(at);
    }
  };
  await walk(dir);
  return { failed, error };
}

// Started as root, as the image is, the companion gives the data folder to an
// unprivileged account and becomes that account before it listens. Started
// as any other account, or where there are no accounts, it changes nothing.
// Throws when it cannot stop being root, so it never carries on as root.
export async function dropRoot({ dataDir, env = process.env, proc = process, fs = FOLDER_FS, log = console.log }) {
  if (typeof proc.getuid !== 'function' || proc.getuid() !== 0) return { dropped: false };
  const account = accountFrom(env);
  if (account.error) throw new Error(account.error);
  const { uid, gid } = account;
  if (uid === 0) {
    log('[companion] running as root, since PUID is 0');
    return { dropped: false };
  }
  try {
    await fs.mkdir(dataDir, { recursive: true });
  } catch (e) {
    log(`[companion] could not make ${dataDir}: ${e.message}`);
  }
  if (await ownedElsewhere(dataDir, uid, gid, fs).catch(() => true)) {
    log(`[companion] giving ${dataDir} to ${uid}:${gid}, which can take a while the first time`);
    const { failed, error } = await chownTree(dataDir, uid, gid, fs);
    if (failed) log(`[companion] could not give ${failed} files in ${dataDir} to ${uid}:${gid}, the first because ${error.message}`);
  }
  try {
    proc.setgroups([]);
    proc.setgid(gid);
    proc.setuid(uid);
  } catch (e) {
    throw new Error(`could not stop running as root and become ${uid}:${gid}: ${e.message}`);
  }
  if (proc.getuid() !== uid || proc.getgid() !== gid) {
    throw new Error(`could not stop running as root: it is still ${proc.getuid()}:${proc.getgid()}, not ${uid}:${gid}`);
  }
  return { dropped: true, uid, gid };
}

async function main() {
  const serverUrl = process.env.SERVER_URL || process.env.ABS_UPSTREAM || 'http://audiobookshelf:80';
  const dataDir = process.env.ABSORB_COMPANION_DATA || '/data';
  const port = Number(process.env.ABSORB_COMPANION_PORT) || 8787;
  const host = process.env.ABSORB_COMPANION_HOST || '127.0.0.1';
  const features = readFeatures(process.env.ABSORB_COMPANION_FEATURES);
  try {
    const became = await dropRoot({ dataDir });
    if (became.dropped) console.log(`[companion] running as ${became.uid}:${became.gid}`);
  } catch (e) {
    console.log(`[companion] ${e.message}, so it is not starting`);
    process.exit(1);
  }
  const companion = limitServer(createCompanion({ serverUrl, dataDir, features }));
  companion.listen(port, host);
  let stopping = false;
  function stop(signal) {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(`[companion] ${signal}, stopping`);
    // An episode still streaming would keep it up, so it gets a few seconds.
    setTimeout(() => process.exit(0), 5000).unref();
    try {
      companion.close((e) => {
        if (e) {
          console.log(`[companion] could not stop cleanly: ${e.message}`);
          process.exit(1);
        }
      });
      companion.closeIdleConnections();
    } catch (e) {
      console.log(`[companion] could not stop cleanly: ${e.message}`);
      process.exit(1);
    }
  }
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.log(`[companion] could not start: ${e.stack || e}`);
    process.exit(1);
  });
}

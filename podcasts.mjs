// Podcasts for a BookOrbit server, which has none of its own. The companion
// keeps the shows an admin added, reads their feeds, downloads episodes into
// its data folder and keeps each person's place in every episode. It answers
// in Audiobookshelf's shapes, so the app's podcast pages work unchanged.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export const LIBRARY_ID = 'companion-podcasts';
const FOLDER_ID = 'companion-podcasts-folder';
const FEED_TIMEOUT_MS = 30000;
const MAX_FEED_BYTES = 30 * 1024 * 1024;
// Far past any real feed, and short of what a feed of tiny elements built to
// stall the companion would need.
const MAX_FEED_ELEMENTS = 500000;
const MAX_LOCAL_SESSIONS = 5000;
const MAX_COVER_BYTES = 15 * 1024 * 1024;
const DOWNLOAD_IDLE_MS = 90000;
const MAX_SEEN = 500;
// An episode first seen at a check but dated before the one before it was
// posted late. Older than this, it is a back-catalog episode coming back.
const LATE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const DOWNLOAD_MOST_MS = 4 * 60 * 60 * 1000;
const MAX_EPISODE_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_REDIRECTS = 5;
// A stream link is made each time an episode is started, and the app gets a
// new one when it opens the episode again. A day covers the longest episode
// and a long pause.
const STREAM_MS = 24 * 60 * 60 * 1000;
// A download link is made when a download is queued, and the phone may hold
// it a while waiting for Wi-Fi.
const DOWNLOAD_LINK_MS = 3 * 24 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;
const MAX_SHOWS = 1000;
const MAX_QUEUE = 5000;
const DEFAULT_SCHEDULE = '0 * * * *';
const DEFAULT_NEW_EPISODES = 3;
const MAX_TEXT = 100000;
const MAX_FIELD = 2000;
const USER_AGENT = 'Absorb companion (podcasts)';

const MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  webm: 'audio/webm',
};

// A small, forgiving XML reader: enough for the RSS feeds podcasts publish,
// including the broken ones. Every element keeps its own text and children.
export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '', source: text };
  const stack = [root];
  let made = 0;
  let i = 0;
  const n = text.length;
  const top = () => stack[stack.length - 1];
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeEntities(text.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      top().text += text.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      // A doctype, possibly with its own [ ... ] block.
      let j = lt + 2;
      let depth = 0;
      while (j < n) {
        const c = text[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (text[lt + 1] === '/') {
      const end = text.indexOf('>', lt + 2);
      const name = text.slice(lt + 2, end < 0 ? n : end).trim().toLowerCase();
      i = end < 0 ? n : end + 1;
      // A closing tag with no opening one is ignored; one that skips some
      // unclosed tags closes them too.
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack[k].to = lt;
          stack.length = k;
          break;
        }
      }
      continue;
    }
    // An opening tag. Quotes may hold a '>'.
    let j = lt + 1;
    let quote = null;
    while (j < n) {
      const c = text[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j++;
    }
    let body = text.slice(lt + 1, j);
    i = j + 1;
    const selfClosing = body.endsWith('/');
    if (selfClosing) body = body.slice(0, -1);
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) {
      top().text += '<';
      i = lt + 1;
      continue;
    }
    if (++made > MAX_FEED_ELEMENTS) throw new Error('That feed has more in it than the companion reads.');
    const el = { name: m[1].toLowerCase(), attrs: {}, children: [], text: '' };
    const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let a;
    const rest = body.slice(m[1].length);
    while ((a = attrRe.exec(rest))) {
      el.attrs[a[1].toLowerCase()] = decodeEntities(a[3] ?? a[4] ?? a[5] ?? '');
    }
    top().children.push(el);
    if (!selfClosing) {
      el.from = i;
      stack.push(el);
    }
  }
  return root;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const cp = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return NAMED[code.toLowerCase()] ?? whole;
  });
}

function kid(node, name) {
  return node?.children.find((c) => c.name === name) || null;
}

function kids(node, name) {
  return node ? node.children.filter((c) => c.name === name) : [];
}

function textOf(node, ...names) {
  for (const name of names) {
    const t = kid(node, name)?.text.trim();
    if (t) return t;
  }
  return '';
}

// HTML a feed put in a field without CDATA reads as elements of the feed
// itself, so the field's own source is taken instead of its bare text.
function htmlOf(doc, node, ...names) {
  for (const name of names) {
    const k = kid(node, name);
    if (!k) continue;
    let t = k.text.trim();
    if (k.children.length && typeof k.from === 'number' && typeof k.to === 'number') {
      t = doc.source.slice(k.from, k.to).replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    }
    if (t) return unwrapEncoded(t);
  }
  return '';
}

const TAG_WORDS = '(p|br|a|b|i|u|em|strong|span|div|ul|ol|li|h[1-6]|img|blockquote)';
const RAW_TAG = new RegExp(`<\\/?${TAG_WORDS}\\b[^>]*>`, 'i');
const ENCODED_TAG = new RegExp(`&lt;\\/?${TAG_WORDS}\\b[\\s\\S]*?&gt;`, 'i');

// Some feeds encode their HTML twice, so it arrives as &lt;p&gt; text.
function unwrapEncoded(text) {
  return !RAW_TAG.test(text) && ENCODED_TAG.test(text) ? decodeEntities(text) : text;
}

export function plainText(html) {
  const strip = (t) => t
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  let out = decodeEntities(strip(String(html || '')));
  // Tags that were encoded show up only once decoded.
  if (RAW_TAG.test(out)) out = decodeEntities(strip(out));
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// What a feed says, kept as text the app can show. Scripts, styles and
// frames never make it through.
function cleanHtml(html) {
  return String(html || '')
    .replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed)[^>]*\/?>/gi, '')
    // A slash or a closing quote ends the name before it as well as a space.
    .replace(/(?<=[\s/"'])on\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '')
    .slice(0, MAX_TEXT)
    .trim();
}

function field(value, most = MAX_FIELD) {
  return typeof value === 'string' ? value.trim().slice(0, most) : '';
}

// Seconds from what itunes:duration holds: "3600", "1:00:00" or "60:00".
export function durationSeconds(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':').map((p) => Number(p));
  if (parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return 0;
  return parts.reduce((total, p) => total * 60 + p, 0);
}

function whenPublished(raw) {
  const t = Date.parse(String(raw || '').trim());
  return Number.isFinite(t) ? t : 0;
}

function yesNo(raw) {
  return /^(yes|true|explicit)$/i.test(String(raw || '').trim());
}

function numberOr(raw, fallback = '') {
  const s = String(raw ?? '').trim();
  return /^\d+$/.test(s) ? s : fallback;
}

// A podcast's RSS feed, read into a show and its episodes, newest first.
export function parseFeed(xml, feedUrl = '') {
  const doc = parseXml(xml);
  const rss = kid(doc, 'rss');
  const channel = kid(rss, 'channel') || kid(kid(doc, 'rdf:rdf'), 'channel');
  if (!channel) throw new Error('That address is not a podcast feed.');
  const image = kid(channel, 'itunes:image')?.attrs.href || textOf(kid(channel, 'image'), 'url') || '';
  const genres = [];
  const addGenres = (node) => {
    for (const c of kids(node, 'itunes:category')) {
      const g = field(c.attrs.text);
      if (g && !genres.includes(g)) genres.push(g);
      addGenres(c);
    }
  };
  addGenres(channel);
  const description = cleanHtml(htmlOf(doc, channel, 'description', 'itunes:summary'));
  const metadata = {
    title: field(textOf(channel, 'title')),
    author: field(textOf(channel, 'itunes:author', 'author', 'managingeditor', 'dc:creator') || textOf(kid(channel, 'itunes:owner'), 'itunes:name')),
    description,
    descriptionPlain: plainText(description).slice(0, MAX_TEXT),
    releaseDate: '',
    genres,
    feedUrl: field(feedUrl),
    imageUrl: field(image),
    itunesPageUrl: '',
    language: field(textOf(channel, 'language')),
    explicit: yesNo(textOf(channel, 'itunes:explicit')),
    type: field(textOf(channel, 'itunes:type')) || 'episodic',
  };
  const items = kids(channel, 'item');
  const rssItems = items.length ? items : kids(kid(doc, 'rdf:rdf'), 'item');
  const episodes = [];
  for (const item of rssItems) {
    const enclosure = kid(item, 'enclosure');
    const url = field(enclosure?.attrs.url || kid(item, 'media:content')?.attrs.url || '', 4000);
    if (!url) continue;
    const pubDate = textOf(item, 'pubdate', 'dc:date');
    const desc = cleanHtml(htmlOf(doc, item, 'content:encoded', 'description', 'itunes:summary'));
    episodes.push({
      title: field(textOf(item, 'title', 'itunes:title')) || 'Untitled episode',
      subtitle: field(textOf(item, 'itunes:subtitle')),
      description: desc,
      descriptionPlain: plainText(desc).slice(0, MAX_TEXT),
      pubDate,
      publishedAt: whenPublished(pubDate),
      episodeType: field(textOf(item, 'itunes:episodetype')) || 'full',
      season: numberOr(textOf(item, 'itunes:season')),
      episode: numberOr(textOf(item, 'itunes:episode')),
      author: field(textOf(item, 'itunes:author', 'author', 'dc:creator')),
      duration: durationSeconds(textOf(item, 'itunes:duration')),
      explicit: yesNo(textOf(item, 'itunes:explicit')),
      guid: field(textOf(item, 'guid'), 4000) || url,
      enclosure: {
        url,
        type: field(enclosure?.attrs.type || ''),
        length: numberOr(enclosure?.attrs.length, '0'),
      },
      enclosureUrl: url,
      image: field(kid(item, 'itunes:image')?.attrs.href || ''),
      chaptersUrl: field(kid(item, 'podcast:chapters')?.attrs.url || '', 4000),
      chapters: [],
    });
  }
  episodes.sort((a, b) => b.publishedAt - a.publishedAt);
  const newest = episodes.find((e) => e.publishedAt > 0);
  if (newest) metadata.releaseDate = new Date(newest.publishedAt).toISOString();
  return { metadata, episodes, numEpisodes: episodes.length };
}

// A five-field cron line: minute, hour, day of month, month, day of week.
function cronField(part, low, high, stepHigh = high) {
  const out = new Set();
  for (const piece of part.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(piece);
    if (!m) return null;
    let from = low;
    let to = m[2] ? stepHigh : high;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      from = a;
      to = b ?? (m[2] ? stepHigh : a);
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1 || from < low || to > high || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

export function validCron(expr) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return false;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  return f.every((part, i) => cronField(part, ...ranges[i], i === 4 ? 6 : ranges[i][1]) !== null);
}

export function cronMatches(expr, date) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return false;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const sets = f.map((part, i) => cronField(part, ...ranges[i], i === 4 ? 6 : ranges[i][1]));
  if (sets.some((s) => !s)) return false;
  if (sets[4].has(7)) sets[4].add(0);
  if (!sets[0].has(date.getMinutes()) || !sets[1].has(date.getHours()) || !sets[3].has(date.getMonth() + 1)) return false;
  const dayOk = sets[2].has(date.getDate());
  const weekdayOk = sets[4].has(date.getDay());
  // As in cron itself, a field starting with * leaves the day open.
  const anyDay = f[2].startsWith('*');
  const anyWeekday = f[4].startsWith('*');
  // Both must match when either starts with *, either one otherwise.
  if (anyDay || anyWeekday) return dayOk && weekdayOk;
  return dayOk || weekdayOk;
}

const BITRATES = {
  '3-3': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '3-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '3-1': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-3': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Frame(buf, at) {
  if (at + 4 > buf.length || buf[at] !== 0xff || (buf[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (buf[at + 1] >> 3) & 3;
  const layer = (buf[at + 1] >> 1) & 3;
  const rateIndex = buf[at + 2] >> 4;
  const srIndex = (buf[at + 2] >> 2) & 3;
  if (version === 1 || layer === 0 || rateIndex === 0 || rateIndex === 15 || srIndex === 3) return null;
  const table = BITRATES[`${version === 3 ? 3 : 2}-${version === 3 ? layer : layer === 3 ? 3 : 2}`];
  const bitrate = table[rateIndex] * 1000;
  const sampleRate = SAMPLE_RATES[version][srIndex];
  const padding = (buf[at + 2] >> 1) & 1;
  const mono = buf[at + 3] >> 6 === 3;
  const samples = layer === 3 ? 384 : layer === 2 || version === 3 ? 1152 : 576;
  const length = layer === 3
    ? Math.floor((12 * bitrate) / sampleRate + padding) * 4
    : Math.floor(((samples / 8) * bitrate) / sampleRate) + padding;
  return { version, layer, bitrate, sampleRate, samples, mono, length };
}

async function readAt(fh, position, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  return buf.subarray(0, bytesRead);
}

async function mp3Duration(fh, size) {
  const head = await readAt(fh, 0, 10);
  let start = 0;
  if (head.length === 10 && head.toString('latin1', 0, 3) === 'ID3') {
    start = 10 + (((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f));
    if (head[5] & 0x10) start += 10;
  }
  const buf = await readAt(fh, start, 256 * 1024);
  for (let i = 0; i + 4 < buf.length; i++) {
    const frame = mp3Frame(buf, i);
    if (!frame) continue;
    // A real frame is followed by another.
    if (i + frame.length + 4 <= buf.length && !mp3Frame(buf, i + frame.length)) continue;
    const side = frame.version === 3 ? (frame.mono ? 17 : 32) : frame.mono ? 9 : 17;
    const xing = i + 4 + side;
    const tag = buf.toString('latin1', xing, xing + 4);
    if ((tag === 'Xing' || tag === 'Info') && xing + 12 <= buf.length && buf.readUInt32BE(xing + 4) & 1) {
      const frames = buf.readUInt32BE(xing + 8);
      if (frames > 0) return (frames * frame.samples) / frame.sampleRate;
    }
    const vbri = i + 36;
    if (buf.toString('latin1', vbri, vbri + 4) === 'VBRI' && vbri + 18 <= buf.length) {
      const frames = buf.readUInt32BE(vbri + 14);
      if (frames > 0) return (frames * frame.samples) / frame.sampleRate;
    }
    return ((size - start - i) * 8) / frame.bitrate;
  }
  return 0;
}

async function mp4Duration(fh, size) {
  let at = 0;
  while (at + 8 <= size) {
    const h = await readAt(fh, at, 16);
    if (h.length < 8) return 0;
    let boxSize = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let header = 8;
    if (boxSize === 1 && h.length >= 16) {
      boxSize = Number(h.readBigUInt64BE(8));
      header = 16;
    } else if (boxSize === 0) {
      boxSize = size - at;
    }
    if (boxSize < header) return 0;
    if (type === 'moov') {
      let c = at + header;
      const end = Math.min(at + boxSize, size);
      while (c + 8 <= end) {
        const b = await readAt(fh, c, 40);
        if (b.length < 8) return 0;
        let childSize = b.readUInt32BE(0);
        if (childSize === 1 && b.length >= 16) childSize = Number(b.readBigUInt64BE(8));
        if (b.toString('latin1', 4, 8) === 'mvhd' && b.length >= 32) {
          // All ones means the length was never written.
          if (b[8] === 1 && b.length >= 40) {
            const scale = b.readUInt32BE(28);
            const length = b.readBigUInt64BE(32);
            return scale && length !== 0xffffffffffffffffn ? Number(length) / scale : 0;
          }
          const scale = b.readUInt32BE(20);
          const length = b.readUInt32BE(24);
          return scale && length !== 0xffffffff ? length / scale : 0;
        }
        if (childSize < 8) return 0;
        c += childSize;
      }
      return 0;
    }
    at += boxSize;
  }
  return 0;
}

const MAX_CHAPTERS = 1000;
const MAX_CHAPTERS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TAG_BYTES = 32 * 1024 * 1024;

function syncsafe(b, at) {
  return ((b[at] & 0x7f) << 21) | ((b[at + 1] & 0x7f) << 14) | ((b[at + 2] & 0x7f) << 7) | (b[at + 3] & 0x7f);
}

// ID3 text: an encoding byte, then the text, maybe ended by a zero.
function id3Text(b) {
  if (!b.length) return '';
  const enc = b[0];
  const body = b.subarray(1);
  let text;
  if (enc === 1 || enc === 2) {
    let le = enc === 1;
    let from = 0;
    if (enc === 1 && body.length >= 2) {
      if (body[0] === 0xff && body[1] === 0xfe) from = 2;
      else if (body[0] === 0xfe && body[1] === 0xff) {
        le = false;
        from = 2;
      }
    }
    const raw = Buffer.from(body.subarray(from, from + ((body.length - from) & ~1)));
    if (!le) raw.swap16();
    text = raw.toString('utf16le');
  } else {
    text = body.toString(enc === 3 ? 'utf8' : 'latin1');
  }
  return text.replace(/\u0000[\s\S]*$/, '').trim();
}

function id3Frames(b, from, to, v4, onFrame) {
  let at = from;
  while (at + 10 <= to) {
    const id = b.toString('latin1', at, at + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = v4 ? syncsafe(b, at + 4) : b.readUInt32BE(at + 4);
    if (size <= 0 || at + 10 + size > to) break;
    const flags = b[at + 9];
    // Compressed or encrypted frames (and 2.4's own unsynchronised ones)
    // are skipped; a 2.4 data length comes first in the frame.
    const packed = v4 ? flags & 0x0e : flags & 0xc0;
    const lead = v4 && flags & 0x01 ? 4 : 0;
    if (!packed && size > lead) onFrame(id, at + 10 + lead, at + 10 + size);
    at += 10 + size;
  }
}

// Chapters an MP3 carries in its ID3 tag (CHAP frames), in seconds.
async function mp3Chapters(fh, fileSize) {
  const head = await readAt(fh, 0, 10);
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return [];
  const major = head[3];
  if (major !== 3 && major !== 4) return [];
  const size = Math.min(syncsafe(head, 6), fileSize - 10);
  if (size <= 0 || size > MAX_TAG_BYTES) return [];
  let b = await readAt(fh, 10, size);
  // Unsynchronised tags put a zero after every 0xFF.
  if (head[5] & 0x80) {
    let w = 0;
    for (let i = 0; i < b.length; i++) {
      b[w++] = b[i];
      if (b[i] === 0xff && b[i + 1] === 0) i++;
    }
    b = b.subarray(0, w);
  }
  let from = 0;
  if (head[5] & 0x40 && b.length >= 4) from = major === 4 ? syncsafe(b, 0) : b.readUInt32BE(0) + 4;
  const v4 = major === 4;
  const out = [];
  id3Frames(b, from, b.length, v4, (id, start, end) => {
    if (id !== 'CHAP' || out.length >= MAX_CHAPTERS) return;
    const zero = b.indexOf(0, start);
    if (zero < 0 || zero + 17 > end) return;
    const startMs = b.readUInt32BE(zero + 1);
    const endMs = b.readUInt32BE(zero + 5);
    let title = '';
    id3Frames(b, zero + 17, end, v4, (sub, s2, e2) => {
      if (sub === 'TIT2' && !title) title = id3Text(b.subarray(s2, e2));
    });
    out.push({ start: startMs / 1000, end: endMs === 0xffffffff ? 0 : endMs / 1000, title });
  });
  return out;
}

// Chapters an M4A carries the Nero way (moov/udta/chpl), in seconds.
async function mp4Chapters(fh, size) {
  const boxes = async (from, to, want) => {
    let at = from;
    // A real file has a few dozen boxes at each level; this many is a trap.
    for (let count = 0; at + 8 <= to && count < 10000; count++) {
      const h = await readAt(fh, at, Math.min(16, to - at));
      if (h.length < 8) return null;
      let boxSize = h.readUInt32BE(0);
      let header = 8;
      if (boxSize === 1) {
        if (h.length < 16) return null;
        boxSize = Number(h.readBigUInt64BE(8));
        header = 16;
      } else if (boxSize === 0) {
        boxSize = to - at;
      }
      if (boxSize < header || at + header > to) return null;
      if (h.toString('latin1', 4, 8) === want) return { from: at + header, to: Math.min(at + boxSize, to) };
      at += boxSize;
    }
    return null;
  };
  const moov = await boxes(0, size, 'moov');
  const udta = moov && (await boxes(moov.from, moov.to, 'udta'));
  const chpl = udta && (await boxes(udta.from, udta.to, 'chpl'));
  if (!chpl || chpl.to <= chpl.from || chpl.to - chpl.from > MAX_TAG_BYTES) return [];
  const b = await readAt(fh, chpl.from, chpl.to - chpl.from);
  let at = 4 + (b[0] ? 4 : 0);
  if (at >= b.length) return [];
  const count = b[at++];
  const out = [];
  for (let i = 0; i < count && at + 9 <= b.length; i++) {
    const start = Number(b.readBigUInt64BE(at)) / 1e7;
    const len = b[at + 8];
    const title = b.toString('utf8', at + 9, Math.min(at + 9 + len, b.length)).trim();
    at += 9 + len;
    out.push({ start, end: 0, title });
  }
  return out;
}

// Chapters sorted, with each one ending where the next starts and the last
// at the end of the episode, in the shape Audiobookshelf sends.
export function tidyChapters(list, duration) {
  const sorted = list
    .filter((c) => Number.isFinite(c.start) && c.start >= 0 && (!duration || c.start < duration))
    .sort((a, b) => a.start - b.start)
    .filter((c, i, all) => i === 0 || c.start > all[i - 1].start)
    .slice(0, MAX_CHAPTERS);
  return sorted.map((c, i) => {
    const next = sorted[i + 1]?.start;
    let end = next ?? (duration || c.start);
    if (next === undefined && c.end > c.start && (!duration || c.end <= duration)) end = c.end;
    return { id: i, start: Math.round(c.start * 1000) / 1000, end: Math.round(end * 1000) / 1000, title: field(c.title, 500) || `Chapter ${i + 1}` };
  });
}

// Chapters read from the file itself. Empty when it carries none or they
// cannot be read.
export async function audioChapters(file, ext, duration) {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    let found = [];
    if (ext === 'mp3') found = await mp3Chapters(fh, size);
    else if (ext === 'm4a' || ext === 'm4b' || ext === 'mp4') found = await mp4Chapters(fh, size);
    const tidy = tidyChapters(found, duration);
    // One chapter is no chapters.
    return tidy.length > 1 ? tidy : [];
  } catch (_) {
    return [];
  } finally {
    await fh?.close();
  }
}

// A podcast's own chapters file (podcast:chapters, JSON).
export function parseChaptersJson(text, duration) {
  let j;
  try {
    j = JSON.parse(text);
  } catch (_) {
    return [];
  }
  const list = Array.isArray(j?.chapters) ? j.chapters : [];
  const found = list
    .filter((c) => c && typeof c.startTime === 'number' && c.toc !== false)
    .map((c) => ({ start: c.startTime, end: typeof c.endTime === 'number' ? c.endTime : 0, title: typeof c.title === 'string' ? c.title : '' }));
  const tidy = tidyChapters(found, duration);
  return tidy.length > 1 ? tidy : [];
}

// What kind of audio a file holds, from its first bytes.
export function sniffAudio(buf) {
  if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    return brand.startsWith('M4B') ? 'm4b' : 'm4a';
  }
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'OggS') return buf.includes('OpusHead') ? 'opus' : 'ogg';
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'fLaC') return 'flac';
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'RIFF') return 'wav';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return 'aac';
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  return '';
}

// Content types an episode never comes as. Plenty of real feeds send audio as
// application/octet-stream or with no type at all, so only these count.
const NOT_MEDIA = /^(text|image|font|multipart|message|model)\/|^application\/(json|xml|xhtml\+xml|rss\+xml|atom\+xml|javascript|ecmascript|pdf|zip|gzip|x-gzip|x-tar|x-www-form-urlencoded|vnd\.apple\.mpegurl|x-mpegurl|[\w.-]+\+json|[\w.-]+\+xml)$/;

export function notMediaType(type) {
  const base = String(type || '').split(';')[0].trim().toLowerCase();
  return base !== '' && NOT_MEDIA.test(base);
}

// Whether the first bytes of an answer read as text: no control bytes and
// good UTF-8. The audio formats feeds use all start with bytes that are not.
export function looksLikeText(buf) {
  let b = buf;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
  if (!b.length) return false;
  for (const c of b) if (c === 0x7f || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)) return false;
  // A character cut in two at the end is left out.
  let tail = 0;
  while (tail < 3 && tail < b.length && b[b.length - 1 - tail] >= 0x80) tail++;
  for (let cut = 0; cut <= tail; cut++) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, b.length - cut));
      return true;
    } catch (_) {}
  }
  return false;
}

// Why a download is not an episode, from its content type and first bytes, or
// '' when it may be one. Bytes that are clearly audio win over a wrong type.
export function notAudioReason(first, type) {
  if (sniffAudio(first)) return '';
  const lead = first.toString('latin1').trimStart()[0];
  if (lead === '<' || lead === '{' || lead === '[') return 'the episode address sent a page, not audio';
  if (notMediaType(type)) return `the episode address sent ${String(type).split(';')[0].trim().toLowerCase()}, not audio`;
  if (looksLikeText(first)) return 'the episode address sent text, not audio';
  return '';
}

// How long an audio file plays, read from the file itself. 0 when that
// cannot be told, and the feed's own figure is used instead.
export async function audioDuration(file, ext) {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    if (ext === 'mp3') return await mp3Duration(fh, size);
    if (ext === 'm4a' || ext === 'm4b' || ext === 'mp4') return await mp4Duration(fh, size);
    return 0;
  } catch (_) {
    return 0;
  } finally {
    await fh?.close();
  }
}

// Named the way the server's start-up sweep knows to clear when left over.
function draftOf(file) {
  return `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
}

function extFromUrl(url) {
  try {
    const m = /\.([a-z0-9]{2,4})$/i.exec(new URL(url).pathname);
    const ext = m ? m[1].toLowerCase() : '';
    return MIME[ext] ? ext : '';
  } catch (_) {
    return '';
  }
}

// Addresses on the companion's own machine or a cloud host's metadata
// service. A feed names its own episode and cover addresses, so one could
// point there; a home network IPv4 address stays allowed for feeds kept at
// home.
function insideV4(v4) {
  const [a, b] = v4.split('.').map(Number);
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

// The eight groups of an IPv6 address, or null for anything else.
function groupsV6(ip) {
  let s = ip.split('%')[0];
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    if (isIP(tail[1]) !== 4) return null;
    const [a, b, c, d] = tail[1].split('.').map(Number);
    s = `${s.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const back = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const all = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - back.length)).fill('0'), ...back] : head;
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

function inside(ip) {
  const low = ip.toLowerCase();
  if (isIP(low) === 4) return insideV4(low);
  const g = groupsV6(low);
  if (!g) return false;
  const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
  // IPv4 written inside IPv6: compatible, mapped, translated, or through
  // the well-known NAT64 prefix.
  const wrapped = (zero(0, 5) && (g[5] === 0 || g[5] === 0xffff)) ||
    (zero(0, 4) && g[4] === 0xffff && g[5] === 0) ||
    (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6));
  if (wrapped) return insideV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  // Unique local, link local and the old site local ranges.
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0;
}

const lookupAll = (host) => lookup(host, { all: true });

function refused() {
  return Object.assign(new Error('that address is not one the companion fetches'), { refused: true });
}

// The addresses a request to [url] may connect to, looked up once and checked.
// A name with any address inside the companion's machine is refused.
export async function addressFor(url, lookupFn = lookupAll) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch (_) {
    throw refused();
  }
  if (host === 'localhost' || host.endsWith('.localhost')) throw refused();
  if (isIP(host)) {
    if (inside(host)) throw refused();
    return { address: host, family: isIP(host), all: [{ address: host, family: isIP(host) }] };
  }
  let found;
  try {
    found = await lookupFn(host);
  } catch (e) {
    throw new Error(`${host} could not be looked up: ${e.code || e.message}`);
  }
  const list = (Array.isArray(found) ? found : []).filter((a) => a && typeof a.address === 'string' && isIP(a.address));
  if (!list.length) throw new Error(`${host} could not be looked up`);
  if (list.some((a) => inside(a.address))) throw refused();
  const all = list.map((a) => ({ address: a.address, family: isIP(a.address) }));
  return { ...all[0], all };
}

export async function reachable(url, lookupFn = lookupAll) {
  try {
    await addressFor(url, lookupFn);
    return true;
  } catch (e) {
    // Not found: the request itself will fail.
    return !e.refused;
  }
}

const UNPACK = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

// A request that connects to [target], the addresses already looked up and
// checked, so the name cannot lead somewhere else by the time it is used. The
// name still goes in the Host header and the TLS check. Redirects are handed
// back, not followed. Answers like fetch does. Given every checked address,
// Node moves on to the next when one cannot be reached, such as IPv6 on a
// network without it.
export function pinnedFetch(url, init = {}, target = null) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const client = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!client) {
      reject(new Error('that is not a web address'));
      return;
    }
    const options = {
      method: init.method || 'GET',
      headers: { 'accept-encoding': 'gzip, deflate, br', ...(init.headers || {}) },
      agent: false,
      signal: init.signal,
    };
    if (target) {
      const checked = Array.isArray(target.all) && target.all.length ? target.all : [{ address: target.address, family: target.family }];
      options.lookup = (_host, opts, done) => (opts && opts.all
        ? done(null, checked)
        : done(null, checked[0].address, checked[0].family));
    }
    let req;
    try {
      req = client.request(u, options, (res) => {
        const status = res.statusCode;
        if (!(status >= 200 && status <= 599)) {
          res.destroy();
          reject(new Error(`the answer had no usable status (${status})`));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          for (const v of Array.isArray(value) ? value : [value]) {
            try {
              headers.append(name, v);
            } catch (_) {}
          }
        }
        let body = res;
        const unpack = UNPACK[String(res.headers['content-encoding'] || '').trim().toLowerCase()];
        if (unpack) {
          body = res.pipe(unpack());
          res.on('error', (e) => body.destroy(e));
          headers.delete('content-encoding');
          headers.delete('content-length');
        }
        const empty = options.method === 'HEAD' || status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        try {
          resolve(new Response(empty ? null : Readable.toWeb(body), { status, statusText: res.statusMessage || '', headers }));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      });
    } catch (e) {
      reject(e);
      return;
    }
    req.on('error', reject);
    req.end();
  });
}

async function readCapped(reply, most) {
  const parts = [];
  let size = 0;
  if (!reply.body) return Buffer.alloc(0);
  for await (const chunk of reply.body) {
    size += chunk.length;
    if (size > most) throw Object.assign(new Error('That is larger than the companion takes.'), { tooLarge: true });
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

function isWebAddress(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function whole(value, low, high) {
  return Number.isInteger(value) && value >= low && value <= high ? value : null;
}

function emptyProgress() {
  return { items: {} };
}

// Listening time is kept only for someone who turned it on.
function emptyListening() {
  return { record: false, sessions: {} };
}

const MAX_LISTENS = 5000;

// Episode bookmarks, by "<show>/<episode>". BookOrbit only keeps bookmarks
// on its own books, so the companion keeps these.
function emptyBookmarks() {
  return { items: {} };
}

const MAX_BOOKMARKS = 500;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// A day as the listener's clock had it: [tz] is minutes east of UTC.
function dayOf(ms, tz) {
  const d = new Date(ms + tz * 60000);
  return { date: d.toISOString().slice(0, 10), dayOfWeek: WEEKDAYS[d.getUTCDay()] };
}

function tzOf(q) {
  const tz = Number(q.get('tz'));
  return Number.isInteger(tz) && Math.abs(tz) <= 18 * 60 ? tz : 0;
}

export function listenShape(s, tz) {
  return {
    id: s.id,
    libraryItemId: s.show,
    episodeId: s.ep,
    mediaType: 'podcast',
    displayTitle: s.episodeTitle,
    displayAuthor: s.showTitle,
    mediaMetadata: { title: s.showTitle, author: s.author },
    duration: s.duration,
    startTime: s.startTime,
    currentTime: s.currentTime,
    timeListening: s.timeListening,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    ...dayOf(s.startedAt, tz),
  };
}

export function createPodcasts({
  dataDir,
  shared,
  fetchFn = fetch,
  log = console.log,
  send,
  readBody,
  isOn,
  people,
  now = Date.now,
  tickMs = 20000,
  lookupFn = lookupAll,
  outsideFetchFn,
}) {
  // Requests to feeds, episodes and pictures. With the real fetch they go
  // through pinnedFetch, to the address that was checked; a stand-in fetch
  // given for tests gets them as they are.
  const fetchOutside = outsideFetchFn || (fetchFn === globalThis.fetch ? pinnedFetch : (url, init) => fetchFn(url, init));
  const store = shared('podcasts.json', () => ({ shows: {}, queue: [], access: { users: [] } }));
  const folder = path.join(dataDir, 'podcasts');
  const progressStores = new Map();
  const listeningStores = new Map();
  const bookmarkStores = new Map();
  const sessions = new Map();
  let current = null;
  let currentStop = null;
  let pumping = false;
  let secret = null;
  let stopped = false;

  function progressOf(user) {
    let s = progressStores.get(user.folder);
    if (!s) {
      s = shared(path.join('users', user.folder, 'podcasts.json'), emptyProgress);
      progressStores.set(user.folder, s);
    }
    return s;
  }

  function bookmarksOf(user) {
    let s = bookmarkStores.get(user.folder);
    if (!s) {
      s = shared(path.join('users', user.folder, 'podcast-bookmarks.json'), emptyBookmarks);
      bookmarkStores.set(user.folder, s);
    }
    return s;
  }

  function listeningOf(user) {
    let s = listeningStores.get(user.folder);
    if (!s) {
      s = shared(path.join('users', user.folder, 'podcast-listening.json'), emptyListening);
      listeningStores.set(user.folder, s);
    }
    return s;
  }

  // One listen of an episode, grown by each report: [seconds] more from a
  // live one, or the [total] so far from one kept on a device while offline.
  async function noteListen(user, show, ep, id, report) {
    if (!id || id.length > 100) return;
    await listeningOf(user).change((d) => {
      addListen(d, show, ep, id, report);
      trimListens(d);
    });
  }

  function addListen(d, show, ep, id, { seconds, total, currentTime, startTime, startedAt, updatedAt }) {
    if (!d.record || !id || id.length > 100) return;
    const t = now();
    const before = d.sessions[id];
    if (before && (before.show !== show.id || before.ep !== ep.id)) return;
    const at = typeof currentTime === 'number' && Number.isFinite(currentTime) ? Math.max(0, currentTime) : before?.currentTime ?? 0;
    const s = before || {
      id,
      show: show.id,
      ep: ep.id,
      startedAt: typeof startedAt === 'number' && startedAt > 0 && startedAt <= t ? startedAt : t,
      startTime: typeof startTime === 'number' && Number.isFinite(startTime) ? Math.max(0, startTime) : Math.max(0, at - (seconds || 0)),
      timeListening: 0,
    };
    if (typeof total === 'number' && Number.isFinite(total)) {
      s.timeListening = Math.max(s.timeListening, Math.min(total, 7 * 86400));
    } else if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      s.timeListening += Math.min(seconds, 3600);
    }
    if (s.timeListening <= 0) return;
    s.showTitle = show.metadata.title;
    s.author = show.metadata.author || '';
    s.episodeTitle = ep.title;
    s.duration = ep.duration || 0;
    s.currentTime = at;
    s.updatedAt = typeof updatedAt === 'number' && updatedAt > 0 ? Math.min(updatedAt, t) : t;
    d.sessions[id] = s;
  }

  function trimListens(d) {
    const ids = Object.keys(d.sessions);
    if (ids.length > MAX_LISTENS) {
      ids.sort((a, b) => d.sessions[a].updatedAt - d.sessions[b].updatedAt);
      for (const old of ids.slice(0, ids.length - MAX_LISTENS)) delete d.sessions[old];
    }
  }

  async function readOrMakeSecret() {
    const file = path.join(dataDir, 'podcasts-secret');
    try {
      const kept = (await readFile(file, 'utf8')).trim();
      if (/^[0-9a-f]{64}$/.test(kept)) return Buffer.from(kept, 'hex');
    } catch (_) {}
    const made = randomBytes(32);
    await mkdir(dataDir, { recursive: true });
    const draft = draftOf(file);
    await writeFile(draft, made.toString('hex'), { mode: 0o600 });
    await rename(draft, file);
    return made;
  }

  // Two first uses at once share one secret.
  function streamSecret() {
    if (!secret) {
      secret = readOrMakeSecret().catch((e) => {
        secret = null;
        throw e;
      });
    }
    return secret;
  }

  async function sign(body) {
    return createHmac('sha256', await streamSecret()).update(body).digest('base64url').slice(0, 43);
  }

  // Whether the person is allowed in is decided when the link is used, not
  // when it is made. A link made for a show ('*') is a download link.
  async function streamToken(user, show, ep) {
    const life = ep === '*' ? DOWNLOAD_LINK_MS : STREAM_MS;
    const body = Buffer.from(JSON.stringify({ u: user.folder, s: show, e: ep, x: now() + life })).toString('base64url');
    return `${body}.${await sign(body)}`;
  }

  async function readToken(token) {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const want = Buffer.from(await sign(body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return t && typeof t.x === 'number' && t.x > now() ? t : null;
    } catch (_) {
      return null;
    }
  }

  function canSee(user, data) {
    return user.admin || data.access.users.includes(user.folder);
  }

  // The same rule for whoever a link was made for, with whether they are an
  // admin as the server said at their latest sign-in. A link made while
  // someone was an admin stops working once they are not.
  async function linkMaySee(folder, data) {
    if (data.access.users.includes(folder)) return true;
    const known = (await people.read()).items;
    return Object.hasOwn(known, folder) && known[folder]?.admin === true;
  }

  function library() {
    return {
      id: LIBRARY_ID,
      name: 'Podcasts',
      displayOrder: 9999,
      icon: 'podcast',
      mediaType: 'podcast',
      provider: 'itunes',
      folders: [{ id: FOLDER_ID, fullPath: '/podcasts', libraryId: LIBRARY_ID }],
      settings: { coverAspectRatio: 1, autoScanCronExpression: null },
      createdAt: 0,
      lastUpdate: 0,
    };
  }

  function showFolder(id) {
    return path.join(folder, id);
  }

  function episodeFile(show, ep) {
    return path.join(showFolder(show.id), `${ep.id}.${ep.file.ext}`);
  }

  function coverPath(show) {
    return show.cover ? `/podcasts/${show.id}/cover` : null;
  }

  function episodeShape(show, ep) {
    const filename = `${ep.title.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 150) || ep.id}.${ep.file.ext}`;
    const fileMeta = {
      filename,
      ext: `.${ep.file.ext}`,
      path: `/podcasts/${show.id}/${ep.id}.${ep.file.ext}`,
      relPath: `${ep.id}.${ep.file.ext}`,
      size: ep.file.size,
    };
    const mimeType = MIME[ep.file.ext] || 'audio/mpeg';
    return {
      id: ep.id,
      libraryItemId: show.id,
      podcastId: show.id,
      index: ep.index,
      season: ep.season,
      episode: ep.episode,
      episodeType: ep.episodeType,
      title: ep.title,
      subtitle: ep.subtitle,
      description: ep.description,
      enclosure: ep.enclosure,
      guid: ep.guid,
      pubDate: ep.pubDate,
      publishedAt: ep.publishedAt,
      chapters: ep.chapters || [],
      duration: ep.duration,
      size: ep.file.size,
      ...(ep.art ? { coverPath: `/podcasts/${show.id}/${ep.id}/cover` } : {}),
      addedAt: ep.addedAt,
      updatedAt: ep.updatedAt,
      audioFile: {
        index: 1,
        ino: ep.id,
        metadata: fileMeta,
        addedAt: ep.addedAt,
        updatedAt: ep.updatedAt,
        duration: ep.duration,
        mimeType,
        format: ep.file.ext,
        chapters: ep.chapters || [],
      },
      audioTrack: {
        index: 1,
        startOffset: 0,
        duration: ep.duration,
        title: filename,
        contentUrl: `/api/items/${show.id}/file/${ep.id}`,
        mimeType,
        metadata: fileMeta,
      },
    };
  }

  function incomplete(show, progress) {
    return show.episodes.filter((ep) => !progress.items[`${show.id}/${ep.id}`]?.isFinished).length;
  }

  function itemShape(show, progress, { full = true } = {}) {
    const size = show.episodes.reduce((total, ep) => total + (ep.file.size || 0), 0);
    const media = {
      id: show.id,
      libraryItemId: show.id,
      metadata: { ...show.metadata },
      coverPath: coverPath(show),
      tags: show.tags,
      autoDownloadEpisodes: show.autoDownloadEpisodes,
      autoDownloadSchedule: show.autoDownloadSchedule,
      lastEpisodeCheck: show.lastEpisodeCheck,
      maxEpisodesToKeep: show.maxEpisodesToKeep,
      maxNewEpisodesToDownload: show.maxNewEpisodesToDownload,
      numEpisodes: show.episodes.length,
      size,
    };
    if (full) media.episodes = show.episodes.map((ep) => episodeShape(show, ep));
    return {
      id: show.id,
      ino: show.id,
      libraryId: LIBRARY_ID,
      folderId: FOLDER_ID,
      path: `/podcasts/${show.id}`,
      relPath: show.id,
      isFile: false,
      mtimeMs: show.updatedAt,
      ctimeMs: show.updatedAt,
      birthtimeMs: show.addedAt,
      addedAt: show.addedAt,
      updatedAt: show.updatedAt,
      isMissing: false,
      isInvalid: false,
      mediaType: 'podcast',
      media,
      numFiles: show.episodes.length,
      size,
      numEpisodesIncomplete: progress ? incomplete(show, progress) : show.episodes.length,
    };
  }

  function progressShape(show, ep, p) {
    return {
      id: `podcast-${show.id}-${ep.id}`,
      libraryItemId: show.id,
      episodeId: ep.id,
      mediaItemId: ep.id,
      mediaItemType: 'podcastEpisode',
      duration: p.duration || ep.duration || 0,
      progress: p.progress || 0,
      currentTime: p.currentTime || 0,
      isFinished: p.isFinished === true,
      hideFromContinueListening: p.hideFromContinueListening === true,
      lastUpdate: p.lastUpdate || 0,
      startedAt: p.startedAt || 0,
      finishedAt: p.finishedAt || null,
    };
  }

  function findEpisode(data, showId, epId) {
    const show = Object.hasOwn(data.shows, showId) ? data.shows[showId] : null;
    const ep = show?.episodes.find((e) => e.id === epId) || null;
    return { show, ep };
  }

  // What a change to someone's place in an episode does, the way
  // Audiobookshelf does it: finishing sets the end, un-finishing alone
  // starts over, and a new position brings it back to Continue Listening.
  function applyProgress(entry, body, ep) {
    const t = now();
    const p = entry || { startedAt: t };
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
    const duration = num(body.duration) || p.duration || ep.duration || 0;
    if (body.isFinished === false && num(body.currentTime) == null && num(body.progress) == null) {
      p.isFinished = false;
      p.finishedAt = null;
      p.currentTime = 0;
      p.progress = 0;
    } else {
      if (num(body.currentTime) != null) {
        p.currentTime = Math.min(num(body.currentTime), duration || num(body.currentTime));
        p.hideFromContinueListening = false;
      }
      p.duration = duration;
      if (num(body.progress) != null) p.progress = Math.min(1, num(body.progress));
      else if (duration > 0 && p.currentTime != null) p.progress = Math.min(1, p.currentTime / duration);
      if (body.isFinished === true && !p.isFinished) {
        p.isFinished = true;
        p.finishedAt = t;
        p.progress = 1;
      } else if (body.isFinished === false) {
        p.isFinished = false;
        p.finishedAt = null;
      }
    }
    if (typeof body.hideFromContinueListening === 'boolean') p.hideFromContinueListening = body.hideFromContinueListening;
    if (num(body.startedAt)) p.startedAt = num(body.startedAt);
    if (num(body.finishedAt) && p.isFinished) p.finishedAt = num(body.finishedAt);
    p.lastUpdate = t;
    return p;
  }

  // A request that follows redirects one at a time, so none can lead to the
  // companion's own machine. Each address is looked up once, and the request
  // goes to the very address that was checked.
  async function outside(url, init) {
    let at = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isWebAddress(at)) throw refused();
      const target = await addressFor(at, lookupFn);
      const reply = await fetchOutside(at, { ...init, redirect: 'manual' }, target);
      const next = reply.status >= 300 && reply.status < 400 ? reply.headers.get('location') : null;
      if (!next) return reply;
      await reply.body?.cancel().catch(() => {});
      at = new URL(next, at).toString();
    }
    throw new Error('too many redirects');
  }

  async function fetchText(url, { most = MAX_FEED_BYTES } = {}) {
    if (!isWebAddress(url)) throw Object.assign(new Error('That is not a web address.'), { status: 400 });
    let reply;
    try {
      reply = await outside(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/xml, text/xml, */*' },
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      });
    } catch (e) {
      throw Object.assign(new Error(`The feed could not be reached: ${e.message}`), { status: 502 });
    }
    if (!reply.ok) throw Object.assign(new Error(`The feed answered ${reply.status}.`), { status: 502 });
    let buf;
    try {
      buf = await readCapped(reply, most);
    } catch (e) {
      throw Object.assign(new Error(e.tooLarge ? 'That feed is too large.' : `The feed could not be read: ${e.message}`), { status: 502 });
    }
    const declared = /encoding=["']([\w-]+)["']/i.exec(buf.subarray(0, 200).toString('latin1'))?.[1];
    try {
      return new TextDecoder(declared || 'utf-8').decode(buf);
    } catch (_) {
      return buf.toString('utf8');
    }
  }

  async function readFeed(url) {
    const text = await fetchText(url);
    try {
      return parseFeed(text, url);
    } catch (e) {
      throw Object.assign(new Error(e.message), { status: 400 });
    }
  }

  // Apple's podcast directory, in the shape Audiobookshelf's search gives.
  async function directory(term) {
    if (isWebAddress(term)) {
      const feed = await readFeed(term);
      return [{
        id: '',
        title: feed.metadata.title,
        artistName: feed.metadata.author,
        description: feed.metadata.description,
        descriptionPlain: feed.metadata.descriptionPlain,
        releaseDate: feed.metadata.releaseDate,
        genres: feed.metadata.genres,
        cover: feed.metadata.imageUrl,
        trackCount: feed.numEpisodes,
        feedUrl: term,
        pageUrl: '',
        explicit: feed.metadata.explicit,
        language: feed.metadata.language,
      }];
    }
    const url = `https://itunes.apple.com/search?${new URLSearchParams({ term, media: 'podcast', entity: 'podcast', limit: '25' })}`;
    let reply;
    try {
      reply = await fetchFn(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
    } catch (e) {
      throw Object.assign(new Error(`Apple's podcast directory could not be reached: ${e.message}`), { status: 502 });
    }
    if (!reply.ok) throw Object.assign(new Error(`Apple's podcast directory answered ${reply.status}.`), { status: 502 });
    const found = await reply.json().catch(() => null);
    return (Array.isArray(found?.results) ? found.results : [])
      .filter((r) => r && r.feedUrl)
      .map((r) => ({
        id: r.collectionId ?? '',
        artistId: r.artistId ?? '',
        title: field(r.collectionName || r.trackName),
        artistName: field(r.artistName),
        description: '',
        descriptionPlain: '',
        releaseDate: field(r.releaseDate),
        genres: Array.isArray(r.genres) ? r.genres.filter((g) => typeof g === 'string' && g !== 'Podcasts') : [],
        cover: field(r.artworkUrl600 || r.artworkUrl100),
        trackCount: r.trackCount ?? 0,
        feedUrl: field(r.feedUrl, 4000),
        pageUrl: field(r.collectionViewUrl, 4000),
        explicit: r.collectionExplicitness === 'explicit',
        language: '',
      }));
  }

  // A picture from [url], false when it is not one or not there, undefined
  // when it could not be reached right now.
  async function fetchPicture(url) {
    if (!isWebAddress(url)) return false;
    try {
      const reply = await outside(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
      if (!reply.ok) return false;
      const buf = await readCapped(reply, MAX_COVER_BYTES);
      // Only pictures that are what they say. An SVG could carry a script
      // that would run on the server's own address.
      const png = buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG';
      const jpg = buf[0] === 0xff && buf[1] === 0xd8;
      const webp = buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP';
      const gif = buf.toString('latin1', 0, 3) === 'GIF';
      if (!png && !jpg && !webp && !gif) return false;
      return { buf, kind: png ? 'image/png' : jpg ? 'image/jpeg' : webp ? 'image/webp' : 'image/gif' };
    } catch (e) {
      return undefined;
    }
  }

  async function writePicture(showId, name, buf) {
    await mkdir(showFolder(showId), { recursive: true });
    const file = path.join(showFolder(showId), name);
    const draft = draftOf(file);
    await writeFile(draft, buf);
    await rename(draft, file);
  }

  async function fetchCover(show, url) {
    const got = await fetchPicture(url);
    if (!got) return got;
    const kind = got.kind;
    try {
      await writePicture(show.id, 'cover', got.buf);
      await store.change((d) => {
        const s = d.shows[show.id];
        if (s) {
          s.cover = { type: kind, at: now() };
          s.updatedAt = now();
        }
      });
      return true;
    } catch (e) {
      log(`[companion] could not fetch the cover of ${show.id}: ${e.message}`);
      return false;
    }
  }

  function have(show, data, feedEp) {
    const url = feedEp.enclosure?.url || feedEp.enclosureUrl;
    const guid = feedEp.guid || url;
    const inShow = show.episodes.some((e) => (guid && e.guid === guid) || (url && e.enclosure?.url === url));
    const queued = data.queue.some((q) => q.libraryItemId === show.id && ((guid && q.guid === guid) || (url && q.url === url)));
    const running = current && current.libraryItemId === show.id && ((guid && current.guid === guid) || (url && current.url === url));
    return inShow || queued || running;
  }

  function feedKey(feedEp) {
    return String(feedEp.guid || feedEp.enclosure?.url || feedEp.enclosureUrl || '').slice(0, 1000);
  }

  // The newest few hundred episodes a feed listed at the last check.
  function seenNow(feed) {
    return feed.episodes.slice(0, MAX_SEEN).map(feedKey).filter(Boolean);
  }

  function jobFrom(show, feedEp, auto) {
    const url = field(feedEp.enclosure?.url || feedEp.enclosureUrl || '', 4000);
    return {
      id: randomUUID(),
      libraryItemId: show.id,
      libraryId: LIBRARY_ID,
      podcastTitle: show.metadata.title,
      podcastExplicit: show.metadata.explicit,
      episodeDisplayTitle: field(feedEp.title) || 'Untitled episode',
      url,
      guid: field(feedEp.guid, 4000) || url,
      season: numberOr(feedEp.season),
      episode: numberOr(feedEp.episode),
      episodeType: field(feedEp.episodeType) || 'full',
      publishedAt: typeof feedEp.publishedAt === 'number' ? feedEp.publishedAt : whenPublished(feedEp.pubDate),
      pubDate: field(feedEp.pubDate),
      subtitle: field(feedEp.subtitle),
      description: cleanHtml(feedEp.description),
      duration: typeof feedEp.duration === 'number' ? feedEp.duration : durationSeconds(feedEp.duration),
      enclosure: {
        url,
        type: field(feedEp.enclosure?.type || ''),
        length: numberOr(feedEp.enclosure?.length, '0'),
      },
      chaptersUrl: field(feedEp.chaptersUrl || '', 4000),
      image: field(feedEp.image || '', 4000),
      auto: auto === true,
      createdAt: now(),
      startedAt: 0,
      isFinished: false,
      failed: false,
    };
  }

  function jobShape(job) {
    return {
      id: job.id,
      libraryItemId: job.libraryItemId,
      libraryId: job.libraryId,
      podcastTitle: job.podcastTitle,
      podcastExplicit: job.podcastExplicit,
      episodeDisplayTitle: job.episodeDisplayTitle,
      url: job.url,
      season: job.season,
      episode: job.episode,
      episodeType: job.episodeType,
      publishedAt: job.publishedAt,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      isFinished: false,
      failed: false,
    };
  }

  async function queueEpisodes(showId, feedEpisodes, { auto = false } = {}) {
    const added = await store.change((d) => {
      const show = d.shows[showId];
      if (!show) return [];
      const out = [];
      for (const feedEp of feedEpisodes) {
        if (!feedEp || typeof feedEp !== 'object') continue;
        const url = feedEp.enclosure?.url || feedEp.enclosureUrl;
        if (!isWebAddress(url) || have(show, d, feedEp)) continue;
        if (d.queue.length >= MAX_QUEUE) break;
        const job = jobFrom(show, feedEp, auto);
        d.queue.push(job);
        out.push(job);
      }
      return out;
    });
    if (added.length) pump().catch((e) => log(`[companion] podcast downloads stopped: ${e.message}`));
    return added;
  }

  // Downloads one at a time, in the order asked for. A download that stops
  // sending for a while is given up on.
  // Downloads one at a time, in the order asked for. A download that stops
  // sending for a while, runs for hours or grows past any episode's size is
  // given up on, and so is anything that is not audio.
  async function download(job) {
    const dir = showFolder(job.libraryItemId);
    await mkdir(dir, { recursive: true });
    const draft = path.join(dir, `${job.id}.part`);
    const control = new AbortController();
    currentStop = control;
    let idle = setTimeout(() => control.abort(), DOWNLOAD_IDLE_MS);
    const most = setTimeout(() => control.abort(), DOWNLOAD_MOST_MS);
    let ws;
    let writeError = null;
    try {
      const reply = await outside(job.url, { headers: { 'user-agent': USER_AGENT }, signal: control.signal });
      if (!reply.ok || !reply.body) throw new Error(`the episode's address answered ${reply.status}`);
      const type = reply.headers.get('content-type') || '';
      ws = createWriteStream(draft);
      ws.on('error', (e) => {
        writeError = e;
        control.abort();
      });
      let size = 0;
      let first = Buffer.alloc(0);
      let judged = false;
      // A web page, an API answer or a note in plain text, not an episode.
      const judge = () => {
        judged = true;
        const why = notAudioReason(first, type);
        if (why) throw new Error(why);
      };
      for await (const chunk of reply.body) {
        clearTimeout(idle);
        idle = setTimeout(() => control.abort(), DOWNLOAD_IDLE_MS);
        if (stopped) throw new Error('the companion is stopping');
        const buf = Buffer.from(chunk);
        if (first.length < 64) first = Buffer.concat([first, buf.subarray(0, 64 - first.length)]);
        if (!judged && first.length >= 64) judge();
        size += buf.length;
        if (size > MAX_EPISODE_BYTES) throw new Error('the episode is larger than the companion keeps');
        if (writeError) throw writeError;
        if (!ws.write(buf)) await once(ws, 'drain', { signal: control.signal });
      }
      if (!size) throw new Error('the episode was empty');
      if (!judged) judge();
      if (writeError) throw writeError;
      ws.end();
      await once(ws, 'finish', { signal: control.signal });
      const ext = sniffAudio(first) || extFromUrl(job.url) || 'mp3';
      const measured = await audioDuration(draft, ext);
      return { draft, size, ext, duration: measured > 0 ? Math.round(measured * 1000) / 1000 : job.duration || 0 };
    } catch (e) {
      // The file is only taken away once it is closed, or one still opening
      // would be made again after.
      if (ws && !ws.closed) {
        const closed = once(ws, 'close').catch(() => {});
        ws.destroy();
        await closed;
      }
      await rm(draft, { force: true }).catch(() => {});
      throw writeError || e;
    } finally {
      clearTimeout(idle);
      clearTimeout(most);
      currentStop = null;
    }
  }

  function artName(key) {
    return `art-${key}`;
  }

  // Episode pictures no episode of the show uses any more.
  async function dropUnusedArt(showId, keys) {
    if (!keys.length) return;
    const show = (await store.read()).shows[showId];
    const used = new Set((show?.episodes || []).map((e) => e.art?.key).filter(Boolean));
    for (const key of new Set(keys)) {
      if (!used.has(key)) await rm(path.join(showFolder(showId), artName(key)), { force: true }).catch(() => {});
    }
  }

  // Each episode's own picture from its feed, kept beside the show's cover.
  // Episodes that only repeat the show's picture get none. Ones downloaded
  // before pictures were kept find theirs in the feed once.
  async function fillArt(showId) {
    const show = (await store.read()).shows[showId];
    if (!show) return;
    const todo = show.episodes.filter((e) => !e.artChecked);
    if (!todo.length) return;
    let fromFeed = null;
    let showImage = show.metadata.imageUrl || '';
    if (todo.some((e) => typeof e.image !== 'string')) {
      try {
        const feed = await readFeed(show.metadata.feedUrl);
        fromFeed = new Map();
        for (const f of feed.episodes) {
          const url = f.enclosure?.url || f.enclosureUrl;
          if (f.guid) fromFeed.set(`g:${f.guid}`, f.image || '');
          if (url) fromFeed.set(`u:${url}`, f.image || '');
        }
        showImage = feed.metadata.imageUrl || showImage;
      } catch (e) {
        log(`[companion] could not read the feed of ${showId} for episode art: ${e.message}`);
      }
    }
    const found = {};
    const fetched = new Map();
    for (const ep of todo) {
      if (stopped) return;
      let image = ep.image;
      if (typeof image !== 'string') {
        if (!fromFeed) continue;
        image = fromFeed.get(`g:${ep.guid}`) ?? fromFeed.get(`u:${ep.enclosure?.url}`) ?? '';
      }
      if (!image || image === showImage) {
        found[ep.id] = { image, artChecked: true };
        continue;
      }
      const key = createHash('sha1').update(image).digest('hex').slice(0, 20);
      let art = fetched.get(key) ?? show.episodes.find((e) => e.art?.key === key)?.art;
      if (!art) {
        const got = await fetchPicture(image);
        // Out of reach: try again with the next download or start.
        if (got === undefined) continue;
        if (got) {
          await writePicture(showId, artName(key), got.buf);
          art = { key, type: got.kind };
        }
      }
      if (art) fetched.set(key, art);
      found[ep.id] = { image, artChecked: true, ...(art ? { art } : {}) };
    }
    if (!Object.keys(found).length) return;
    await store.change((d) => {
      const s = d.shows[showId];
      if (!s) return;
      for (const ep of s.episodes) {
        if (found[ep.id] && !ep.artChecked) Object.assign(ep, found[ep.id]);
      }
    });
    const pictures = Object.values(found).filter((f) => f.art).length;
    if (pictures) log(`[companion] kept episode art for ${pictures} episodes of ${showId}`);
  }

  async function backfillArt() {
    for (const show of Object.values((await store.read()).shows)) {
      if (stopped) return;
      await fillArt(show.id).catch((e) => log(`[companion] could not fetch episode art for ${show.id}: ${e.message}`));
    }
  }

  async function keepNewest(showId) {
    const gone = await store.change((d) => {
      const show = d.shows[showId];
      if (!show || !show.maxEpisodesToKeep || show.episodes.length <= show.maxEpisodesToKeep) return [];
      const byAge = [...show.episodes].sort((a, b) => (b.publishedAt || b.addedAt) - (a.publishedAt || a.addedAt));
      const dropped = byAge.slice(show.maxEpisodesToKeep);
      show.episodes = show.episodes.filter((e) => !dropped.includes(e));
      return dropped;
    });
    for (const e of gone) await rm(path.join(showFolder(showId), `${e.id}.${e.file.ext}`), { force: true });
    await dropUnusedArt(showId, gone.map((e) => e.art?.key).filter(Boolean));
  }

  async function pump() {
    if (pumping || stopped) return;
    pumping = true;
    try {
      while (!stopped) {
        let job;
        try {
          job = (await store.read()).queue[0] || null;
        } catch (e) {
          log(`[companion] could not read the podcast queue: ${e.message}`);
          break;
        }
        if (!job) break;
        current = { ...job, startedAt: now() };
        let done = false;
        try {
          const got = await download(current);
          // Left unread (null) when its chapters file was out of reach, so
          // the next start tries again.
          const chapters = await findChapters(got.draft, got.ext, got.duration, job.chaptersUrl);
          if (stopped) {
            await rm(got.draft, { force: true }).catch(() => {});
            break;
          }
          const kept = await store.change(async (d) => {
            // Saved together with the episode, so a restart cannot fetch it twice.
            d.queue = d.queue.filter((j) => j.id !== job.id);
            const show = d.shows[job.libraryItemId];
            if (!show) return false;
            const epId = randomUUID();
            await rename(got.draft, path.join(showFolder(show.id), `${epId}.${got.ext}`));
            const t = now();
            show.episodes.push({
              id: epId,
              index: 0,
              season: job.season,
              episode: job.episode,
              episodeType: job.episodeType,
              title: job.episodeDisplayTitle,
              subtitle: job.subtitle,
              description: job.description,
              pubDate: job.pubDate,
              publishedAt: job.publishedAt,
              guid: job.guid,
              enclosure: job.enclosure,
              duration: got.duration,
              ...(chapters ? { chapters } : {}),
              chaptersUrl: job.chaptersUrl || '',
              image: job.image || '',
              file: { ext: got.ext, size: got.size },
              addedAt: t,
              updatedAt: t,
            });
            show.episodes.sort((a, b) => (a.publishedAt || a.addedAt) - (b.publishedAt || b.addedAt));
            show.episodes.forEach((e, i) => { e.index = i + 1; });
            show.updatedAt = t;
            return true;
          });
          done = true;
          if (!kept) await rm(got.draft, { force: true }).catch(() => {});
          else {
            if (job.auto) await keepNewest(job.libraryItemId);
            await fillArt(job.libraryItemId).catch((e) => log(`[companion] could not fetch episode art for ${job.libraryItemId}: ${e.message}`));
          }
          log(`[companion] downloaded a podcast episode for ${job.libraryItemId} (${Math.round(got.size / 1048576)} MB)`);
        } catch (e) {
          if (!stopped) log(`[companion] could not download a podcast episode for ${job.libraryItemId}: ${e.message}`);
        } finally {
          current = null;
          // A download cut off by the companion stopping starts again next time.
          if (!stopped || done) {
            await store.change((d) => {
              d.queue = d.queue.filter((j) => j.id !== job.id);
            }).catch((e) => log(`[companion] could not update the podcast queue: ${e.message}`));
          }
        }
      }
    } finally {
      pumping = false;
    }
  }

  // From the file first, as Audiobookshelf does, then from the chapters file
  // a feed may link to.
  // Null when a chapters file was there but could not be had right now.
  async function findChapters(file, ext, duration, chaptersUrl) {
    const fromFile = file ? await audioChapters(file, ext, duration) : [];
    if (fromFile.length || !chaptersUrl || !isWebAddress(chaptersUrl)) return fromFile;
    try {
      const reply = await outside(chaptersUrl, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
      if (reply.status >= 500) return null;
      if (!reply.ok) return [];
      return parseChaptersJson((await readCapped(reply, MAX_CHAPTERS_FILE_BYTES)).toString('utf8'), duration);
    } catch (e) {
      log(`[companion] could not read the chapters file for an episode: ${e.message}`);
      return null;
    }
  }

  // Episodes downloaded before chapters were read get theirs once.
  async function backfillChapters() {
    const data = await store.read();
    for (const show of Object.values(data.shows)) {
      if (stopped) return;
      const todo = show.episodes.filter((e) => !Array.isArray(e.chapters));
      if (!todo.length) continue;
      let links = null;
      let feedFailed = false;
      const found = {};
      for (const ep of todo) {
        if (stopped) return;
        let chapters = await audioChapters(episodeFile(show, ep), ep.file.ext, ep.duration);
        if (!chapters.length) {
          if (!links) {
            links = new Map();
            try {
              for (const f of (await readFeed(show.metadata.feedUrl)).episodes) {
                if (f.chaptersUrl) links.set(f.guid, f.chaptersUrl);
              }
            } catch (e) {
              feedFailed = true;
              log(`[companion] could not read the feed of ${show.id} for chapters: ${e.message}`);
            }
          }
          // The feed out of reach: try this one again next start.
          if (feedFailed) continue;
          chapters = await findChapters(null, '', ep.duration, links.get(ep.guid));
          if (!chapters) continue;
        }
        found[ep.id] = { chapters, chaptersUrl: links?.get(ep.guid) || ep.chaptersUrl || '' };
      }
      if (stopped || !Object.keys(found).length) continue;
      await store.change((d) => {
        const s = d.shows[show.id];
        if (!s) return;
        for (const ep of s.episodes) {
          if (found[ep.id] && !Array.isArray(ep.chapters)) Object.assign(ep, found[ep.id]);
        }
      });
      const counted = Object.values(found).filter((f) => f.chapters.length).length;
      if (counted) log(`[companion] found chapters for ${counted} episodes of ${show.id}`);
    }
  }

  // Half-downloaded files left by a restart.
  async function sweepParts() {
    let shows;
    try {
      shows = await readdir(folder);
    } catch (_) {
      return;
    }
    for (const show of shows) {
      let files;
      try {
        files = await readdir(path.join(folder, show));
      } catch (_) {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.part') || f === `${current?.id}.part`) continue;
        await rm(path.join(folder, show, f), { force: true }).catch(() => {});
      }
    }
  }

  // The feed's episodes that came out since the show was last checked,
  // queued for download. [limit] caps how many; 0 means all of them.
  async function checkNew(showId, { limit, auto = false } = {}) {
    const data = await store.read();
    const show = data.shows[showId];
    if (!show) return null;
    const feed = await readFeed(show.metadata.feedUrl);
    const since = show.lastEpisodeCheck || 0;
    // An episode the feed did not list at the last check is new even when it
    // is dated before that check, as when a show posts one late.
    const seen = Array.isArray(show.feedSeen) ? new Set(show.feedSeen) : null;
    const isNew = (e, i) => {
      if (e.publishedAt > since) return true;
      // Past the newest MAX_SEEN the feed is not remembered, so nothing there
      // can be told apart as new.
      if (!seen || i >= MAX_SEEN || seen.has(feedKey(e))) return false;
      return !e.publishedAt || e.publishedAt > since - LATE_WINDOW_MS;
    };
    let fresh = feed.episodes.filter((e, i) => isNew(e, i) && !have(show, data, e));
    const most = limit ?? show.maxNewEpisodesToDownload;
    if (most > 0) fresh = fresh.slice(0, most);
    await store.change((d) => {
      const s = d.shows[showId];
      if (!s) return;
      s.lastEpisodeCheck = now();
      s.feedSeen = seenNow(feed);
    });
    await queueEpisodes(showId, fresh, { auto });
    return fresh;
  }

  let lastMinute = 0;
  async function tick() {
    if (stopped || !(await isOn())) return;
    const minute = Math.floor(now() / 60000);
    if (!lastMinute) lastMinute = minute - 1;
    if (minute <= lastMinute) return;
    const from = Math.max(lastMinute + 1, minute - 5);
    lastMinute = minute;
    const shows = Object.values((await store.read()).shows).filter((s) => s.autoDownloadEpisodes);
    for (const show of shows) {
      let due = false;
      for (let m = from; m <= minute && !due; m++) due = cronMatches(show.autoDownloadSchedule, new Date(m * 60000));
      if (!due) continue;
      try {
        const found = await checkNew(show.id, { auto: true });
        if (found?.length) log(`[companion] ${found.length} new episodes of ${show.id} queued`);
      } catch (e) {
        log(`[companion] could not check ${show.id} for new episodes: ${e.message}`);
      }
    }
  }

  const timer = setInterval(() => tick().catch((e) => log(`[companion] podcast check failed: ${e.message}`)), tickMs);
  timer.unref();
  // Downloads cut off by a restart start again.
  const starting = setTimeout(() => {
    sweepParts()
      .then(() => isOn())
      .then((on) => {
        if (!on) return;
        pump().catch((e) => log(`[companion] podcast downloads stopped: ${e.message}`));
        return backfillChapters().then(() => backfillArt());
      })
      .catch((e) => log(`[companion] podcast downloads could not start: ${e.message}`));
  }, 1000).unref();

  function cleanMetadata(asked, into = {}) {
    const m = asked && typeof asked === 'object' ? asked : {};
    const out = { ...into };
    for (const key of ['title', 'author', 'releaseDate', 'feedUrl', 'imageUrl', 'itunesPageUrl', 'language', 'type']) {
      if (typeof m[key] === 'string') out[key] = field(m[key], key.endsWith('Url') ? 4000 : MAX_FIELD);
    }
    for (const key of ['itunesId', 'itunesArtistId']) {
      if (typeof m[key] === 'string' || typeof m[key] === 'number') out[key] = field(String(m[key]));
    }
    if (typeof m.description === 'string') {
      out.description = cleanHtml(m.description);
      out.descriptionPlain = plainText(out.description).slice(0, MAX_TEXT);
    }
    if (typeof m.explicit === 'boolean') out.explicit = m.explicit;
    if (Array.isArray(m.genres)) out.genres = m.genres.filter((g) => typeof g === 'string').map((g) => field(g)).filter(Boolean).slice(0, 50);
    return out;
  }

  function sortShows(list, sort, desc) {
    const key = {
      'media.metadata.title': (s) => s.metadata.title.toLowerCase().replace(/^(the|a|an)\s+/, ''),
      'media.metadata.author': (s) => (s.metadata.author || '').toLowerCase(),
      addedAt: (s) => s.addedAt,
      updatedAt: (s) => s.updatedAt,
      size: (s) => s.episodes.reduce((t, e) => t + (e.file.size || 0), 0),
      'media.numTracks': (s) => s.episodes.length,
      'media.numEpisodes': (s) => s.episodes.length,
      'media.metadata.releaseDate': (s) => s.metadata.releaseDate || '',
    }[sort] || ((s) => s.metadata.title.toLowerCase().replace(/^(the|a|an)\s+/, ''));
    list.sort((a, b) => {
      const x = key(a);
      const y = key(b);
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return desc ? -c : c;
    });
    return list;
  }

  function filterShows(list, filter) {
    if (!filter) return list;
    const dot = filter.indexOf('.');
    const group = filter.slice(0, dot);
    let value = '';
    try {
      value = decodeURIComponent(Buffer.from(filter.slice(dot + 1), 'base64').toString('utf8'));
    } catch (_) {
      return list;
    }
    if (group === 'genres') return list.filter((s) => s.metadata.genres.includes(value));
    if (group === 'tags') return list.filter((s) => s.tags.includes(value));
    if (group === 'languages') return list.filter((s) => s.metadata.language === value);
    if (group === 'explicit') return list.filter((s) => s.metadata.explicit === (value === 'explicit' || value === 'true'));
    if (group === 'authors') return list.filter((s) => s.metadata.author === value);
    return list;
  }

  function recentEpisodes(shows, progress, limit, page) {
    const all = [];
    for (const show of shows) for (const ep of show.episodes) all.push({ show, ep });
    all.sort((a, b) => (b.ep.publishedAt || b.ep.addedAt) - (a.ep.publishedAt || a.ep.addedAt));
    const slice = all.slice(page * limit, page * limit + limit);
    return {
      episodes: slice.map(({ show, ep }) => ({
        ...episodeShape(show, ep),
        podcastTitle: show.metadata.title,
        podcast: { ...itemShape(show, progress, { full: false }).media, libraryItemId: show.id, libraryId: LIBRARY_ID },
        progress: progress.items[`${show.id}/${ep.id}`] ? progressShape(show, ep, progress.items[`${show.id}/${ep.id}`]) : null,
      })),
      total: all.length,
      limit,
      page,
    };
  }

  function personalized(shows, progress, limit, wanted) {
    const out = [];
    const withEpisode = (show, ep) => ({ ...itemShape(show, progress, { full: false }), recentEpisode: episodeShape(show, ep) });
    const entries = [];
    for (const show of shows) {
      for (const ep of show.episodes) {
        const p = progress.items[`${show.id}/${ep.id}`];
        if (p) entries.push({ show, ep, p });
      }
    }
    const shelves = {
      'continue-listening': () => ({
        label: 'Continue Listening',
        labelStringKey: 'LabelContinueListening',
        type: 'episode',
        entities: entries
          .filter((e) => !e.p.isFinished && !e.p.hideFromContinueListening && (e.p.currentTime || 0) > 0)
          .sort((a, b) => b.p.lastUpdate - a.p.lastUpdate)
          .slice(0, limit)
          .map((e) => ({ ...withEpisode(e.show, e.ep), progressLastUpdate: e.p.lastUpdate })),
      }),
      'newest-episodes': () => {
        const all = [];
        for (const show of shows) for (const ep of show.episodes) all.push({ show, ep });
        all.sort((a, b) => (b.ep.publishedAt || b.ep.addedAt) - (a.ep.publishedAt || a.ep.addedAt));
        return {
          label: 'Newest Episodes',
          labelStringKey: 'LabelNewestEpisodes',
          type: 'episode',
          entities: all.slice(0, limit).map((e) => withEpisode(e.show, e.ep)),
        };
      },
      'recently-added': () => ({
        label: 'Recently Added',
        labelStringKey: 'LabelRecentlyAdded',
        type: 'podcast',
        entities: [...shows].sort((a, b) => b.addedAt - a.addedAt).slice(0, limit).map((s) => itemShape(s, progress, { full: false })),
      }),
      'listen-again': () => ({
        label: 'Listen Again',
        labelStringKey: 'LabelListenAgain',
        type: 'episode',
        entities: entries
          .filter((e) => e.p.isFinished)
          .sort((a, b) => (b.p.finishedAt || 0) - (a.p.finishedAt || 0))
          .slice(0, limit)
          .map((e) => withEpisode(e.show, e.ep)),
      }),
    };
    for (const id of Object.keys(shelves)) {
      if (wanted.length && !wanted.includes(id)) continue;
      const shelf = shelves[id]();
      if (shelf.entities.length) out.push({ id, ...shelf, total: shelf.entities.length });
    }
    return out;
  }

  async function startSession(user, show, ep, progress) {
    for (const [id, s] of sessions) if (now() - s.at > SESSION_IDLE_MS) sessions.delete(id);
    if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const id = `podcast-session-${randomBytes(16).toString('hex')}`;
    const t = now();
    sessions.set(id, { user: user.folder, show: show.id, ep: ep.id, at: t, began: t });
    const p = progress.items[`${show.id}/${ep.id}`];
    const shaped = episodeShape(show, ep);
    const token = await streamToken(user, show.id, ep.id);
    const filename = encodeURIComponent(shaped.audioTrack.metadata.filename);
    return {
      id,
      userId: user.id,
      libraryId: LIBRARY_ID,
      libraryItemId: show.id,
      episodeId: ep.id,
      mediaType: 'podcast',
      mediaMetadata: { ...show.metadata },
      chapters: ep.chapters || [],
      displayTitle: ep.title,
      displayAuthor: show.metadata.title,
      coverPath: coverPath(show),
      duration: ep.duration,
      playMethod: 0,
      mediaPlayer: 'absorb',
      startTime: p && !p.isFinished ? p.currentTime || 0 : 0,
      currentTime: p && !p.isFinished ? p.currentTime || 0 : 0,
      timeListening: 0,
      startedAt: t,
      updatedAt: t,
      audioTracks: [{
        ...shaped.audioTrack,
        contentUrl: `podcasts/media/stream/${token}/${filename}`,
      }],
      libraryItem: itemShape(show, progress),
      episode: shaped,
    };
  }

  async function sendFile(req, res, file, type, cache, saveAs = '') {
    let info;
    try {
      info = await stat(file);
    } catch (_) {
      return send(res, 404, { error: 'There is no such file.' });
    }
    const size = info.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m && (m[1] || m[2])) {
        if (m[1] === '') start = Math.max(0, size - Number(m[2]));
        else {
          start = Number(m[1]);
          if (m[2]) end = Math.min(Number(m[2]), size - 1);
        }
        if (start > end || start >= size) {
          res.writeHead(416, { 'content-range': `bytes */${size}` });
          return res.end();
        }
        status = 206;
      }
    }
    const headers = {
      'content-type': type,
      'content-length': String(size === 0 ? 0 : end - start + 1),
      'accept-ranges': 'bytes',
      'cache-control': cache,
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox',
      // A browser saves it under the episode's name instead of opening it.
      ...(saveAs ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(saveAs)}` } : {}),
      'x-absorb-companion': '1',
    };
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();
    await pipeline(createReadStream(file, { start, end }), res).catch(() => {});
  }

  async function jsonBody(req, res) {
    let text;
    try {
      text = (await readBody(req)).toString('utf8');
    } catch (e) {
      if (!e.tooLarge) throw e;
      send(res, 413, { error: 'That is more than the companion takes here.' });
      return undefined;
    }
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch (_) {
      send(res, 400, { error: 'Send JSON.' });
      return undefined;
    }
  }

  // Files. A cover is public art and a stream carries a token of its own,
  // so neither needs a sign-in; a download to a phone comes with one.
  async function media(req, res, parts, signedIn) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET only.' }, { allow: 'GET, HEAD' });
    if (!(await isOn())) return send(res, 404, { error: 'Podcasts are not turned on here.' });
    const data = await store.read();
    if (parts[0] === 'cover' && parts.length === 2) {
      const show = Object.hasOwn(data.shows, parts[1]) ? data.shows[parts[1]] : null;
      if (!show?.cover) return send(res, 404, { error: 'No cover.' });
      return sendFile(req, res, path.join(showFolder(show.id), 'cover'), show.cover.type, 'public, max-age=86400');
    }
    if (parts[0] === 'cover' && parts.length === 3) {
      const { show, ep } = findEpisode(data, parts[1], parts[2]);
      if (!ep?.art) return send(res, 404, { error: 'No cover.' });
      return sendFile(req, res, path.join(showFolder(show.id), artName(ep.art.key)), ep.art.type, 'public, max-age=86400');
    }
    if (parts[0] === 'stream' && parts.length >= 2) {
      const t = await readToken(parts[1]);
      if (!t) return send(res, 401, { error: 'This link has run out. Start the episode again.' });
      if (!(await linkMaySee(t.u, data))) return send(res, 403, { error: 'Podcasts are not shared with this account.' });
      const { show, ep } = findEpisode(data, t.s, t.e);
      if (!ep) return send(res, 404, { error: 'That episode is gone.' });
      return sendFile(req, res, episodeFile(show, ep), MIME[ep.file.ext] || 'audio/mpeg', 'private, max-age=3600');
    }
    // A download queued on a phone can wait hours for Wi-Fi, past the
    // sign-in it was queued with, so it may carry a link for its show instead.
    if (parts[0] === 'file' && (parts.length === 3 || parts.length === 4)) {
      if (parts.length === 4) {
        const t = await readToken(parts[3]);
        if (!t || t.e !== '*' || t.s !== parts[1]) return send(res, 401, { error: 'This link has run out. Download the episode again.' });
        if (!(await linkMaySee(t.u, data))) return send(res, 403, { error: 'Podcasts are not shared with this account.' });
      } else {
        const user = await signedIn();
        if (!user) return;
        if (!canSee(user, data)) return send(res, 403, { error: 'Podcasts are not shared with this account.' });
      }
      const { show, ep } = findEpisode(data, parts[1], parts[2]);
      if (!ep) return send(res, 404, { error: 'That episode is gone.' });
      return sendFile(req, res, episodeFile(show, ep), MIME[ep.file.ext] || 'audio/mpeg', 'private, max-age=3600', episodeShape(show, ep).audioFile.metadata.filename);
    }
    return send(res, 404, { error: 'The companion has nothing at this address.' });
  }

  // Everything else, at Audiobookshelf's own paths under /podcasts/api/.
  async function api(req, res, parts, url, user, confirmAdmin) {
    try {
      return await answer(req, res, parts, url, user, confirmAdmin);
    } catch (e) {
      if (!e.status || res.headersSent) throw e;
      return send(res, e.status, { error: e.message });
    }
  }

  async function answer(req, res, parts, url, user, confirmAdmin) {
    const method = req.method;
    const data = await store.read();
    const allowed = canSee(user, data);
    const n = parts.length;
    const at = (i) => (i < n ? parts[i] : '');
    const q = url.searchParams;
    const progress = await progressOf(user).read();
    const notFound = () => send(res, 404, { error: 'Not found.' });
    const adminOnly = () => send(res, 403, { error: 'Only an admin of the server can do this.' });
    // A change only an admin may make asks the server again, so an account
    // that stopped being an admin stops at once.
    const admin = async () => user.admin && (await confirmAdmin());
    const shows = () => Object.values(data.shows);
    const showAt = (id) => (Object.hasOwn(data.shows, id) ? data.shows[id] : null);

    if (at(0) === 'libraries' && n === 1 && method === 'GET') {
      return send(res, 200, { libraries: allowed ? [library()] : [] });
    }
    if (!allowed) return send(res, 403, { error: 'Podcasts are not shared with this account.' });

    if (at(0) === 'libraries' && at(1) === LIBRARY_ID) {
      if (method !== 'GET') return notFound();
      if (n === 2) {
        const out = library();
        if ((q.get('include') || '').includes('filterdata')) out.filterdata = filterData(shows());
        return send(res, 200, out);
      }
      if (at(2) === 'items') {
        const limit = Math.max(0, Number(q.get('limit')) || 0);
        const page = Math.max(0, Number(q.get('page')) || 0);
        const list = sortShows(filterShows(shows(), q.get('filter') || ''), q.get('sort') || '', q.get('desc') === '1');
        const slice = limit ? list.slice(page * limit, page * limit + limit) : list;
        return send(res, 200, {
          results: slice.map((s) => itemShape(s, progress, { full: false })),
          total: list.length,
          limit,
          page,
          sortBy: q.get('sort') || '',
          sortDesc: q.get('desc') === '1',
          mediaType: 'podcast',
          minified: true,
        });
      }
      if (at(2) === 'personalized') {
        const limit = Math.min(100, Math.max(1, Number(q.get('limit')) || 10));
        const wanted = (q.get('shelves') || '').split(',').map((s) => s.trim()).filter(Boolean);
        return send(res, 200, personalized(shows(), progress, limit, wanted));
      }
      if (at(2) === 'recent-episodes') {
        const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 25));
        return send(res, 200, recentEpisodes(shows(), progress, limit, Math.max(0, Number(q.get('page')) || 0)));
      }
      if (at(2) === 'search') {
        const term = (q.get('q') || '').trim().toLowerCase();
        const limit = Math.min(100, Math.max(1, Number(q.get('limit')) || 25));
        const hits = term
          ? shows().filter((s) => s.metadata.title.toLowerCase().includes(term) || (s.metadata.author || '').toLowerCase().includes(term))
          : [];
        const episodes = [];
        if (term) {
          for (const s of shows()) {
            for (const ep of s.episodes) {
              if (episodes.length < limit && ep.title.toLowerCase().includes(term)) {
                episodes.push({ libraryItem: itemShape(s, progress, { full: false }), episode: episodeShape(s, ep) });
              }
            }
          }
        }
        return send(res, 200, {
          podcast: hits.slice(0, limit).map((s) => ({ libraryItem: itemShape(s, progress, { full: false }), matchKey: 'title', matchText: s.metadata.title })),
          episodes,
          tags: [],
          genres: [],
          authors: [],
          series: [],
          narrators: [],
        });
      }
      if (at(2) === 'filterdata') return send(res, 200, filterData(shows()));
      if (at(2) === 'episode-downloads') {
        return send(res, 200, {
          currentDownload: current ? jobShape(current) : null,
          queue: data.queue.filter((j) => j.id !== current?.id).map(jobShape),
        });
      }
      if (at(2) === 'series' || at(2) === 'collections' || at(2) === 'playlists' || at(2) === 'authors') {
        return send(res, 200, { results: [], total: 0, authors: [] });
      }
      if (at(2) === 'stats') {
        return send(res, 200, {
          totalItems: shows().length,
          numAudioTracks: shows().reduce((t, s) => t + s.episodes.length, 0),
          totalSize: shows().reduce((t, s) => t + s.episodes.reduce((u, e) => u + (e.file.size || 0), 0), 0),
          totalDuration: shows().reduce((t, s) => t + s.episodes.reduce((u, e) => u + (e.duration || 0), 0), 0),
        });
      }
      return notFound();
    }

    if (at(0) === 'items' && n >= 2) {
      const show = showAt(at(1));
      if (!show) return notFound();
      if (n === 2 && method === 'GET') {
        const out = itemShape(show, progress);
        return send(res, 200, out);
      }
      if (n === 3 && at(2) === 'download-link' && method === 'GET') {
        return send(res, 200, { token: await streamToken(user, show.id, '*') });
      }
      if (n === 4 && at(2) === 'play' && method === 'POST') {
        const ep = show.episodes.find((e) => e.id === at(3));
        if (!ep) return notFound();
        return send(res, 200, await startSession(user, show, ep, progress));
      }
      if (!(await admin())) return adminOnly();
      if (n === 2 && method === 'DELETE') {
        await store.change((d) => {
          delete d.shows[show.id];
          d.queue = d.queue.filter((j) => j.libraryItemId !== show.id);
        });
        if (current?.libraryItemId === show.id) currentStop?.abort();
        await rm(showFolder(show.id), { recursive: true, force: true });
        log(`[companion] podcast ${show.id} removed by ${user.kind} admin ${user.folder}`);
        return send(res, 200, { success: true });
      }
      if (n === 3 && at(2) === 'media' && method === 'PATCH') {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return send(res, 400, { error: 'Send one JSON object.' });
        if (asked.autoDownloadSchedule != null && !validCron(asked.autoDownloadSchedule)) {
          return send(res, 400, { error: 'That schedule is not one the companion can follow.' });
        }
        const updated = await store.change((d) => {
          const s = d.shows[show.id];
          if (!s) return null;
          if (typeof asked.autoDownloadEpisodes === 'boolean') s.autoDownloadEpisodes = asked.autoDownloadEpisodes;
          if (typeof asked.autoDownloadSchedule === 'string') s.autoDownloadSchedule = asked.autoDownloadSchedule.trim();
          const keep = whole(asked.maxEpisodesToKeep, 0, 100000);
          if (keep != null) s.maxEpisodesToKeep = keep;
          const fresh = whole(asked.maxNewEpisodesToDownload, 0, 100000);
          if (fresh != null) s.maxNewEpisodesToDownload = fresh;
          if (typeof asked.lastEpisodeCheck === 'number' && Number.isFinite(asked.lastEpisodeCheck) && asked.lastEpisodeCheck >= 0) {
            s.lastEpisodeCheck = Math.min(asked.lastEpisodeCheck, now());
          }
          if (Array.isArray(asked.tags)) s.tags = asked.tags.filter((t) => typeof t === 'string').map((t) => field(t)).filter(Boolean).slice(0, 50);
          if (asked.metadata) s.metadata = cleanMetadata(asked.metadata, s.metadata);
          s.updatedAt = now();
          return s;
        });
        if (!updated) return notFound();
        return send(res, 200, { updated: true, libraryItem: itemShape(updated, progress) });
      }
      if (n === 3 && at(2) === 'cover' && (method === 'POST' || method === 'PATCH')) {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const ok = await fetchCover(show, typeof asked?.url === 'string' ? asked.url.trim() : '');
        if (!ok) return send(res, 400, { error: 'That picture could not be used.' });
        return send(res, 200, { success: true, cover: coverPath(show) });
      }
      if (n === 3 && at(2) === 'cover' && method === 'DELETE') {
        await store.change((d) => {
          const s = d.shows[show.id];
          if (s) {
            s.cover = null;
            s.updatedAt = now();
          }
        });
        await rm(path.join(showFolder(show.id), 'cover'), { force: true });
        return send(res, 200, { success: true });
      }
      return notFound();
    }

    if (at(0) === 'search' && at(1) === 'podcast' && method === 'GET') {
      if (!(await admin())) return adminOnly();
      const term = (q.get('term') || '').trim();
      if (!term) return send(res, 200, []);
      return send(res, 200, await directory(term));
    }

    if (at(0) === 'podcasts') {
      if (!(await admin())) return adminOnly();
      if (n === 1 && method === 'POST') {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const m = asked?.media || {};
        const feedUrl = field(m.metadata?.feedUrl || '', 4000);
        if (!isWebAddress(feedUrl)) return send(res, 400, { error: 'Send the feed address as media.metadata.feedUrl.' });
        if (shows().some((s) => s.metadata.feedUrl === feedUrl)) return send(res, 400, { error: 'That podcast is already here.' });
        if (shows().length >= MAX_SHOWS) return send(res, 400, { error: 'There are as many podcasts here as the companion keeps.' });
        const feed = await readFeed(feedUrl);
        const t = now();
        const metadata = { ...feed.metadata };
        for (const [key, value] of Object.entries(cleanMetadata(m.metadata))) {
          if (value !== '' && !(Array.isArray(value) && !value.length)) metadata[key] = value;
        }
        if (!metadata.title) metadata.title = 'Untitled podcast';
        const schedule = typeof m.autoDownloadSchedule === 'string' && validCron(m.autoDownloadSchedule) ? m.autoDownloadSchedule.trim() : DEFAULT_SCHEDULE;
        const show = {
          id: randomUUID(),
          addedAt: t,
          updatedAt: t,
          metadata,
          tags: [],
          cover: null,
          autoDownloadEpisodes: m.autoDownloadEpisodes === true,
          autoDownloadSchedule: schedule,
          maxEpisodesToKeep: whole(m.maxEpisodesToKeep, 0, 100000) ?? 0,
          maxNewEpisodesToDownload: whole(m.maxNewEpisodesToDownload, 0, 100000) ?? DEFAULT_NEW_EPISODES,
          lastEpisodeCheck: t,
          feedSeen: seenNow(feed),
          episodes: [],
        };
        const added = await store.change((d) => {
          if (Object.values(d.shows).some((s) => s.metadata.feedUrl === feedUrl)) return false;
          d.shows[show.id] = show;
          return true;
        });
        if (!added) return send(res, 400, { error: 'That podcast is already here.' });
        await fetchCover(show, metadata.imageUrl);
        if (Array.isArray(asked.episodesToDownload) && asked.episodesToDownload.length) {
          await queueEpisodes(show.id, asked.episodesToDownload);
        }
        log(`[companion] podcast ${show.id} added by ${user.kind} admin ${user.folder}`);
        const saved = (await store.read()).shows[show.id] || show;
        return send(res, 200, itemShape(saved, progress));
      }
      if (n === 2 && at(1) === 'feed' && method === 'POST') {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const feedUrl = typeof asked?.rssFeed === 'string' ? asked.rssFeed.trim() : '';
        return send(res, 200, { podcast: await readFeed(feedUrl) });
      }
      const show = showAt(at(1));
      if (!show) return notFound();
      if (n === 3 && at(2) === 'checknew' && method === 'GET') {
        const limit = q.has('limit') ? Math.max(0, Number(q.get('limit')) || 0) : undefined;
        return send(res, 200, { episodes: await checkNew(show.id, { limit }) });
      }
      if (n === 3 && at(2) === 'download-episodes' && method === 'POST') {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        if (!Array.isArray(asked)) return send(res, 400, { error: 'Send a list of episodes from the feed.' });
        await queueEpisodes(show.id, asked);
        return send(res, 200, { success: true });
      }
      if (n === 4 && at(2) === 'episode' && method === 'DELETE') {
        const gone = await store.change((d) => {
          const s = d.shows[show.id];
          const ep = s?.episodes.find((e) => e.id === at(3));
          if (!ep) return null;
          s.episodes = s.episodes.filter((e) => e !== ep);
          s.episodes.forEach((e, i) => { e.index = i + 1; });
          s.updatedAt = now();
          return { file: episodeFile(s, ep), art: ep.art?.key };
        });
        if (!gone) return notFound();
        await rm(gone.file, { force: true });
        if (gone.art) await dropUnusedArt(show.id, [gone.art]);
        const left = (await store.read()).shows[show.id];
        return left ? send(res, 200, itemShape(left, progress)) : notFound();
      }
      if (n === 3 && at(2) === 'clear-queue' && method === 'GET') {
        await store.change((d) => {
          d.queue = d.queue.filter((j) => j.libraryItemId !== show.id);
        });
        return send(res, 200, { success: true });
      }
      return notFound();
    }

    if (at(0) === 'me' && at(1) === 'listening' && n === 2) {
      if (method === 'GET') return send(res, 200, { record: (await listeningOf(user).read()).record === true });
      if (method !== 'PATCH') return notFound();
      const asked = await jsonBody(req, res);
      if (asked === undefined) return;
      if (typeof asked?.record !== 'boolean') return send(res, 400, { error: 'Say whether to record listening.' });
      await listeningOf(user).change((d) => {
        d.record = asked.record;
      });
      return send(res, 200, { record: asked.record });
    }

    // The listening kept for this person, newest first, as Audiobookshelf
    // lists sessions. Nothing while recording is off.
    const listens = async (keep = () => true) => {
      const d = await listeningOf(user).read();
      if (!d.record) return [];
      return Object.values(d.sessions).filter(keep).sort((a, b) => b.updatedAt - a.updatedAt);
    };
    const page = (list) => {
      const perPage = Math.min(Math.max(whole(Number(q.get('itemsPerPage')), 1, 1000) ?? 20, 1), 1000);
      const number = whole(Number(q.get('page')), 0, 1e6) ?? 0;
      const tz = tzOf(q);
      return {
        total: list.length,
        numPages: Math.max(1, Math.ceil(list.length / perPage)),
        page: number,
        itemsPerPage: perPage,
        sessions: list.slice(number * perPage, (number + 1) * perPage).map((s) => listenShape(s, tz)),
      };
    };
    if (at(0) === 'me' && at(1) === 'listening-sessions' && n === 2 && method === 'GET') {
      return send(res, 200, page(await listens()));
    }
    if (at(0) === 'me' && at(1) === 'item' && at(2) === 'listening-sessions' && n === 5 && method === 'GET') {
      return send(res, 200, page(await listens((s) => s.show === at(3) && s.ep === at(4))));
    }
    if (at(0) === 'me' && at(1) === 'listening-stats' && n === 2 && method === 'GET') {
      const tz = tzOf(q);
      const items = {};
      const days = {};
      let totalTime = 0;
      for (const s of await listens()) {
        totalTime += s.timeListening;
        const { date } = dayOf(s.startedAt, tz);
        days[date] = (days[date] || 0) + s.timeListening;
        const item = (items[s.show] ||= { id: s.show, timeListening: 0, mediaMetadata: { title: s.showTitle, author: s.author } });
        item.timeListening += s.timeListening;
      }
      return send(res, 200, { totalTime, items, days, today: days[dayOf(now(), tz).date] || 0 });
    }

    // Episode bookmarks in Audiobookshelf's shape, with the episode's own
    // "<show>-<episode>" key as the item, since that is how the app keeps them.
    if (at(0) === 'me' && at(1) === 'bookmarks') {
      const marks = bookmarksOf(user);
      const shape = (key, b) => {
        const [showId, epId] = key.split('/');
        return { libraryItemId: `${showId}-${epId}`, episodeId: epId, time: b.time, title: b.title, createdAt: b.createdAt };
      };
      if (n === 2 && method === 'GET') {
        const d = await marks.read();
        const list = [];
        for (const [key, items] of Object.entries(d.items)) {
          const [showId, epId] = key.split('/');
          if (!findEpisode(data, showId, epId).ep) continue;
          for (const b of items) list.push(shape(key, b));
        }
        return send(res, 200, { bookmarks: list });
      }
      if (n !== 4 && n !== 5) return notFound();
      const { show, ep } = findEpisode(data, at(2), at(3));
      if (!ep) return notFound();
      const key = `${show.id}/${ep.id}`;
      if (n === 4 && method === 'GET') {
        const d = await marks.read();
        return send(res, 200, { bookmarks: (d.items[key] || []).map((b) => shape(key, b)) });
      }
      if (n === 4 && (method === 'POST' || method === 'PATCH')) {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const time = Number(asked?.time);
        if (!Number.isFinite(time) || time < 0 || time > 7 * 86400) return send(res, 400, { error: 'Send a time in seconds.' });
        const title = typeof asked.title === 'string' ? asked.title.slice(0, 2000) : '';
        const saved = await marks.change((d) => {
          const list = (d.items[key] ||= []);
          const same = list.find((b) => Math.abs(b.time - time) < 0.05);
          if (same) {
            same.title = title;
            return same;
          }
          if (method === 'PATCH') return null;
          if (list.length >= MAX_BOOKMARKS) return 'full';
          const b = { time, title, createdAt: now() };
          list.push(b);
          list.sort((x, y) => x.time - y.time);
          return b;
        });
        if (saved === 'full') return send(res, 409, { error: 'This episode has as many bookmarks as it can keep.' });
        return saved ? send(res, 200, shape(key, saved)) : send(res, 404, { error: 'No bookmark there.' });
      }
      if (n === 5 && method === 'DELETE') {
        const time = Number(at(4));
        if (!Number.isFinite(time)) return send(res, 400, { error: 'Send a time in seconds.' });
        await marks.change((d) => {
          const list = d.items[key];
          if (!list) return;
          const kept = list.filter((b) => Math.abs(b.time - time) >= 0.05);
          if (kept.length) d.items[key] = kept;
          else delete d.items[key];
        });
        return send(res, 200, {});
      }
      return notFound();
    }

    if (at(0) === 'me' && at(1) === 'progress') {
      const mine = progressOf(user);
      if (n === 2 && method === 'GET') {
        const list = [];
        for (const [key, p] of Object.entries(progress.items)) {
          const [showId, epId] = key.split('/');
          const { show, ep } = findEpisode(data, showId, epId);
          if (ep) list.push(progressShape(show, ep, p));
        }
        return send(res, 200, { mediaProgress: list });
      }
      if (n === 3 && (method === 'DELETE' || method === 'GET')) {
        const m = /^podcast-([0-9a-f-]{36})-(.+)$/.exec(at(2));
        if (!m) return notFound();
        if (method === 'GET') {
          const { show, ep } = findEpisode(data, m[1], m[2]);
          const p = progress.items[`${m[1]}/${m[2]}`];
          return ep && p ? send(res, 200, progressShape(show, ep, p)) : send(res, 404, { error: 'No progress.' });
        }
        await mine.change((d) => {
          delete d.items[`${m[1]}/${m[2]}`];
        });
        return send(res, 200, {});
      }
      if (n === 4 && at(3) === 'remove-from-continue-listening' && method === 'GET') {
        const m = /^podcast-([0-9a-f-]{36})-(.+)$/.exec(at(2));
        if (!m) return notFound();
        await mine.change((d) => {
          const p = d.items[`${m[1]}/${m[2]}`];
          if (p) p.hideFromContinueListening = true;
        });
        return send(res, 200, {});
      }
      if (n === 4) {
        const { show, ep } = findEpisode(data, at(2), at(3));
        if (!ep) return notFound();
        const key = `${show.id}/${ep.id}`;
        if (method === 'GET') {
          const p = progress.items[key];
          return p ? send(res, 200, progressShape(show, ep, p)) : send(res, 404, { error: 'No progress.' });
        }
        if (method === 'PATCH') {
          const asked = await jsonBody(req, res);
          if (asked === undefined) return;
          if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return send(res, 400, { error: 'Send one JSON object.' });
          const saved = await mine.change((d) => {
            d.items[key] = applyProgress(d.items[key], asked, ep);
            return d.items[key];
          });
          return send(res, 200, progressShape(show, ep, saved));
        }
        if (method === 'DELETE') {
          await mine.change((d) => {
            delete d.items[key];
          });
          return send(res, 200, {});
        }
      }
      return notFound();
    }

    if (at(0) === 'session') {
      if (method !== 'POST') return notFound();
      if (n === 2 && (at(1) === 'local' || at(1) === 'local-all')) {
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const list = at(1) === 'local' ? [asked] : Array.isArray(asked?.sessions) ? asked.sessions : [];
        if (list.length > MAX_LOCAL_SESSIONS) {
          return send(res, 413, { error: `Send up to ${MAX_LOCAL_SESSIONS} listens at a time.` });
        }
        const results = [];
        const found = [];
        for (const s of list) {
          if (!s || typeof s !== 'object') continue;
          const { show, ep } = findEpisode(data, String(s.libraryItemId || ''), String(s.episodeId || ''));
          if (!ep) {
            results.push({ id: s.id, success: false, error: 'No such episode.' });
            continue;
          }
          found.push({ s, show, ep });
          results.push({ id: s.id, success: true });
        }
        // The whole list goes into each file in one write, in the order sent.
        if (found.length) {
          await progressOf(user).change((d) => {
            for (const { s, show, ep } of found) {
              const key = `${show.id}/${ep.id}`;
              const when = typeof s.updatedAt === 'number' ? Math.min(s.updatedAt, now()) : now();
              const before = d.items[key];
              // Only a listen newer than what is already kept moves the spot.
              if (before && before.lastUpdate >= when) continue;
              const p = applyProgress(before, { currentTime: s.currentTime, duration: s.duration }, ep);
              p.lastUpdate = when;
              d.items[key] = p;
            }
          });
          const listens = found.filter(({ s }) => typeof s.id === 'string' && s.id && s.id.length <= 100);
          if (listens.length) {
            await listeningOf(user).change((d) => {
              for (const { s, show, ep } of listens) {
                addListen(d, show, ep, s.id, {
                  total: s.timeListening,
                  currentTime: s.currentTime,
                  startTime: s.startTime,
                  startedAt: s.startedAt,
                  updatedAt: s.updatedAt,
                });
              }
              trimListens(d);
            });
          }
        }
        return send(res, 200, at(1) === 'local' ? {} : { results });
      }
      if (n === 3 && (at(2) === 'sync' || at(2) === 'close')) {
        const s = sessions.get(at(1));
        if (!s || s.user !== user.folder) return send(res, 404, { error: 'No such session.' });
        const asked = await jsonBody(req, res);
        if (asked === undefined) return;
        const { show, ep } = findEpisode(data, s.show, s.ep);
        if (!ep) {
          sessions.delete(at(1));
          return send(res, 404, { error: 'That episode is gone.' });
        }
        s.at = now();
        if (typeof asked?.currentTime === 'number') {
          await progressOf(user).change((d) => {
            const key = `${show.id}/${ep.id}`;
            d.items[key] = applyProgress(d.items[key], { currentTime: asked.currentTime, duration: asked.duration }, ep);
          });
        }
        await noteListen(user, show, ep, at(1), {
          seconds: asked?.timeListened,
          currentTime: asked?.currentTime,
          startedAt: s.began,
        });
        if (at(2) === 'close') sessions.delete(at(1));
        return send(res, 200, {});
      }
      return notFound();
    }

    return notFound();
  }

  function filterData(list) {
    const genres = new Set();
    const tags = new Set();
    const languages = new Set();
    const authors = new Map();
    for (const s of list) {
      for (const g of s.metadata.genres) genres.add(g);
      for (const t of s.tags) tags.add(t);
      if (s.metadata.language) languages.add(s.metadata.language);
      if (s.metadata.author) authors.set(s.metadata.author, { id: s.metadata.author, name: s.metadata.author });
    }
    const sorted = (set) => [...set].sort((a, b) => a.localeCompare(b));
    return {
      authors: [...authors.values()],
      genres: sorted(genres),
      tags: sorted(tags),
      series: [],
      narrators: [],
      languages: sorted(languages),
      publishers: [],
      publishedDecades: [],
    };
  }

  // Who besides the admins can open the podcasts.
  async function access(req, res, user) {
    if (!user.admin) return send(res, 403, { error: 'Only an admin of the server can do this.' });
    const known = (await people.read()).items;
    // Everyone the companion has seen with this server, for picking from.
    // Admins are left out: they always see the podcasts.
    const listed = (data) => ({
      users: data.access.users.map((id) => ({ id, name: known[id]?.name || '' })),
      people: Object.entries(known)
        .filter(([id]) => id !== user.folder)
        .map(([id, p]) => ({ id, name: p?.name || '' }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
    if (req.method === 'GET') return send(res, 200, listed(await store.read()));
    if (req.method !== 'PUT') return send(res, 405, { error: 'GET or PUT only.' }, { allow: 'GET, PUT' });
    const asked = await jsonBody(req, res);
    if (asked === undefined) return;
    const wanted = Array.isArray(asked?.users) ? [...new Set(asked.users)] : null;
    if (!wanted || !wanted.every((id) => typeof id === 'string' && Object.hasOwn(known, id))) {
      return send(res, 400, { error: 'Pick people who have used Absorb with this server.' });
    }
    const now2 = await store.change((d) => {
      d.access.users = wanted;
      return listed(d);
    });
    log(`[companion] podcasts shared with ${wanted.length} people by ${user.kind} admin ${user.folder}`);
    return send(res, 200, now2);
  }

  return {
    media,
    api,
    access,
    pump,
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(starting);
      currentStop?.abort();
    },
  };
}

// The series scan, done by the companion for everyone: for each series in
// the library it asks Audible what the series holds, and keeps what is coming
// up, what came out lately and what is missing. It needs a key of the server
// to read the library. The rules are the ones the app's own scan uses, so the
// same page can show either.
const DAY = 24 * 60 * 60 * 1000;
const RECENT_DAYS = 30;
const UNMATCHED_RECHECK_DAYS = 90;
const FINISHED_AFTER_YEARS = 3;
const INDEX_KEPT_MS = 2 * 60 * 1000;
const FINISHED_RECHECK_DAYS = 30;
const ANCIENT_YEARS = 5;
const ANCIENT_RECHECK_DAYS = 90;
const DETAILS_KEPT_MS = 30 * DAY;
const DETAILS_DROPPED_MS = 120 * DAY;
const MAX_DETAILS_PER_SERIES = 60;
const MAX_DETAILS_DEEP = 2000;
// A scheduled scan starts at this hour of the admin's own day.
const SCHEDULE_HOUR = 3;
export const SCHEDULES = ['off', 'daily', 'weekly', 'monthly'];
const MAX_ASIN_TRIES = 5;
const MAX_SERIES_BOOKS = 500;
const SAVE_EVERY = 25;
// Books newly on the server, for telling people the next one of a series
// they read has come. A new book is left a while before it is looked at, so
// the server has its series worked out, and one with no series is looked at
// again for a day in case an admin fills it in.
const ARRIVAL_SETTLE_MS = 15 * 60 * 1000;
const ARRIVAL_WAIT_MS = DAY;
const ARRIVAL_ASK_AGAIN_MS = 60 * 60 * 1000;
const ARRIVAL_KEPT_MS = 60 * DAY;
const MAX_ARRIVALS = 600;
const MAX_ARRIVALS_WAITING = 500;
const NEWEST_ASKED = 50;
const NEWEST_PAGES = 10;
const OUTSIDE_TIMEOUT_MS = 15000;

// How many years after its newest book a series counts as finished. 0 means
// never: every series is checked every time.
export const FINISHED_YEARS = [0, 1, 2, 3];

// What an admin chose for the scan, with anything unset or odd made plain.
export function scanSettings(settings) {
  const s = settings || {};
  const whole = (v, low, high, or) => (Number.isInteger(v) && v >= low && v <= high ? v : or);
  return {
    schedule: SCHEDULES.includes(s.schedule) ? s.schedule : 'daily',
    // 1 is Monday. A day of the month past the end of a short month means
    // its last day.
    weekday: whole(s.weekday, 1, 7, 1),
    monthDay: whole(s.monthDay, 1, 31, 1),
    // Minutes the admin's clock is ahead of UTC, so "Sunday" is their Sunday.
    offset: whole(s.offset, -720, 840, 0),
    scheduleDeep: s.scheduleDeep === true,
    region: REGIONS.includes(s.region) ? s.region : 'us',
    finishedAfterYears: FINISHED_YEARS.includes(s.finishedAfterYears) ? s.finishedAfterYears : FINISHED_AFTER_YEARS,
    always: Array.isArray(s.always) ? s.always.filter((k) => typeof k === 'string') : [],
    never: Array.isArray(s.never) ? s.never.filter((k) => typeof k === 'string') : [],
  };
}

// The latest moment the schedule called for a scan, at or before [now].
// Null when the schedule is off.
export function lastDue(chosen, now) {
  if (chosen.schedule === 'off') return null;
  const shift = chosen.offset * 60000;
  const local = new Date(now + shift);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const at = (yy, mm, dd) => Date.UTC(yy, mm, dd, SCHEDULE_HOUR) - shift;
  if (chosen.schedule === 'daily') {
    const today = at(y, m, d);
    return today <= now ? today : at(y, m, d - 1);
  }
  if (chosen.schedule === 'weekly') {
    const back = ((local.getUTCDay() || 7) - chosen.weekday + 7) % 7;
    const latest = at(y, m, d - back);
    return latest <= now ? latest : at(y, m, d - back - 7);
  }
  const dayIn = (yy, mm) => Math.min(chosen.monthDay, new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate());
  const latest = at(y, m, dayIn(y, m));
  if (latest <= now) return latest;
  const before = new Date(Date.UTC(y, m - 1, 1));
  return at(before.getUTCFullYear(), before.getUTCMonth(), dayIn(before.getUTCFullYear(), before.getUTCMonth()));
}

export const REGIONS = ['us', 'uk', 'au', 'ca', 'de', 'fr', 'it', 'es', 'jp', 'in', 'br'];
const TLDS = {
  us: '.com', uk: '.co.uk', au: '.com.au', ca: '.ca', de: '.de', fr: '.fr',
  it: '.it', es: '.es', jp: '.co.jp', in: '.in', br: '.com.br',
};

const text = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

// Lowercase, no brackets or punctuation: how a library title and an Audible
// title are compared.
export function normalizeTitle(title) {
  return text(title)
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// A series number in one form, so "2.0" and "2" agree. '' when there is none.
export function normalizeNumber(raw) {
  const s = text(raw).trim();
  if (!s) return '';
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return s.toLowerCase();
  const n = Number(s);
  return Number.isInteger(n) ? String(n) : String(n);
}

// A library title as it may match: whole, and the part before a colon, since
// libraries often put the subtitle in the title.
function titleVariants(title) {
  const out = [];
  const full = normalizeTitle(title);
  if (full) out.push(full);
  const colon = text(title).indexOf(':');
  if (colon > 0) {
    const head = normalizeTitle(text(title).slice(0, colon));
    if (head && head !== full) out.push(head);
  }
  return out;
}

const firstAuthor = (authors) => normalizeTitle(text(authors).split(',')[0]);

function dateOf(book) {
  const raw = text(book.releaseDate);
  if (!raw) return null;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : at;
}

// Audible gives far-off placeholder dates to books with no date yet.
const placeholder = (at, now) => new Date(at).getUTCFullYear() > new Date(now).getUTCFullYear() + 5;

function isUpcoming(book, now) {
  const at = dateOf(book);
  return at != null && !placeholder(at, now) && at > now;
}

function isRecent(book, now) {
  const at = dateOf(book);
  return at != null && at <= now && now - at <= RECENT_DAYS * DAY;
}

function newestRelease(books, now) {
  let best = '';
  let bestAt = null;
  for (const b of books) {
    const at = dateOf(b);
    if (at == null || placeholder(at, now)) continue;
    if (bestAt == null || at > bestAt) {
      bestAt = at;
      best = text(b.releaseDate);
    }
  }
  return best;
}

function entryMatches(entry, titles, asin) {
  if (asin) {
    if (entry.asin === asin) return true;
    if ((entry.allAsins || []).includes(asin)) return true;
  }
  const title = normalizeTitle(entry.title);
  if (!title) return false;
  if (titles.includes(title)) return true;
  return !!entry.subtitle && titles.includes(normalizeTitle(`${entry.title} ${entry.subtitle}`));
}

// Whether the library has the Audible book. By ASIN first, then by title in
// the series' own books, then by title and author anywhere in the library,
// and last by its number in the series when no other Audible entry already
// matches that library book.
function isOwned(book, own, index, listing) {
  const asins = [book.asin, ...(book.allAsins || [])].filter(Boolean);
  if (asins.some((a) => own.asins.has(a) || index.asins.has(a))) return true;
  const title = normalizeTitle(book.title);
  if (title) {
    const withSub = book.subtitle ? normalizeTitle(`${book.title} ${book.subtitle}`) : '';
    if (own.titles.has(title) || (withSub && own.titles.has(withSub))) return true;
    const author = firstAuthor(book.authors);
    if (author) {
      if (index.titleAuthor.has(`${title}|${author}`)) return true;
      if (withSub && index.titleAuthor.has(`${withSub}|${author}`)) return true;
    }
  }
  const n = normalizeNumber(book.sequence);
  const numbered = n ? own.numbers.get(n) : null;
  if (!numbered) return false;
  return numbered.some((o) => !listing.some((entry) => entryMatches(entry, o.titles, o.asin)));
}

// What a server has to say for the scan, in one shape for both kinds:
// books are { id, title, author, asin, number }.
export function sourceFor(kind, request) {
  if (kind === 'bookorbit') {
    const names = (list) => (Array.isArray(list) ? list : [])
      .map((a) => (a && typeof a === 'object' ? text(a.name) : text(a)))
      .filter(Boolean)
      .join(', ');
    const card = (c) => ({ id: text(c.id), title: text(c.title), author: names(c.authors), asin: '', number: c.seriesIndex });
    const paged = async (pathname, query, most) => {
      const out = [];
      for (let page = 0; page < most; page++) {
        const res = await request(`${pathname}?${new URLSearchParams({ ...query, page, size: 100 })}`);
        const items = res && Array.isArray(res.items) ? res.items.filter((i) => i && typeof i === 'object') : [];
        out.push(...items);
        const total = res && typeof res.total === 'number' ? res.total : out.length;
        if (items.length < 100 || out.length >= total) break;
      }
      return out;
    };
    return {
      async libraries() {
        const list = await request('/api/v1/libraries');
        return (Array.isArray(list) ? list : [])
          .filter((l) => l && l.type !== 'podcasts')
          .map((l) => ({ id: text(l.id), name: text(l.name) }));
      },
      async series(lib) {
        const list = await paged('/api/v1/series', { sort: 'name', order: 'asc', libraryId: lib }, 100);
        return list.map((s) => ({ id: text(s.id), name: text(s.name) }));
      },
      async seriesBooks(lib, seriesId) {
        const list = await paged(
          `/api/v1/series/${encodeURIComponent(seriesId)}/books`,
          { sort: 'seriesIndex', order: 'asc', libraryId: lib },
          MAX_SERIES_BOOKS / 100,
        );
        return list.map(card);
      },
      // A listed book carries no ASIN here; only its full record does.
      async bookAsin(id) {
        const detail = await request(`/api/v1/books/${encodeURIComponent(id)}`);
        const ids = (detail && detail.providerIds) || {};
        return text(ids.audible || ids.audnexus);
      },
      async libraryBooks(lib, page) {
        const res = await request(`/api/v1/libraries/${encodeURIComponent(lib)}/books`, {
          method: 'POST',
          body: { pagination: { page, size: 200 } },
        });
        const items = res && Array.isArray(res.items) ? res.items.filter((i) => i && typeof i === 'object') : [];
        return { books: items.map(card), more: items.length >= 200 };
      },
      async newest(lib, page) {
        const res = await request(`/api/v1/libraries/${encodeURIComponent(lib)}/books`, {
          method: 'POST',
          body: { sort: [{ field: 'addedAt', dir: 'desc' }], pagination: { page, size: NEWEST_ASKED } },
        });
        const items = res && Array.isArray(res.items) ? res.items.filter((i) => i && typeof i === 'object') : [];
        return items.map((c) => ({ ...card(c), addedAt: when(c.addedAt) }));
      },
      // Null when the book is gone. Only a series with an id of its own is
      // one the apps can open.
      async seriesOf(id) {
        const detail = await request(`/api/v1/books/${encodeURIComponent(id)}`);
        if (!detail) return null;
        const list = Array.isArray(detail.seriesMemberships) && detail.seriesMemberships.length
          ? detail.seriesMemberships
          : [detail];
        return list
          .filter((m) => m && m.seriesId != null && text(m.seriesName))
          .map((m) => ({ id: text(m.seriesId), name: text(m.seriesName), number: m.seriesIndex }));
      },
    };
  }
  const book = (item, seriesId) => {
    const about = (item.media && item.media.metadata) || {};
    let author = text(about.authorName);
    if (!author && Array.isArray(about.authors) && about.authors[0]) author = text(about.authors[0].name);
    let number = null;
    if (Array.isArray(about.series)) {
      const s = about.series.find((x) => x && x.id === seriesId);
      number = s ? s.sequence : null;
    } else if (about.series && typeof about.series === 'object') {
      number = about.series.sequence;
    }
    return { id: text(item.id), title: text(about.title), author, asin: text(about.asin), number };
  };
  const rows = (res) => (res && Array.isArray(res.results) ? res.results.filter((i) => i && typeof i === 'object') : []);
  return {
    async libraries() {
      const res = await request('/api/libraries');
      return (res && Array.isArray(res.libraries) ? res.libraries : [])
        .filter((l) => l && l.mediaType === 'book')
        .map((l) => ({ id: text(l.id), name: text(l.name) }));
    },
    async series(lib) {
      const res = await request(`/api/libraries/${encodeURIComponent(lib)}/filterdata`);
      return (res && Array.isArray(res.series) ? res.series : [])
        .filter((s) => s && s.id)
        .map((s) => ({ id: text(s.id), name: text(s.name) }));
    },
    async seriesBooks(lib, seriesId) {
      const filter = encodeURIComponent(Buffer.from(seriesId, 'utf8').toString('base64'));
      const res = await request(
        `/api/libraries/${encodeURIComponent(lib)}/items?filter=series.${filter}` +
          `&sort=media.metadata.series.sequence&limit=${MAX_SERIES_BOOKS}&collapseseries=0`,
      );
      return rows(res).map((i) => book(i, seriesId));
    },
    bookAsin: null,
    async libraryBooks(lib, page) {
      const res = await request(`/api/libraries/${encodeURIComponent(lib)}/items?limit=500&page=${page}&minified=1`);
      const items = rows(res);
      return { books: items.map((i) => book(i, '')), more: items.length >= 500 };
    },
    async newest(lib, page) {
      const res = await request(
        `/api/libraries/${encodeURIComponent(lib)}/items?sort=addedAt&desc=1&limit=${NEWEST_ASKED}&page=${page}&minified=1`,
      );
      return rows(res).map((i) => ({ ...book(i, ''), addedAt: when(i.addedAt) }));
    },
    async seriesOf(id) {
      const item = await request(`/api/items/${encodeURIComponent(id)}`);
      if (!item) return null;
      const about = (item.media && item.media.metadata) || {};
      return (Array.isArray(about.series) ? about.series : [])
        .filter((s) => s && s.id && text(s.name))
        .map((s) => ({ id: text(s.id), name: text(s.name), number: s.sequence }));
    },
  };
}

// A time from either server, in milliseconds. 0 for one that is not there.
function when(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Notices the books added to the server since it last looked, and keeps the
// ones that are part of a series. It only knows that a book came; whether a
// person read the series is for their own app to say, so nobody's reading
// is looked at here.
export function createArrivals({
  kind,
  request,
  state,
  log,
  settleMs = ARRIVAL_SETTLE_MS,
  askAgainMs = ARRIVAL_ASK_AGAIN_MS,
  now = Date.now,
}) {
  let running = null;
  let lookedAt = 0;

  async function look() {
    const source = sourceFor(await kind(), request);
    const at = now();
    const d = await state.read();
    const marks = { ...d.marks };
    let waiting = [...d.waiting];
    const fresh = [];

    for (const lib of await source.libraries()) {
      const known = Object.hasOwn(marks, lib.id);
      const newest = [];
      try {
        // Newest first, a page at a time, back to the last book already
        // known, so a pile added at once is not cut short.
        for (let page = 0; page < (known ? NEWEST_PAGES : 1); page++) {
          const listed = await source.newest(lib.id, page);
          newest.push(...listed);
          if (listed.length < NEWEST_ASKED || listed.some((b) => b.addedAt <= marks[lib.id])) break;
        }
      } catch (e) {
        log(`[companion] could not list the newest books of ${lib.name}: ${e.message}`);
        continue;
      }
      const top = newest.reduce((most, b) => Math.max(most, b.addedAt), 0);
      // A library seen for the first time: everything in it is already there.
      if (!known) {
        marks[lib.id] = top;
        continue;
      }
      for (const b of newest) {
        if (!b.id || b.addedAt <= marks[lib.id] || waiting.some((w) => w.id === b.id)) continue;
        waiting.push({ id: b.id, library: lib.id, title: b.title, author: b.author, since: at });
      }
      marks[lib.id] = Math.max(marks[lib.id], top);
    }

    const still = [];
    for (const w of waiting) {
      if (at - w.since < settleMs || (w.asked && at - w.asked < askAgainMs)) {
        still.push(w);
        continue;
      }
      let series;
      try {
        series = await source.seriesOf(w.id);
      } catch (e) {
        log(`[companion] could not read the series of ${w.title || w.id}: ${e.message}`);
        if (at - w.since < ARRIVAL_WAIT_MS) still.push(w);
        continue;
      }
      if (!series) continue;
      if (!series.length) {
        if (at - w.since < ARRIVAL_WAIT_MS) still.push({ ...w, asked: at });
        continue;
      }
      for (const s of series) {
        fresh.push({
          id: `${w.library}|${w.id}|${s.id}`,
          library: w.library,
          book: w.id,
          title: w.title,
          author: w.author,
          series: s.id,
          seriesName: s.name,
          number: s.number == null ? '' : String(s.number),
          at,
        });
      }
    }
    waiting = still.slice(-MAX_ARRIVALS_WAITING);

    const before = JSON.stringify([d.marks, d.waiting]);
    const stale = d.items.some((i) => at - i.at > ARRIVAL_KEPT_MS);
    if (!fresh.length && !stale && before === JSON.stringify([marks, waiting])) return;
    await state.change((kept) => {
      kept.marks = marks;
      kept.waiting = waiting;
      kept.items = [...kept.items, ...fresh].filter((i) => at - i.at <= ARRIVAL_KEPT_MS).slice(-MAX_ARRIVALS);
    });
  }

  return {
    // One look at a time; anyone who asks meanwhile waits for the same one.
    look() {
      if (!running) {
        running = look().finally(() => {
          running = null;
          lookedAt = now();
        });
      }
      return running;
    },
    get lookedAt() {
      return lookedAt;
    },
  };
}

export function createSeriesScan({ kind, request, fetchFn, state, results, log, pauseMs = 250 }) {
  let running = null;
  let stopped = false;
  const progress = { done: 0, total: 0, name: '', deep: false };

  const pause = (ms) => (ms > 0 ? new Promise((done) => setTimeout(done, ms)) : null);

  // One answer from Audible or Audnexus. Null for a plain "no such thing";
  // anything else that is not an answer throws, so it is never mistaken for
  // one.
  async function outside(url) {
    const reply = await fetchFn(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(OUTSIDE_TIMEOUT_MS),
    });
    if (reply.status === 404 || reply.status === 400) return null;
    if (!reply.ok) throw new Error(`${new URL(url).host} answered ${reply.status}`);
    return reply.json();
  }

  async function withRetry(fn) {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        if (attempt < 2) await pause(pauseMs * 8);
      }
    }
    throw last;
  }

  // Audnexus knows which series a book is in. It has little for the smaller
  // stores, and a series is the same everywhere, so the US record stands in.
  async function seriesOfBook(asin, region) {
    let found = await outside(`https://api.audnex.us/books/${encodeURIComponent(asin)}?region=${region}`);
    if (!found && region !== 'us') {
      found = await outside(`https://api.audnex.us/books/${encodeURIComponent(asin)}?region=us`);
    }
    if (!found) return '';
    const primary = found.seriesPrimary && found.seriesPrimary.asin;
    const secondary = found.seriesSecondary && found.seriesSecondary.asin;
    return text(primary || secondary);
  }

  async function relationships(seriesAsin, region) {
    const data = await outside(
      `https://api.audible${TLDS[region] || '.com'}/1.0/catalog/products/${encodeURIComponent(seriesAsin)}` +
        '?response_groups=relationships',
    );
    const list = data && data.product && Array.isArray(data.product.relationships) ? data.product.relationships : [];
    return list
      .filter((r) => r && typeof r.asin === 'string' && r.asin)
      .map((r) => ({ asin: r.asin, sequence: text(r.sequence), sort: r.sort == null ? '0' : text(r.sort) }));
  }

  async function details(asin, region) {
    const data = await outside(
      `https://api.audible${TLDS[region] || '.com'}/1.0/catalog/products/${encodeURIComponent(asin)}` +
        '?response_groups=product_attrs,product_desc,product_details,series,rating,media',
    );
    const d = data && data.product;
    if (!d) return null;
    const people = (list) => (Array.isArray(list) ? list : []).map((p) => text(p && p.name)).join(', ');
    const rating = (d.rating && d.rating.overall_distribution) || {};
    const images = d.product_images || {};
    return {
      asin,
      title: text(d.title),
      subtitle: text(d.subtitle),
      authors: people(d.authors),
      narrators: people(d.narrators),
      releaseDate: text(d.release_date),
      runtimeMinutes: d.runtime_length_min || 0,
      rating: rating.display_average_rating || 0.0,
      numRatings: rating.num_ratings || 0,
      coverUrl: text(images['500'] || images['1024']),
      publisherSummary: text(d.publisher_summary),
    };
  }

  // Everything Audible lists in a series, one entry per number, with enough
  // about each to tell whether the library has it. A book already out is not
  // asked about again for a month; [full] collects the whole record of each
  // book that was asked about this time.
  async function listing(seriesAsin, region, work, full, now, refetch, most) {
    let from = region;
    let related = await withRetry(() => relationships(seriesAsin, region));
    if (!related.length && region !== 'us') {
      related = await withRetry(() => relationships(seriesAsin, 'us'));
      if (related.length) from = 'us';
    }
    const byNumber = new Map();
    for (const r of related) {
      const key = r.sequence ? r.sequence : `sort_${r.sort}`;
      if (!byNumber.has(key)) byNumber.set(key, []);
      byNumber.get(key).push(r);
    }
    let unique = [...byNumber.values()].map((group) => ({ ...group[0], allAsins: group.map((r) => r.asin) }));
    const order = (b) => {
      const n = Number.parseFloat(b.sequence);
      return Number.isNaN(n) ? 999999 : n;
    };
    // A very long series is only followed at its newest end, unless the
    // scan is a deep one.
    const cut = unique.length > most;
    if (cut) unique = unique.sort((a, b) => order(b) - order(a)).slice(0, most);
    const out = [];
    for (let i = 0; i < unique.length; i += 5) {
      const batch = unique.slice(i, i + 5);
      const found = await Promise.all(batch.map(async (r) => {
        const kept = refetch && r.allAsins.includes(refetch) ? null : work.books[r.asin];
        const settled = kept && dateOf(kept) != null && dateOf(kept) <= now - RECENT_DAYS * DAY;
        if (kept && settled && now - kept.at < DETAILS_KEPT_MS) return { ...kept, ...r };
        const d = await withRetry(() => details(r.asin, from));
        if (!d) return null;
        full.set(r.asin, { ...d, sequence: r.sequence, sort: r.sort, allAsins: r.allAsins });
        work.books[r.asin] = {
          title: d.title, subtitle: d.subtitle, authors: d.authors, releaseDate: d.releaseDate, at: now,
        };
        return { ...work.books[r.asin], ...r };
      }));
      out.push(...found.filter(Boolean));
      if (found.some((f) => f && full.has(f.asin))) await pause(pauseMs);
    }
    return { books: out.sort((a, b) => order(a) - order(b)), from, cut };
  }

  // Whether a series sits this scan out. An admin's own say comes first.
  // After that, one Audible does not know is looked for again only now and
  // then, and so is one whose newest book came out years ago. A series with
  // a book still to come is always checked.
  function resting(entry, key, now, chosen, deep) {
    if (chosen.always.includes(key)) return false;
    if (chosen.never.includes(key)) return true;
    if (!entry || !entry.lastChecked) return false;
    const checkedDays = (now - entry.lastChecked) / DAY;
    if (entry.asin === '') return checkedDays < UNMATCHED_RECHECK_DAYS;
    // A deep scan looks at every series, old or not.
    if (deep || chosen.finishedAfterYears <= 0) return false;
    const newest = Date.parse(entry.newestRelease || '');
    if (Number.isNaN(newest)) return false;
    const dormantDays = (now - newest) / DAY;
    if (dormantDays < chosen.finishedAfterYears * 365) return false;
    return checkedDays < (dormantDays >= ANCIENT_YEARS * 365 ? ANCIENT_RECHECK_DAYS : FINISHED_RECHECK_DAYS);
  }

  const skippedRow = (s, entry) => ({
    id: s.id,
    name: s.name,
    asin: (entry && entry.asin) || '',
    newestRelease: (entry && entry.newestRelease) || '',
  });

  // The library's books, read again when what is kept is older than asked.
  const indexes = new Map();
  async function indexFor(source, lib, keptMs) {
    const known = indexes.get(lib);
    if (known && Date.now() - known.at < keptMs) return known.index;
    const index = await ownedIndex(source, lib);
    indexes.set(lib, { index, at: Date.now() });
    return index;
  }

  async function ownedIndex(source, lib) {
    const index = { asins: new Set(), titleAuthor: new Set() };
    for (let page = 0; page < 200; page++) {
      const { books, more } = await source.libraryBooks(lib, page);
      for (const b of books) {
        if (b.asin) index.asins.add(b.asin);
        const author = firstAuthor(b.author);
        if (author) for (const v of titleVariants(b.title)) index.titleAuthor.add(`${v}|${author}`);
      }
      if (!more || stopped) break;
    }
    return index;
  }

  async function seriesAsin(source, books, region) {
    let tries = 0;
    let records = 0;
    for (const b of books) {
      let asin = b.asin;
      if (!asin && source.bookAsin && records < MAX_ASIN_TRIES) {
        records++;
        asin = await source.bookAsin(b.id);
        if (asin) b.asin = asin;
      }
      if (!asin) continue;
      if (tries >= MAX_ASIN_TRIES) break;
      tries++;
      const found = await withRetry(() => seriesOfBook(asin, region));
      if (found) return found;
    }
    return '';
  }

  // One series. Null when it holds nothing to show.
  async function scanSeries(source, lib, s, index, work, ctx) {
    const { region, now, full, previous } = ctx;
    const key = `${lib.id}|${s.id}`;
    const books = await source.seriesBooks(lib.id, s.id);
    if (!books.length) return { empty: true };
    const entry = work.series[key] || (work.series[key] = { name: s.name });
    entry.name = s.name;
    const before = Date.parse(entry.newestRelease || '');

    if (!entry.asin) {
      entry.asin = await seriesAsin(source, books, region);
      if (!entry.asin) {
        entry.lastChecked = now;
        return { unmatched: true };
      }
    }

    const own = { asins: new Set(), titles: new Set(), numbers: new Map() };
    for (const b of books) {
      for (const v of titleVariants(b.title)) own.titles.add(v);
      if (b.asin) own.asins.add(b.asin);
      const n = normalizeNumber(b.number);
      if (n) {
        const titles = [normalizeTitle(b.title)];
        const colon = b.title.indexOf(':');
        if (colon > 0) titles.push(normalizeTitle(b.title.slice(0, colon)));
        if (!own.numbers.has(n)) own.numbers.set(n, []);
        own.numbers.get(n).push({ titles, asin: b.asin });
      }
    }

    const { books: all, from, cut } = await listing(
      entry.asin, region, work, full, now, ctx.refetch, ctx.deep ? MAX_DETAILS_DEEP : MAX_DETAILS_PER_SERIES);
    const newest = newestRelease(all, now);
    if (newest) entry.newestRelease = newest;
    entry.lastChecked = now;

    // Missing is everything that is out and not in the library. Recent is
    // the part of that from the last month, or newer than the newest book
    // the scan knew of last time, so a late check does not pass over one.
    const upcoming = all.filter((b) => isUpcoming(b, now));
    const missing = all.filter((b) => !isUpcoming(b, now) && !isOwned(b, own, index, all));
    const recent = missing.filter((b) => {
      const at = dateOf(b);
      return isRecent(b, now) || (!Number.isNaN(before) && at != null && at <= now && at > before);
    });

    // The whole record of a book that is shown: from this scan, from the
    // last one, or asked for now.
    const shown = async (b, extra) => {
      let whole = full.get(b.asin) || previous.books.get(b.asin);
      if (!whole) {
        whole = await withRetry(() => details(b.asin, from));
        if (!whole) return null;
      }
      return {
        ...whole,
        sequence: b.sequence,
        sort: b.sort,
        allAsins: b.allAsins,
        ...extra,
        // First time it shows, unless everything would be new.
        ...(previous.had && !previous.books.has(b.asin) ? { _new: true } : {}),
      };
    };
    const whole = async (list, extra = {}) => (await Promise.all(list.map((b) => shown(b, extra)))).filter(Boolean);
    return {
      upcoming: await whole(upcoming),
      recent: await whole(recent, { _owned: false }),
      // Only part of the series was read, so what is missing from all of it
      // is not known: null leaves what the last deep scan found.
      missing: cut ? null : await whole(missing),
    };
  }

  async function run(by, deep) {
    const started = Date.now();
    const kept = await results.read();
    const chosen = scanSettings(kept.settings);
    const region = chosen.region;
    const saved = await state.read();
    const work = saved.region === region
      ? { region, series: structuredClone(saved.series), books: structuredClone(saved.books) }
      : { region, series: {}, books: {} };
    const save = () => state.change((d) => Object.assign(d, { region, series: work.series, books: work.books }));

    const previous = { books: new Map(), had: false, libraries: kept.region === region ? kept.libraries : {} };
    for (const lib of Object.values(previous.libraries)) {
      for (const r of [...(lib.results || []), ...(lib.missing || [])]) {
        for (const b of [...(r.upcomingBooks || []), ...(r.recentBooks || []), ...(r.missingBooks || [])]) {
          if (b && b.asin) previous.books.set(b.asin, b);
          previous.had = true;
        }
      }
    }

    const source = sourceFor(await kind(), request);
    const libraries = await source.libraries();
    const report = { checked: 0, skipped: 0, unmatched: 0, failed: 0, upcoming: 0, recent: 0, missing: 0 };
    const out = {};
    const live = new Set();
    const ctx = { region, now: started, full: new Map(), previous, deep };
    progress.done = 0;
    progress.total = 0;

    for (const lib of libraries) {
      if (stopped) return;
      const before = previous.libraries[lib.id];
      let index;
      let list;
      try {
        index = await ownedIndex(source, lib.id);
        list = await source.series(lib.id);
      } catch (e) {
        log(`[companion] series scan: could not read library ${lib.id}: ${e.message}`);
        report.failed++;
        // What was known about it stays, and so does what the scan had
        // learned about its series.
        if (before) out[lib.id] = before;
        for (const k of Object.keys(work.series)) if (k.startsWith(`${lib.id}|`)) live.add(k);
        continue;
      }
      progress.total += list.length;
      const mine = { name: lib.name, results: [], missing: [], skipped: [] };
      const told = { checked: 0, skipped: 0, unmatchedNames: [], failedNames: [] };
      const was = (id, from) => ((before && before[from]) || []).find((r) => r.seriesId === id);
      for (const s of list) {
        if (stopped) return;
        const key = `${lib.id}|${s.id}`;
        live.add(key);
        progress.name = s.name;
        const entry = work.series[key];
        const keep = () => {
          const r = was(s.id, 'results');
          const m = was(s.id, 'missing');
          if (r) mine.results.push(r);
          if (m) mine.missing.push(m);
        };
        if (resting(entry, key, started, chosen, deep)) {
          if (entry && entry.asin === '') told.unmatchedNames.push(s.name);
          else told.skipped++;
          mine.skipped.push(skippedRow(s, entry));
          keep();
        } else {
          told.checked++;
          try {
            const found = await scanSeries(source, lib, s, index, work, ctx);
            if (found.empty) {
              told.checked--;
            } else if (found.unmatched) {
              told.unmatchedNames.push(s.name);
              mine.skipped.push(skippedRow(s, work.series[key]));
            } else {
              const about = { seriesId: s.id, seriesName: s.name, audibleAsin: work.series[key].asin };
              if (found.upcoming.length || found.recent.length) {
                mine.results.push({ ...about, upcomingBooks: found.upcoming, recentBooks: found.recent });
              }
              if (found.missing === null) {
                const m = was(s.id, 'missing');
                if (m) mine.missing.push(m);
              } else if (found.missing.length) {
                mine.missing.push({ ...about, missingBooks: found.missing });
              }
            }
          } catch (e) {
            log(`[companion] series scan: ${s.name} was not checked: ${e.message}`);
            told.failedNames.push(s.name);
            keep();
          }
          await pause(pauseMs);
        }
        progress.done++;
        if (progress.done % SAVE_EVERY === 0) await save();
      }
      const count = (list, from) => list.reduce((sum, r) => sum + r[from].length, 0);
      // What the app's own scan reports, so its report page reads this too.
      mine.report = {
        completedAtMs: Date.now(),
        deep,
        ...told,
        unmatchedNames: told.unmatchedNames.sort(),
        upcoming: count(mine.results, 'upcomingBooks'),
        recent: count(mine.results, 'recentBooks'),
        missing: count(mine.missing, 'missingBooks'),
      };
      report.checked += told.checked;
      report.skipped += told.skipped;
      report.unmatched += told.unmatchedNames.length;
      report.failed += told.failedNames.length;
      indexes.set(lib.id, { index, at: Date.now() });
      out[lib.id] = mine;
    }
    if (stopped) return;

    for (const k of Object.keys(work.series)) if (!live.has(k)) delete work.series[k];
    for (const [asin, b] of Object.entries(work.books)) if (started - b.at > DETAILS_DROPPED_MS) delete work.books[asin];
    await save();

    for (const lib of Object.values(out)) {
      for (const r of lib.results) {
        report.upcoming += r.upcomingBooks.length;
        report.recent += r.recentBooks.length;
      }
      for (const m of lib.missing) report.missing += m.missingBooks.length;
    }
    await results.change((d) => {
      d.at = Date.now();
      d.region = region;
      d.libraries = out;
      d.report = { ...report, libraries: libraries.length, tookMs: Date.now() - started };
    });
    log(`[companion] series scan done for ${by}: ${JSON.stringify(report)}`);
  }

  // One series looked at again outside a full scan: asked for from the page,
  // after an admin gave it its Audible ASIN, or to see whether one of its
  // books is in the library now. What it finds replaces that series in the
  // results for everyone.
  async function one({ library, series, name, linkAsin, refetch }) {
    const now = Date.now();
    const kept = await results.read();
    const region = scanSettings(kept.settings).region;
    const saved = await state.read();
    const same = saved.region === region;
    const key = `${library}|${series}`;
    const was = same && Object.hasOwn(saved.series, key) ? saved.series[key] : null;
    const entry = linkAsin
      ? { name: (was && was.name) || name, asin: linkAsin, newestRelease: '', lastChecked: 0 }
      : { name, ...was };
    // One that Audible did not know gets another try.
    if (entry.asin === '') delete entry.asin;
    const work = { region, series: { [key]: entry }, books: same ? { ...saved.books } : {} };

    const before = kept.region === region && Object.hasOwn(kept.libraries, library) ? kept.libraries[library] : null;
    const mine = (from) => ((before && before[from]) || []).filter((r) => r.seriesId === series);
    const previous = { books: new Map(), had: false };
    for (const r of [...mine('results'), ...mine('missing')]) {
      for (const b of [...(r.upcomingBooks || []), ...(r.recentBooks || []), ...(r.missingBooks || [])]) {
        if (!b || !b.asin) continue;
        previous.had = true;
        if (b.asin !== refetch) previous.books.set(b.asin, b);
      }
    }

    const source = sourceFor(await kind(), request);
    const index = await indexFor(source, library, refetch ? 0 : INDEX_KEPT_MS);
    const ctx = { region, now, full: new Map(), previous, refetch, deep: true };
    const s = { id: series, name: entry.name || name };
    const found = await scanSeries(source, { id: library }, s, index, work, ctx);
    if (found.empty) return 'unknown';

    await state.change((d) => {
      if (d.region !== region) Object.assign(d, { region, series: {}, books: {} });
      d.series[key] = work.series[key];
      for (const asin of ctx.full.keys()) if (work.books[asin]) d.books[asin] = work.books[asin];
    });
    const about = { seriesId: series, seriesName: s.name, audibleAsin: work.series[key].asin || '' };
    await results.change((d) => {
      if (d.region !== region) Object.assign(d, { region, libraries: {} });
      const lib = Object.hasOwn(d.libraries, library)
        ? d.libraries[library]
        : (d.libraries[library] = { name: '', results: [], missing: [], skipped: [], report: null });
      // A series too long to read whole keeps the missing books it had.
      const hadMissing = found.missing === null ? (lib.missing || []).filter((r) => r.seriesId === series) : [];
      for (const from of ['results', 'missing']) lib[from] = (lib[from] || []).filter((r) => r.seriesId !== series);
      lib.skipped = (lib.skipped || []).filter((r) => r.id !== series);
      if (found.unmatched) {
        lib.skipped.push(skippedRow(s, work.series[key]));
        return;
      }
      if (found.upcoming.length || found.recent.length) {
        lib.results.push({ ...about, upcomingBooks: found.upcoming, recentBooks: found.recent });
      }
      if (found.missing === null) lib.missing.push(...hadMissing);
      else if (found.missing.length) lib.missing.push({ ...about, missingBooks: found.missing });
    });
    if (found.unmatched) return 'none';
    return found.upcoming.length || found.recent.length || (found.missing || []).length ? 'found' : 'none';
  }

  // One at a time, and never beside a full scan: they write the same files.
  let line = Promise.resolve();
  function scanOne(what) {
    if (running) return Promise.resolve('busy');
    const run = line.then(() => (running ? 'busy' : one(what))).catch((e) => {
      log(`[companion] series scan: ${what.name || what.series} was not checked: ${e.message}`);
      return 'failed';
    });
    line = run;
    return run;
  }

  // Starts a scan unless one is going. Resolves when it ends, however it ends.
  function start(by, { deep = false } = {}) {
    if (running) return null;
    progress.deep = deep;
    stopped = false;
    progress.done = 0;
    progress.total = 0;
    progress.name = '';
    running = results
      .change((d) => {
        d.startedAt = Date.now();
        delete d.error;
      })
      .then(() => line)
      .then(() => run(by, deep))
      .catch(async (e) => {
        log(`[companion] series scan failed: ${e.message}`);
        await results.change((d) => {
          d.error = text(e.message).slice(0, 300);
        }).catch(() => {});
      })
      .finally(() => {
        running = null;
        progress.name = '';
      });
    return running;
  }

  // Whether the schedule says it is time.
  async function due() {
    if (running) return false;
    const d = await results.read();
    const called = lastDue(scanSettings(d.settings), Date.now());
    return called != null && (d.startedAt || 0) < called;
  }

  return {
    start,
    scanOne,
    due,
    stop() {
      stopped = true;
    },
    get running() {
      return !!running;
    },
    get progress() {
      return { ...progress };
    },
    wait: () => running || Promise.resolve(),
  };
}

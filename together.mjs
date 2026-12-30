// Listening together: one person plays a book out loud, and the people beside
// them have their own place in it kept in step. The companion only passes the
// place along. Each person's own app writes it to their own account, so
// nobody's sign-in is kept here and nothing moves until they say yes.
import { randomBytes } from 'node:crypto';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
// Nothing played for this long means they got up and left.
export const TOGETHER_QUIET_MS = 2 * 60 * MINUTE;
// How long someone who said yes can take to open their app and catch up.
export const TOGETHER_KEPT_MS = 30 * DAY;
// How long someone who never answered can still say they were there.
export const TOGETHER_ASKED_MS = 2 * DAY;
// Stopped before this much was heard, there is nothing worth asking about.
const WORTH_KEEPING_S = 60;
const MAX_TOGETHER = 500;

const lastHeard = (s) => Math.max(s.at, s.place.at);
const heardEnough = (s) => s.place.f === true || Math.abs(s.place.t - s.from) >= WORTH_KEEPING_S;

function end(s, at) {
  if (s.ended) return;
  s.ended = at;
  const worth = heardEnough(s);
  for (const [who, m] of Object.entries(s.with)) {
    if (m.s !== 'joined' && !(m.s === 'asked' && worth)) delete s.with[who];
  }
}

// Ends what went quiet and lets go of what nobody is waiting for.
function tidy(data, now) {
  for (const s of data.items) if (!s.ended && now - lastHeard(s) >= TOGETHER_QUIET_MS) end(s, now);
  data.items = data.items.filter((s) => {
    if (!s.ended) return true;
    for (const [who, m] of Object.entries(s.with)) {
      if (now - s.ended >= (m.s === 'joined' ? TOGETHER_KEPT_MS : TOGETHER_ASKED_MS)) delete s.with[who];
    }
    return Object.keys(s.with).length > 0;
  });
}

// Whoever follows one person or plays for others does only that one thing.
function leaveOthers(data, who, now, except) {
  for (const s of data.items) {
    if (s === except) continue;
    if (s.host === who) end(s, now);
    else if (Object.hasOwn(s.with, who) && s.with[who].s === 'joined') {
      if (s.ended) delete s.with[who];
      else s.with[who] = { s: 'left' };
    }
  }
}

export function createTogether({ shared, now = Date.now }) {
  const kept = shared('together.json', () => ({ items: [] }));

  const change = (fn) => kept.change((data) => {
    tidy(data, now());
    const out = fn(data);
    tidy(data, now());
    return out;
  });

  function view(data, who, names) {
    const at = now();
    // Read without writing: what has run out is left out here and cleared
    // away at the next change.
    const live = { items: structuredClone(data.items) };
    tidy(live, at);
    const book = (s) => ({
      id: s.id,
      item: s.item,
      title: s.title,
      author: s.author,
      position: s.place.t,
      duration: s.place.d,
      finished: s.place.f === true,
      stamp: s.place.n,
      ended: !!s.ended,
    });
    const other = (state) => live.items
      .filter((s) => s.host !== who && Object.hasOwn(s.with, who) && s.with[who].s === state)
      .sort((a, b) => lastHeard(b) - lastHeard(a))
      .map((s) => ({ ...book(s), host: s.hostName, kept: s.with[who].k ?? null }));
    const mine = live.items.find((s) => s.host === who && !s.ended);
    return {
      hosting: mine
        ? { ...book(mine), people: Object.entries(mine.with).map(([id, m]) => ({ id, name: names[id]?.name || '', state: m.s })) }
        : null,
      following: other('joined'),
      asked: other('asked'),
    };
  }

  return {
    view: async (who, names) => view(await kept.read(), who, names),

    // Starts playing [item] for [to], or asks more people along when this
    // person is already playing that book for someone.
    start: (user, { item, title, author, position, duration, to }) => change((data) => {
      const at = now();
      let s = data.items.find((x) => x.host === user.folder && !x.ended && x.item === item);
      leaveOthers(data, user.folder, at, s);
      if (!s) {
        s = {
          id: `${at.toString(36)}-${randomBytes(6).toString('hex')}`,
          item, title, author,
          host: user.folder,
          hostName: user.name,
          at,
          from: position,
          place: { t: position, d: duration, at, n: 1 },
          ended: 0,
          with: {},
        };
        data.items.push(s);
        if (data.items.length > MAX_TOGETHER) data.items.splice(0, data.items.length - MAX_TOGETHER);
      }
      for (const who of to) {
        if (!Object.hasOwn(s.with, who) || s.with[who].s !== 'joined') s.with[who] = { s: 'asked' };
      }
    }),

    // Where the person playing has got to. False when it is no longer going.
    place: (user, { id, position, duration, finished }) => change((data) => {
      const at = now();
      const s = data.items.find((x) => x.id === id && x.host === user.folder && !x.ended);
      if (!s) return false;
      s.place = { t: position, d: duration || s.place.d, at, n: s.place.n + 1, ...(finished ? { f: true } : {}) };
      if (finished) end(s, at);
      return true;
    }),

    stop: (user, id) => change((data) => {
      const s = data.items.find((x) => x.id === id && x.host === user.folder);
      if (s) end(s, now());
      return !!s;
    }),

    // Yes, no, or having had enough. False when it is gone or was never
    // theirs to answer.
    answer: (user, { id, join }) => change((data) => {
      const s = data.items.find((x) => x.id === id && Object.hasOwn(x.with, user.folder));
      if (!s) return false;
      if (join) {
        leaveOthers(data, user.folder, now(), s);
        if (s.with[user.folder].s !== 'joined') s.with[user.folder] = { s: 'joined' };
      } else if (s.ended) {
        delete s.with[user.folder];
      } else {
        s.with[user.folder] = { s: s.with[user.folder].s === 'asked' ? 'no' : 'left' };
      }
      return true;
    }),

    // The follower's app wrote [position] to their account for the place
    // stamped [stamp]. Once it is over and they have the last one, they are
    // done.
    caughtUp: (user, { id, position, stamp }) => change((data) => {
      const s = data.items.find((x) => x.id === id && Object.hasOwn(x.with, user.folder));
      if (!s || s.with[user.folder].s !== 'joined') return false;
      s.with[user.folder].k = position;
      if (s.ended && stamp === s.place.n) delete s.with[user.folder];
      return true;
    }),
  };
}

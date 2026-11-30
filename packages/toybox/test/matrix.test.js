/** @file The Matrix vat's narrowing, in one process: liveslots over an in-memory vatstore, its WebApp over a fake homeserver. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { makeLiveslots } from '../src/vat/liveslots.js';
import { makeFetchDevice } from '../src/devices/fetch.js';
import { buildRootObject as buildWebApp } from '../examples/webapp.js';
import { buildRootObject as buildMatrix } from '../examples/matrix.js';
import { makeMemoryVatstore as makeKv } from './memory-vatstore.js';
import { hashes } from '../src/hashes.js';
import { assert as endoAssert, Fail, q } from '@endo/errors';

/** @import { Remote, SqlDatabase } from '../src/types.js' */
/** @import { Vatstore } from '../src/vat/types.js' */
/** @import { Message } from '../examples/matrix.js' */

/** A db for vats that use none. */
const noDb = /** @type {SqlDatabase} */ (
  harden({
    exec: () => {
      throw Error('no db here');
    },
    transaction: () => {
      throw Error('no db here');
    },
    prepare: () => {
      throw Error('no db here');
    },
  })
);

const TOKEN = 'Bearer sekret';
const ME = '@bot:hs.example';

/**
 * A fake homeserver. The bot has joined rooms !a, !b, and space !s;
 * !s has children !a and !c, but the bot hasn't joined !c.
 */
const makeHomeserver = () => {
  const joined = ['!a:hs', '!b:hs', '!s:hs'];
  /** @type {Record<string, string[]>} children by space */
  const children = { '!s:hs': ['!a:hs', '!c:hs'] };
  /** @type {Record<string, any[]>} events by room, oldest first */
  const timeline = {};
  /** @type {Map<string, string>} event id by transaction id */
  const txns = new Map();
  /** @type {Record<string, unknown>} */
  const accountData = {};
  let ids = 0;
  /** @param {unknown} body @param {number} [status] */
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status });
  const notFound = () => json({ errcode: 'M_NOT_FOUND' }, 404);

  /** @param {Request} request */
  const site = async request => {
    const url = new URL(request.url);
    if (url.host !== 'hs.example')
      return new Response('egress refused', { status: 403 });
    if (request.headers.get('authorization') !== TOKEN)
      return json({ errcode: 'M_UNKNOWN_TOKEN' }, 401);
    const path = url.pathname
      .replace(/^\/_matrix\/client\//, '')
      .split('/')
      .map(decodeURIComponent);
    const [version, top, ...rest] = path;
    const q = url.searchParams;
    if (top === 'account' && rest[0] === 'whoami') return json({ user_id: ME });
    if (top === 'joined_rooms') return json({ joined_rooms: joined });
    if (top === 'createRoom') {
      const body = await request.json();
      assert.equal(body.is_direct, true);
      ids += 1;
      const roomId = `!dm${ids}:hs`;
      joined.push(roomId);
      return json({ room_id: roomId });
    }
    if (top === 'user' && rest[0] === ME && rest[1] === 'account_data') {
      if (request.method === 'PUT') {
        accountData[rest[2]] = await request.json();
        return json({});
      }
      return rest[2] in accountData ? json(accountData[rest[2]]) : notFound();
    }
    if (top !== 'rooms') return notFound();
    const [roomId, what, ...more] = rest;
    const events = (timeline[roomId] ??= []);
    if (version === 'v1' && what === 'relations') {
      const [rootId, relType] = more;
      const replies = events.filter(
        e =>
          e.content['m.relates_to']?.rel_type === relType &&
          e.content['m.relates_to']?.event_id === rootId,
      );
      return json({ chunk: replies.slice(-Number(q.get('limit'))).reverse() });
    }
    if (what === 'state' && more[0] === 'm.space.child') {
      return (children[roomId] ?? []).includes(more[1])
        ? json({ via: ['hs.example'] })
        : notFound();
    }
    if (what === 'context') {
      const at = events.findIndex(e => e.event_id === more[0]);
      return at < 0 ? notFound() : json({ end: `t${at + 1}` });
    }
    if (what === 'event') {
      const ev = events.find(e => e.event_id === more[0]);
      return ev ? json(ev) : notFound();
    }
    if (what === 'send' && request.method === 'PUT') {
      const [type, txn] = more;
      const seen = txns.get(txn);
      if (seen) return json({ event_id: seen });
      ids += 1;
      const ev = {
        event_id: `$e${ids}`,
        room_id: roomId,
        type,
        sender: ME,
        origin_server_ts: Date.UTC(2026, 10, 30),
        content: await request.json(),
      };
      events.push(ev);
      txns.set(txn, ev.event_id);
      return json({ event_id: ev.event_id });
    }
    if (what === 'messages') {
      const limit = Number(q.get('limit'));
      if (q.get('dir') === 'b') {
        return json({
          chunk: events.slice(-limit).reverse(),
          start: `t${events.length}`,
          end: `t${Math.max(0, events.length - limit)}`,
        });
      }
      const from = Number(q.get('from')?.slice(1));
      const chunk = events.slice(from, from + limit);
      return json({
        chunk,
        start: `t${from}`,
        ...(chunk.length ? { end: `t${from + chunk.length}` } : {}),
      });
    }
    return notFound();
  };
  return { site, timeline, accountData };
};

/**
 * A timer whose wakeups come when the test says: `sleeping()` resolves
 * once a wakeup is set, and `tick()` wakes every one set so far.
 */
const makeManualTimer = () => {
  /** @type {Remote[]} */
  const due = [];
  /** @type {PromiseWithResolvers<void>} */
  let armed = Promise.withResolvers();
  const timer = Far('timer', {
    now: () => 0,
    /** @param {number} _at @param {Remote} handler */
    wakeAt: (_at, handler) => {
      due.push(handler);
      armed.resolve();
    },
  });
  const tick = async () => {
    await armed.promise;
    armed = Promise.withResolvers();
    for (const handler of due.splice(0)) await E(handler).wake(0);
  };
  return { timer, tick, sleeping: () => armed.promise };
};

/**
 * One incarnation of a webapp vat and a Matrix vat on `kv`, the Matrix
 * vat's API a WebApp for `hs.example` with the bot's token.
 *
 * @param {Vatstore} kv
 * @param {(request: Request) => Promise<Response>} site
 * @param {Remote} [timer]
 */
const incarnate = async (kv, site, timer) => {
  const send = () => Promise.reject(Error('this vat imports nothing'));
  const ls = makeLiveslots({ send, kv });
  const { zone } = ls;
  assert.ok(zone);
  const endowment = () => {
    throw Error('no endowments here');
  };
  const powers = harden({
    E,
    Far,
    M,
    zone,
    hashes,
    stdlib: harden({ assert: endoAssert, Fail, q, E, Far, M, hashes }),
    db: noDb,
    endowment,
  });
  /** @type {Remote} */
  const maker = buildWebApp(powers, { egress: makeFetchDevice(site) });
  const api = await E(maker).makeWebApp('https://hs.example/_matrix/client/', {
    authorization: TOKEN,
    'content-type': 'application/json',
  });
  /** @type {Remote} */
  const account = buildMatrix(powers, { api, timer });
  return { ls, account };
};

test('a space reaches its own joined rooms and no others', async () => {
  const { site } = makeHomeserver();
  const { account } = await incarnate(makeKv(), site);
  const space = await E(account).space('!s:hs');
  const a = await E(space).room('!a:hs');
  assert.deepEqual(await E(a).describe(), { room: '!a:hs' });
  await assert.rejects(
    E(space).room('!b:hs'),
    /^Error: room: !b:hs is not in this space$/,
  );
  await assert.rejects(
    E(space).room('!c:hs'),
    /^Error: !c:hs: not a room this account is in$/,
  );
  await assert.rejects(E(space).room('!../../x'), /not a Matrix room id/);
  await assert.rejects(E(account).room('#alias:hs'), /not a Matrix room id/);
});

test('send is an m.notice; read answers what is new since', async () => {
  const { site, timeline } = makeHomeserver();
  const { account } = await incarnate(makeKv(), site);
  const a = await E(account).room('!a:hs');
  await E(a).send('hello');
  assert.deepEqual(timeline['!a:hs'][0].content, {
    msgtype: 'm.notice',
    body: 'hello',
  });
  const { messages, next } = await E(a).read();
  assert.deepEqual(
    messages.map((/** @type {Message} */ m) => [
      m.text,
      m.from.id,
      m.from.bot,
      m.at,
    ]),
    [['hello', ME, true, '2026-11-30T00:00:00.000Z']],
  );
  await E(a).send('two');
  await E(a).send('three');
  const later = await E(a).read({ since: next });
  assert.deepEqual(
    later.messages.map((/** @type {Message} */ m) => m.text),
    ['two', 'three'],
  );
  assert.deepEqual(await E(a).read({ since: later.next }), {
    messages: [],
    next: later.next,
  });
});

test("a thread is rooted in its room's event, and replies in the thread", async () => {
  const { site, timeline } = makeHomeserver();
  const { account } = await incarnate(makeKv(), site);
  const a = await E(account).room('!a:hs');
  const root = await E(a).send('topic');
  const thread = await E(a).thread(root);
  assert.deepEqual(await E(thread).describe(), { room: '!a:hs', thread: root });
  const reply = await E(thread).send('a reply');
  const ev = timeline['!a:hs'].find(e => e.event_id === reply);
  assert.equal(ev.content['m.relates_to'].rel_type, 'm.thread');
  assert.equal(ev.content['m.relates_to'].event_id, root);
  const { messages, next } = await E(thread).read();
  assert.deepEqual(
    messages.map((/** @type {Message} */ m) => m.text),
    ['a reply'],
  );
  await E(thread).send('another');
  assert.deepEqual(
    (await E(thread).read({ since: next })).messages.map(
      (/** @type {Message} */ m) => m.text,
    ),
    ['another'],
  );
  // a reply roots no thread, and another room's event isn't this room's
  await assert.rejects(E(a).thread(reply), /is in a thread; it roots none/);
  const b = await E(account).room('!b:hs');
  await assert.rejects(E(b).thread(root), /^Error: 404 on /);
});

test('readOnly() can read and nothing else', async () => {
  const { site } = makeHomeserver();
  const { account } = await incarnate(makeKv(), site);
  const a = await E(account).room('!a:hs');
  const root = await E(a).send('hi');
  const reader = await E(a).readOnly();
  assert.deepEqual(
    (await E(reader).read()).messages.map((/** @type {Message} */ m) => m.text),
    ['hi'],
  );
  await assert.rejects(E(reader).send('no'), /send/);
  const threadReader = await E(E(a).thread(root)).readOnly();
  await assert.rejects(E(threadReader).send('no'), /send/);
});

test('dm() finds the m.direct room, or makes one and lists it', async () => {
  const { site, accountData } = makeHomeserver();
  const { account } = await incarnate(makeKv(), site);
  const first = await E(account).dm('@alice:hs');
  const { room } = await E(first).describe();
  assert.deepEqual(accountData['m.direct'], { '@alice:hs': [room] });
  const again = await E(account).dm('@alice:hs');
  assert.deepEqual(await E(again).describe(), { room });
  await assert.rejects(E(account).dm('alice'), /not a Matrix user id/);
});

test('a room facet is durable, and transaction ids stay unique across incarnations', async () => {
  const kv = makeKv();
  const { site, timeline } = makeHomeserver();
  const first = await incarnate(kv, site);
  const a = await E(first.account).room('!a:hs');
  await E(a).send('one');
  const [vref] = first.ls.serialize(a).slots;

  const second = await incarnate(kv, site);
  const revived = second.ls.slotToVal(vref);
  await E(revived).send('two');
  // a reused transaction id would have answered the first event again
  assert.deepEqual(
    timeline['!a:hs'].map(e => e.content.body),
    ['one', 'two'],
  );
});

test('followMessages yields each message, then waits on the timer for more', async () => {
  const { site } = makeHomeserver();
  const { timer, tick, sleeping } = makeManualTimer();
  const { account } = await incarnate(makeKv(), site, timer);
  const a = await E(account).room('!a:hs');
  const first = await E(a).send('one');
  await E(a).send('two');
  const it = await E(E(a).readOnly()).followMessages({ since: first });
  assert.equal((await E(it).next()).value.text, 'two');
  const pending = E(it).next();
  await sleeping();
  await E(a).send('three');
  await tick();
  assert.deepEqual(
    [(await pending).value.text, (await pending).done],
    ['three', false],
  );
  const root = await E(a).send('topic');
  const thread = await E(a).thread(root);
  await E(thread).send('in the thread');
  const replies = await E(thread).followMessages();
  const reply = E(replies).next();
  assert.equal((await reply).value.text, 'in the thread');
});

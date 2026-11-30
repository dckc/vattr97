/** @file The Discord vat's narrowing, in one process: liveslots over an in-memory vatstore, its WebApp over a fake Discord. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { makeLiveslots } from '../src/vat/liveslots.js';
import { makeFetchDevice } from '../src/devices/fetch.js';
import { buildRootObject as buildWebApp } from '../examples/webapp.js';
import { buildRootObject as buildDiscord } from '../examples/discord.js';
import { makeMemoryVatstore as makeKv } from './memory-vatstore.js';
import { hashes } from '../src/hashes.js';
import { assert as endoAssert, Fail, q } from '@endo/errors';

/** @import { Remote, SqlDatabase } from '../src/types.js' */
/** @import { Vatstore } from '../src/vat/types.js' */
/** @import { Message } from '../examples/discord.js' */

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

const TOKEN = 'Bot sekret';

/**
 * A fake Discord: guild 1 has text channels 11 and 12, a category 10,
 * and thread 111 under 11; guild 2 has channel 21. A DM with user 9 is
 * channel 90.
 */
const makeDiscord = () => {
  /** @type {Record<string, { id: string, type: number, guild_id?: string, parent_id?: string, name?: string }>} */
  const channels = {
    10: { id: '10', type: 4, guild_id: '1', name: 'cat' },
    11: { id: '11', type: 0, guild_id: '1', parent_id: '10', name: 'general' },
    12: { id: '12', type: 0, guild_id: '1', name: 'random' },
    111: { id: '111', type: 11, guild_id: '1', parent_id: '11', name: 'topic' },
    21: { id: '21', type: 0, guild_id: '2', name: 'elsewhere' },
  };
  const guilds = ['1', '2'];
  /** @type {Record<string, any[]>} messages by channel, oldest first */
  const posted = {};
  /** @type {any[]} what was POSTed to messages, as sent */
  const sent = [];
  let ids = 1000;
  /** @param {unknown} body @param {number} [status] */
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status });

  /** @param {Request} request */
  const site = async request => {
    const url = new URL(request.url);
    if (url.host !== 'discord.example')
      return new Response('egress refused', { status: 403 });
    if (request.headers.get('authorization') !== TOKEN)
      return json({ message: '401: Unauthorized' }, 401);
    const path = url.pathname.replace(/^\/api\/v10\//, '').split('/');
    const notFound = json({ message: 'Unknown' }, 404);
    if (path[0] === 'guilds') {
      if (!guilds.includes(path[1])) return notFound;
      if (path.length === 2) return json({ id: path[1] });
      if (path[2] === 'channels')
        return json(
          Object.values(channels).filter(c => c.guild_id === path[1]),
        );
      return notFound;
    }
    if (path[0] === 'users' && path[1] === '@me' && path[2] === 'channels') {
      const { recipient_id: to } = await request.json();
      const id = `9${to}`;
      channels[id] ??= { id, type: 1 };
      return json(channels[id]);
    }
    if (path[0] === 'channels') {
      const ch = channels[path[1]];
      if (!ch) return notFound;
      if (path.length === 2) return json(ch);
      if (path[2] !== 'messages') return notFound;
      const here = (posted[ch.id] ??= []);
      if (request.method === 'POST') {
        const body = await request.json();
        sent.push(body);
        ids += 1;
        const msg = {
          id: `${ids}`,
          content: body.content,
          timestamp: '2026-11-30T00:00:00.000Z',
          author: { id: '7', username: 'toybot', bot: true },
        };
        here.push(msg);
        return json(msg);
      }
      const after = url.searchParams.get('after');
      const limit = Number(url.searchParams.get('limit'));
      const newer = here.filter(m => !after || BigInt(m.id) > BigInt(after));
      return json(newer.slice(-limit).reverse());
    }
    return notFound;
  };
  return { site, sent, posted };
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
 * One incarnation of a webapp vat and a Discord vat on `kv`, the Discord
 * vat's API a WebApp for `discord.example` with the bot's token.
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
  const api = await E(maker).makeWebApp('https://discord.example/api/v10/', {
    authorization: TOKEN,
    'content-type': 'application/json',
  });
  /** @type {Remote} */
  const bot = buildDiscord(powers, { api, timer });
  return { ls, bot };
};

test('a guild reaches its own channels and no others', async () => {
  const { site } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const guild = await E(bot).guild('1');
  assert.deepEqual(
    (await E(guild).channels()).map(
      (/** @type {{ name: string }} */ c) => c.name,
    ),
    ['cat', 'general', 'random', 'topic'],
  );
  const general = await E(guild).channel('11');
  assert.deepEqual(await E(general).describe(), { channel: '11', guild: '1' });
  await assert.rejects(
    E(guild).channel('21'),
    /^Error: channel: 21 is not in this guild$/,
  );
  await assert.rejects(E(guild).channel('../users/@me'), /not a Discord id/);
  await assert.rejects(E(bot).guild('3'), /^Error: 404 on /);
});

test('a channel reaches its own threads and no others', async () => {
  const { site } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const guild = await E(bot).guild('1');
  const general = await E(guild).channel('11');
  const topic = await E(general).thread('111');
  assert.deepEqual(await E(topic).describe(), { channel: '111', guild: '1' });
  const random = await E(guild).channel('12');
  await assert.rejects(
    E(random).thread('111'),
    /^Error: thread: 111 is not a thread of this channel$/,
  );
  // a channel in a category is the category's child, but not its thread
  const cat = await E(guild).channel('10');
  await assert.rejects(E(cat).thread('11'), /not a thread of this channel/);
});

test('send mentions no one; read answers what is new since', async () => {
  const { site, sent } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const general = await E(E(bot).guild('1')).channel('11');
  const first = await E(general).send('hello @everyone');
  assert.deepEqual(sent.at(-1), {
    content: 'hello @everyone',
    allowed_mentions: { parse: [] },
  });
  const { messages, next } = await E(general).read();
  assert.deepEqual(
    messages.map((/** @type {Message} */ m) => [
      m.text,
      m.from.name,
      m.from.bot,
    ]),
    [['hello @everyone', 'toybot', true]],
  );
  assert.equal(next, first);
  await E(general).send('two');
  await E(general).send('three');
  const later = await E(general).read({ since: next });
  assert.deepEqual(
    later.messages.map((/** @type {Message} */ m) => m.text),
    ['two', 'three'],
  );
  assert.deepEqual(await E(general).read({ since: later.next }), {
    messages: [],
    next: later.next,
  });
});

test('readOnly() can read and nothing else', async () => {
  const { site } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const general = await E(E(bot).guild('1')).channel('11');
  await E(general).send('hi');
  const reader = await E(general).readOnly();
  assert.deepEqual(
    (await E(reader).read()).messages.map((/** @type {Message} */ m) => m.text),
    ['hi'],
  );
  await assert.rejects(E(reader).send('no'), /send/);
  await assert.rejects(E(reader).thread('111'), /thread/);
});

test('a DM is a channel in no guild', async () => {
  const { site, posted } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const dm = await E(bot).dm('9');
  assert.deepEqual(await E(dm).describe(), { channel: '99', guild: null });
  await E(dm).send('psst');
  assert.equal(posted['99'][0].content, 'psst');
});

test('a channel facet is durable: the next incarnation revives it', async () => {
  const kv = makeKv();
  const { site } = makeDiscord();
  const first = await incarnate(kv, site);
  const general = await E(E(first.bot).guild('1')).channel('11');
  const reader = await E(general).readOnly();
  const vrefs = first.ls.serialize(harden([general, reader])).slots;

  const second = await incarnate(kv, site);
  const [g, r] = vrefs.map(v => second.ls.slotToVal(v));
  await E(g).send('still here');
  assert.deepEqual(
    (await E(r).read()).messages.map((/** @type {Message} */ m) => m.text),
    ['still here'],
  );
});

test('followMessages yields each message, then waits on the timer for more', async () => {
  const { site } = makeDiscord();
  const { timer, tick, sleeping } = makeManualTimer();
  const { bot } = await incarnate(makeKv(), site, timer);
  const general = await E(E(bot).guild('1')).channel('11');
  await E(general).send('one');
  await E(general).send('two');
  const it = await E(E(general).readOnly()).followMessages();
  assert.equal((await E(it).next()).value.text, 'one');
  assert.equal((await E(it).next()).value.text, 'two');
  const pending = E(it).next();
  await sleeping();
  await E(general).send('three');
  await tick();
  assert.deepEqual(
    [(await pending).value.text, (await pending).done],
    ['three', false],
  );
  assert.deepEqual(await E(it).return(), { value: undefined, done: true });
});

test('followMessages needs a timer only once it has to wait', async () => {
  const { site } = makeDiscord();
  const { bot } = await incarnate(makeKv(), site);
  const general = await E(E(bot).guild('1')).channel('11');
  await E(general).send('one');
  const it = await E(general).followMessages();
  assert.equal((await E(it).next()).value.text, 'one');
  await assert.rejects(
    E(it).next(),
    /^Error: followMessages: this vat has no timer$/,
  );
});

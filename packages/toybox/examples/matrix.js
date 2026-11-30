/**
 * Matrix, for a bot's account, as facets that narrow: the account reaches
 * a space, a DM, or any room it has joined; a space, only its own rooms; a
 * room, only its own threads. Each room or thread can `read` and `send`,
 * and gives out a `readOnly()` facet that can only read.
 *
 * Narrowing asks the homeserver: a room is the account's if it's among
 * `joined_rooms`, a space's if the space has an `m.space.child` state
 * event for it, and a thread is the room's if its root event is. A facet
 * holds WebApps narrowed to its own room's paths as well, so what it can't
 * name through its methods, it can't fetch either.
 *
 * A bot sends `m.notice`, which bots don't answer, so two bots can't loop.
 * Each send takes a transaction id from a durable counter, so this vat
 * should be the only client of its access token.
 *
 * `read({ since })` answers what's new since a message's event id.
 * `followMessages({ since })` answers an async iterator of messages, one
 * at a time, as endo's `followMessages` does; here it polls `read` on the
 * timer, but a `/sync` feed could answer the same iterator.
 *
 * @see https://spec.matrix.org/v1.16/client-server-api/
 */

/**
 * @import { BuildRootObject, MapStore, Remote } from '../src/types.js';
 */

/**
 * A message, as a facet answers it: data, not instructions.
 *
 * @typedef {{ id: string, from: { id: string, name: string, bot: boolean }, text: string, at: string }} Message
 */

/** The most messages one read asks for. */
const MAX_READ = 100;

/** Matrix ids by sigil: a room id, an event id, a user id. */
const SIGILS = /** @type {const} */ ({ room: '!', event: '$', user: '@' });

/**
 * `id`, checked to be a Matrix id of `kind`, encoded for a path.
 *
 * @param {keyof typeof SIGILS} kind
 * @param {string} id
 */
const segment = (kind, id) => {
  if (!id.startsWith(SIGILS[kind]) || id.length < 2 || /[\s/]/.test(id))
    throw Error(`${kind}: not a Matrix ${kind} id`);
  return encodeURIComponent(id);
};

/**
 * `ev` as a {@link Message}, if it's a message.
 *
 * @param {any} ev an event as the client-server API gives it
 * @returns {Message[]}
 */
const messagesOf = ev =>
  ev.type === 'm.room.message' && typeof ev.content?.body === 'string'
    ? [
        harden({
          id: ev.event_id,
          from: {
            id: ev.sender,
            name: ev.sender,
            bot: ev.content.msgtype === 'm.notice',
          },
          text: ev.content.body,
          at: new Date(ev.origin_server_ts).toISOString(),
        }),
      ]
    : [];

/**
 * What `p` answers, or `fallback` if the server said 404: what isn't
 * there, as against what failed.
 *
 * @template T, U
 * @param {Promise<T>} p
 * @param {U} fallback
 * @returns {Promise<T | U>}
 */
const unlessNotFound = (p, fallback) =>
  p.catch(err => {
    if (/^404 /.test(err?.message)) return fallback;
    throw err;
  });

/** @param {number} limit */
const clamp = limit => Math.min(Math.max(1, Math.floor(limit)), MAX_READ);

/** How often a follower polls, in milliseconds, unless it asks otherwise. */
const EVERY = 5000;

/** @type {BuildRootObject<{ api: Remote, timer?: Remote }>} */
export const buildRootObject = ({ E, Far, M, zone }, { api, timer }) => {
  /** @param {Remote} app */
  const getJson = async app => JSON.parse(await E(app).get());
  /** @param {Remote} app @param {'post' | 'put'} method @param {unknown} body */
  const sendJson = async (app, method, body) =>
    JSON.parse(await E(app)[method](JSON.stringify(body)));

  /** @type {MapStore<string, number>} */
  const txns = zone.mapStore('txns');
  /** A transaction id this vat hasn't used. */
  const nextTxn = () => {
    const n = txns.has('n') ? txns.get('n') + 1 : 1;
    if (txns.has('n')) txns.set('n', n);
    else txns.init('n', n);
    return `toybox.${n}`;
  };

  /**
   * Send `content` as an `m.room.message` in a room.
   *
   * @param {Remote} room the room's WebApp, `v3/rooms/<id>/`
   * @param {Record<string, unknown>} content
   * @returns {Promise<string>} the event's id
   */
  const sendMessage = async (room, content) => {
    const path = `send/m.room.message/${nextTxn()}`;
    const { event_id: id } = await sendJson(
      E(room).pathjoin(path),
      'put',
      content,
    );
    return id;
  };

  const ReadOptions = M.splitRecord(
    {},
    { since: M.string(), limit: M.number() },
  );
  const Read = M.callWhen().optional(ReadOptions).returns(M.record());
  const Follow = M.call()
    .optional(M.splitRecord({}, { since: M.string(), every: M.number() }))
    .returns(M.remotable('MessageIterator'));

  /** Resolves once `ms` have passed on the timer. @param {number} ms */
  const sleep = async ms => {
    if (!timer) throw Error('followMessages: this vat has no timer');
    /** @type {PromiseWithResolvers<void>} */
    const woken = Promise.withResolvers();
    const at = (await E(timer).now()) + ms;
    await E(timer).wakeAt(at, Far('wakeup', { wake: () => woken.resolve() }));
    return woken.promise;
  };

  /**
   * Messages after `since`, one at a time, from `read`, polled every
   * `every` milliseconds while there are none. The iterator lasts as long
   * as this incarnation; to go on after a restart, follow again from the
   * last message's id.
   *
   * @param {{ read: (opts: { since?: string }) => Promise<{ messages: Message[], next?: string }> }} reader
   * @param {{ since?: string, every?: number }} [opts]
   */
  const follow = (reader, { since, every = EVERY } = {}) => {
    const pause = Math.max(1000, Math.floor(every));
    let cursor = since;
    /** @type {Message[]} */
    const ready = [];
    /** One step at a time, so concurrent `next()`s don't read twice. */
    let turn = Promise.resolve();
    const step = async () => {
      while (!ready.length) {
        const { messages, next } = await reader.read({
          ...(cursor === undefined ? {} : { since: cursor }),
        });
        ready.push(...messages);
        cursor = next;
        if (!ready.length) await sleep(pause);
      }
      return harden({ value: ready.shift(), done: false });
    };
    return Far('MessageIterator', {
      next() {
        const result = turn.then(step);
        turn = result.then(
          () => {},
          () => {},
        );
        return result;
      },
      return: () => harden({ value: undefined, done: true }),
    });
  };

  const makeRoomKit = zone.exoClassKit(
    'MatrixRoom',
    {
      full: M.interface('MatrixRoom', {
        read: Read,
        followMessages: Follow,
        send: M.callWhen(M.string()).returns(M.string()),
        thread: M.callWhen(M.string()).returns(M.remotable('MatrixThread')),
        readOnly: M.call().returns(M.remotable('MatrixRoom reader')),
        describe: M.call().returns(M.record()),
      }),
      reader: M.interface('MatrixRoom reader', {
        read: Read,
        followMessages: Follow,
      }),
    },
    /**
     * @param {string} id
     * @param {Remote} room `v3/rooms/<id>/`
     * @param {Remote} relations `v1/rooms/<id>/relations/`
     */
    (id, room, relations) => ({ id, room, relations }),
    {
      full: {
        /** @param {{ since?: string, limit?: number }} [opts] */
        read(opts) {
          return this.facets.reader.read(opts);
        },
        /** @param {{ since?: string, every?: number }} [opts] */
        followMessages(opts) {
          return follow(this.facets.reader, opts);
        },
        /** @param {string} text */
        send(text) {
          return sendMessage(this.state.room, {
            msgtype: 'm.notice',
            body: text,
          });
        },
        /**
         * The thread rooted at one of this room's events.
         *
         * @param {string} rootId
         */
        async thread(rootId) {
          const { id, room, relations } = this.state;
          const root = await getJson(
            E(room).pathjoin(`event/${segment('event', rootId)}`),
          );
          if (root.room_id !== undefined && root.room_id !== id)
            throw Error(`thread: ${rootId} is not in this room`);
          if (root.content?.['m.relates_to']?.rel_type === 'm.thread')
            throw Error(`thread: ${rootId} is in a thread; it roots none`);
          return makeThreadKit(id, rootId, room, relations).full;
        },
        readOnly() {
          return this.facets.reader;
        },
        describe() {
          return harden({ room: this.state.id });
        },
      },
      reader: {
        /**
         * Messages, oldest first: the latest `limit`, or those after the
         * event `since`. `next` is the `since` for what comes after.
         *
         * @param {{ since?: string, limit?: number }} [opts]
         */
        async read({ since, limit = 50 } = {}) {
          const { room } = this.state;
          const messages = E(room).pathjoin('messages');
          /** @type {Message[]} */
          let found;
          if (since === undefined) {
            const page = await getJson(
              E(messages).query({ dir: 'b', limit: clamp(limit) }),
            );
            found = [...page.chunk].reverse().flatMap(messagesOf);
          } else {
            // the position just after `since`, to read on from
            const { end } = await getJson(
              E(E(room).pathjoin(`context/${segment('event', since)}`)).query({
                limit: 0,
              }),
            );
            const page = await getJson(
              E(messages).query({ dir: 'f', from: end, limit: clamp(limit) }),
            );
            found = page.chunk.flatMap(messagesOf);
          }
          const next = found.at(-1)?.id ?? since;
          return harden({
            messages: found,
            ...(next === undefined ? {} : { next }),
          });
        },
        /** @param {{ since?: string, every?: number }} [opts] */
        followMessages(opts) {
          return follow(this.facets.reader, opts);
        },
      },
    },
  );

  const makeThreadKit = zone.exoClassKit(
    'MatrixThread',
    {
      full: M.interface('MatrixThread', {
        read: Read,
        followMessages: Follow,
        send: M.callWhen(M.string()).returns(M.string()),
        readOnly: M.call().returns(M.remotable('MatrixThread reader')),
        describe: M.call().returns(M.record()),
      }),
      reader: M.interface('MatrixThread reader', {
        read: Read,
        followMessages: Follow,
      }),
    },
    /**
     * @param {string} roomId
     * @param {string} rootId
     * @param {Remote} room
     * @param {Remote} relations
     */
    (roomId, rootId, room, relations) => ({ roomId, rootId, room, relations }),
    {
      full: {
        /** @param {{ since?: string, limit?: number }} [opts] */
        read(opts) {
          return this.facets.reader.read(opts);
        },
        /** @param {{ since?: string, every?: number }} [opts] */
        followMessages(opts) {
          return follow(this.facets.reader, opts);
        },
        /** @param {string} text */
        send(text) {
          const { room, rootId } = this.state;
          return sendMessage(room, {
            msgtype: 'm.notice',
            body: text,
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: rootId,
              is_falling_back: true,
              'm.in_reply_to': { event_id: rootId },
            },
          });
        },
        readOnly() {
          return this.facets.reader;
        },
        describe() {
          const { roomId, rootId } = this.state;
          return harden({ room: roomId, thread: rootId });
        },
      },
      reader: {
        /**
         * The thread's latest `limit` replies, oldest first, or those of
         * them after the event `since`. `next` is the newest reply's id.
         *
         * @param {{ since?: string, limit?: number }} [opts]
         */
        async read({ since, limit = 50 } = {}) {
          const { relations, rootId } = this.state;
          const page = await getJson(
            E(
              E(relations).pathjoin(`${segment('event', rootId)}/m.thread`),
            ).query({ dir: 'b', limit: clamp(limit) }),
          );
          /** @type {Message[]} */
          const all = [...page.chunk].reverse().flatMap(messagesOf);
          const after = all.findIndex(m => m.id === since);
          const messages = since === undefined ? all : all.slice(after + 1);
          const next = all.at(-1)?.id ?? since;
          return harden({ messages, ...(next === undefined ? {} : { next }) });
        },
        /** @param {{ since?: string, every?: number }} [opts] */
        followMessages(opts) {
          return follow(this.facets.reader, opts);
        },
      },
    },
  );

  /**
   * The full facet of a room, its WebApps narrowed to it.
   *
   * @param {string} id
   */
  const makeRoom = async id => {
    const seg = segment('room', id);
    const room = await E(api).pathjoin(`v3/rooms/${seg}/`);
    const relations = await E(api).pathjoin(`v1/rooms/${seg}/relations/`);
    return makeRoomKit(id, room, relations).full;
  };

  /** @param {string} id */
  const joined = async id => {
    /** @type {{ joined_rooms: string[] }} */
    const { joined_rooms: rooms } = await getJson(
      E(api).pathjoin('v3/joined_rooms'),
    );
    if (!rooms.includes(id))
      throw Error(`${id}: not a room this account is in`);
  };

  const makeSpace = zone.exoClass(
    'MatrixSpace',
    M.interface('MatrixSpace', {
      room: M.callWhen(M.string()).returns(M.remotable('MatrixRoom')),
      describe: M.call().returns(M.record()),
    }),
    /**
     * @param {string} id
     * @param {Remote} children `v3/rooms/<id>/state/m.space.child/`
     */
    (id, children) => ({ id, children }),
    {
      /**
       * One of the space's rooms.
       *
       * @param {string} id
       */
      async room(id) {
        const child = await unlessNotFound(
          getJson(E(this.state.children).pathjoin(segment('room', id))),
          {},
        );
        if (!Array.isArray(child.via))
          throw Error(`room: ${id} is not in this space`);
        await joined(id);
        return makeRoom(id);
      },
      describe() {
        return harden({ space: this.state.id });
      },
    },
  );

  return Far('matrixAccount', {
    /**
     * A space the account has joined.
     *
     * @param {string} id
     */
    async space(id) {
      const seg = segment('room', id);
      await joined(id);
      return makeSpace(
        id,
        await E(api).pathjoin(`v3/rooms/${seg}/state/m.space.child/`),
      );
    },
    /**
     * Any room the account has joined.
     *
     * @param {string} id
     */
    async room(id) {
      segment('room', id);
      await joined(id);
      return makeRoom(id);
    },
    /**
     * The account's DM with a user: a joined room `m.direct` lists for
     * them, or a new one, invited and listed.
     *
     * @param {string} userId
     */
    async dm(userId) {
      segment('user', userId);
      const { user_id: me } = await getJson(
        E(api).pathjoin('v3/account/whoami'),
      );
      const direct = E(api).pathjoin(
        `v3/user/${segment('user', me)}/account_data/m.direct`,
      );
      /** @type {Record<string, string[]>} */
      const listed = await unlessNotFound(getJson(direct), {});
      const { joined_rooms: rooms } = await getJson(
        E(api).pathjoin('v3/joined_rooms'),
      );
      const found = (listed[userId] ?? []).find(r => rooms.includes(r));
      if (found) return makeRoom(found);
      const { room_id: made } = await sendJson(
        E(api).pathjoin('v3/createRoom'),
        'post',
        { is_direct: true, preset: 'trusted_private_chat', invite: [userId] },
      );
      await sendJson(direct, 'put', {
        ...listed,
        [userId]: [...(listed[userId] ?? []), made],
      });
      return makeRoom(made);
    },
  });
};

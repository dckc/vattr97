/**
 * Discord, for a bot, as facets that narrow: the bot reaches a guild, a
 * DM, or any channel it can see; a guild, only its own channels; a
 * channel, only its own threads. Each channel or thread can `read` and
 * `send`, and gives out a `readOnly()` facet that can only read.
 *
 * Narrowing asks Discord: a channel is the guild's if Discord says its
 * `guild_id` is, a thread is the channel's if its `parent_id` is. A facet
 * holds WebApps narrowed to its own paths as well, so what it can't name
 * through its methods, it can't fetch either.
 *
 * What a bot sends mentions no one: `allowed_mentions` is empty, so a
 * holder of a channel can't ping `@everyone`, a role, or a user.
 *
 * `read({ since })` answers what's new since a message id, by REST.
 * `followMessages({ since })` answers an async iterator of messages, one
 * at a time, as endo's `followMessages` does; here it polls `read` on the
 * timer, but a gateway (websocket) feed could answer the same iterator.
 * In a guild, a bot reads message text only with the Message Content
 * intent turned on.
 *
 * @see https://discord.com/developers/docs/resources/channel
 * @see https://discord.com/developers/docs/resources/message
 */

/**
 * @import { BuildRootObject, Remote } from '../src/types.js';
 */

/**
 * A message, as a facet answers it: data, not instructions.
 *
 * @typedef {{ id: string, from: { id: string, name: string, bot: boolean }, text: string, at: string }} Message
 */

/** A channel or thread's state: its id, its guild's (`null` for a DM), and WebApps for `channels/<id>/` and `channels/`. @typedef {{ id: string, guildId: string | null, app: Remote, channels: Remote }} ChannelState */

/** Discord's thread channel types: announcement, public, and private threads. */
const THREAD_TYPES = [10, 11, 12];

/** The most messages one read asks for, as Discord allows. */
const MAX_READ = 100;

/** A Discord id: a snowflake, in decimal. */
const SNOWFLAKE = /^\d{1,20}$/;

/** @param {string} what @param {string} id */
const snowflake = (what, id) => {
  if (!SNOWFLAKE.test(id)) throw Error(`${what}: not a Discord id`);
  return id;
};

/**
 * `raw` as a {@link Message}.
 *
 * @param {any} raw a message as Discord's API gives it
 * @returns {Message}
 */
const messageOf = raw =>
  harden({
    id: raw.id,
    from: {
      id: raw.author.id,
      name: raw.author.global_name ?? raw.author.username,
      bot: !!raw.author.bot,
    },
    text: raw.content,
    at: raw.timestamp,
  });

/** @param {Message} a @param {Message} b */
const byId = (a, b) => {
  const [x, y] = [BigInt(a.id), BigInt(b.id)];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** How often a follower polls, in milliseconds, unless it asks otherwise. */
const EVERY = 5000;

/** @type {BuildRootObject<{ api: Remote, timer?: Remote }>} */
export const buildRootObject = ({ E, Far, M, zone }, { api, timer }) => {
  /** @param {Remote} app */
  const getJson = async app => JSON.parse(await E(app).get());
  /** @param {Remote} app @param {unknown} body */
  const postJson = async (app, body) =>
    JSON.parse(await E(app).post(JSON.stringify(body)));

  /** A WebApp for `channels/`, which the bot and each guild narrow from. */
  const allChannels = () => E(api).pathjoin('channels/');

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

  const makeChannelKit = zone.exoClassKit(
    'DiscordChannel',
    {
      full: M.interface('DiscordChannel', {
        read: Read,
        followMessages: Follow,
        send: M.callWhen(M.string()).returns(M.string()),
        thread: M.callWhen(M.string()).returns(M.remotable('DiscordChannel')),
        readOnly: M.call().returns(M.remotable('DiscordChannel reader')),
        describe: M.call().returns(M.record()),
      }),
      reader: M.interface('DiscordChannel reader', {
        read: Read,
        followMessages: Follow,
      }),
    },
    /**
     * @param {string} id
     * @param {string | null} guildId
     * @param {Remote} app
     * @param {Remote} channelsApp
     * @returns {ChannelState}
     */
    (id, guildId, app, channelsApp) => ({
      id,
      guildId,
      app,
      channels: channelsApp,
    }),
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
        /**
         * Send `text`, mentioning no one.
         *
         * @param {string} text
         * @returns {Promise<string>} the message's id
         */
        async send(text) {
          const sent = await postJson(E(this.state.app).pathjoin('messages'), {
            content: text,
            allowed_mentions: { parse: [] },
          });
          return sent.id;
        },
        /**
         * One of this channel's threads.
         *
         * @param {string} id
         */
        async thread(id) {
          const { guildId, channels: cs } = this.state;
          const th = await getJson(E(cs).pathjoin(snowflake('thread', id)));
          if (th.parent_id !== this.state.id || !THREAD_TYPES.includes(th.type))
            throw Error(`thread: ${id} is not a thread of this channel`);
          return makeChannel(id, guildId, cs);
        },
        readOnly() {
          return this.facets.reader;
        },
        /** What this facet is for: its channel and guild. */
        describe() {
          const { id, guildId } = this.state;
          return harden({ channel: id, guild: guildId });
        },
      },
      reader: {
        /**
         * Messages, oldest first: the latest `limit`, or those after
         * `since`. `next` is the `since` for what comes after these.
         *
         * @param {{ since?: string, limit?: number }} [opts]
         */
        async read({ since, limit = 50 } = {}) {
          const params = {
            limit: Math.min(Math.max(1, Math.floor(limit)), MAX_READ),
            ...(since === undefined
              ? {}
              : { after: snowflake('since', since) }),
          };
          /** @type {any[]} */
          const raw = await getJson(
            E(E(this.state.app).pathjoin('messages')).query(params),
          );
          const messages = raw.map(messageOf).sort(byId);
          const next = messages.length ? messages.at(-1)?.id : since;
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
   * The full facet of a channel or thread, its WebApps narrowed to it.
   *
   * @param {string} id
   * @param {string | null} guildId
   * @param {Remote} channelsApp
   */
  const makeChannel = async (id, guildId, channelsApp) =>
    makeChannelKit(
      id,
      guildId,
      await E(channelsApp).pathjoin(`${id}/`),
      channelsApp,
    ).full;

  const makeGuild = zone.exoClass(
    'DiscordGuild',
    M.interface('DiscordGuild', {
      channels: M.callWhen().returns(M.array()),
      channel: M.callWhen(M.string()).returns(M.remotable('DiscordChannel')),
      describe: M.call().returns(M.record()),
    }),
    /**
     * @param {string} id
     * @param {Remote} app `guilds/<id>/`
     * @param {Remote} channelsApp `channels/`
     */
    (id, app, channelsApp) => ({ id, app, channels: channelsApp }),
    {
      /** The guild's channels, as data: id, name, type, and parent. */
      async channels() {
        /** @type {any[]} */
        const raw = await getJson(E(this.state.app).pathjoin('channels'));
        return harden(
          raw.map(c => ({
            id: c.id,
            name: c.name,
            type: c.type,
            parent: c.parent_id ?? null,
          })),
        );
      },
      /**
       * One of the guild's channels, or threads.
       *
       * @param {string} id
       */
      async channel(id) {
        const { id: guildId, channels: cs } = this.state;
        const ch = await getJson(E(cs).pathjoin(snowflake('channel', id)));
        if (ch.guild_id !== guildId)
          throw Error(`channel: ${id} is not in this guild`);
        return makeChannel(id, guildId, cs);
      },
      describe() {
        return harden({ guild: this.state.id });
      },
    },
  );

  return Far('discordBot', {
    /**
     * A guild the bot is in.
     *
     * @param {string} id
     */
    async guild(id) {
      await getJson(E(api).pathjoin(`guilds/${snowflake('guild', id)}`));
      return makeGuild(
        id,
        await E(api).pathjoin(`guilds/${id}/`),
        await allChannels(),
      );
    },
    /**
     * Any channel or thread the bot can see.
     *
     * @param {string} id
     */
    async channel(id) {
      const cs = await allChannels();
      const ch = await getJson(E(cs).pathjoin(snowflake('channel', id)));
      return makeChannel(id, ch.guild_id ?? null, cs);
    },
    /**
     * The bot's DM with a user.
     *
     * @param {string} userId
     */
    async dm(userId) {
      const ch = await postJson(E(api).pathjoin('users/@me/channels'), {
        recipient_id: snowflake('dm', userId),
      });
      return makeChannel(ch.id, null, await allChannels());
    },
  });
};

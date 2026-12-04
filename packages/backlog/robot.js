/**
 * The backlog robot, as a Cap'n Web object: what the proxy (proxy.js), and
 * so the chat apps, can ask of it. It holds a planner and an executor
 * (host.js) and nothing else, and keeps plans by id until they're
 * approved, so nothing is done that the owner didn't see first.
 *
 *     propose(text)  → { id, summary, steps }   plans; nothing is done
 *     approve(id)    → { id, outcomes }         carries that plan out
 *     discard(id)    → { id }                   forgets it
 *     issues(query?) → [{ number, title, state, labels, url }]
 *     labels()       → [name]
 *
 * Plans live in this process, so a restart forgets the ones not yet
 * approved.
 */
import { RpcTarget, newHttpBatchRpcResponse } from 'capnweb';

/** @import { Remote } from '@vattr/toybox/src/types.js' */
/** @import { Plan } from './planner.js' */

/** The most plans it keeps waiting for approval; the oldest goes first. */
export const MAX_PENDING = 20;

/**
 * The robot app's HTTP handler: `robot` over Cap'n Web (HTTP batch) at
 * `/rpc`, for whoever shows `secret` as `authorization: Bearer <secret>`,
 * and nothing else. The proxy holds the secret; so a process on the host
 * can't skip the proxy and approve plans itself.
 *
 * @param {object} io
 * @param {Robot} io.robot
 * @param {string} io.secret
 * @returns {(request: Request) => Promise<Response>}
 */
export const makeAppHandler = ({ robot, secret }) => {
  if (!secret) throw Error('the robot app needs a secret');
  return async request => {
    if (new URL(request.url).pathname !== '/rpc')
      return new Response('not found', { status: 404 });
    if (request.headers.get('authorization') !== `Bearer ${secret}`)
      return new Response('unauthorized', { status: 401 });
    return newHttpBatchRpcResponse(request, robot);
  };
};

export class Robot extends RpcTarget {
  #E;
  #planner;
  #executor;
  #newId;
  /** @type {Map<string, Plan>} */
  #pending = new Map();

  /**
   * @param {object} powers
   * @param {(target: any) => any} powers.E
   * @param {Remote} powers.planner
   * @param {Remote} powers.executor
   * @param {() => string} powers.newId a fresh, unguessable id
   */
  constructor({ E, planner, executor, newId }) {
    super();
    this.#E = E;
    this.#planner = planner;
    this.#executor = executor;
    this.#newId = newId;
  }

  /** The repo's labels. @returns {Promise<string[]>} */
  async labels() {
    return [...(await this.#E(this.#executor).labels())];
  }

  /**
   * The repo's issues, newest first.
   *
   * @param {{ state?: 'open' | 'closed', labels?: string[] }} [query]
   */
  async issues(query = {}) {
    return structuredClone(await this.#E(this.#executor).list(query));
  }

  /**
   * A plan for `text`, kept under a new id until it's approved or
   * discarded. Nothing is done.
   *
   * @param {string} text what the owner writes
   */
  async propose(text) {
    if (typeof text !== 'string' || !text.trim())
      throw Error('propose: say what you want, as text');
    const labels = await this.#E(this.#executor).labels();
    /** @type {Plan} */
    const plan = await this.#E(this.#planner).propose(text, {
      labels: [...labels],
    });
    const id = this.#newId();
    this.#pending.set(id, plan);
    while (this.#pending.size > MAX_PENDING)
      this.#pending.delete(this.#pending.keys().next().value ?? '');
    return { id, ...structuredClone(plan) };
  }

  /**
   * Carry out the plan kept under `id`, and forget it.
   *
   * @param {string} id
   */
  async approve(id) {
    const plan = this.#pending.get(id);
    if (!plan) throw Error(`approve: no plan ${JSON.stringify(id)}`);
    // forgotten first, so it can't run twice
    this.#pending.delete(id);
    const outcomes = await this.#E(this.#executor).run(plan);
    return { id, outcomes: structuredClone(outcomes) };
  }

  /** Forget the plan kept under `id`. @param {string} id */
  async discard(id) {
    if (!this.#pending.delete(id))
      throw Error(`discard: no plan ${JSON.stringify(id)}`);
    return { id };
  }
}

/**
 * @file Kernel objects as Cap'n Web stubs, for a session on the admin
 * socket: a plain Cap'n Web client calls them as it would any stub, and
 * their arguments and answers are passables, mapped as
 * ./capnweb-passable.js says.
 *
 * A stub lasts as long as its session, as the session's vrefs do. The
 * session exports nothing: a stub of the client's own, as an argument, is
 * refused.
 *
 * Cap'n Web gives a stub of ours that comes back as an argument as a new
 * stub, not our target, and offers no way to ask which target it stands
 * for. So each target answers one more method, {@link REVEAL}, which
 * records its vref under a nonce in a table only this module reads; a
 * stub that records nothing is not ours. A client may call it too, but
 * can only reveal what it already holds.
 */
import { RpcPromise, RpcStub, RpcTarget } from 'capnweb';
import { encodeBase64 } from '@endo/base64';
import { Fail, X, makeError, q } from '@endo/errors';
import { makeMarshal } from '@endo/marshal';
import { Far } from '@endo/pass-style';
import {
  asCapnwebBuilder,
  decodeFromCapnweb,
  makeEncodeToCapnweb,
  makePassableBuilder,
} from './capnweb-passable.js';

/**
 * @import { Passable, RemotableObject } from '@endo/pass-style';
 * @import { CapnwebBuilder, CapnwebExpr } from './capnweb-expr.js';
 * @import { CapData, Vref } from './vat/types.js';
 */

const { fromEntries, getOwnPropertyNames, getPrototypeOf, hasOwn } = Object;
const { isArray } = Array;

/** The method a target answers to say which vref it stands for. */
export const REVEAL = '__toyboxReveal';

/** Prototypes of the typed arrays Cap'n Web marks by name. */
const TYPED = harden(
  /** @type {[string, object][]} */ ([
    ['Int8Array', Int8Array.prototype],
    ['Uint8ClampedArray', Uint8ClampedArray.prototype],
    ['Int16Array', Int16Array.prototype],
    ['Uint16Array', Uint16Array.prototype],
    ['Int32Array', Int32Array.prototype],
    ['Uint32Array', Uint32Array.prototype],
    ['BigInt64Array', BigInt64Array.prototype],
    ['BigUint64Array', BigUint64Array.prototype],
    ['Float32Array', Float32Array.prototype],
    ['Float64Array', Float64Array.prototype],
    ['DataView', DataView.prototype],
  ]),
);

/** @param {ArrayBufferView | ArrayBuffer} v */
const base64Of = v => {
  const bytes = ArrayBuffer.isView(v)
    ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
    : new Uint8Array(v);
  return encodeBase64(bytes).replace(/=+$/, '');
};

/** Bytes of unpadded base64. @param {string} b64 */
const bytesOf = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

/** Names Cap'n Web's deserializer drops from an object. @param {string} name */
const escapeName = name =>
  /^[!#]/.test(name) || name in Object.prototype || name === 'toJSON'
    ? `!${name}`
    : name;

/**
 * Stubs for one session's vrefs.
 *
 * @param {(vref: Vref, method: string, capdata: CapData) => Promise<CapData>} send the session's send, in its vrefs
 */
export const makeCapnwebStubs = send => {
  /** @type {Map<Vref, RemotableObject>} */
  const standIns = new Map();
  /** @type {WeakMap<object, Vref>} */
  const vrefOf = new WeakMap();
  /** @param {Vref} vref */
  const standInFor = vref => {
    let s = standIns.get(vref);
    if (!s) {
      s = Far(`vref ${vref}`, {});
      standIns.set(vref, s);
      vrefOf.set(s, vref);
    }
    return s;
  };
  const marshal = makeMarshal(
    v => vrefOf.get(v) ?? Fail`not a reference of this session: ${v}`,
    vref => standInFor(/** @type {Vref} */ (vref)),
    { serializeBodyFormat: 'smallcaps', errorTagging: 'off' },
  );

  /** @type {Map<number, Vref>} */
  const revealed = new Map();
  let nonces = 0;

  /** @type {Map<Vref, RpcTarget>} */
  const stubs = new Map();
  /**
   * The target a session's stub for `vref` calls. Each method sends to
   * `vref`; the answer comes back as Cap'n Web values.
   *
   * @param {Vref} vref
   */
  const stubFor = vref => {
    let target = stubs.get(vref);
    if (!target) {
      target = new Proxy(new RpcTarget(), {
        get: (_t, name) => {
          if (typeof name !== 'string' || name === 'then') return undefined;
          if (name === REVEAL)
            return (/** @type {number} */ nonce) =>
              void revealed.set(nonce, vref);
          return async (/** @type {unknown[]} */ ...args) => {
            const passable = await passableOf(args);
            const answer = await send(vref, name, marshal.toCapData(passable));
            return capnwebOf(marshal.fromCapData(answer));
          };
        },
      });
      stubs.set(vref, target);
    }
    return target;
  };

  /**
   * The vref a stub of ours stands for, by asking it.
   *
   * @param {RpcStub<any>} stub
   */
  const reveal = async stub => {
    const nonce = (nonces += 1);
    /** @type {unknown} */
    let refused;
    await /** @type {any} a stub's methods are what its target answers */ (stub)
      [REVEAL](nonce)
      .catch((/** @type {unknown} */ err) => {
        refused = err;
      });
    const vref = revealed.get(nonce);
    revealed.delete(nonce);
    if (vref) return vref;
    throw makeError(
      X`a session exports nothing: that stub isn't the kernel's`,
      TypeError,
      {
        cause:
          /** @type {Error | undefined} what the stub's call rejected with, if anything */ (
            refused
          ),
      },
    );
  };

  /**
   * A Cap'n Web value as an expression: what its serializer would write,
   * with a stub of ours as `["import", i]`, `refs[i]` its vref.
   *
   * @param {unknown} v
   * @param {Vref[]} refs
   * @returns {Promise<CapnwebExpr>}
   */
  const exprOf = async (v, refs) => {
    if (v instanceof RpcStub || v instanceof RpcPromise) {
      refs.push(await reveal(v));
      return ['import', refs.length - 1];
    }
    switch (typeof v) {
      case 'string':
      case 'boolean':
        return v;
      case 'number':
        if (Number.isNaN(v)) return ['nan'];
        if (v === Infinity) return ['inf'];
        if (v === -Infinity) return ['-inf'];
        return v;
      case 'undefined':
        return ['undefined'];
      case 'bigint':
        return ['bigint', String(v)];
      case 'object':
        break;
      default:
        throw Fail`not passable over this session: ${q(typeof v)}`;
    }
    if (v === null) return null;
    /** @param {unknown} x */
    const recur = x => exprOf(x, refs);
    if (isArray(v)) return [await Promise.all(v.map(recur))];
    const proto = getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const obj = /** @type {Record<string, unknown>} */ (v);
      const names = getOwnPropertyNames(obj);
      const parts = await Promise.all(names.map(n => recur(obj[n])));
      return fromEntries(names.map((n, i) => [n, parts[i]]));
    }
    if (v instanceof Date) {
      const t = v.getTime();
      return ['date', Number.isNaN(t) ? null : t];
    }
    if (v instanceof URL) return ['url', v.href];
    if (v instanceof Headers) return ['headers', [...v]];
    if (proto === Uint8Array.prototype)
      return ['bytes', base64Of(/** @type {Uint8Array} */ (v))];
    if (proto === ArrayBuffer.prototype)
      return ['bytes', base64Of(/** @type {ArrayBuffer} */ (v)), 'ArrayBuffer'];
    const typed = TYPED.find(([, p]) => p === proto);
    if (typed)
      return ['bytes', base64Of(/** @type {ArrayBufferView} */ (v)), typed[0]];
    if (v instanceof Error) {
      const err = /** @type {Error & Record<string, unknown>} */ (v);
      const names = getOwnPropertyNames(err).filter(
        n => !['name', 'message', 'stack'].includes(n),
      );
      const parts = await Promise.all(names.map(n => recur(err[n])));
      const head = ['error', err.name, err.message];
      return names.length
        ? [...head, null, fromEntries(names.map((n, i) => [n, parts[i]]))]
        : head;
    }
    throw Fail`not passable over this session yet: ${v}`;
  };

  /**
   * Arguments from the client, as a passable list.
   *
   * @param {unknown[]} args
   * @returns {Promise<Passable[]>}
   */
  const passableOf = async args => {
    /** @type {Vref[]} */
    const refs = [];
    const expr = await exprOf(args, refs);
    const P = asCapnwebBuilder(
      makePassableBuilder({ makeImport: i => standInFor(refs[i]) }),
    );
    return /** @type {Passable[]} */ (decodeFromCapnweb(expr, P));
  };

  /** @type {Vref[]} */
  let outgoing = [];
  const encode = makeEncodeToCapnweb({
    encodeRemotable: r => {
      const vref = vrefOf.get(r) ?? Fail`not a reference of this session: ${r}`;
      outgoing.push(vref);
      return ['export', outgoing.length - 1];
    },
  });

  /**
   * Cap'n Web's own values, as its serializer takes them: a reference as
   * our stub, a tagged as Cap'n Web's own type where it has one.
   *
   * @type {CapnwebBuilder<unknown>}
   */
  const native = {
    makePromise: id => Fail`no promises from the kernel yet: ${q(id)}`,
    makeImport: id => Fail`the client exports nothing: ${q(id)}`,
    makePipeline: id => Fail`no pipelines from the kernel: ${q(id)}`,
    makeRemap: id => Fail`no remaps from the kernel: ${q(id)}`,
    makeReadable: id => Fail`no streams from the kernel yet: ${q(id)}`,
    makeWritable: id => Fail`no streams from the kernel yet: ${q(id)}`,
    makePrimitive: v => v,
    makeList: items => items,
    makeRecord: pairs => fromEntries(pairs.map(([n, v]) => [escapeName(n), v])),
    makeTagged: (tag, payload) => ({ '#tag': tag, payload }),
    makeSymbol: name => ({ '#symbol': name }),
    makeBytes: (b64, container) => {
      const bytes = bytesOf(b64);
      if (container === undefined) return bytes;
      if (container === 'ArrayBuffer') return bytes.buffer;
      const Ctor =
        /** @type {any} a typed array's or DataView's constructor */ (
          globalThis
        )[container];
      return new Ctor(bytes.buffer);
    },
    makeDate: ms => new Date(ms ?? NaN),
    makeUrl: href => new URL(href),
    makeHeaders: pairs =>
      new Headers(/** @type {[string, string][]} */ (pairs)),
    makeRequest: (url, init) => new Request(url, fromEntries(init)),
    makeResponse: (body, init) =>
      new Response(/** @type {BodyInit | null} */ (body), fromEntries(init)),
    makeBlob: () => Fail`a blob's content is a stream: not yet`,
    makeError: (name, message, _stack, props) => {
      const err = /** @type {Error & Record<string, unknown>} */ (
        Error(message)
      );
      err.name = name;
      for (const [n, v] of props) err[n] = v;
      return err;
    },
    makeExport: i => stubFor(outgoing[i]),
  };

  /** @param {Passable} passable */
  const capnwebOf = passable => {
    outgoing = [];
    return decodeFromCapnweb(encode(passable), native);
  };

  return harden({
    /** The stub for one of the session's vrefs. @param {Vref} vref */
    stubFor,
  });
};

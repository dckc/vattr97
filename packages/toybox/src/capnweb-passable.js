/**
 * @file Passables in Cap'n Web's serialization, and back, with nothing
 * lost either way.
 *
 * Cap'n Web sorts a value by its prototype. A `Far` object's prototype
 * holds its `Symbol.toStringTag`, so Cap'n Web's own `serialize` refuses
 * it as "unsupported". Its types are a closed set, with no way to add
 * one: its deserializer throws on any tag it doesn't know. So each side's
 * types without a counterpart are mapped by convention:
 *
 * | Passable | Cap'n Web |
 * | :--- | :--- |
 * | `null`, boolean, string, finite number | itself (`-0` as `0`) |
 * | `NaN`, `Infinity`, `-Infinity` | `["nan"]`, `["inf"]`, `["-inf"]` |
 * | `undefined` | `["undefined"]` |
 * | bigint | `["bigint", digits]` |
 * | copyArray | `[[...items]]` |
 * | copyRecord | an object, some names escaped (below) |
 * | byteArray | `["bytes", base64]` |
 * | error | `["error", name, message]`, with `cause` and `errors` as props |
 * | tagged `Date`, `URL`, `Headers` | `["date", ms]`, `["url", href]`, `["headers", pairs]` |
 * | tagged `Int16Array` etc., of a byteArray | `["bytes", base64, "Int16Array"]` |
 * | tagged `Request`, `Response`, `Blob` | `["request", url, init]`, `["response", body, init]`, `["blob", type, content]` |
 * | tagged `Error`, for an error with other props | `["error", name, message, null, props]` |
 * | any other tagged | `{"#tag": tag, "payload": payload}` |
 * | symbol | `{"#symbol": name}`, its passable name |
 * | remotable, promise | `["export", id]`, `["promise", id]`, ...: the session's to choose |
 *
 * A record's name is escaped with `!` if it starts with `!` or `#`, or
 * if Cap'n Web's deserializer would drop it (`toString`, `toJSON`, and
 * the rest of `Object.prototype`'s). A stack is not sent, and a received
 * one is dropped, as marshal does.
 *
 * Decoding follows the builder pattern of "Safe Serialization Under
 * Mutual Suspicion": a recognizer walks the encoding and calls a
 * builder, which decides what to make. {@link asCapnwebBuilder} maps
 * Cap'n Web's kinds onto a {@link PassableBuilder}'s, as the table says;
 * {@link makePassableBuilder} makes passables, and {@link justinBuilder}
 * Justin source.
 *
 * @see https://github.com/cloudflare/capnweb/blob/main/protocol.md
 * @see http://www.erights.org/data/serial/jhu-paper/modeling.html
 */
import { encodeBase64 } from '@endo/base64';
import { Fail, q } from '@endo/errors';
import {
  getErrorConstructor,
  getTag,
  makeTagged,
  nameForPassableSymbol,
  passableSymbolForName,
  passStyleOf,
} from '@endo/pass-style';

/**
 * @import { CopyTagged, Passable, RemotableObject } from '@endo/pass-style';
 * @import { CapnwebBuilder, CapnwebExpr, JsonValue, PassableBuilder, SessionBuilder } from './capnweb-expr.js';
 */

const { entries, fromEntries, getOwnPropertyNames, hasOwn, is, prototype } =
  Object;
const { isArray } = Array;
const { stringify } = JSON;

/** Cap'n Web's names for byte containers other than a plain Uint8Array. */
const CONTAINERS = harden([
  'ArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'BigInt64Array',
  'BigUint64Array',
  'Float32Array',
  'Float64Array',
]);

/** In a request's or response's init, what Cap'n Web evaluates; the rest is JSON as is. */
const EVALUATED = harden(['body', 'signal']);

/** Names Cap'n Web's deserializer drops from an object. @param {string} name */
const dropped = name => name in prototype || name === 'toJSON';

/** @param {string} name */
const escapeName = name =>
  /^[!#]/.test(name) || dropped(name) ? `!${name}` : name;

/** base64, without the padding Cap'n Web leaves off. @param {ArrayBuffer} buffer */
const base64Of = buffer =>
  encodeBase64(new Uint8Array(buffer.slice(0))).replace(/=+$/, '');

/** `p`, if it's a record. @param {Passable} p */
const recordOf = p =>
  passStyleOf(p) === 'copyRecord'
    ? /** @type {Record<string, Passable>} */ (p)
    : undefined;

/**
 * Plain data as JSON, where Cap'n Web evaluates nothing.
 *
 * @param {Passable} p
 * @returns {JsonValue}
 */
const jsonOf = p => {
  const style = passStyleOf(p);
  switch (style) {
    case 'null':
    case 'boolean':
    case 'string':
      return /** @type {null | boolean | string} */ (p);
    case 'number':
      Number.isFinite(p) || Fail`not JSON: ${p}`;
      return /** @type {number} */ (p);
    case 'copyArray':
      return /** @type {Passable[]} */ (p).map(jsonOf);
    case 'copyRecord': {
      const record = /** @type {Record<string, Passable>} */ (p);
      return fromEntries(
        getOwnPropertyNames(record).map(n => [n, jsonOf(record[n])]),
      );
    }
    default:
      throw Fail`not JSON: a ${q(style)}`;
  }
};

/**
 * @typedef {object} EncodeToCapnwebOptions
 * @property {(r: RemotableObject) => CapnwebExpr} [encodeRemotable] typically `["export", id]` for one of ours, `["import", id]` for one of the peer's, `["readable", id]` for a stream
 * @property {(p: Promise<unknown>) => CapnwebExpr} [encodePromise] typically `["promise", id]`
 */

/**
 * An encoder of passables to Cap'n Web expressions. Remotables and
 * promises are refused unless the options say how to encode them: an
 * export id is the session's to assign.
 *
 * @param {EncodeToCapnwebOptions} [options]
 */
export const makeEncodeToCapnweb = ({
  encodeRemotable = r => Fail`no way to encode remotable ${r}`,
  encodePromise = p => Fail`no way to encode promise ${p}`,
} = {}) => {
  /**
   * @param {Record<string, Passable>} record
   * @param {string[]} [skip]
   * @param {(name: string, value: Passable) => CapnwebExpr} [each]
   */
  const encodeEntries = (record, skip = [], each = (_n, v) => encode(v)) =>
    fromEntries(
      getOwnPropertyNames(record)
        .filter(n => !skip.includes(n))
        .map(n => [n, each(n, record[n])]),
    );

  /** @param {string} name @param {Passable} value */
  const initPart = (name, value) =>
    EVALUATED.includes(name) ? encode(value) : jsonOf(value);

  /**
   * A tagged as one of Cap'n Web's own types, if its tag and payload say
   * it is one.
   *
   * @param {string} tag
   * @param {Passable} payload
   * @returns {CapnwebExpr | undefined}
   */
  const native = (tag, payload) => {
    switch (tag) {
      case 'Date':
        return typeof payload === 'number'
          ? ['date', Number.isNaN(payload) ? null : payload]
          : undefined;
      case 'URL':
        return typeof payload === 'string' ? ['url', payload] : undefined;
      case 'Headers':
        return passStyleOf(payload) === 'copyArray'
          ? ['headers', jsonOf(payload)]
          : undefined;
      case 'Request': {
        const rec = recordOf(payload);
        return rec && typeof rec.url === 'string'
          ? ['request', rec.url, encodeEntries(rec, ['url'], initPart)]
          : undefined;
      }
      case 'Response': {
        const rec = recordOf(payload);
        return rec && hasOwn(rec, 'body')
          ? [
              'response',
              encode(rec.body),
              encodeEntries(rec, ['body'], initPart),
            ]
          : undefined;
      }
      case 'Blob': {
        const rec = recordOf(payload);
        return rec && typeof rec.type === 'string'
          ? ['blob', rec.type, encode(rec.content)]
          : undefined;
      }
      case 'Error': {
        const rec = recordOf(payload);
        return rec &&
          typeof rec.name === 'string' &&
          typeof rec.message === 'string'
          ? [
              'error',
              rec.name,
              rec.message,
              null,
              encodeEntries(rec, ['name', 'message']),
            ]
          : undefined;
      }
      default:
        return CONTAINERS.includes(tag) && passStyleOf(payload) === 'byteArray'
          ? ['bytes', base64Of(/** @type {ArrayBuffer} */ (payload)), tag]
          : undefined;
    }
  };

  /**
   * @param {Passable} passable
   * @returns {CapnwebExpr}
   */
  const encode = passable => {
    const style = passStyleOf(passable);
    switch (style) {
      case 'null':
      case 'boolean':
      case 'string':
        return /** @type {null | boolean | string} */ (passable);
      case 'undefined':
        return ['undefined'];
      case 'number': {
        const n = /** @type {number} */ (passable);
        if (Number.isNaN(n)) return ['nan'];
        if (n === Infinity) return ['inf'];
        if (n === -Infinity) return ['-inf'];
        return is(n, -0) ? 0 : n;
      }
      case 'bigint':
        return ['bigint', String(passable)];
      case 'copyArray':
        return [/** @type {Passable[]} */ (passable).map(encode)];
      case 'copyRecord': {
        const record = /** @type {Record<string, Passable>} */ (passable);
        return fromEntries(
          getOwnPropertyNames(record).map(n => [
            escapeName(n),
            encode(record[n]),
          ]),
        );
      }
      case 'byteArray':
        return ['bytes', base64Of(/** @type {ArrayBuffer} */ (passable))];
      case 'tagged': {
        const tagged = /** @type {CopyTagged} */ (passable);
        const tag = getTag(tagged);
        return (
          native(tag, tagged.payload) ?? {
            '#tag': tag,
            payload: encode(tagged.payload),
          }
        );
      }
      case 'symbol':
        return {
          '#symbol': /** @type {string} */ (
            nameForPassableSymbol(/** @type {symbol} */ (passable))
          ),
        };
      case 'error': {
        const err = /** @type {Error & { errors?: Passable[] }} */ (passable);
        /** @type {Record<string, CapnwebExpr>} */
        const props = {};
        if (hasOwn(err, 'cause'))
          props.cause = encode(/** @type {Passable} */ (err.cause));
        if (hasOwn(err, 'errors')) props.errors = encode(err.errors);
        const head = ['error', err.name, err.message];
        return entries(props).length ? [...head, null, props] : head;
      }
      case 'remotable':
        return encodeRemotable(/** @type {RemotableObject} */ (passable));
      case 'promise':
        return encodePromise(/** @type {Promise<unknown>} */ (passable));
      default:
        throw Fail`unknown pass style ${q(style)}`;
    }
  };
  return harden(encode);
};

/**
 * Decode `expr` by way of `P`: every kind of Cap'n Web expression has a
 * builder method.
 *
 * @template N
 * @param {CapnwebExpr} expr
 * @param {CapnwebBuilder<N>} P
 * @returns {N}
 */
export const decodeFromCapnweb = (expr, P) => {
  /**
   * JSON where Cap'n Web evaluates nothing, built as plain data.
   *
   * @param {JsonValue} j
   * @returns {N}
   */
  const plain = j => {
    if (j === null || typeof j !== 'object') return P.makePrimitive(j);
    if (isArray(j)) return P.makeList(j.map(plain));
    return P.makeRecord(getOwnPropertyNames(j).map(n => [n, plain(j[n])]));
  };

  /** @param {CapnwebExpr} e @returns {N} */
  const recur = e => {
    if (e === null || typeof e !== 'object') {
      if (typeof e === 'number' && !Number.isFinite(e))
        throw Fail`not JSON: ${e}`;
      return P.makePrimitive(e);
    }
    if (!isArray(e)) return record(e);
    const [tag, ...rest] = e;
    if (isArray(tag) && rest.length === 0) return P.makeList(tag.map(recur));
    /** @param {boolean} ok */
    const check = ok => ok || Fail`malformed ${q(tag)}: ${q(e)}`;
    /** @param {CapnwebExpr} x @returns {string} */
    const str = x => (check(typeof x === 'string'), /** @type {string} */ (x));
    /** @param {CapnwebExpr} x @returns {number} */
    const id = x => (check(Number.isSafeInteger(x)), /** @type {number} */ (x));
    /** @param {CapnwebExpr} x @returns {(string | number)[]} */
    const path = x => {
      check(isArray(x) && x.every(p => typeof p !== 'object'));
      return /** @type {(string | number)[]} */ (x);
    };
    /** @param {CapnwebExpr} x @returns {[string, N][]} */
    const init = x => {
      check(x !== null && typeof x === 'object' && !isArray(x));
      const named = /** @type {Record<string, CapnwebExpr>} */ (x);
      return getOwnPropertyNames(named).map(n => [
        n,
        EVALUATED.includes(n)
          ? recur(named[n])
          : plain(/** @type {JsonValue} */ (named[n])),
      ]);
    };
    switch (tag) {
      case 'undefined':
        check(rest.length === 0);
        return P.makePrimitive(undefined);
      case 'nan':
        return P.makePrimitive(NaN);
      case 'inf':
        return P.makePrimitive(Infinity);
      case '-inf':
        return P.makePrimitive(-Infinity);
      case 'bigint': {
        const digits = str(rest[0]);
        check(/^-?\d+$/.test(digits));
        return P.makePrimitive(BigInt(digits));
      }
      case 'bytes': {
        const [b64, container] = rest;
        check(container === undefined || CONTAINERS.includes(str(container)));
        return P.makeBytes(
          str(b64),
          /** @type {string | undefined} */ (container),
        );
      }
      case 'date':
        check(rest[0] === null || typeof rest[0] === 'number');
        return P.makeDate(/** @type {number | null} */ (rest[0]));
      case 'url':
        return P.makeUrl(str(rest[0]));
      case 'headers':
        check(isArray(rest[0]));
        return P.makeHeaders(plain(/** @type {JsonValue} */ (rest[0])));
      case 'request':
        return P.makeRequest(str(rest[0]), init(rest[1]));
      case 'response':
        return P.makeResponse(recur(rest[0]), init(rest[1]));
      case 'blob':
        return P.makeBlob(str(rest[0]), recur(rest[1]));
      case 'error': {
        const [name, message, stack, props = {}] = rest;
        check(
          stack === undefined || stack === null || typeof stack === 'string',
        );
        check(props !== null && typeof props === 'object' && !isArray(props));
        const named = /** @type {Record<string, CapnwebExpr>} */ (props);
        return P.makeError(
          str(name),
          str(message),
          /** @type {string | undefined} */ (stack ?? undefined),
          getOwnPropertyNames(named).map(n => [n, recur(named[n])]),
        );
      }
      case 'export':
        return P.makeExport(id(rest[0]));
      case 'promise':
        return P.makePromise(id(rest[0]));
      case 'import':
      case 'pipeline': {
        const [i, p, args] = rest;
        const make = tag === 'import' ? P.makeImport : P.makePipeline;
        return make(
          id(i),
          p === undefined ? undefined : path(p),
          args === undefined ? undefined : recur(args),
        );
      }
      case 'remap': {
        const [i, p, captures, instructions] = rest;
        check(isArray(captures) && isArray(instructions));
        return P.makeRemap(
          id(i),
          path(p),
          /** @type {CapnwebExpr[]} */ (captures).map(recur),
          plain(/** @type {JsonValue} */ (instructions)),
        );
      }
      case 'readable':
        return P.makeReadable(id(rest[0]));
      case 'writable':
        return P.makeWritable(id(rest[0]));
      default:
        throw Fail`unknown special value: ${q(e)}`;
    }
  };

  /** @param {{ [name: string]: CapnwebExpr }} obj @returns {N} */
  const record = obj => {
    const names = getOwnPropertyNames(obj);
    if (names.some(n => n.startsWith('#'))) {
      if (names.length === 2 && hasOwn(obj, '#tag') && hasOwn(obj, 'payload')) {
        const tag = obj['#tag'];
        if (typeof tag !== 'string') throw Fail`malformed #tag: ${q(obj)}`;
        return P.makeTagged(tag, recur(obj.payload));
      }
      const name = obj['#symbol'];
      if (names.length === 1 && typeof name === 'string')
        return P.makeSymbol(name);
      throw Fail`malformed: ${q(obj)}`;
    }
    return P.makeRecord(
      names.map(n => [n.startsWith('!') ? n.slice(1) : n, recur(obj[n])]),
    );
  };

  return recur(expr);
};

/**
 * Cap'n Web's kinds, built as passables are: its types without a
 * passable counterpart as tagged, as the table in this file's header
 * says.
 *
 * @template N
 * @param {PassableBuilder<N>} P
 * @returns {CapnwebBuilder<N>}
 */
export const asCapnwebBuilder = P => {
  /** @param {string} tag @param {[string, N][]} pairs */
  const taggedRecord = (tag, pairs) => P.makeTagged(tag, P.makeRecord(pairs));
  const str = P.makePrimitive;
  return harden({
    ...P,
    makeBytes: (base64, container) =>
      container === undefined
        ? P.makeByteArray(base64)
        : P.makeTagged(container, P.makeByteArray(base64)),
    makeDate: ms => P.makeTagged('Date', P.makePrimitive(ms ?? NaN)),
    makeUrl: href => P.makeTagged('URL', str(href)),
    makeHeaders: pairs => P.makeTagged('Headers', pairs),
    makeRequest: (url, init) =>
      taggedRecord('Request', [['url', str(url)], ...init]),
    makeResponse: (body, init) =>
      taggedRecord('Response', [['body', body], ...init]),
    makeBlob: (type, content) =>
      taggedRecord('Blob', [
        ['type', str(type)],
        ['content', content],
      ]),
    makeError: (name, message, _stack, props) => {
      const Ctor = getErrorConstructor(name);
      const standard =
        Ctor !== undefined &&
        props.every(
          ([n]) => n === 'cause' || (n === 'errors' && Ctor === AggregateError),
        );
      return standard
        ? P.makeError(name, message, props)
        : taggedRecord('Error', [
            ['name', str(name)],
            ['message', str(message)],
            ...props,
          ]);
    },
  });
};

/**
 * A builder of passables. The session supplies the references.
 *
 * @param {Partial<SessionBuilder<Passable>>} session
 * @returns {PassableBuilder<Passable>}
 */
export const makePassableBuilder = session => {
  /** @param {string} what @returns {(id: number) => never} */
  const refuse = what => id => Fail`no session to make ${q(what)} ${q(id)}`;
  return harden({
    makeExport: refuse('export'),
    makePromise: refuse('promise'),
    makeImport: refuse('import'),
    makePipeline: refuse('pipeline'),
    makeRemap: refuse('remap'),
    makeReadable: refuse('readable'),
    makeWritable: refuse('writable'),
    ...session,
    makePrimitive: value => value,
    makeList: items => harden(items),
    makeRecord: pairs => harden(fromEntries(pairs)),
    makeTagged: (tag, payload) => makeTagged(tag, payload),
    makeSymbol: name =>
      passableSymbolForName(name) ?? Fail`not a passable symbol: ${q(name)}`,
    makeByteArray: base64 => {
      const bytes = /** @type {ImmutableSlicer} */ (
        Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer
      );
      return harden(bytes.sliceToImmutable());
    },
    makeError: (name, message, props) => {
      const Ctor =
        getErrorConstructor(name) ?? Fail`not a passable error: ${q(name)}`;
      const { cause, errors } = fromEntries(props);
      const options = props.some(([n]) => n === 'cause') ? { cause } : {};
      return harden(
        Ctor === AggregateError
          ? new AggregateError(
              /** @type {Passable[]} */ (errors ?? []),
              message,
              options,
            )
          : new /** @type {ErrorConstructor} one of the standard ones */ (Ctor)(
              message,
              options,
            ),
      );
    },
  });
};

/** @typedef {ArrayBuffer & { sliceToImmutable(): ArrayBuffer }} ImmutableSlicer an ArrayBuffer, with the immutable-ArrayBuffer shim's method */

const IDENT = /^[a-zA-Z_$][\w$]*$/;

/**
 * A builder of Justin source for passables, as `decodeToJustin` makes
 * for smallcaps. References come out as `capnweb.export(id)` and the
 * like.
 *
 * @type {PassableBuilder<string>}
 */
export const justinBuilder = harden({
  makePrimitive: value => {
    switch (typeof value) {
      case 'bigint':
        return `${value}n`;
      case 'undefined':
        return 'undefined';
      case 'number':
        return Number.isFinite(value) ? stringify(value) : String(value);
      default:
        return stringify(value);
    }
  },
  makeList: items => `[${items.join(',')}]`,
  makeRecord: pairs =>
    `{${pairs.map(([k, v]) => `${IDENT.test(k) ? k : stringify(k)}:${v}`).join(',')}}`,
  makeTagged: (tag, payload) => `makeTagged(${stringify(tag)},${payload})`,
  makeSymbol: name =>
    name.startsWith('@@')
      ? `Symbol.${name.slice(2)}`
      : `Symbol.for(${stringify(name)})`,
  makeByteArray: base64 => `capnweb.bytes(${stringify(base64)})`,
  makeError: (name, message, props) =>
    props.length
      ? `${name}(${stringify(message)},{${props.map(([k, v]) => `${k}:${v}`).join(',')}})`
      : `${name}(${stringify(message)})`,
  makeExport: id => `capnweb.export(${id})`,
  makePromise: id => `capnweb.promise(${id})`,
  makeImport: (id, path, args) =>
    `capnweb.import(${[id, path && stringify(path), args].filter(x => x !== undefined).join(',')})`,
  makePipeline: (id, path, args) =>
    `capnweb.pipeline(${[id, path && stringify(path), args].filter(x => x !== undefined).join(',')})`,
  makeRemap: (id, path, captures, instructions) =>
    `capnweb.remap(${id},${stringify(path)},[${captures.join(',')}],${instructions})`,
  makeReadable: id => `capnweb.readable(${id})`,
  makeWritable: id => `capnweb.writable(${id})`,
});

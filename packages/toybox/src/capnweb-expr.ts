/** @file Cap'n Web's serialization as JSON, and the builders a recognizer of it calls. */

/** JSON, as Cap'n Web carries it where it evaluates nothing (a request's init, a header list). */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [name: string]: JsonValue };

/**
 * An expression in Cap'n Web's serialization: JSON, read by its rules.
 * An array is a list, `[[...items]]`, or a special value, a tag and its
 * parts; any other value is itself.
 */
export type CapnwebExpr = JsonValue;

type Path = (string | number)[];

/**
 * The references a session makes: what an id stands for is its to say.
 * Ids are the sender's, except `makeImport`'s, which name the receiver's
 * own exports.
 */
export type SessionBuilder<N> = {
  /** A stub the sender exports. */
  makeExport(id: number): N;
  /** A promise the sender exports. */
  makePromise(id: number): N;
  /** One of the receiver's exports, or a property of it, or a call on it. */
  makeImport(id: number, path?: Path, args?: N): N;
  /** A promise for a property of one of the receiver's exports, or a call on it. */
  makePipeline(id: number, path?: Path, args?: N): N;
  /** A promise for `instructions` mapped over one of the receiver's exports. */
  makeRemap(id: number, path: Path, captures: N[], instructions: N): N;
  makeReadable(id: number): N;
  makeWritable(id: number): N;
};

/** What a Cap'n Web expression decodes to, one kind of expression at a time. */
export type CapnwebBuilder<N> = SessionBuilder<N> & {
  makePrimitive(
    value: null | boolean | number | string | bigint | undefined,
  ): N;
  makeList(items: N[]): N;
  /** Names come as sent: the `!` escape is the recognizer's to undo. */
  makeRecord(entries: [string, N][]): N;
  /** `{"#tag": tag, "payload": …}`: a tagged, by this mapping's convention. */
  makeTagged(tag: string, payload: N): N;
  /** `{"#symbol": name}`, by this mapping's convention. */
  makeSymbol(name: string): N;
  /** `container` is a typed array's name, `DataView`, or `ArrayBuffer`; absent for a plain `Uint8Array`. */
  makeBytes(base64: string, container?: string): N;
  /** Milliseconds since the epoch; `null` for an invalid date. */
  makeDate(ms: number | null): N;
  makeUrl(href: string): N;
  makeHeaders(pairs: N): N;
  makeRequest(url: string, init: [string, N][]): N;
  makeResponse(body: N, init: [string, N][]): N;
  makeBlob(type: string, content: N): N;
  makeError(
    name: string,
    message: string,
    stack: string | undefined,
    props: [string, N][],
  ): N;
};

/** What a passable is made of. */
export type PassableBuilder<N> = SessionBuilder<N> & {
  makePrimitive(
    value: null | boolean | number | string | bigint | undefined,
  ): N;
  makeList(items: N[]): N;
  makeRecord(entries: [string, N][]): N;
  makeTagged(tag: string, payload: N): N;
  makeSymbol(name: string): N;
  makeByteArray(base64: string): N;
  /** A standard error: `cause` and `errors` as given, if given. */
  makeError(name: string, message: string, props: [string, N][]): N;
};

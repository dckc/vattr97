/**
 * Hashline patches from a before and after text, without SES or any
 * `@endo` package, as Obsidian runs it: the anchor half of endo's hashline
 * wire contract (v1), which the mirror's `applyEditPatch` checks.
 *
 * @see https://github.com/endojs/endo-but-for-bots/blob/llm/designs/cli-edit-verb.md
 */
const encoder = new TextEncoder();

/** CRC-32 (IEEE) lookup table. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** @param {Uint8Array} bytes */
const crc32 = bytes => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/**
 * `text` split on LF, as hashline splits it.
 *
 * @param {string} text
 */
export const splitLines = text => {
  if (text === '')
    return { lines: /** @type {string[]} */ ([]), trailingNewline: true };
  const trailingNewline = text.endsWith('\n');
  return {
    lines: (trailingNewline ? text.slice(0, -1) : text).split('\n'),
    trailingNewline,
  };
};

/** @param {number} lineCount @returns {2 | 4} */
const widthFor = lineCount => (lineCount > 4096 ? 4 : 2);

/** @param {string} line */
const normalize = line => {
  let end = line.length;
  while (end > 0 && ' \t\r'.includes(line[end - 1])) end -= 1;
  return line.slice(0, end);
};

/**
 * The anchor hash of `line` at 1-indexed `lineNumber`.
 *
 * @param {string} line
 * @param {number} lineNumber
 * @param {2 | 4} width
 */
export const anchorHash = (line, lineNumber, width) => {
  const n = normalize(line);
  const masked =
    crc32(encoder.encode(n === '' ? `\n${lineNumber}` : n)) %
    (width === 4 ? 0x1_0000 : 0x100);
  return masked.toString(16).padStart(width, '0');
};

/**
 * One hashline op that turns `before` into `after`, around their common
 * prefix and suffix; `undefined` if they're the same, `null` if no patch
 * can say it (a change to the final newline, or a CR in an added line), so
 * the whole file has to go.
 *
 * @param {string} before
 * @param {string} after
 * @returns {object | null | undefined}
 */
export const diffOp = (before, after) => {
  if (before === after) return undefined;
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.trailingNewline !== b.trailingNewline) return null;
  const [A, B] = [a.lines, b.lines];
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p += 1;
  let s = 0;
  while (
    s < A.length - p &&
    s < B.length - p &&
    A[A.length - 1 - s] === B[B.length - 1 - s]
  )
    s += 1;
  const removed = A.length - s - p;
  const payload = B.slice(p, B.length - s);
  if (payload.some(line => line.includes('\r'))) return null;
  const width = widthFor(A.length);
  /** @param {number} i 0-indexed */
  const anchor = i => ({ line: i + 1, hash: anchorHash(A[i], i + 1, width) });
  if (removed > 0) {
    const [first, last] = [anchor(p), anchor(p + removed - 1)];
    if (!payload.length)
      return removed === 1
        ? { op: 'delete', anchor: first }
        : { op: 'delete', anchor: first, anchorEnd: last };
    return removed === 1
      ? { op: 'replace', anchor: first, payload }
      : { op: 'replace-range', anchor: first, anchorEnd: last, payload };
  }
  if (p > 0) return { op: 'insert-after', anchor: anchor(p - 1), payload };
  if (A.length) return { op: 'insert-before', anchor: anchor(0), payload };
  return { op: 'append', payload };
};

/**
 * The SHA-256 of `bytes`, in lowercase hex.
 *
 * @param {BufferSource} bytes
 */
export const sha256Hex = async bytes =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

/** @param {string} text */
export const textSha256 = text => sha256Hex(encoder.encode(text));

/** @file diffOp's patches, applied by endo's own applyEditPatch, give the after text; and patch.js loads without SES, as in the plugin. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

await import('@endo/init/debug.js');
const { applyEditPatch, lineAnchorHash } = await import('#hashline');
const { diffOp, textSha256, anchorHash, splitLines } =
  await import('../src/patch.js');

/** @param {Uint8Array} b */
const sha256Hex = b => createHash('sha256').update(b).digest('hex');

/** a small seeded PRNG, so a failure repeats */
const makeRandom =
  (seed = 1) =>
  () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };

/** @param {() => number} rand */
const randomText = rand => {
  const words = ['a', 'b', '', '  ', 'c d', '# h', '1', '2', '- x'];
  const n = Math.floor(rand() * 8);
  const lines = Array.from(
    { length: n },
    () => words[Math.floor(rand() * words.length)],
  );
  return lines.join('\n') + (rand() < 0.5 ? '\n' : '');
};

/** @param {() => number} rand @param {string} text */
const mutate = (rand, text) => {
  const { lines, trailingNewline } = splitLines(text);
  const out = [...lines];
  const at = Math.floor(rand() * (out.length + 1));
  const del = Math.floor(rand() * 3);
  const add = Array.from(
    { length: Math.floor(rand() * 3) },
    (_, i) => `new ${i}`,
  );
  out.splice(at, del, ...add);
  return out.length ? out.join('\n') + (trailingNewline ? '\n' : '') : '';
};

test('patch.js loads without SES, as in the plugin', () => {
  const out = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import { anchorHash } from './src/patch.js'; console.log(anchorHash('hi', 1, 2))",
  ]);
  assert.equal(`${out}`.trim(), lineAnchorHash('hi', 1, 2));
});

test('anchors agree with endo hashline', () => {
  for (const [line, n] of [
    ['hi', 1],
    ['', 3],
    ['  x \t', 2],
    ['3', 3],
  ])
    assert.equal(anchorHash(line, n, 2), lineAnchorHash(line, n, 2));
  assert.equal(anchorHash('hi', 9, 4), lineAnchorHash('hi', 9, 4));
});

test('applying diffOp(before, after) to before gives after', async () => {
  const rand = makeRandom(42);
  let patched = 0;
  for (let i = 0; i < 2000; i += 1) {
    const before = randomText(rand);
    const after = mutate(rand, before);
    const op = diffOp(before, after);
    if (op === undefined) {
      assert.equal(before, after);
      continue;
    }
    if (op === null) continue;
    const patch = { expectedFileHash: await textSha256(before), ops: [op] };
    const { result, newText } = applyEditPatch(before, patch, sha256Hex);
    assert.ok(result.success, JSON.stringify({ before, after, op, result }));
    assert.equal(newText, after, JSON.stringify({ before, after, op }));
    patched += 1;
  }
  assert.ok(patched > 1000, `only ${patched} patched`);
});

test('a patch made against an older text is refused, not misapplied', async () => {
  const before = 'one\ntwo\nthree\n';
  const op = diffOp(before, 'one\nTWO\nthree\n');
  const patch = { expectedFileHash: await textSha256(before), ops: [op] };
  const { result } = applyEditPatch('one\n2\nthree\n', patch, sha256Hex);
  assert.equal(result.success, false);
  assert.equal(result.failure.reason, 'file-rev-mismatch');
});

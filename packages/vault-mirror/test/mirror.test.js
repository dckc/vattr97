/** @file The mirror's ops on a real temp dir, patches applied by endo's applyEditPatch. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

await import('@endo/init/debug.js');
const { applyEditPatch } = await import('#hashline');
const { makeTree, makeMirror } = await import('../src/mirror.js');
const { diffOp, textSha256 } = await import('../src/patch.js');

/** @param {Uint8Array} b */
const sha256Hex = b => createHash('sha256').update(b).digest('hex');

const setup = async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'vault-mirror-'));
  const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);
  return { root, mirror };
};

test('put, edit, rename, delete, and manifest', async () => {
  const { root, mirror } = await setup();
  const v1 = '# Note\n\nfirst\n';
  await mirror.handle({ op: 'put', path: 'dir/n.md', text: v1 });
  const v2 = '# Note\n\nfirst\nsecond\n';
  const patch = {
    expectedFileHash: await textSha256(v1),
    ops: [diffOp(v1, v2)],
  };
  const result = await mirror.handle({ op: 'edit', path: 'dir/n.md', patch });
  assert.equal(result.success, true);
  assert.equal(await fs.readFile(join(root, 'dir/n.md'), 'utf8'), v2);
  // the same patch again: the file moved on
  const again = await mirror.handle({ op: 'edit', path: 'dir/n.md', patch });
  assert.equal(again.failure.reason, 'file-rev-mismatch');
  await mirror.handle({ op: 'put', path: 'a.png', base64: 'AAEC' });
  await mirror.handle({ op: 'rename', from: 'dir/n.md', to: 'm.md' });
  assert.deepEqual(await mirror.handle({ op: 'manifest' }), {
    'a.png': sha256Hex(new Uint8Array([0, 1, 2])),
    'm.md': await textSha256(v2),
  });
  await mirror.handle({ op: 'delete', path: 'a.png' });
  assert.deepEqual(Object.keys(await mirror.handle({ op: 'manifest' })), [
    'm.md',
  ]);
  const gone = await mirror.handle({ op: 'edit', path: 'nope.md', patch });
  assert.equal(gone.failure.reason, 'path-not-found');
});

test('paths stay in the vault, and out of .git', async () => {
  const { root, mirror } = await setup();
  await fs.mkdir(join(root, '.git'));
  await fs.writeFile(join(root, '.git', 'HEAD'), 'ref');
  for (const path of ['../x', '/etc/passwd', '.git/HEAD', 'a/../../x', ''])
    await assert.rejects(mirror.handle({ op: 'put', path, text: 'x' }));
  await assert.rejects(mirror.handle({ op: 'chmod' }), /no such op/);
  await assert.rejects(mirror.handle({ op: 'hasOwnProperty' }), /no such op/);
  assert.deepEqual(await mirror.handle({ op: 'manifest' }), {});
});

/** @file The plugin, bundled as for Obsidian but over a fake Obsidian, against a mirror on a temp dir. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const fakeUrl = new URL('./fake-obsidian.js', import.meta.url).href;
const dir = await fs.mkdtemp(join(tmpdir(), 'vault-mirror-plugin-'));
const bundle = join(dir, 'main.mjs');
await build({
  entryPoints: ['src/plugin.js'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: bundle,
  logLevel: 'error',
  plugins: [
    {
      name: 'fake-obsidian',
      setup: b =>
        b.onResolve({ filter: /^obsidian$/ }, () => ({
          path: fakeUrl,
          external: true,
        })),
    },
  ],
});

await import('@endo/init/debug.js');
const { applyEditPatch } = await import('#hashline');
const { makeTree, makeMirror } = await import('../src/mirror.js');
const fake = await import(fakeUrl);
const { default: VaultMirror } = await import(pathToFileURL(bundle).href);
Object.assign(globalThis, { window: { setTimeout, clearTimeout } });

/** @param {Uint8Array} b */
const sha256Hex = b => createHash('sha256').update(b).digest('hex');

/** @param {() => Promise<boolean> | boolean} cond */
const until = async cond => {
  for (let i = 0; i < 100; i += 1) {
    if (await cond()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail('timed out');
};

test('the plugin mirrors a vault: whole at first, then edit by edit', async () => {
  const root = join(dir, 'vault');
  await fs.mkdir(root);
  const mirror = makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex);
  fake.answerWith(mirror);
  const vault = fake.makeApp({
    'a.md': '# A\n\none\n',
    'img.png': new Uint8Array([1, 2, 3]),
  });
  const plugin = new VaultMirror(vault.app);
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('a.md')) === '# A\n\none\n');
  assert.deepEqual([...(await fs.readFile(join(root, 'img.png')))], [1, 2, 3]);
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['manifest', 'put', 'put'],
  );

  fake.requests.length = 0;
  vault.modify('a.md', '# A\n\none\ntwo\n');
  await until(async () => (await there('a.md')) === '# A\n\none\ntwo\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit'],
  );
  assert.deepEqual(fake.requests[0].patch.ops, [
    {
      op: 'insert-after',
      anchor: fake.requests[0].patch.ops[0].anchor,
      payload: ['two'],
    },
  ]);

  // the mirror drifts; the next patch is refused, and the whole file goes
  await fs.writeFile(join(root, 'a.md'), 'drifted\n');
  fake.requests.length = 0;
  vault.modify('a.md', '# A\n\nONE\ntwo\n');
  await until(async () => (await there('a.md')) === '# A\n\nONE\ntwo\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit', 'put'],
  );

  vault.rename('a.md', 'notes/b.md');
  vault.remove('img.png');
  await until(async () => (await there('notes/b.md')) !== undefined);
  await until(async () => (await fs.readdir(root)).sort().join() === 'notes');
  assert.deepEqual(fake.notices.slice(-1), [
    'vault-mirror: in sync; sent 2 file(s)',
  ]);
});

test('while the mirror is unreachable, the plugin keeps changes and sends them when it is back', async () => {
  const root = join(dir, 'vault2');
  await fs.mkdir(root);
  fake.answerWith(makeMirror(makeTree(root, fs), applyEditPatch, sha256Hex));
  const vault = fake.makeApp({ 'a.md': 'one\n', 'b.md': 'bee\n' });
  const plugin = new VaultMirror(vault.app);
  plugin.retryMs = plugin.delay = 100;
  await plugin.onload();
  /** @param {string} p */
  const there = p => fs.readFile(join(root, p), 'utf8').catch(() => undefined);
  await until(async () => (await there('b.md')) === 'bee\n');

  fake.setDown(true);
  vault.modify('a.md', 'one\ntwo\n');
  vault.rename('b.md', 'c.md');
  vault.modify('d.md', 'new\n');
  await until(() => plugin.down);
  assert.match(fake.notices.at(-1), /unreachable; will retry/);
  // a few retries fail quietly, backing off
  await new Promise(r => setTimeout(r, 400));
  assert.equal(fake.notices.filter(n => /unreachable/.test(n)).length, 1);

  fake.setDown(false);
  await until(async () => (await there('d.md')) === 'new\n');
  await until(async () => (await there('a.md')) === 'one\ntwo\n');
  assert.equal(await there('b.md'), undefined);
  assert.equal(await there('c.md'), 'bee\n');
  await until(() => !plugin.down);

  // and patches flow again
  fake.requests.length = 0;
  vault.modify('a.md', 'one\ntwo\nthree\n');
  await until(async () => (await there('a.md')) === 'one\ntwo\nthree\n');
  assert.deepEqual(
    fake.requests.map(r => r.op),
    ['edit'],
  );
  plugin.onunload();
});

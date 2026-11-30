/** @file Bundle the plugin into dist/vault-mirror/, ready to copy into a vault's .obsidian/plugins/. */
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

const out = 'dist/vault-mirror';
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['src/plugin.js'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['obsidian'],
  outfile: `${out}/main.js`,
});
await copyFile('manifest.json', `${out}/manifest.json`);

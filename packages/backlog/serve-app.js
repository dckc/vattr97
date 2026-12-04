#!/usr/bin/env node
/**
 * @file Run the backlog robot app: a toybox, in a scratch directory, with
 * the planner and executor wired as host.js does, and the Robot
 * (robot.js) served over Cap'n Web (HTTP batch) at
 * http://127.0.0.1:$PORT/rpc, for the proxy (serve-proxy.js). Run
 * `yarn workspace @vattr/toybox run build` first; see README.md.
 *
 * Its environment holds every secret:
 *
 *     LLM_BRIDGE_SECRET   the bridge's secret (required)
 *     LLM_BRIDGE_URL      default http://127.0.0.1:8790/ask
 *     GITHUB_REPO         owner/repo (required)
 *     GITHUB_TOKEN_FILE   a file holding a token for it (required)
 *     GITHUB_API          default https://api.github.com
 *     PORT                default 8791
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import workerdPackage from 'workerd';
import WebSocket from 'ws';
import '@vattr/toybox/src/node-lockdown.js';

// after lockdown: these run under SES
const { E } = await import('@endo/far');
const { newHttpBatchRpcResponse } = await import('capnweb');
const { makeTree } = await import('@vattr/toybox/src/dir-tree.js');
const { makeToyboxes } = await import('@vattr/toybox/src/toyboxes.js');
const { makeWorkerd } = await import('@vattr/toybox/src/workerd-process.js');
const { nodeListener } = await import('./llm-bridge/bridge.js');
const { wireRobot } = await import('./host.js');
const { Robot } = await import('./robot.js');

const env = process.env;
/** @param {string} name */
const required = name => {
  const value = env[name];
  if (!value) {
    process.stderr.write(`serve-app: set ${name}; see README.md\n`);
    process.exit(2);
  }
  return value;
};
const bridge = {
  url: env.LLM_BRIDGE_URL ?? 'http://127.0.0.1:8790/ask',
  secret: required('LLM_BRIDGE_SECRET'),
};
const api = env.GITHUB_API ?? 'https://api.github.com';
const repo = {
  api,
  name: required('GITHUB_REPO'),
  token: (await readFile(required('GITHUB_TOKEN_FILE'), 'utf8')).trim(),
  // localhost (a fake GitHub) is on the LAN device's side; GitHub, the internet's
  device: /** @type {'lan' | 'fetch'} */ (
    /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(api) ? 'lan' : 'fetch'
  ),
};
const port = Number(env.PORT ?? '8791');

const fs = { chmod, cp, mkdir, readFile, rm, symlink, writeFile };
// toybox's package: webapp.js, and (through its config) its build
const pkgDir = fileURLToPath(
  new URL('.', import.meta.resolve('@vattr/toybox/package.json')),
);
// this package: the robot's vats, and its config
const here = fileURLToPath(new URL('.', import.meta.url));
const { freePort, startWorkerd } = makeWorkerd({
  workerd: workerdPackage.default,
  spawn,
  rm,
  connect,
  createServer: createNetServer,
  sleep,
  log: env.WORKERD_LOG ? c => void process.stderr.write(c) : undefined,
});
const { startToybox } = makeToyboxes({
  startWorkerd,
  freePort,
  // workerd runs this package's config, which imports toybox's
  pkg: makeTree(fs, here),
  fetch,
  WebSocket,
});
const dir = makeTree(fs, await mkdtemp(join(tmpdir(), 'backlog-app-')));
// its LAN device reaches loopback, where the bridge is; its fetch device, GitHub
const box = await startToybox(dir, {
  config: 'config.capnp',
});
const kernel = await box.admin('backlog');
/** @param {string} path */
const source = path => readFile(path, 'utf8');
const { planner, executor } = await wireRobot({
  kernel,
  E,
  sources: {
    webApp: await source(join(pkgDir, 'examples', 'webapp.js')),
    llm: await source(join(here, 'llm.js')),
    planner: await source(join(here, 'planner.js')),
    executor: await source(join(here, 'executor.js')),
  },
  bridge,
  repo,
});
if (!executor) throw Error('unreachable: a repo makes an executor');
const robot = new Robot({ E, planner, executor, newId: randomUUID });

const origin = `http://127.0.0.1:${port}`;
const server = createServer(
  nodeListener(async request => {
    if (new URL(request.url).pathname !== '/rpc')
      return new Response('not found', { status: 404 });
    return newHttpBatchRpcResponse(request, robot);
  }, origin),
);
await new Promise(resolve =>
  server.listen(port, '127.0.0.1', () => resolve(undefined)),
);
process.stdout.write(
  `backlog robot app: ${origin}/rpc (repo ${repo.name}, bridge ${bridge.url})\n`,
);

await new Promise(done => {
  process.once('SIGINT', done);
  process.once('SIGTERM', done);
});
await new Promise(resolve => server.close(resolve));
await kernel.close();
await box.stop();
await dir.remove();

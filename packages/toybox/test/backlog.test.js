/**
 * @file The backlog planner in a real toybox, driven over capnweb as its
 * host would: the test opens an admin session, makes a WebApp at an LLM
 * bridge on localhost, an Llm over it, and a planner holding only that
 * Llm, and asks for plans, across restarts. The bridge's model is scripted;
 * with LLM_LIVE=1, one more test asks `claude -p` for real, or with
 * LLM_BRIDGE_URL and LLM_BRIDGE_SECRET, a bridge already running, such as
 * examples/backlog/llm-bridge/compose.yaml's.
 */
import { spawn } from 'node:child_process';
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
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { E } from '@endo/far';
import workerdPackage from 'workerd';
import WebSocket from 'ws';
import { makeTree } from '../src/dir-tree.js';
import { makeToyboxes } from '../src/toyboxes.js';
import { makeWorkerd } from '../src/workerd-process.js';
import {
  makeBridgeHandler,
  makeClaudeAsk,
  nodeListener,
} from '../examples/backlog/llm-bridge/bridge.js';
import { SYSTEM } from '../examples/backlog/planner.js';

/** @import { Ask, Question } from '../examples/backlog/llm-bridge/bridge.js' */

const SECRET = 'test-secret';

/** Node's I/O, as these tests use it. */
const worldP = (async () => {
  const { freePort, listenLocal, startWorkerd } = makeWorkerd({
    workerd: workerdPackage.default,
    spawn,
    rm,
    connect,
    createServer: createNetServer,
    sleep,
    log: process.env.WORKERD_LOG
      ? c => void process.stderr.write(c)
      : undefined,
  });
  const fs = { chmod, cp, mkdir, readFile, rm, symlink, writeFile };
  const pkg = makeTree(fs, fileURLToPath(new URL('..', import.meta.url)));
  const { startToybox } = makeToyboxes({
    startWorkerd,
    freePort,
    pkg,
    fetch,
    WebSocket,
  });
  return {
    startToybox,
    /** A new directory of its own, for a test. @param {string} prefix */
    makeDir: async prefix =>
      makeTree(fs, await mkdtemp(join(tmpdir(), prefix))),
    /** The source of the vat `name`, in examples/. @param {string} name */
    kvat: (/** @type {string} */ name) => pkg.readText(`examples/${name}`),
    /**
     * An LLM bridge on 127.0.0.1, its model `ask`, until `close()`.
     *
     * @param {Ask} ask
     */
    serveBridge: async ask => {
      const handler = makeBridgeHandler({ ask, secret: SECRET });
      const site = createServer(nodeListener(handler, 'http://127.0.0.1'));
      const port = await listenLocal(site);
      return {
        url: `http://127.0.0.1:${port}/ask`,
        close: () =>
          new Promise(resolve => site.close(() => resolve(undefined))),
      };
    },
  };
})();

/**
 * A bridge on localhost whose model is `ask`; `t.after` closes it.
 *
 * @param {import('node:test').TestContext} t
 * @param {Ask} ask
 */
const localBridge = async (t, ask) => {
  const { serveBridge } = await worldP;
  const bridge = await serveBridge(ask);
  t.after(bridge.close);
  return { url: bridge.url, secret: SECRET };
};

/**
 * A toybox with a planner over the bridge at `url`, as a host would set it
 * up; `t.after` takes it down.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ url: string, secret: string }} bridge
 */
const setUp = async (t, bridge) => {
  const { startToybox, makeDir, kvat } = await worldP;
  const dir = await makeDir('toybox-backlog-');
  t.after(dir.remove);
  // here the lan device reaches loopback, where the bridge is
  const box = await startToybox(dir, { config: 'test/config-local.capnp' });
  t.after(box.stop);
  const k = await box.admin('backlog');
  t.after(k.close);

  // the host: the only one who knows the bridge's URL and secret
  const webApps = await k.createVat(await kvat('webapp.js'), {
    egress: await k.makeDevice('lan'),
  });
  const endpoint = await E(E(webApps.root).makeWebApp(bridge.url)).withHeaders({
    authorization: `Bearer ${bridge.secret}`,
  });
  const llms = await k.createVat(await kvat('backlog/llm.js'));
  const llm = await E(llms.root).makeLlm(endpoint);
  // the planner gets the Llm, and nothing else
  const planner = await k.createVat(await kvat('backlog/planner.js'), { llm });
  return {
    planner,
    admins: [webApps.adminNode, llms.adminNode, planner.adminNode],
  };
};

test('a host gives a planner an Llm and nothing else; it plans through the bridge, across restarts', async t => {
  /** @type {Question[]} */
  const asked = [];
  /** @type {unknown} */
  let answer = {
    summary: 'File the login bug.',
    steps: [{ op: 'createIssue', title: 'Fix login', labels: ['bug'] }],
  };
  const bridge = await localBridge(t, async q => {
    asked.push(q);
    return { json: answer };
  });
  const { planner, admins } = await setUp(t, bridge);

  assert.deepEqual(
    await E(planner.root).propose('the login is broken'),
    answer,
  );
  assert.equal(asked.length, 1);
  assert.equal(asked[0].system, SYSTEM);
  assert.equal(asked[0].prompt, 'the login is broken');
  assert.ok(asked[0].schema, 'it asked for a plan of fixed shape');

  for (const admin of admins) await E(admin).restart();
  answer = { summary: 'Close #3.', steps: [{ op: 'close', issue: 3 }] };
  assert.deepEqual(await E(planner.root).propose('close 3'), answer);

  // a plan that doesn't fit is refused in the planner's vat
  answer = {
    summary: 'Close #3 elsewhere.',
    steps: [{ op: 'close', issue: 3, repo: 'someone/else' }],
  };
  await assert.rejects(
    E(planner.root).propose('close 3'),
    /PlanChecker.*steps: \[0\]: .* Must match one of/,
  );
});

/**
 * The bridge a live test asks: the one at LLM_BRIDGE_URL, such as the
 * container's (examples/backlog/llm-bridge/), or else one here over `claude -p`.
 *
 * @param {import('node:test').TestContext} t
 */
const liveBridge = async t => {
  const { LLM_BRIDGE_URL: url, LLM_BRIDGE_SECRET: secret } = process.env;
  if (url) {
    if (!secret) throw Error('LLM_BRIDGE_URL needs LLM_BRIDGE_SECRET');
    return { url, secret };
  }
  const scratch = await mkdtemp(join(tmpdir(), 'llm-bridge-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const ask = makeClaudeAsk({
    model: process.env.LLM_MODEL ?? 'haiku',
    run: (args, stdin) =>
      new Promise((resolve, reject) => {
        const child = spawn('claude', args, { cwd: scratch });
        let out = '';
        child.stdout.on('data', c => (out += c));
        child.on('error', reject);
        child.on('close', () => resolve(out));
        child.stdin.end(stdin);
      }),
  });
  return localBridge(t, ask);
};

test(
  'with LLM_LIVE=1 or LLM_BRIDGE_URL, the planner plans through a real model',
  {
    skip: !process.env.LLM_LIVE && !process.env.LLM_BRIDGE_URL,
    timeout: 180_000,
  },
  async t => {
    const { planner } = await setUp(t, await liveBridge(t));
    /** @type {any} */
    const plan = await E(planner.root).propose(
      'Open a ticket to fix the flaky login test, labeled bug, and close #12.',
    );
    t.diagnostic(JSON.stringify(plan));
    const ops = plan.steps.map((/** @type {{ op: string }} */ s) => s.op);
    assert.ok(ops.includes('createIssue'), ops.join());
    assert.ok(ops.includes('close'), ops.join());
  },
);

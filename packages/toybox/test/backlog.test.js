/**
 * @file The backlog robot in a real toybox, driven over capnweb as its
 * host would: the test opens an admin session, makes a WebApp at an LLM
 * bridge on localhost, an Llm over it, and a planner holding only that
 * Llm; and WebApps at a GitHub repo's issues and labels, and an executor
 * holding only those. It asks for plans and carries them out, across
 * restarts, with a scripted model and a fake GitHub on localhost.
 *
 * Live, with a real model: LLM_LIVE=1 asks `claude -p` here, or
 * LLM_BRIDGE_URL and LLM_BRIDGE_SECRET ask a bridge already running, such
 * as examples/backlog/llm-bridge/compose.yaml's. With a real repo too:
 * GITHUB_REPO=owner/repo and GITHUB_TOKEN_FILE (a token that can read and
 * write its issues) file a real issue there.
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
import { systemFor } from '../examples/backlog/planner.js';
import { makeGitHub } from './fake-github.js';

/** @import { Ask, Question } from '../examples/backlog/llm-bridge/bridge.js' */

const SECRET = 'test-secret';
const TOKEN = 'github_pat_test';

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
  /**
   * `handler`, served on 127.0.0.1 until `close()`.
   *
   * @param {(request: Request) => Promise<Response>} handler
   */
  const serve = async handler => {
    const site = createServer(nodeListener(handler, 'http://127.0.0.1'));
    const port = await listenLocal(site);
    return {
      origin: `http://127.0.0.1:${port}`,
      close: () => new Promise(resolve => site.close(() => resolve(undefined))),
    };
  };
  return {
    startToybox,
    /** A new directory of its own, for a test. @param {string} prefix */
    makeDir: async prefix =>
      makeTree(fs, await mkdtemp(join(tmpdir(), prefix))),
    /** The source of the vat `name`, in examples/. @param {string} name */
    kvat: (/** @type {string} */ name) => pkg.readText(`examples/${name}`),
    serve,
  };
})();

/**
 * A bridge on localhost whose model is `ask`; `t.after` closes it.
 *
 * @param {import('node:test').TestContext} t
 * @param {Ask} ask
 */
const localBridge = async (t, ask) => {
  const { serve } = await worldP;
  const site = await serve(makeBridgeHandler({ ask, secret: SECRET }));
  t.after(site.close);
  return { url: `${site.origin}/ask`, secret: SECRET };
};

/**
 * Where an executor's GitHub is: its API's origin, a repo, a token for
 * it, and the device that reaches it (`lan` for localhost, `fetch` for
 * the internet).
 *
 * @typedef {{ api: string, name: string, token: string, device: 'lan' | 'fetch' }} Repo
 */

/**
 * A fake GitHub on localhost; `t.after` closes it.
 *
 * @param {import('node:test').TestContext} t
 */
const localGitHub = async t => {
  const { serve } = await worldP;
  const github = makeGitHub({ token: TOKEN });
  const site = await serve(github.site);
  t.after(site.close);
  /** @type {Repo} */
  const repo = {
    api: site.origin,
    name: 'owner/backlog',
    token: TOKEN,
    device: 'lan',
  };
  return { ...github, repo };
};

/**
 * A toybox with a planner over the bridge at `bridge.url`, and, given
 * `repo`, an executor over it, as a host would set them up; `t.after`
 * takes it down.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ url: string, secret: string }} bridge
 * @param {Repo} [repo]
 */
const setUp = async (t, bridge, repo) => {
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
  const admins = [webApps.adminNode, llms.adminNode, planner.adminNode];
  if (!repo) return { planner, executor: undefined, admins };

  // and the only one who knows the token: the executor gets two WebApps
  // with it in their headers, one at the repo's issues, one at its labels
  const githubApps = await k.createVat(await kvat('webapp.js'), {
    egress: await k.makeDevice(repo.device),
  });
  const headers = {
    authorization: `Bearer ${repo.token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'vattr97-backlog',
    'x-github-api-version': '2022-11-28',
  };
  /** @param {string} path */
  const at = path =>
    E(githubApps.root).makeWebApp(
      `${repo.api}/repos/${repo.name}/${path}`,
      headers,
    );
  const executor = await k.createVat(await kvat('backlog/executor.js'), {
    issues: await at('issues'),
    labels: await at('labels'),
  });
  admins.push(githubApps.adminNode, executor.adminNode);
  return { planner, executor, admins };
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
  const facts = { labels: ['bug'] };

  assert.deepEqual(
    await E(planner.root).propose('the login is broken', facts),
    answer,
  );
  assert.equal(asked.length, 1);
  assert.equal(asked[0].system, systemFor(['bug']));
  assert.equal(asked[0].prompt, 'the login is broken');
  assert.ok(asked[0].schema, 'it asked for a plan of fixed shape');

  for (const admin of admins) await E(admin).restart();
  answer = {
    summary: 'Mark #3 a bug.',
    steps: [{ op: 'label', issue: 3, labels: ['bug'] }],
  };
  assert.deepEqual(await E(planner.root).propose('3 is a bug', facts), answer);

  // a plan that doesn't fit is refused in the planner's vat
  answer = {
    summary: 'Close #3 elsewhere.',
    steps: [{ op: 'close', issue: 3, repo: 'someone/else' }],
  };
  await assert.rejects(
    E(planner.root).propose('close 3', facts),
    /PlanChecker.*steps: \[0\]: .* Must match one of/,
  );
});

test("a host plans with the repo's labels and has the executor carry the plan out, across restarts", async t => {
  const github = await localGitHub(t);
  /** @type {Question[]} */
  const asked = [];
  /** @type {unknown} */
  let answer = {
    summary: 'File the login bug, and mark #1 as taking days.',
    steps: [
      {
        op: 'createIssue',
        title: 'Fix login',
        body: 'It 500s.',
        labels: ['bug'],
      },
      { op: 'label', issue: 1, labels: ['multiple-days'] },
    ],
  };
  const bridge = await localBridge(t, async q => {
    asked.push(q);
    return { json: answer };
  });
  const { planner, executor, admins } = await setUp(t, bridge, github.repo);
  assert.ok(executor);

  /** What the owner's host does with what the owner writes. @param {string} request */
  const ask = async request => {
    const labels = await E(executor.root).labels();
    const plan = await E(planner.root).propose(request, { labels });
    return E(executor.root).run(plan);
  };

  assert.deepEqual(await ask('the login 500s; #1 takes days'), [
    {
      op: 'createIssue',
      number: 3,
      url: 'https://github.com/owner/backlog/issues/3',
      labels: ['bug'],
    },
    { op: 'label', issue: 1, labels: ['bug', 'multiple-days'] },
  ]);
  assert.equal(
    asked[0].system,
    systemFor(['bug', 'finish-today', 'multiple-days']),
  );
  assert.deepEqual(
    github.issues.map(i => [
      i.number,
      i.title,
      i.labels.map((/** @type {any} */ l) => l.name),
    ]),
    [
      [1, 'old one', ['bug', 'multiple-days']],
      [2, 'a pull request', []],
      [3, 'Fix login', ['bug']],
    ],
  );

  for (const admin of admins) await E(admin).restart();
  answer = {
    summary: 'Show open bugs.',
    steps: [{ op: 'list', state: 'open', labels: ['bug'] }],
  };
  assert.deepEqual(await ask('what bugs are open?'), [
    {
      op: 'list',
      issues: [
        {
          number: 3,
          title: 'Fix login',
          state: 'open',
          labels: ['bug'],
          url: 'https://github.com/owner/backlog/issues/3',
        },
      ],
    },
  ]);

  // a label the repo lacks is refused before the plan reaches the executor
  answer = {
    summary: 'Mark #3 urgent.',
    steps: [{ op: 'label', issue: 3, labels: ['urgent'] }],
  };
  await assert.rejects(ask('3 is urgent'), /the repo has no label "urgent"/);
  // and the executor, handed such a plan anyway, refuses it too
  await assert.rejects(
    E(executor.root).run(answer),
    /step 0: the repo has no label "urgent"/,
  );
  assert.equal(
    github.requests.filter(r => r.method !== 'GET').length,
    2,
    'only the first plan wrote anything',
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

const liveModel = !!(process.env.LLM_LIVE || process.env.LLM_BRIDGE_URL);

test(
  'with LLM_LIVE=1 or LLM_BRIDGE_URL, the planner plans through a real model',
  { skip: !liveModel, timeout: 180_000 },
  async t => {
    const { planner } = await setUp(t, await liveBridge(t));
    /** @type {any} */
    const plan = await E(planner.root).propose(
      'Open a ticket to fix the flaky login test, labeled bug, and mark #12 as taking multiple days.',
      { labels: ['bug', 'finish-today', 'multiple-days'] },
    );
    t.diagnostic(JSON.stringify(plan));
    const ops = plan.steps.map((/** @type {{ op: string }} */ s) => s.op);
    assert.ok(ops.includes('createIssue'), ops.join());
    assert.ok(ops.includes('label'), ops.join());
  },
);

test(
  'with a real model, GITHUB_REPO and GITHUB_TOKEN_FILE, the robot files a labeled issue in that repo',
  {
    skip:
      !liveModel || !process.env.GITHUB_REPO || !process.env.GITHUB_TOKEN_FILE,
    timeout: 180_000,
  },
  async t => {
    const { GITHUB_REPO: name = '', GITHUB_TOKEN_FILE: tokenFile = '' } =
      process.env;
    const token = (await readFile(tokenFile, 'utf8')).trim();
    const { planner, executor } = await setUp(t, await liveBridge(t), {
      api: 'https://api.github.com',
      name,
      token,
      device: 'fetch',
    });
    assert.ok(executor);
    const labels = await E(executor.root).labels();
    t.diagnostic(`labels: ${labels.join(', ')}`);
    const label = process.env.GITHUB_LABEL ?? labels[0];
    /** @type {any} */
    const plan = await E(planner.root).propose(
      `Open an issue titled "vattr97 test: the robot planned and filed this", labeled ${label}. Body: filed by the backlog robot's live test (dckc/vattr97#72); safe to close.`,
      { labels },
    );
    t.diagnostic(`plan: ${JSON.stringify(plan)}`);
    /** @type {any[]} */
    const outcomes = await E(executor.root).run(plan);
    t.diagnostic(`outcomes: ${JSON.stringify(outcomes)}`);
    const made = outcomes.find(o => o.op === 'createIssue');
    assert.ok(made, 'it filed an issue');
    assert.deepEqual(made.labels, [label]);
  },
);

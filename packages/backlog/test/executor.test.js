/** @file The backlog executor, in one process: liveslots over an in-memory vatstore, WebApps over a fetch device, and a fake GitHub that keeps issues and labels in memory. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { makeLiveslots } from '@vattr/toybox/src/vat/liveslots.js';
import { makeFetchDevice } from '@vattr/toybox/src/devices/fetch.js';
import { buildRootObject as buildWebApp } from '@vattr/toybox/examples/webapp.js';
import { buildRootObject as buildExecutor, MAX_LISTED } from '../executor.js';
import { makeMemoryVatstore } from '@vattr/toybox/test/memory-vatstore.js';
import { makeGitHub } from './fake-github.js';

/** @import { SqlDatabase } from '@vattr/toybox/src/types.js' */

const TOKEN = 'github_pat_test';
const REPO = 'https://api.github.com/repos/owner/backlog';
const HEADERS = harden({
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'content-type': 'application/json',
  'user-agent': 'vattr97-backlog',
  'x-github-api-version': '2022-11-28',
});

/** An executor over a fake GitHub, made as a host would make it. */
/** @param {string[]} [moreLabels] labels after the fake's first three */
const setUp = (moreLabels = []) => {
  const github = makeGitHub({
    token: TOKEN,
    host: 'api.github.com',
    moreLabels,
  });
  const send = () => Promise.reject(Error('this vat imports nothing'));
  // one zone for both vats: in one process, a durable object can hold only
  // its own zone's objects, where in a kernel it would hold imports
  const { zone } = makeLiveslots({ send, kv: makeMemoryVatstore() });
  assert.ok(zone);
  const db = /** @type {SqlDatabase} */ (harden({}));
  const endowment = () => {
    throw Error('no endowments here');
  };
  const powers = harden({ E, Far, M, zone, db, endowment });
  /** @type {any} the maker as the vat defines it */
  const webApps = buildWebApp(powers, {
    egress: makeFetchDevice(github.site),
  });
  /** @type {any} the executor as the vat defines it */
  const executor = buildExecutor(powers, {
    issues: webApps.makeWebApp(`${REPO}/issues`, HEADERS),
    labels: webApps.makeWebApp(`${REPO}/labels`, HEADERS),
  });
  return { executor, ...github };
};

/** The requests that change something. @param {{ method: string }[]} requests */
const writes = requests => requests.filter(r => r.method !== 'GET');

test("an executor reads the repo's labels, and lists issues without pull requests", async () => {
  const { executor, requests } = setUp();
  assert.deepEqual(await E(executor).labels(), [
    'bug',
    'finish-today',
    'multiple-days',
  ]);
  assert.deepEqual(await E(executor).list({ state: 'closed' }), [
    {
      number: 1,
      title: 'old one',
      state: 'closed',
      labels: ['bug'],
      url: 'https://github.com/owner/backlog/issues/1',
    },
  ]);
  assert.deepEqual(
    await E(executor).list(),
    [],
    'the open one is a pull request',
  );
  assert.deepEqual(
    requests.map(r => `${r.method} ${r.path}`),
    [
      'GET /repos/owner/backlog/labels?per_page=100&page=1',
      `GET /repos/owner/backlog/issues?per_page=${MAX_LISTED}&state=closed`,
      `GET /repos/owner/backlog/issues?per_page=${MAX_LISTED}`,
    ],
  );
});

test('an executor carries out a plan: creates issues with labels, adds labels, lists', async () => {
  const { executor, requests } = setUp();
  const outcomes = await E(executor).run({
    summary: 'File the login bug; mark #1 as taking days; show open bugs.',
    steps: [
      {
        op: 'createIssue',
        title: 'Fix login',
        body: 'It 500s.',
        labels: ['bug'],
      },
      { op: 'label', issue: 1, labels: ['multiple-days'] },
      { op: 'list', state: 'open', labels: ['bug'] },
    ],
  });
  assert.deepEqual(outcomes, [
    {
      op: 'createIssue',
      number: 3,
      url: 'https://github.com/owner/backlog/issues/3',
      labels: ['bug'],
    },
    { op: 'label', issue: 1, labels: ['bug', 'multiple-days'] },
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
  assert.deepEqual(writes(requests), [
    {
      method: 'POST',
      path: '/repos/owner/backlog/issues',
      body: { title: 'Fix login', body: 'It 500s.', labels: ['bug'] },
    },
    {
      method: 'POST',
      path: '/repos/owner/backlog/issues/1/labels',
      body: { labels: ['multiple-days'] },
    },
  ]);
});

test('an executor refuses a plan before any step runs, if any of it is wrong', async () => {
  /** @param {unknown[]} steps */
  const plan = steps => ({ summary: 's', steps });
  for (const [bad, why] of /** @type {[unknown, RegExp][]} */ ([
    [plan([{ op: 'close', issue: 1 }]), /Must match one of/],
    [plan([{ op: 'comment', issue: 1, body: 'x' }]), /Must match one of/],
    [
      plan([{ op: 'createIssue', title: 't', repo: 'someone/else' }]),
      /Must match one of/,
    ],
    [
      plan([{ op: 'label', issue: 1.5, labels: ['bug'] }]),
      /step 0: .*whole number/,
    ],
    [
      plan([{ op: 'label', issue: 1, labels: [] }]),
      /step 0: .*at least one label/,
    ],
    [
      plan([
        { op: 'createIssue', title: 'fine' },
        { op: 'label', issue: 1, labels: ['urgent'] },
      ]),
      /step 1: the repo has no label "urgent"/,
    ],
    [{ steps: [] }, /summary/],
  ])) {
    const { executor, requests } = setUp();
    await assert.rejects(E(executor).run(bad), why, JSON.stringify(bad));
    assert.deepEqual(
      writes(requests),
      [],
      `nothing written for ${JSON.stringify(bad)}`,
    );
  }
});

test('an executor stops at a failing step, and says which steps already ran', async () => {
  const { executor, issues } = setUp();
  await assert.rejects(
    E(executor).run({
      summary: 's',
      steps: [
        { op: 'createIssue', title: 'first' },
        { op: 'createIssue', title: 'fail me' },
        { op: 'createIssue', title: 'never' },
      ],
    }),
    /^Error: step 1 \(createIssue\) failed: 500 on https:\/\/api\.github\.com\/repos\/owner\/backlog\/issues: .*; steps that ran: createIssue$/,
  );
  assert.deepEqual(
    issues.map(i => i.title),
    ['old one', 'a pull request', 'first'],
    'the step after the failure never ran',
  );
});

test('an executor labels issues only: not a pull request, and not a number with no issue', async () => {
  for (const [issue, why] of /** @type {[number, RegExp][]} */ ([
    [2, /^Error: step 1: 2 is a pull request, not an issue$/],
    [99, /^Error: step 1: there is no issue 99 \(404 on .*\)$/],
  ])) {
    const { executor, requests } = setUp();
    await assert.rejects(
      E(executor).run({
        summary: 's',
        steps: [
          { op: 'createIssue', title: 'fine' },
          { op: 'label', issue, labels: ['bug'] },
        ],
      }),
      why,
    );
    assert.deepEqual(writes(requests), [], `nothing written for #${issue}`);
  }
});

test("an executor reads every page of a repo's labels, so a label past the first hundred is a label", async () => {
  const more = Array.from({ length: 150 }, (_, i) => `area-${i}`);
  const { executor, requests } = setUp(more);
  const labels = await E(executor).labels();
  assert.equal(labels.length, 153);
  assert.deepEqual(
    requests.map(r => r.path),
    [
      '/repos/owner/backlog/labels?per_page=100&page=1',
      '/repos/owner/backlog/labels?per_page=100&page=2',
    ],
  );
  const [made] = await E(executor).run({
    summary: 's',
    steps: [{ op: 'createIssue', title: 't', labels: ['area-149'] }],
  });
  assert.deepEqual(made.labels, ['area-149']);
});

test('an executor has labels, list, and run, and nothing that shows its WebApps or token', async () => {
  const { executor } = setUp();
  const methods = /** @type {string[]} */ (
    await E(executor).__getMethodNames__()
  ).filter(name => !name.startsWith('__'));
  assert.deepEqual(methods.sort(), ['labels', 'list', 'run']);
  await assert.rejects(
    E(executor).list({ state: 'all' }),
    /Must match one of|state/,
    "state all isn't a choice",
  );
});

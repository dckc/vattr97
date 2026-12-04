/** @file The LLM bridge, the Llm kind, and the backlog planner, in one process: liveslots over in-memory vatstores, a fetch device over the bridge's handler, and a scripted model. */
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { makeLiveslots } from '@vattr/toybox/src/vat/liveslots.js';
import { makeFetchDevice } from '@vattr/toybox/src/devices/fetch.js';
import {
  claudeArgs,
  makeBridgeHandler,
  makeClaudeAsk,
  parseClaudeOutput,
  makeRunClaude,
} from '../llm-bridge/bridge.js';
import { buildRootObject as buildWebApp } from '@vattr/toybox/examples/webapp.js';
import { buildRootObject as buildLlm } from '../llm.js';
import {
  buildRootObject as buildPlanner,
  MAX_STEPS,
  planSchema,
  systemFor,
} from '../planner.js';
import { makeMemoryVatstore } from '@vattr/toybox/test/memory-vatstore.js';

/** @import { Remote, SqlDatabase } from '@vattr/toybox/src/types.js' */
/** @import { Answer, Question } from '../llm-bridge/bridge.js' */

const SECRET = 's3cret';
const BRIDGE = 'http://bridge.example/ask';

/** A db for vats that use none. */
const noDb = /** @type {SqlDatabase} */ (harden({}));
const endowment = () => {
  throw Error('no endowments here');
};

/** Powers over a fresh in-memory vatstore, for one vat. */
const powers = () => {
  const send = () => Promise.reject(Error('this vat imports nothing'));
  const { zone } = makeLiveslots({ send, kv: makeMemoryVatstore() });
  assert.ok(zone);
  return harden({ E, Far, M, zone, db: noDb, endowment });
};

/**
 * A bridge at bridge.example, its model answering as `model` does; and
 * what it was asked, in order.
 *
 * @param {(q: Question) => Answer} model
 */
const makeBridge = model => {
  /** @type {Question[]} */
  const asked = [];
  const handler = makeBridgeHandler({
    secret: SECRET,
    ask: async q => (asked.push(q), model(q)),
  });
  /** @param {Request} request */
  const site = async request =>
    new URL(request.url).host === 'bridge.example'
      ? handler(request)
      : new Response('egress refused', { status: 403 });
  return { asked, handler, site };
};

/**
 * An Llm at a bridge whose model answers as `model` does, as a host would
 * make it: a WebApp at the bridge's `/ask`, with the secret in its headers.
 *
 * @param {(q: Question) => Answer} model
 */
const makeLlm = model => {
  const bridge = makeBridge(model);
  // one zone for every vat here: in one process, a durable object can hold
  // only its own zone's objects, where in a kernel it would hold imports
  const vatPowers = powers();
  const webApps = buildWebApp(vatPowers, {
    egress: makeFetchDevice(bridge.site),
  });
  /** @type {Remote} */
  const endpoint = /** @type {any} the maker as the vat defines it */ (webApps)
    .makeWebApp(BRIDGE)
    .withHeaders({ authorization: `Bearer ${SECRET}` });
  /** @type {any} the maker as the vat defines it */
  const llms = buildLlm(vatPowers, undefined);
  return { ...bridge, vatPowers, llm: llms.makeLlm(endpoint) };
};

/** @param {string} body @param {Record<string, string>} [headers] */
const post = (body, headers = { authorization: `Bearer ${SECRET}` }) =>
  new Request(BRIDGE, { method: 'POST', headers, body });

test('the bridge answers POST /ask from who shows its secret, with a well-formed question', async () => {
  const { handler, asked } = makeBridge(() => ({ text: 'hi' }));
  /** @param {Request} r */
  const status = async r => (await handler(r)).status;
  assert.equal(await status(new Request('http://bridge.example/other')), 404);
  assert.equal(await status(new Request(BRIDGE)), 405);
  assert.equal(await status(post('{}', {})), 401);
  assert.equal(
    await status(post('{}', { authorization: 'Bearer wrong' })),
    401,
  );
  assert.equal(await status(post('not json')), 400);
  for (const bad of [
    [],
    { system: 's' },
    { system: 's', prompt: 1 },
    { system: 's', prompt: 'p', model: 'opus' },
    { system: 's', prompt: 'p', schema: [] },
    { system: 's', prompt: 'x'.repeat(32_001) },
  ]) {
    const res = await handler(post(JSON.stringify(bad)));
    assert.equal(res.status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual(asked, [], 'nothing bad reached the model');
  const ok = await handler(post(JSON.stringify({ system: 's', prompt: 'p' })));
  assert.deepEqual(
    { status: ok.status, body: await ok.json() },
    { status: 200, body: { text: 'hi' } },
  );
  assert.deepEqual(asked, [{ system: 's', prompt: 'p' }]);
});

test('the bridge says the model failed, and not why, when it does', async () => {
  /** @type {string[]} */
  const logged = [];
  const handler = makeBridgeHandler({
    secret: SECRET,
    ask: async () => {
      throw Error('token expired for someone@example.com');
    },
    log: m => void logged.push(m),
  });
  const res = await handler(post(JSON.stringify({ system: 's', prompt: 'p' })));
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'the model failed' });
  assert.match(logged.join(''), /token expired/);
});

/**
 * A fake `spawn`, and its children: each answers `stdout` and exits 0 when
 * told to `finish()`, and records whether it was killed.
 */
const makeFakeSpawn = () => {
  /** @type {any[]} */
  const children = [];
  /** @param {string} bin @param {string[]} args @param {{ cwd: string }} opts */
  const spawn = (bin, args, { cwd }) => {
    const child = Object.assign(new EventEmitter(), {
      bin,
      args,
      cwd,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: { end: (/** @type {string} */ s) => (child.stdinText = s) },
      stdinText: '',
      killed: '',
      /** @param {string} signal */
      kill: signal => {
        child.killed = signal;
        child.emit('close', null);
      },
      /** @param {string} out */
      finish: out => {
        child.stdout.emit('data', Buffer.from(out));
        child.emit('close', 0);
      },
    });
    children.push(child);
    return child;
  };
  return { spawn, children };
};

/** Timers that fire when told to. */
const makeFakeTimers = () => {
  /** @type {Map<number, () => void>} */
  const pending = new Map();
  let next = 0;
  return {
    /** @param {() => void} f */
    setTimeout: f => (pending.set((next += 1), f), next),
    /** @param {number} t */
    clearTimeout: t => void pending.delete(t),
    fireAll: () => {
      for (const [t, f] of pending) (pending.delete(t), f());
    },
    pending,
  };
};

test('claude runs in its scratch dir, with the prompt on stdin, and is killed if it outlives its timeout', async () => {
  const { spawn, children } = makeFakeSpawn();
  const timers = makeFakeTimers();
  const run = makeRunClaude({
    spawn: /** @type {any} a fake */ (spawn),
    ...timers,
    bin: '/bin/claude',
    cwd: '/scratch',
    timeoutMs: 120_000,
  });

  const answered = run(['-p'], 'the prompt');
  children[0].finish('{"result":"ok"}');
  assert.equal(await answered, '{"result":"ok"}');
  assert.equal(children[0].stdinText, 'the prompt');
  assert.equal(children[0].cwd, '/scratch');
  assert.equal(children[0].bin, '/bin/claude');
  assert.equal(children[0].killed, '');
  assert.equal(timers.pending.size, 0, 'its timer was cleared');

  const hung = run(['-p'], 'the prompt');
  timers.fireAll();
  await assert.rejects(hung, /^Error: claude: no answer in 120s$/);
  assert.equal(children[1].killed, 'SIGKILL');
});

test('a bridge answers at most maxInFlight questions at once; more are told to try again', async () => {
  /** @type {((a: Answer) => void)[]} */
  const waiting = [];
  const handler = makeBridgeHandler({
    secret: SECRET,
    ask: () => new Promise(resolve => waiting.push(resolve)),
    maxInFlight: 2,
  });
  const ask = () => handler(post(JSON.stringify({ system: 's', prompt: 'p' })));
  const first = ask();
  const second = ask();
  await new Promise(resolve => setImmediate(resolve));
  const third = await ask();
  assert.equal(third.status, 503);
  assert.equal(third.headers.get('retry-after'), '5');
  for (const resolve of waiting) resolve({ text: 'done' });
  assert.deepEqual([(await first).status, (await second).status], [200, 200]);
  // and once they're answered, there's room again
  const fourth = ask();
  await new Promise(resolve => setImmediate(resolve));
  waiting[2]({ text: 'again' });
  assert.equal((await fourth).status, 200);
});

test('claude -p runs with no tools, MCP servers, settings, or session; the prompt goes on stdin', async () => {
  const schema = { type: 'object' };
  assert.deepEqual(claudeArgs({ system: 'sys', schema }, 'haiku'), [
    '-p',
    '--output-format',
    'json',
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt',
    'sys',
    '--json-schema',
    '{"type":"object"}',
    '--model',
    'haiku',
  ]);
  /** @type {[string[], string][]} */
  const runs = [];
  const ask = makeClaudeAsk({
    run: async (args, stdin) => {
      runs.push([args, stdin]);
      return JSON.stringify({ is_error: false, result: 'hello' });
    },
  });
  assert.deepEqual(await ask({ system: 'sys', prompt: 'the prompt' }), {
    text: 'hello',
  });
  assert.equal(runs[0][1], 'the prompt');
  assert.ok(!runs[0][0].includes('the prompt'), 'not in argv');
  assert.ok(!runs[0][0].includes('--model'), "the CLI's default model");

  assert.deepEqual(
    parseClaudeOutput(
      JSON.stringify({
        is_error: false,
        result: '{}',
        structured_output: { a: 1 },
      }),
      true,
    ),
    { json: { a: 1 } },
  );
  assert.throws(
    () =>
      parseClaudeOutput(
        JSON.stringify({ is_error: true, subtype: 'error_max_turns' }),
        false,
      ),
    /claude: error_max_turns/,
  );
  // a bad token: is_error, yet subtype success; the result says why
  assert.throws(
    () =>
      parseClaudeOutput(
        JSON.stringify({
          is_error: true,
          subtype: 'success',
          api_error_status: 401,
          result: 'Failed to authenticate. API Error: 401 Invalid bearer token',
        }),
        false,
      ),
    /^Error: claude: Failed to authenticate\. .* \(401\)$/,
  );
  assert.throws(
    () =>
      parseClaudeOutput(JSON.stringify({ is_error: false, result: 'x' }), true),
    /no structured_output/,
  );
});

test("an Llm asks through its endpoint, the bridge's secret in headers it can't read", async () => {
  const { llm, asked } = makeLlm(({ schema }) =>
    schema ? { json: { word: 'ok' } } : { text: 'plain' },
  );
  assert.equal(await E(llm).ask('sys', 'hi'), 'plain');
  assert.deepEqual(await E(llm).askJson('sys', 'hi', { type: 'object' }), {
    word: 'ok',
  });
  assert.deepEqual(asked, [
    { system: 'sys', prompt: 'hi' },
    { system: 'sys', prompt: 'hi', schema: { type: 'object' } },
  ]);
  // an Llm has ask and askJson, and nothing that shows its endpoint
  const methods = /** @type {string[]} */ (
    await E(llm).__getMethodNames__()
  ).filter(name => !name.startsWith('__'));
  assert.deepEqual(methods.sort(), ['ask', 'askJson']);
  await assert.rejects(E(llm).ask('sys', 1), /Must be a string/);
});

test('an Llm made with the wrong secret, or a bridge answering garbage, fails plainly', async () => {
  const bridge = makeBridge(() => ({ text: 'never' }));
  const vatPowers = powers();
  const webApps = /** @type {any} */ (
    buildWebApp(vatPowers, { egress: makeFetchDevice(bridge.site) })
  );
  /** @type {any} */
  const llms = buildLlm(vatPowers, undefined);
  const wrong = llms.makeLlm(
    webApps.makeWebApp(BRIDGE).withHeaders({ authorization: 'Bearer nope' }),
  );
  await assert.rejects(
    E(wrong).ask('s', 'p'),
    /^Error: 401 on http:\/\/bridge\.example\/ask/,
  );

  const garbage = makeLlm(() => /** @type {any} */ ({ nope: 1 })).llm;
  await assert.rejects(E(garbage).ask('s', 'p'), /llm: no text in answer/);
  await assert.rejects(
    E(garbage).askJson('s', 'p', {}),
    /llm: no json in answer/,
  );

  // JSON that isn't an object: its own error, not a TypeError
  const nullish = makeLlm(() => /** @type {any} */ (null)).llm;
  for (const answer of [
    E(nullish).ask('s', 'p'),
    E(nullish).askJson('s', 'p', {}),
  ])
    await assert.rejects(
      answer,
      /^Error: llm: the bridge answered JSON that is not an object$/,
    );
});

/** The repo's labels, as an executor would read them. */
const LABELS = ['bug', 'finish-today', 'multiple-days'];

/** @param {unknown} json a model that answers `json` to whatever it's asked */
const planner = json => {
  const { llm, asked, vatPowers } = makeLlm(() => ({ json }));
  /** @type {any} the planner as the vat defines it */
  const p = buildPlanner(vatPowers, { llm });
  return { planner: p, asked };
};

test("the planner asks for a plan of fixed shape, with the repo's labels, and hands back one that fits", async () => {
  const plan = {
    summary: 'File the login bug, and mark #3 as taking days.',
    steps: [
      { op: 'createIssue', title: 'Fix login', labels: ['bug'] },
      { op: 'createIssue', title: 'Write it up', body: 'For the team.' },
      { op: 'label', issue: 3, labels: ['multiple-days'] },
      { op: 'list', state: 'open', labels: ['bug'] },
    ],
  };
  const { planner: p, asked } = planner(plan);
  assert.deepEqual(
    await E(p).propose('file the login bug; #3 takes days', { labels: LABELS }),
    plan,
  );
  assert.deepEqual(asked, [
    {
      system: systemFor(LABELS),
      prompt: 'file the login bug; #3 takes days',
      schema: planSchema(LABELS),
    },
  ]);
  assert.match(asked[0].system, /"bug", "finish-today", "multiple-days"/);
  assert.deepEqual(
    await E(
      planner({ summary: 'Not about the backlog.', steps: [] }).planner,
    ).propose("what's the weather?", { labels: LABELS }),
    { summary: 'Not about the backlog.', steps: [] },
  );
});

test("the planner refuses a plan that doesn't fit, whatever the model says", async () => {
  /** @param {unknown[]} steps */
  const withSteps = steps => ({ summary: 's', steps });
  for (const [bad, why] of /** @type {[unknown, RegExp][]} */ ([
    [{ steps: [] }, /summary/],
    [{ summary: 's', steps: [], extra: 1 }, /extra/],
    [withSteps([{ op: 'deleteRepo' }]), /Must match one of/],
    // ops the executor can't carry out are refused here already
    [withSteps([{ op: 'close', issue: 3 }]), /Must match one of/],
    [withSteps([{ op: 'comment', issue: 3, body: 'x' }]), /Must match one of/],
    [
      withSteps([{ op: 'label', issue: 3, labels: ['bug'], repo: 'o/r' }]),
      /Must match one of/,
    ],
    [
      withSteps([{ op: 'label', issue: '3', labels: ['bug'] }]),
      /Must match one of/,
    ],
    [
      withSteps([{ op: 'label', issue: 0, labels: ['bug'] }]),
      /Must match one of/,
    ],
    [withSteps([{ op: 'label', issue: 2.5, labels: ['bug'] }]), /whole number/],
    [withSteps([{ op: 'label', issue: 3, labels: [] }]), /at least one label/],
    [
      withSteps([{ op: 'label', issue: 3, labels: ['urgent'] }]),
      /the repo has no label "urgent"/,
    ],
    [
      withSteps([{ op: 'createIssue', title: 't', labels: ['made-up'] }]),
      /the repo has no label "made-up"/,
    ],
    [
      withSteps([{ op: 'createIssue', title: 't', labels: 'bug' }]),
      /Must match one of/,
    ],
    [withSteps([{ op: 'list', state: 'all' }]), /Must match one of/],
    [
      withSteps(Array(MAX_STEPS + 1).fill({ op: 'list' })),
      /Array length .* must be <= limit/,
    ],
    ['just text', /summary|copyRecord|record/],
  ])) {
    await assert.rejects(
      E(planner(bad).planner).propose('anything', { labels: LABELS }),
      why,
      JSON.stringify(bad).slice(0, 80),
    );
  }
  // and it takes the repo's labels as a record of names, nothing else
  await assert.rejects(
    E(planner({ summary: 's', steps: [] }).planner).propose('x', ['bug']),
    /"propose" method of \(Planner\): arg 1: .* Must be a copyRecord/,
  );
});

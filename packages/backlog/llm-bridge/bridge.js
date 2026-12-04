/**
 * @file An LLM bridge: one HTTP endpoint, `POST /ask`, in front of a model
 * a vat can't reach on its own. It holds what reaches the model (here, a
 * Claude subscription's token, through `claude -p`), and the model and
 * flags it runs with; a caller sends a system prompt, a prompt, and
 * optionally a JSON Schema, and gets text or JSON back. A vat reaches it
 * through a WebApp whose headers carry the bridge's secret (see
 * ../llm.js), so it knows neither the secret, nor the provider, nor
 * the model.
 *
 * Wire format:
 *
 *     POST /ask
 *     authorization: Bearer <secret>
 *     { "system": "...", "prompt": "...", "schema"?: { ...JSON Schema } }
 *
 *     200 { "text": "..." }          without a schema
 *     200 { "json": ... }            with one, as the model filled it in
 *     4xx/502/503 { "error": "..." }    503: busy, with retry-after
 */
import { parseArgs } from 'node:util';

/**
 * @import { IncomingMessage, ServerResponse, Server } from 'node:http';
 * @import { ChildProcess } from 'node:child_process';
 */

/** What a caller asks. @typedef {{ system: string, prompt: string, schema?: Record<string, unknown> }} Question */
/** What the model answered. @typedef {{ text: string } | { json: unknown }} Answer */
/** @typedef {(question: Question) => Promise<Answer>} Ask */

/** The most a system prompt or prompt may hold, in characters: a bound on what one request can spend. */
export const MAX_CHARS = 32_000;

/** @param {unknown} x @returns {x is Record<string, unknown>} */
const isRecord = x => typeof x === 'object' && x !== null && !Array.isArray(x);

/** @param {number} status @param {unknown} body */
const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * `body` as a {@link Question}, or why not.
 *
 * @param {unknown} body
 * @returns {Question | string}
 */
export const parseQuestion = body => {
  if (!isRecord(body)) return 'the body is a JSON object';
  const { system, prompt, schema, ...rest } = body;
  const extra = Object.keys(rest);
  if (extra.length) return `unknown fields: ${extra.join(', ')}`;
  if (typeof system !== 'string') return 'system is a string';
  if (typeof prompt !== 'string') return 'prompt is a string';
  if (system.length > MAX_CHARS || prompt.length > MAX_CHARS)
    return `system and prompt are at most ${MAX_CHARS} characters`;
  if (schema !== undefined && !isRecord(schema))
    return 'schema is a JSON Schema object';
  return schema === undefined ? { system, prompt } : { system, prompt, schema };
};

/**
 * The bridge, as a fetch handler: it answers `POST /ask` from whoever
 * shows `secret`, and nothing else.
 *
 * @param {object} io
 * @param {Ask} io.ask the model
 * @param {string} io.secret what callers show, as `authorization: Bearer <secret>`
 * @param {(message: string) => void} [io.log]
 * @param {number} [io.maxInFlight] how many questions it answers at once; more get 503
 * @returns {(request: Request) => Promise<Response>}
 */
export const makeBridgeHandler = ({
  ask,
  secret,
  log = () => {},
  maxInFlight = MAX_IN_FLIGHT,
}) => {
  if (!secret) throw Error('a bridge needs a secret');
  let inFlight = 0;
  return async request => {
    const { pathname } = new URL(request.url);
    if (pathname !== '/ask') return json(404, { error: 'not found' });
    if (request.method !== 'POST') return json(405, { error: 'POST only' });
    if (request.headers.get('authorization') !== `Bearer ${secret}`)
      return json(401, { error: 'unauthorized' });
    let body;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return json(400, { error: 'the body is JSON' });
    }
    const question = parseQuestion(body);
    if (typeof question === 'string') return json(400, { error: question });
    // each question runs a model: no more than maxInFlight at once
    if (inFlight >= maxInFlight) {
      const res = json(503, { error: 'busy; try again shortly' });
      res.headers.set('retry-after', '5');
      return res;
    }
    inFlight += 1;
    try {
      return json(200, await ask(question));
    } catch (err) {
      // the model's failure, not the caller's: say so without its details
      log(`ask failed: ${err instanceof Error ? err.message : err}\n`);
      return json(502, { error: 'the model failed' });
    } finally {
      inFlight -= 1;
    }
  };
};

/** How many questions a bridge answers at once, by default. */
export const MAX_IN_FLIGHT = 2;
/** How long `claude` may take to answer, by default, in seconds. */
export const TIMEOUT_SECONDS = 120;

/**
 * Run `claude` as a child process: its stdout, once it exits. A child
 * still running after `timeoutMs` is killed, and the run fails.
 *
 * @param {object} io
 * @param {(cmd: string, args: string[], opts: object) => ChildProcess} io.spawn
 * @param {(f: () => void, ms: number) => unknown} io.setTimeout
 * @param {(t: any) => void} io.clearTimeout
 * @param {string} io.bin the claude CLI
 * @param {string} io.cwd where it runs: somewhere with nothing to read
 * @param {number} io.timeoutMs
 * @returns {(args: string[], stdin: string) => Promise<string>}
 */
export const makeRunClaude =
  ({ spawn, setTimeout, clearTimeout, bin, cwd, timeoutMs }) =>
  (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      /** @type {Buffer[]} */
      const out = [];
      /** @type {Buffer[]} */
      const err = [];
      child.stdout?.on('data', c => out.push(c));
      child.stderr?.on('data', c => err.push(c));
      child.on('error', e => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', code => {
        clearTimeout(timer);
        if (timedOut)
          return reject(Error(`claude: no answer in ${timeoutMs / 1000}s`));
        const stdout = Buffer.concat(out).toString();
        // claude -p reports a model's failure in its JSON, with a nonzero exit
        if (code === 0 || stdout.trim().startsWith('{')) resolve(stdout);
        else reject(Error(`claude exited ${code}: ${Buffer.concat(err)}`));
      });
      child.stdin?.end(stdin);
    });

/**
 * `claude -p`'s arguments for `question`: no tools, no MCP servers, no
 * settings, no slash commands, and no session kept, so the model can only
 * answer. The prompt goes on stdin, not here.
 *
 * @param {Omit<Question, 'prompt'>} question
 * @param {string} [model] a model alias or name; the CLI's default if none
 */
export const claudeArgs = ({ system, schema }, model) => [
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
  system,
  ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
  ...(model ? ['--model', model] : []),
];

/**
 * `claude -p --output-format json`'s stdout as an {@link Answer}.
 *
 * @param {string} stdout
 * @param {boolean} structured whether it was asked for JSON
 * @returns {Answer}
 */
export const parseClaudeOutput = (stdout, structured) => {
  /** @type {unknown} */
  const out = JSON.parse(stdout);
  if (!isRecord(out)) throw Error('claude: output is not an object');
  if (out.is_error) {
    // its subtype can say `success` when it isn't; its result says why
    const why =
      typeof out.result === 'string' ? out.result.slice(0, 200) : out.subtype;
    const status = out.api_error_status ? ` (${out.api_error_status})` : '';
    throw Error(`claude: ${why ?? 'error'}${status}`);
  }
  if (structured) {
    if (!('structured_output' in out))
      throw Error('claude: no structured_output');
    return { json: out.structured_output };
  }
  if (typeof out.result !== 'string') throw Error('claude: no result');
  return { text: out.result };
};

/**
 * The model as `claude -p` answers it, run with `run`.
 *
 * @param {object} io
 * @param {(args: string[], stdin: string) => Promise<string>} io.run runs `claude` with `args`, answers its stdout
 * @param {string} [io.model]
 * @returns {Ask}
 */
export const makeClaudeAsk =
  ({ run, model }) =>
  async ({ system, prompt, schema }) =>
    parseClaudeOutput(
      await run(claudeArgs({ system, schema }, model), prompt),
      schema !== undefined,
    );

/** The most bytes a request's body may hold, by default: a bound on what one request can make a server hold. */
export const MAX_BODY = 1024 * 1024;

/**
 * A Node `http` listener that answers as `handler` does. Nothing a
 * request does can stop the server: a body over `maxBody` is refused
 * (413) as soon as it says so or goes over, before it's all read; a
 * request fetch can't express, such as `TRACE`, is refused (400); and a
 * handler that throws answers 500. Each request is answered once.
 *
 * @param {(request: Request) => Promise<Response>} handler
 * @param {string} origin what request URLs are relative to
 * @param {object} [opts]
 * @param {number} [opts.maxBody]
 * @param {(message: string) => void} [opts.log]
 * @returns {(req: IncomingMessage, res: ServerResponse) => void}
 */
export const nodeListener =
  (handler, origin, { maxBody = MAX_BODY, log = () => {} } = {}) =>
  (req, res) => {
    let answered = false;
    /** @param {number} status @param {unknown} body @param {Record<string, string>} [headers] */
    const answer = (status, body, headers = {}) => {
      if (answered) return;
      answered = true;
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, {
        'content-type': 'application/json',
        ...headers,
      });
      res.end(text);
    };
    /** Refuse an oversized body, and stop reading it. */
    const tooLarge = () => {
      answer(
        413,
        { error: `the body is over ${maxBody} bytes` },
        {
          connection: 'close',
        },
      );
      req.destroy();
    };
    if (Number(req.headers['content-length'] ?? 0) > maxBody) return tooLarge();
    req.on('error', err => {
      log(`request: ${err.message}\n`);
      answer(400, { error: 'bad request' });
    });
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > maxBody) tooLarge();
      else chunks.push(c);
    });
    req.on('end', async () => {
      if (answered) return;
      const method = req.method ?? 'GET';
      /** @type {Request} */
      let request;
      try {
        /** @type {[string, string][]} */
        const headers = [];
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === 'string') headers.push([k, v]);
        const body =
          method === 'GET' || method === 'HEAD'
            ? undefined
            : Buffer.concat(chunks).toString();
        request = new Request(new URL(req.url ?? '/', origin), {
          method,
          headers,
          body,
        });
      } catch (err) {
        // fetch refuses some methods (CONNECT, TRACE, TRACK) and some URLs
        log(
          `${method} ${req.url}: ${err instanceof Error ? err.message : err}\n`,
        );
        return answer(400, { error: 'bad request' });
      }
      try {
        const response = await handler(request);
        const text = await response.text();
        if (answered) return;
        answered = true;
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(text);
      } catch (err) {
        log(
          `${method} ${req.url}: ${err instanceof Error ? err.message : err}\n`,
        );
        answer(500, { error: 'internal error' });
      }
    });
  };

const HELP = `usage: llm-bridge [--host H] [--port N] [--model M] [--timeout S] [--concurrency N]

Serves POST /ask on H:N (127.0.0.1:8790 by default), answered by
\`claude -p\`. Listen elsewhere than loopback only where something else
keeps it local, as a container whose port is published on 127.0.0.1.
Its secret is LLM_BRIDGE_SECRET, or a new one it prints. claude
authenticates as it would anyway: CLAUDE_CODE_OAUTH_TOKEN (from
\`claude setup-token\`) for a subscription, or your login.
A question gets --timeout seconds (${TIMEOUT_SECONDS} by default) before claude is
killed; at most --concurrency (${MAX_IN_FLIGHT}) run at once, and more are told
to try again (503).
`;

/**
 * @param {object} io
 * @param {string[]} io.args
 * @param {(text: string) => void} io.print
 * @param {(text: string) => void} io.log
 * @param {Promise<unknown>} io.stopped
 * @param {string | undefined} io.secret
 * @param {() => string} io.newSecret
 * @param {(timeoutMs: number) => (args: string[], stdin: string) => Promise<string>} io.makeRun runs claude, given how long it may take; see makeRunClaude
 * @param {(listener: (req: IncomingMessage, res: ServerResponse) => void) => Server} io.createServer
 */
export const main = async ({
  args,
  print,
  log,
  stopped,
  secret,
  newSecret,
  makeRun,
  createServer,
}) => {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        host: { type: 'string' },
        port: { type: 'string' },
        model: { type: 'string' },
        timeout: { type: 'string' },
        concurrency: { type: 'string' },
      },
    }));
  } catch {
    return print(HELP);
  }
  const port = Number(values.port ?? '8790');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return print(HELP);
  const timeout = Number(values.timeout ?? TIMEOUT_SECONDS);
  const concurrency = Number(values.concurrency ?? MAX_IN_FLIGHT);
  if (!(timeout > 0) || !Number.isInteger(concurrency) || concurrency < 1)
    return print(HELP);
  const theSecret = secret || newSecret();
  const handler = makeBridgeHandler({
    ask: makeClaudeAsk({ run: makeRun(timeout * 1000), model: values.model }),
    secret: theSecret,
    log,
    maxInFlight: concurrency,
  });
  const host = values.host ?? '127.0.0.1';
  const origin = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const server = createServer(nodeListener(handler, origin, { log }));
  await new Promise(resolve =>
    server.listen(port, host, () => resolve(undefined)),
  );
  print(`llm bridge: ${origin}/ask\n`);
  if (!secret) print(`secret: ${theSecret}\n`);
  await stopped;
  await new Promise(resolve => server.close(resolve));
};

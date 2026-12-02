/**
 * @file An LLM bridge: one HTTP endpoint, `POST /ask`, in front of a model
 * a vat can't reach on its own. It holds what reaches the model (here, a
 * Claude subscription's token, through `claude -p`), and the model and
 * flags it runs with; a caller sends a system prompt, a prompt, and
 * optionally a JSON Schema, and gets text or JSON back. A vat reaches it
 * through a WebApp whose headers carry the bridge's secret (see
 * examples/llm.js), so it knows neither the secret, nor the provider, nor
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
 *     4xx/502 { "error": "..." }
 */
import { parseArgs } from 'node:util';

/**
 * @import { IncomingMessage, ServerResponse, Server } from 'node:http';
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
 * @returns {(request: Request) => Promise<Response>}
 */
export const makeBridgeHandler = ({ ask, secret, log = () => {} }) => {
  if (!secret) throw Error('a bridge needs a secret');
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
    try {
      return json(200, await ask(question));
    } catch (err) {
      // the model's failure, not the caller's: say so without its details
      log(`ask failed: ${err instanceof Error ? err.message : err}\n`);
      return json(502, { error: 'the model failed' });
    }
  };
};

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

/**
 * A Node `http` listener that answers as `handler` does.
 *
 * @param {(request: Request) => Promise<Response>} handler
 * @param {string} origin what request URLs are relative to
 * @returns {(req: IncomingMessage, res: ServerResponse) => void}
 */
export const nodeListener = (handler, origin) => (req, res) => {
  /** @type {Buffer[]} */
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const method = req.method ?? 'GET';
    /** @type {[string, string][]} */
    const headers = [];
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === 'string') headers.push([k, v]);
    const body =
      method === 'GET' || method === 'HEAD'
        ? undefined
        : Buffer.concat(chunks).toString();
    const response = await handler(
      new Request(new URL(req.url ?? '/', origin), { method, headers, body }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
};

const HELP = `usage: llm-bridge [--host H] [--port N] [--model M]

Serves POST /ask on H:N (127.0.0.1:8790 by default), answered by
\`claude -p\`. Listen elsewhere than loopback only where something else
keeps it local, as a container whose port is published on 127.0.0.1.
Its secret is LLM_BRIDGE_SECRET, or a new one it prints. claude
authenticates as it would anyway: CLAUDE_CODE_OAUTH_TOKEN (from
\`claude setup-token\`) for a subscription, or your login.
`;

/**
 * @param {object} io
 * @param {string[]} io.args
 * @param {(text: string) => void} io.print
 * @param {(text: string) => void} io.log
 * @param {Promise<unknown>} io.stopped
 * @param {string | undefined} io.secret
 * @param {() => string} io.newSecret
 * @param {(args: string[], stdin: string) => Promise<string>} io.run
 * @param {(listener: (req: IncomingMessage, res: ServerResponse) => void) => Server} io.createServer
 */
export const main = async ({
  args,
  print,
  log,
  stopped,
  secret,
  newSecret,
  run,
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
      },
    }));
  } catch {
    return print(HELP);
  }
  const port = Number(values.port ?? '8790');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return print(HELP);
  const theSecret = secret || newSecret();
  const handler = makeBridgeHandler({
    ask: makeClaudeAsk({ run, model: values.model }),
    secret: theSecret,
    log,
  });
  const host = values.host ?? '127.0.0.1';
  const origin = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const server = createServer(nodeListener(handler, origin));
  await new Promise(resolve =>
    server.listen(port, host, () => resolve(undefined)),
  );
  print(`llm bridge: ${origin}/ask\n`);
  if (!secret) print(`secret: ${theSecret}\n`);
  await stopped;
  await new Promise(resolve => server.close(resolve));
};

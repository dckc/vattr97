# LLM bridge

One HTTP endpoint, `POST /ask`, in front of Claude. The backlog planner
asks it for plans, without holding any credential or knowing which model
answers.

```
planner vat ──► Llm vat (../llm.js) ──► WebApp (secret in its headers) ──► lan device ──► bridge ──► claude -p ──► your Claude subscription
```

The bridge holds the token and chooses the model. Callers send a system
prompt, a prompt, and optionally a JSON Schema, and get text or JSON back.
`claude` runs with no tools, MCP servers, settings, slash commands, or
saved session, so all it can do is answer.

| File           | What it is                                                    |
| -------------- | ------------------------------------------------------------- |
| `bridge.js`    | the bridge: request checks, `claude -p` arguments, its output |
| `serve.js`     | the script that serves it on a port                           |
| `Dockerfile`   | the bridge and a pinned Claude Code, in a container           |
| `compose.yaml` | runs the container, locked down, on 127.0.0.1                 |

## What you need

- A Claude Pro, Max, or Team subscription, and a token for it:
  `claude setup-token` opens your browser, and prints a token valid for a
  year. Any machine with [Claude Code](https://code.claude.com) can make it.
  (Without Docker, an API key works too: set `ANTHROPIC_API_KEY` instead.)
- A secret for callers to show, made up by you:
  `openssl rand -base64 24`.
- Either Docker, or Node 22+ with `claude` installed.

The bridge is for your own use: Anthropic doesn't allow offering a
claude.ai login to other people's products, so don't share a bridge that
runs on your subscription.

## Run it with Docker

From `packages/backlog`:

```sh
export CLAUDE_CODE_OAUTH_TOKEN=...                  # from claude setup-token
export LLM_BRIDGE_SECRET=$(openssl rand -base64 24)
docker compose -f llm-bridge/compose.yaml up --build
```

It serves `http://127.0.0.1:8790/ask`, and refuses to start without both
variables. The model is Haiku unless you set `LLM_MODEL` (`sonnet`,
`opus`, or a full model name). The container is reachable from this
machine only, its filesystem is read-only, and it has no Linux
capabilities.

Stop it with Ctrl-C, or `docker compose -f llm-bridge/compose.yaml down`.

## Run it without Docker

From `packages/backlog`, with `claude` on your `PATH`:

```sh
export CLAUDE_CODE_OAUTH_TOKEN=...   # or skip it: claude uses your login
export LLM_BRIDGE_SECRET=...         # or skip it: the bridge prints a new one
node llm-bridge/serve.js --port 8790 --model haiku
```

| Option / variable   | Default      | Meaning                                            |
| ------------------- | ------------ | -------------------------------------------------- |
| `--port`            | `8790`       | port to listen on                                  |
| `--host`            | `127.0.0.1`  | address to listen on; keep it loopback             |
| `--model`           | claude's     | model alias or name                                |
| `--timeout`         | `120`        | seconds before a question's claude is killed (502) |
| `--concurrency`     | `2`          | questions answered at once; more get 503           |
| `LLM_BRIDGE_SECRET` | new, printed | what callers send as `Bearer <secret>`             |
| `CLAUDE_BIN`        | `claude`     | path to the claude CLI                             |

`claude` runs in an empty scratch directory, so it reads no project files
or CLAUDE.md.

## Try it

```sh
curl -s http://127.0.0.1:8790/ask \
  -H "authorization: Bearer $LLM_BRIDGE_SECRET" \
  -d '{"system":"Answer in one word.","prompt":"Capital of France?"}'
# {"text":"Paris"}

curl -s http://127.0.0.1:8790/ask \
  -H "authorization: Bearer $LLM_BRIDGE_SECRET" \
  -d '{"system":"Answer in JSON.","prompt":"Capital of France?",
       "schema":{"type":"object","properties":{"city":{"type":"string"}},
                 "required":["city"],"additionalProperties":false}}'
# {"json":{"city":"Paris"}}
```

| Answer  | Means                                                                                                                                          |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 200     | `{ "text": ... }`, or `{ "json": ... }` when you sent a schema                                                                                 |
| 400     | the body isn't `{ system, prompt, schema? }`, or a prompt is over 32,000 characters, or the request isn't one fetch can express (e.g. `TRACE`) |
| 401     | wrong or missing secret                                                                                                                        |
| 404/405 | not `POST /ask`                                                                                                                                |
| 413     | the body is over 1 MiB; it's refused before it's all read                                                                                      |
| 502     | claude failed, or took longer than `--timeout`; the bridge's log says why (callers aren't told)                                                |
| 503     | `--concurrency` questions are already running; try again (`retry-after: 5`)                                                                    |

## Plan through it from a toybox

The live planner test starts a toybox in workerd, makes the WebApp, Llm
and planner vats as a host would, and asks the bridge for a plan. With the
bridge running, from `packages/backlog` (Node 22+):

```sh
yarn workspace @vattr/toybox run build
LLM_BRIDGE_URL=http://127.0.0.1:8790/ask LLM_BRIDGE_SECRET=$LLM_BRIDGE_SECRET \
  node --import @vattr/toybox/src/node-lockdown.js --test test/backlog.test.js
```

Without `LLM_BRIDGE_URL`, `LLM_LIVE=1` runs the same test against
`claude` on this machine, with no bridge to start. Without either, it runs
against a scripted model only.

In your own setup, a host does what the test does
(`test/backlog.test.js`, `setUp`):

```js
const webApps = await k.createVat(webAppSource, { egress: lanDevice });
const endpoint = await E(E(webApps.root).makeWebApp(bridgeUrl)).withHeaders({
  authorization: `Bearer ${secret}`,
});
const llms = await k.createVat(llmSource); // ../llm.js
const llm = await E(llms.root).makeLlm(endpoint);
const planner = await k.createVat(plannerSource, { llm }); // ../planner.js
```

A vat reaches the bridge through toybox's `lan` device. The default
`config.capnp` keeps that device off loopback; the robot starts workerd
with its own `config.capnp` (in `packages/backlog`), which allows it.

## When it doesn't work

- **502, and the log says `Failed to authenticate`:** the token is wrong
  or expired; run `claude setup-token` again.
- **401:** the caller's secret isn't the bridge's `LLM_BRIDGE_SECRET`.
- **`Cannot add property withResolvers` from the tests:** Node is older
  than 22.
- **The test can't reach the bridge:** check it's on 127.0.0.1:8790
  (`docker compose ... ps`), and that you passed `LLM_BRIDGE_SECRET` too.

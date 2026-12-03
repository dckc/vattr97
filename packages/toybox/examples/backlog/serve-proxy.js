#!/usr/bin/env node
/**
 * @file Run the backlog robot's proxy (proxy.js) on
 * http://127.0.0.1:$PORT: plain HTTP and JSON, for chat apps and curl,
 * passed on over Cap'n Web to the robot app (serve-app.js). It holds no
 * secret of the robot's; see README.md.
 *
 *     APP_URL        the app's Cap'n Web endpoint; default http://127.0.0.1:8791/rpc
 *     PROXY_SECRET   if set, callers show it as `authorization: Bearer <secret>`
 *     PORT           default 8792
 */
import { createServer } from 'node:http';
import { newHttpBatchRpcSession } from 'capnweb';
import { nodeListener } from './llm-bridge/bridge.js';
import { makeProxyHandler } from './proxy.js';

/** @import { Robot } from './robot.js' */

const appUrl = process.env.APP_URL ?? 'http://127.0.0.1:8791/rpc';
const port = Number(process.env.PORT ?? '8792');
const origin = `http://127.0.0.1:${port}`;

const handler = makeProxyHandler({
  // an HTTP batch session lasts one batch: a new one for each request
  connect: () =>
    /** @type {Robot} a stub, whose methods answer promises */ (
      /** @type {unknown} */ (newHttpBatchRpcSession(appUrl))
    ),
  secret: process.env.PROXY_SECRET,
  log: text => void process.stderr.write(text),
});
const server = createServer(nodeListener(handler, origin));
await new Promise(resolve =>
  server.listen(port, '127.0.0.1', () => resolve(undefined)),
);
process.stdout.write(`backlog robot proxy: ${origin} → ${appUrl}\n`);

await new Promise(done => {
  process.once('SIGINT', done);
  process.once('SIGTERM', done);
});
await new Promise(resolve => server.close(resolve));

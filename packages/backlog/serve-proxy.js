#!/usr/bin/env node
/**
 * @file Run the backlog robot's proxy (proxy.js) on
 * http://127.0.0.1:$PORT: plain HTTP and JSON, for chat apps and curl,
 * passed on over Cap'n Web to the robot app (serve-app.js). It holds the
 * app's secret, and none of the robot's (the bridge's, GitHub's); see
 * README.md.
 *
 *     APP_SECRET     what the app wants at /rpc (required)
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
const appSecret = process.env.APP_SECRET;
if (!appSecret) {
  process.stderr.write('serve-proxy: set APP_SECRET, as the app has it\n');
  process.exit(2);
}
const port = Number(process.env.PORT ?? '8792');
const origin = `http://127.0.0.1:${port}`;

const handler = makeProxyHandler({
  // an HTTP batch session lasts one batch: a new one for each request
  connect: () =>
    /** @type {Robot} a stub, whose methods answer promises */ (
      /** @type {unknown} */ (
        newHttpBatchRpcSession(
          new Request(appUrl, {
            headers: { authorization: `Bearer ${appSecret}` },
          }),
        )
      )
    ),
  secret: process.env.PROXY_SECRET,
  log: text => void process.stderr.write(text),
});
const server = createServer(
  nodeListener(handler, origin, {
    log: text => void process.stderr.write(text),
  }),
);
await new Promise(resolve =>
  server.listen(port, '127.0.0.1', () => resolve(undefined)),
);
process.stdout.write(`backlog robot proxy: ${origin} → ${appUrl}\n`);

await new Promise(done => {
  process.once('SIGINT', done);
  process.once('SIGTERM', done);
});
await new Promise(resolve => server.close(resolve));

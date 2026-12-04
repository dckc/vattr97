/**
 * The backlog robot's proxy: plain HTTP and JSON, where chat apps (and
 * curl) talk. Behind it is the robot app (robot.js), reached over Cap'n
 * Web; the proxy holds a way to reach that and nothing else, so it can do
 * what the robot offers and no more: it never sees the bridge's secret or
 * the GitHub token.
 *
 *     POST /plan    {"text": "..."}   → { id, summary, steps }
 *     POST /approve {"id": "..."}     → { id, outcomes }
 *     POST /discard {"id": "..."}     → { id }
 *     GET  /issues[?state=open|closed&labels=a,b]
 *     GET  /labels
 *
 * Given a secret, it answers only `authorization: Bearer <secret>`.
 */

/** @import { Robot } from './robot.js' */

/** @param {number} status @param {unknown} body */
const json = (status, body) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** @param {unknown} x @returns {x is Record<string, unknown>} */
const isRecord = x => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * The proxy, as a fetch handler.
 *
 * @param {object} io
 * @param {() => Robot} io.connect a robot, for one request: a Cap'n Web
 *   session's main stub, such as `newHttpBatchRpcSession(appUrl)`
 * @param {string} [io.secret] what callers show, if anything
 * @param {(message: string) => void} [io.log]
 * @returns {(request: Request) => Promise<Response>}
 */
export const makeProxyHandler =
  ({ connect, secret, log = () => {} }) =>
  async request => {
    const url = new URL(request.url);
    if (secret && request.headers.get('authorization') !== `Bearer ${secret}`)
      return json(401, { error: 'unauthorized' });
    const route = `${request.method} ${url.pathname}`;
    /** @returns {Promise<Record<string, unknown> | string>} */
    const body = async () => {
      try {
        const parsed = JSON.parse(await request.text());
        return isRecord(parsed) ? parsed : 'the body is a JSON object';
      } catch {
        return 'the body is JSON';
      }
    };
    /** @param {() => Promise<unknown>} call */
    const answer = async call => {
      try {
        return json(200, await call());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`${route}: ${message}\n`);
        return json(502, { error: message });
      }
    };
    switch (route) {
      case 'POST /plan': {
        const b = await body();
        if (typeof b === 'string') return json(400, { error: b });
        if (typeof b.text !== 'string')
          return json(400, { error: 'text is a string' });
        const { text } = b;
        return answer(() => connect().propose(text));
      }
      case 'POST /approve':
      case 'POST /discard': {
        const b = await body();
        if (typeof b === 'string') return json(400, { error: b });
        if (typeof b.id !== 'string')
          return json(400, { error: 'id is a string' });
        const { id } = b;
        return answer(() =>
          route === 'POST /approve'
            ? connect().approve(id)
            : connect().discard(id),
        );
      }
      case 'GET /issues': {
        const state = url.searchParams.get('state');
        if (state !== null && state !== 'open' && state !== 'closed')
          return json(400, { error: 'state is open or closed' });
        const labels = url.searchParams.get('labels');
        return answer(() =>
          connect().issues({
            ...(state ? { state } : {}),
            ...(labels ? { labels: labels.split(',') } : {}),
          }),
        );
      }
      case 'GET /labels':
        return answer(() => connect().labels());
      default:
        return json(404, {
          error: 'not found',
          routes: [
            'POST /plan',
            'POST /approve',
            'POST /discard',
            'GET /issues',
            'GET /labels',
          ],
        });
    }
  };

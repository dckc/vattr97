/**
 * The backlog robot's host: it makes the vats in a kernel, over an admin
 * session (src/kernel-client.js), and hands each only what it needs. It
 * alone knows the LLM bridge's URL and secret, and the GitHub token:
 *
 * - a WebApp at the bridge, over the `lan` device, with the secret in its
 *   headers; an Llm over that; a planner holding the Llm;
 * - WebApps at the repo's `/issues` and `/labels`, over the device that
 *   reaches GitHub, with the token in their headers; an executor holding
 *   those.
 *
 * test/backlog.test.js and serve-app.js both wire the robot with it.
 */

/** @import { Remote } from '@vattr/toybox/src/types.js' */

/**
 * Where the bridge is, and the secret it wants.
 *
 * @typedef {{ url: string, secret: string }} Bridge
 */
/**
 * Where an executor's GitHub is: its API's origin, a repo, a token for
 * it, and the device that reaches it (`lan` for localhost, `fetch` for
 * the internet).
 *
 * @typedef {{ api: string, name: string, token: string, device: 'lan' | 'fetch' }} Repo
 */
/**
 * The vats' sources, from examples/: webapp.js, and backlog's llm.js,
 * planner.js, executor.js.
 *
 * @typedef {Record<'webApp' | 'llm' | 'planner' | 'executor', string>} Sources
 */
/**
 * What it uses of an admin session.
 *
 * @typedef {object} Kernel
 * @property {(src: string, params?: Record<string, any>) => Promise<{ root: Remote, adminNode: Remote }>} createVat
 * @property {(name: string) => Promise<Remote>} makeDevice
 */

/** The headers GitHub wants, with `token`. @param {string} token */
export const githubHeaders = token =>
  harden({
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    // GitHub refuses a request without one
    'user-agent': 'vattr97-backlog',
    'x-github-api-version': '2022-11-28',
  });

/**
 * A planner over `bridge`, and, given `repo`, an executor over it: each
 * vat's root, and every vat's admin node.
 *
 * @param {object} io
 * @param {Kernel} io.kernel
 * @param {(target: any) => any} io.E
 * @param {Sources} io.sources
 * @param {Bridge} io.bridge
 * @param {Repo} [io.repo]
 * @returns {Promise<{ planner: Remote, executor?: Remote, admins: Remote[] }>}
 */
export const wireRobot = async ({ kernel, E, sources, bridge, repo }) => {
  const webApps = await kernel.createVat(sources.webApp, {
    egress: await kernel.makeDevice('lan'),
  });
  const endpoint = await E(E(webApps.root).makeWebApp(bridge.url)).withHeaders({
    authorization: `Bearer ${bridge.secret}`,
  });
  const llms = await kernel.createVat(sources.llm);
  const llm = await E(llms.root).makeLlm(endpoint);
  // the planner gets the Llm, and nothing else
  const planner = await kernel.createVat(sources.planner, { llm });
  const admins = [webApps.adminNode, llms.adminNode, planner.adminNode];
  if (!repo) return { planner: planner.root, admins };

  // the executor gets two WebApps with the token in their headers, one at
  // the repo's issues, one at its labels, and nothing else
  const githubApps = await kernel.createVat(sources.webApp, {
    egress: await kernel.makeDevice(repo.device),
  });
  const headers = githubHeaders(repo.token);
  /** @param {string} path */
  const at = path =>
    E(githubApps.root).makeWebApp(
      `${repo.api}/repos/${repo.name}/${path}`,
      headers,
    );
  const executor = await kernel.createVat(sources.executor, {
    issues: await at('issues'),
    labels: await at('labels'),
  });
  admins.push(githubApps.adminNode, executor.adminNode);
  return { planner: planner.root, executor: executor.root, admins };
};

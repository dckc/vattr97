/**
 * @file A fake GitHub for the backlog tests: one repo, owner/backlog, its
 * labels and issues in memory (one of them a pull request, as GitHub lists
 * them together). It answers only `token`, and only with a user-agent, as
 * GitHub does, and keeps every request it was sent. A fetch handler, so a
 * fetch device can use it in one process, and a Node server can serve it.
 */

/**
 * An issue titled `fail me` fails to be created (500), for a step that
 * fails partway through a plan.
 *
 * @param {object} opts
 * @param {string} opts.token the one token it answers
 * @param {string} [opts.host] the host it answers for; any, if none
 * @param {string[]} [opts.moreLabels] labels after the first three, for paging
 */
export const makeGitHub = ({ token, host, moreLabels = [] }) => {
  /** @type {{ method: string, path: string, body?: any }[]} */
  const requests = [];
  const labels = ['bug', 'finish-today', 'multiple-days', ...moreLabels];
  /** @type {any[]} */
  const issues = [
    { number: 1, title: 'old one', state: 'closed', labels: [{ name: 'bug' }] },
    {
      number: 2,
      title: 'a pull request',
      state: 'open',
      labels: [],
      pull_request: {},
    },
  ];
  /** @param {number} status @param {unknown} body */
  const json = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  /** @param {any} i */
  const shown = i => ({
    ...i,
    html_url: `https://github.com/owner/backlog/issues/${i.number}`,
  });
  /** @param {any} issue @param {string} name */
  const has = (issue, name) =>
    issue.labels.some((/** @type {any} */ x) => x.name === name);

  /** @param {Request} request */
  const site = async request => {
    const url = new URL(request.url);
    const text = await request.text();
    const body = text ? JSON.parse(text) : undefined;
    requests.push({
      method: request.method,
      path: `${url.pathname}${url.search}`,
      body,
    });
    if (host && url.host !== host)
      return new Response('egress refused', { status: 403 });
    if (request.headers.get('authorization') !== `Bearer ${token}`)
      return json(401, { message: 'Bad credentials' });
    if (!request.headers.get('user-agent'))
      return json(403, { message: 'user-agent required' });
    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /repos/owner/backlog/labels') {
      const perPage = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      return json(
        200,
        labels
          .slice((page - 1) * perPage, page * perPage)
          .map(name => ({ name })),
      );
    }
    const one = url.pathname.match(/^\/repos\/owner\/backlog\/issues\/(\d+)$/);
    if (request.method === 'GET' && one) {
      const issue = issues.find(i => i.number === Number(one[1]));
      return issue
        ? json(200, shown(issue))
        : json(404, { message: 'Not Found' });
    }
    if (route === 'GET /repos/owner/backlog/issues') {
      const state = url.searchParams.get('state') ?? 'open';
      const only = url.searchParams.get('labels')?.split(',') ?? [];
      return json(
        200,
        issues
          .filter(i => state === 'all' || i.state === state)
          .filter(i => only.every(l => has(i, l)))
          .map(shown)
          .reverse(),
      );
    }
    if (route === 'POST /repos/owner/backlog/issues') {
      if (body.title === 'fail me')
        return json(500, { message: 'Server Error' });
      const issue = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: (body.labels ?? []).map((/** @type {string} */ name) => ({
          name,
        })),
      };
      issues.push(issue);
      return json(201, shown(issue));
    }
    const labeling = url.pathname.match(
      /^\/repos\/owner\/backlog\/issues\/(\d+)\/labels$/,
    );
    if (request.method === 'POST' && labeling) {
      const issue = issues.find(i => i.number === Number(labeling[1]));
      if (!issue) return json(404, { message: 'Not Found' });
      for (const name of body.labels)
        if (!has(issue, name)) issue.labels.push({ name });
      return json(200, issue.labels);
    }
    return json(404, { message: 'Not Found' });
  };
  return { site, requests, issues };
};

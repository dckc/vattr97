/**
 * A backlog executor: it carries out a plan (planner.js) on one GitHub
 * repo's issues. It holds two WebApps (../webapp.js) and nothing else: one
 * at the repo's `/issues`, one at its `/labels`, each with a token in
 * headers it can't read. So it can create issues, add labels to them, and
 * list them and the repo's labels, in that one repo; it can't close,
 * comment, delete, or reach another repo, whatever a plan says.
 *
 * It trusts no plan: it checks each against the same shape the planner
 * does, and its labels against the repo's, before the first step runs.
 * Steps run in order; if one fails, it says which, and which already ran.
 *
 * A host makes the WebApps, for repo `owner/repo` and a token that can
 * read and write its issues:
 *
 *     const base = E(webApps).makeWebApp('https://api.github.com/repos/owner/repo/issues', {
 *       authorization: `Bearer ${token}`,
 *       accept: 'application/vnd.github+json',
 *       'content-type': 'application/json',
 *       'user-agent': 'vattr97-backlog',
 *       'x-github-api-version': '2022-11-28',
 *     });
 *
 * and the same at `.../labels`. GitHub refuses requests without a
 * user-agent.
 */

/** @import { BuildRootObject, Remote } from '@vattr/toybox/src/types.js' */
/** @import { CopyRecord } from '@endo/pass-style' */
/** @import { Pattern } from '@endo/patterns' */
/** @import { Plan, Step } from './planner.js' */

/** The most issues a list answers. */
export const MAX_LISTED = 30;
/** The most labels it reads; GitHub's largest page. */
const MAX_LABELS = 100;
/** The most steps a plan may have, as in planner.js. */
const MAX_STEPS = 10;

/**
 * An issue, as a list answers it.
 *
 * @typedef {{ number: number, title: string, state: string, labels: string[], url: string }} IssueSummary
 */
/**
 * What a step did.
 *
 * @typedef {{ op: 'createIssue', number: number, url: string, labels: string[] }
 *   | { op: 'label', issue: number, labels: string[] }
 *   | { op: 'list', issues: IssueSummary[] }} Outcome
 */

/** @param {string} text @param {string} what */
const parse = (text, what) => {
  try {
    return JSON.parse(text);
  } catch {
    throw Error(`github: ${what} answered something other than JSON`);
  }
};

/** @param {any} label a label as GitHub answers it */
const labelName = label =>
  typeof label === 'string' ? label : String(label?.name);

/** @param {any} issue an issue as GitHub answers it @returns {IssueSummary} */
const summarize = issue => ({
  number: issue.number,
  title: issue.title,
  state: issue.state,
  labels: (issue.labels ?? []).map(labelName),
  url: issue.html_url,
});

/** @type {BuildRootObject<{ issues: Remote, labels: Remote }>} */
export const buildRootObject = ({ E, M, zone }, { issues, labels }) => {
  const Labels = M.arrayOf(M.string());
  const Issue = M.and(M.number(), M.gte(1));
  /**
   * A record with `required` fields, maybe `optional` ones, and no others.
   *
   * @param {CopyRecord<Pattern>} required
   * @param {CopyRecord<Pattern>} [optional]
   */
  const exactly = (required, optional = {}) =>
    M.splitRecord(required, optional, {});
  const ListQuery = exactly(
    {},
    { state: M.or('open', 'closed'), labels: Labels },
  );
  const Step = M.or(
    exactly(
      { op: 'createIssue', title: M.string() },
      { body: M.string(), labels: Labels },
    ),
    exactly({ op: 'label', issue: Issue, labels: Labels }),
    exactly({ op: 'list' }, { state: M.or('open', 'closed'), labels: Labels }),
  );
  const PlanShape = exactly({
    summary: M.string(),
    steps: M.arrayOf(Step, { arrayLengthLimit: MAX_STEPS }),
  });

  /** The repo's labels' names, as of now. @returns {Promise<string[]>} */
  const repoLabels = async () => {
    const text = await E(E(labels).query({ per_page: MAX_LABELS })).get();
    return harden(parse(text, 'labels').map(labelName));
  };

  /**
   * Issues, newest first, without pull requests, which GitHub lists too.
   *
   * @param {{ state?: 'open' | 'closed', labels?: string[] }} query
   */
  const listIssues = async ({ state, labels: only }) => {
    /** @type {Record<string, string | number>} */
    const params = { per_page: MAX_LISTED };
    if (state) params.state = state;
    if (only?.length) params.labels = only.join(',');
    const text = await E(E(issues).query(params)).get();
    return harden(
      parse(text, 'issues')
        .filter((/** @type {any} */ i) => !i.pull_request)
        .map(summarize),
    );
  };

  /** @param {Step} step @returns {Promise<Outcome>} */
  const runStep = async step => {
    switch (step.op) {
      case 'createIssue': {
        const { title, body, labels: add = [] } = step;
        const text = await E(issues).post(
          JSON.stringify({ title, body, labels: add }),
        );
        const made = parse(text, 'createIssue');
        return {
          op: 'createIssue',
          number: made.number,
          url: made.html_url,
          labels: (made.labels ?? []).map(labelName),
        };
      }
      case 'label': {
        const at = await E(issues).pathjoin(`issues/${step.issue}/labels`);
        const text = await E(at).post(JSON.stringify({ labels: step.labels }));
        return {
          op: 'label',
          issue: step.issue,
          labels: parse(text, 'label').map(labelName),
        };
      }
      case 'list':
        return { op: 'list', issues: await listIssues(step) };
      default:
        throw Error('unreachable: the guard admits no other op');
    }
  };

  return zone.exo(
    'Executor',
    M.interface('Executor', {
      labels: M.callWhen().returns(Labels),
      list: M.callWhen().optional(ListQuery).returns(M.any()),
      run: M.callWhen(PlanShape).returns(M.any()),
    }),
    {
      /** The repo's labels' names: what a planner may use. */
      labels: () => repoLabels(),
      /**
       * Issues, newest first.
       *
       * @param {{ state?: 'open' | 'closed', labels?: string[] }} [query]
       */
      list: (query = {}) => listIssues(query),
      /**
       * Carry out `plan`, a step at a time, once all of it checks.
       *
       * @param {Plan} plan
       * @returns {Promise<Outcome[]>}
       */
      async run(plan) {
        const known = await repoLabels();
        plan.steps.forEach((step, i) => {
          if ('issue' in step && !Number.isInteger(step.issue))
            throw Error(`step ${i}: an issue number is a whole number`);
          if (step.op === 'label' && step.labels.length === 0)
            throw Error(`step ${i}: a label step adds at least one label`);
          for (const label of step.labels ?? [])
            if (!known.includes(label))
              throw Error(
                `step ${i}: the repo has no label ${JSON.stringify(label)}`,
              );
        });
        /** @type {Outcome[]} */
        const done = [];
        for (const [i, step] of plan.steps.entries()) {
          try {
            done.push(await runStep(step));
          } catch (err) {
            const ran = done.map(o => o.op).join(', ') || 'none';
            throw Error(
              `step ${i} (${step.op}) failed: ${err instanceof Error ? err.message : err}; steps that ran: ${ran}`,
            );
          }
        }
        return harden(done);
      },
    },
  );
};

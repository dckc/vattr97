/**
 * An LLM maker: an Llm answers questions, and does nothing else. Its holder
 * gives a system prompt and a prompt, and gets text back, or, given a JSON
 * Schema, JSON that fits it.
 *
 * An Llm is made from an endpoint, a WebApp at an LLM bridge's `/ask` (see
 * llm-bridge/), whose headers carry the bridge's secret. Whoever
 * makes the endpoint decides the bridge, and so the provider and the model;
 * the Llm's holder sees none of them, and can't reach the endpoint's URL,
 * headers, or any other path.
 */

/** @import { BuildRootObject, Remote } from '@vattr/toybox/src/types.js' */

/** An Llm's state: the endpoint it posts to. @typedef {{ endpoint: Remote }} LlmState */

/** @type {BuildRootObject} */
export const buildRootObject = ({ E, Far, M, zone }) => {
  const LlmI = M.interface('Llm', {
    ask: M.callWhen(M.string(), M.string()).returns(M.string()),
    askJson: M.callWhen(M.string(), M.string(), M.record()).returns(M.any()),
  });

  /**
   * The bridge's answer to `question`, as JSON.
   *
   * @param {Remote} endpoint
   * @param {Record<string, unknown>} question
   */
  const post = async (endpoint, question) => {
    /** @type {string} */
    const body = await E(endpoint).post(JSON.stringify(question));
    /** @type {unknown} */
    let answer;
    try {
      answer = JSON.parse(body);
    } catch {
      throw Error('llm: the bridge answered something other than JSON');
    }
    // null, a number, or an array would make `in` or destructuring throw a TypeError
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer))
      throw Error('llm: the bridge answered JSON that is not an object');
    return /** @type {Record<string, unknown>} */ (answer);
  };

  /** @type {(endpoint: Remote) => object} */
  const makeLlm = zone.exoClass(
    'Llm',
    LlmI,
    /** @param {Remote} endpoint @returns {LlmState} */
    endpoint => ({ endpoint }),
    {
      /**
       * The model's answer to `prompt`, as text.
       *
       * @param {string} system
       * @param {string} prompt
       */
      async ask(system, prompt) {
        const { text } = await post(this.state.endpoint, { system, prompt });
        if (typeof text !== 'string') throw Error('llm: no text in answer');
        return text;
      },
      /**
       * The model's answer to `prompt`, as JSON fitting `schema`. The schema
       * shapes what the model writes; it doesn't vouch for it, so check
       * what comes back before acting on it.
       *
       * @param {string} system
       * @param {string} prompt
       * @param {Record<string, unknown>} schema a JSON Schema
       */
      async askJson(system, prompt, schema) {
        const answer = await post(this.state.endpoint, {
          system,
          prompt,
          schema,
        });
        if (!('json' in answer)) throw Error('llm: no json in answer');
        return harden(answer.json);
      },
    },
  );

  return Far('llmMaker', {
    /** @param {Remote} endpoint a WebApp at a bridge's `/ask` */
    makeLlm: endpoint => makeLlm(endpoint),
  });
};

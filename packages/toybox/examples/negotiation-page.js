/**
 * A page for one player of the negotiation game (negotiation.js): the
 * board as Figure 3.4 draws it, and the moves that player may make.
 *
 * A wallet guest proposes it with `define`, with three slots; the host
 * fills them, then serves the root ("name to serve"), and sends the link
 * to the player:
 *
 * - `seat`: a seat, left or right
 * - `give`: a purse of what that player puts on the board (money for
 *   the left, stock for the right)
 * - `get`: a purse for what they take from the board
 *
 * The page has no script: each move is a form, whose fields arrive as
 * the request's labels.
 */
/** @import { BuildRootObject, HttpRequest, Remote } from '../src/types.js' */

/** @param {string} s */
const esc = s =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** Figure 3.4's board states, in order, with what each means. */
const STATES = [
  ['A', 'empty board'],
  ['B', 'stock offered'],
  ['C', 'money bid'],
  ['D', 'both on the board'],
  ['E', 'Bob took the money'],
  ['F', 'Alice took the stock'],
];

const STYLE = `
body { font: 16px/1.4 system-ui, sans-serif; max-width: 40rem; margin: 1rem auto; padding: 0 1rem; color: #222; background: #fbf8f1; }
h1 { font-size: 1.4rem; margin-bottom: .2rem; }
.sub { color: #666; margin-top: 0; }
.board { display: grid; grid-template-columns: 1fr 1fr; gap: .5rem; margin: 1rem 0; }
.square { border: 3px solid #8a6d3b; border-radius: .5rem; min-height: 7rem; display: flex; flex-direction: column; align-items: center; justify-content: center; background: #f3e7cf; }
.square .piece { font-size: 3rem; line-height: 1; }
.square .what { color: #6b5428; }
.track { display: flex; gap: .3rem; flex-wrap: wrap; margin: .5rem 0 1rem; }
.track span { padding: .2rem .5rem; border-radius: 1rem; background: #e6e0d3; color: #555; font-size: .85rem; }
.track span.now { background: #4b52c9; color: white; font-weight: bold; }
.track span.done { background: #13836f; color: white; }
.moves form { display: inline-block; margin: .2rem .4rem .2rem 0; }
button { font: inherit; padding: .4rem .9rem; border-radius: .4rem; border: 1px solid #4b52c9; background: #4b52c9; color: white; cursor: pointer; }
button.undo { background: white; color: #4b52c9; }
button.commit { background: #b7791f; border-color: #b7791f; }
input[type=number] { font: inherit; width: 5rem; padding: .3rem; }
.note { padding: .5rem .8rem; border-radius: .4rem; margin: .5rem 0; }
.ok { background: #dff3ec; }
.err { background: #fbe3e3; }
.purses { color: #555; }
`;

/** @type {BuildRootObject<{ seat: Remote, give: Remote, get: Remote }>} */
export const buildRootObject = ({ E, Far }, { seat, give, get }) => {
  /**
   * Make the move the form asks for, and say how it went.
   *
   * @param {'left' | 'right'} side
   * @param {Record<string, string>} labels
   * @returns {Promise<string | undefined>}
   */
  const move = async (side, { move: m, amount }) => {
    if (!m) return undefined;
    switch (`${side} ${m}`) {
      case 'left put':
      case 'right put': {
        const payment = await E(give).withdraw(Number(amount));
        try {
          const verb = side === 'left' ? 'bid' : 'offer';
          return `board is now ${await E(seat)[verb](payment)}`;
        } catch (e) {
          await E(give).deposit(payment);
          throw e;
        }
      }
      case 'left withdraw':
      case 'right withdraw':
        await E(give).deposit(await E(seat).withdraw());
        return 'taken back';
      case 'right accept':
        await E(get).deposit(await E(seat).accept());
        return 'accepted: the money is yours';
      case 'left claim':
        await E(get).deposit(await E(seat).claim());
        return 'claimed: the stock is yours';
      default:
        throw Error(`no move ${m} for the ${side} player`);
    }
  };

  /** @param {'left' | 'right'} side @param {string} state */
  const movesFor = (side, state) => {
    const put = (/** @type {string} */ label) =>
      `<form><input type="hidden" name="move" value="put"><input type="number" name="amount" min="1" value="10" aria-label="amount"> <button>${label}</button></form>`;
    const btn = (
      /** @type {string} */ m,
      /** @type {string} */ label,
      cls = '',
    ) =>
      `<form><input type="hidden" name="move" value="${m}"><button class="${cls}">${label}</button></form>`;
    if (side === 'left') {
      if (state === 'A' || state === 'B') return put('bid money');
      if (state === 'C' || state === 'D')
        return btn('withdraw', 'take back my money', 'undo');
      if (state === 'E') return btn('claim', 'claim the stock', 'commit');
    } else {
      if (state === 'A' || state === 'C') return put('offer stock');
      if (state === 'B') return btn('withdraw', 'take back my stock', 'undo');
      if (state === 'D')
        return (
          btn('accept', 'accept: take the money (no going back)', 'commit') +
          btn('withdraw', 'take back my stock', 'undo')
        );
    }
    return '<p>Nothing to do here: wait for the other player, or reload.</p>';
  };

  /** @param {string} state */
  const track = state => {
    const at = STATES.findIndex(([l]) => l === state);
    return STATES.map(([l, what], i) => {
      const cls = i === at ? 'now' : state === 'F' ? 'done' : '';
      return `<span class="${cls}" title="${what}">${l}</span>`;
    }).join('');
  };

  return Far('negotiationPage', {
    /** @param {HttpRequest} request */
    async handle({ labels }) {
      const side = await E(seat).side();
      /** @type {string} */
      let note = '';
      try {
        const done = await move(side, labels);
        if (done) note = `<p class="note ok">${esc(done)}</p>`;
      } catch (e) {
        note = `<p class="note err">${esc(String(/** @type {Error} */ (e).message ?? e))}</p>`;
      }
      const [{ state, money, stock }, mine, won] = await Promise.all([
        E(seat).look(),
        E(give).getBalance(),
        E(get).getBalance(),
      ]);
      const what = STATES.find(([l]) => l === state)?.[1] ?? '';
      const who =
        side === 'left' ? 'Alice: money for stock' : 'Bob: stock for money';
      const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>negotiation game</title><style>${STYLE}</style></head><body>
<h1>The simple negotiation game</h1>
<p class="sub">You are ${who}. After <a href="http://papers.agoric.com/papers/the-digital-path-smart-contracts-and-the-third-world/abstract/">The Digital Path</a>, Figure 3.4.</p>
<div class="track">${track(state)}</div>
<p><strong>${esc(state)}</strong>: ${esc(what)}</p>
<div class="board">
  <div class="square"><div class="piece">${money === null ? '' : '🪙'}</div><div class="what">${money === null ? 'money square' : `${money} Bucks`}</div></div>
  <div class="square"><div class="piece">${stock === null ? '' : '♞'}</div><div class="what">${stock === null ? 'stock square' : `${stock} Stock`}</div></div>
</div>
${note}
<div class="moves">${movesFor(side, state)} <form><button class="undo">reload</button></form></div>
<p class="purses">In hand: ${mine} to give; ${won} won.</p>
</body></html>`;
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body,
      };
    },
  });
};

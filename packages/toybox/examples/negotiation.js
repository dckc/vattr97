/**
 * The simple negotiation game of Miller and Stiegler's "The Digital Path"
 * (Figure 3.4, after Tribble and Farmer 1991), as a board manager: it
 * holds the pieces in escrow and allows only legal moves.
 *
 * The left player (Alice) puts money on the left square; the right player
 * (Bob) puts stock on the right square. Either may take back their own
 * piece until Bob accepts by taking Alice's money, the one irreversible
 * move; then all Alice can do is take Bob's stock.
 *
 *     A  empty board            B  stock offered
 *     C  money bid              D  both on the board
 *     E  Bob took the money     F  Alice took the stock: done
 *
 * `makeGame(moneyIssuer, stockIssuer)` answers the creator's facet, which
 * hands out each seat and the board; the board only looks, so anyone can
 * be shown the state of play.
 *
 * A wallet guest can propose it with `define`, with no slots: the host
 * who endows it hands the game its issuers at each `makeGame`.
 */
/** @import { BuildRootObject, Remote } from '../src/types.js' */

/**
 * @typedef {object} GameState
 * @property {Remote} moneyPurse escrow for the left square
 * @property {Remote} stockPurse escrow for the right square
 * @property {number | null} money what's on the left square
 * @property {number | null} stock what's on the right square
 * @property {boolean} moving a deposit is under way
 * @property {'open' | 'accepted' | 'done'} phase
 */

/** The board state's letter, as Figure 3.4 names them. @param {GameState} s */
const letter = ({ money, stock, phase }) => {
  if (phase === 'done') return 'F';
  if (phase === 'accepted') return 'E';
  if (money === null) return stock === null ? 'A' : 'B';
  return stock === null ? 'C' : 'D';
};

/** @type {BuildRootObject} */
export const buildRootObject = ({ E, Far, zone }) => {
  /**
   * Put `payment` on a square: escrow it in `purse`, one move at a time.
   *
   * @param {GameState} state
   * @param {'money' | 'stock'} square
   * @param {object} payment
   */
  const place = async (state, square, payment) => {
    if (state.phase !== 'open') throw Error('the deal is struck');
    if (state.moving) throw Error('another move is under way');
    if (state[square] !== null)
      throw Error(`${square} is already on the board`);
    state.moving = true;
    try {
      const purse = square === 'money' ? state.moneyPurse : state.stockPurse;
      state[square] = await E(purse).deposit(payment);
    } finally {
      state.moving = false;
    }
    return letter(state);
  };

  /**
   * Take `square`'s piece off the board, as a payment.
   *
   * @param {GameState} state
   * @param {'money' | 'stock'} square
   */
  const take = (state, square) => {
    const value = state[square];
    if (value === null) throw Error(`no ${square} on the board`);
    state[square] = null;
    const purse = square === 'money' ? state.moneyPurse : state.stockPurse;
    return E(purse).withdraw(value);
  };

  const makeGame = zone.exoClassKit(
    'NegotiationGame',
    undefined,
    /** @param {Remote} moneyPurse @param {Remote} stockPurse @returns {GameState} */
    (moneyPurse, stockPurse) => ({
      moneyPurse,
      stockPurse,
      money: null,
      stock: null,
      moving: false,
      phase: 'open',
    }),
    {
      creator: {
        /** Alice's chair: bid money, take it back, claim the stock once Bob accepts. */
        getLeftSeat() {
          return this.facets.left;
        },
        /** Bob's chair: offer stock, take it back, accept Alice's money. */
        getRightSeat() {
          return this.facets.right;
        },
        /** A view of the board, for anyone. */
        getBoard() {
          return this.facets.board;
        },
      },
      left: {
        /** Put money on the left square. @param {object} payment */
        bid(payment) {
          return place(this.state, 'money', payment);
        },
        /** Take the money back, if Bob hasn't accepted. */
        withdraw() {
          if (this.state.phase !== 'open') throw Error('the deal is struck');
          return take(this.state, 'money');
        },
        /** Once Bob accepts, take the stock: the game is over. */
        claim() {
          if (this.state.phase !== 'accepted')
            throw Error('Bob has not accepted');
          this.state.phase = 'done';
          return take(this.state, 'stock');
        },
        side() {
          return 'left';
        },
        look() {
          return this.facets.board.look();
        },
      },
      right: {
        /** Put stock on the right square. @param {object} payment */
        offer(payment) {
          return place(this.state, 'stock', payment);
        },
        /** Take the stock back, if not yet accepted. */
        withdraw() {
          if (this.state.phase !== 'open') throw Error('the deal is struck');
          return take(this.state, 'stock');
        },
        /** Accept Alice's bid by taking her money: no going back. */
        accept() {
          const { phase, money, stock, moving } = this.state;
          if (phase !== 'open') throw Error('already accepted');
          if (moving) throw Error('another move is under way');
          if (money === null || stock === null)
            throw Error('accept needs both pieces on the board (state D)');
          this.state.phase = 'accepted';
          return take(this.state, 'money');
        },
        side() {
          return 'right';
        },
        look() {
          return this.facets.board.look();
        },
      },
      board: {
        /** The board state's letter, and what's on each square. */
        look() {
          const { money, stock } = this.state;
          return harden({ state: letter(this.state), money, stock });
        },
      },
    },
  );

  return Far('games', {
    /**
     * A new game, with empty escrow purses of each issuer: the creator's
     * facet, which hands out the seats and the board.
     *
     * @param {Remote} moneyIssuer
     * @param {Remote} stockIssuer
     */
    async makeGame(moneyIssuer, stockIssuer) {
      const [moneyPurse, stockPurse] = await Promise.all([
        E(moneyIssuer).makeEmptyPurse(),
        E(stockIssuer).makeEmptyPurse(),
      ]);
      return makeGame(moneyPurse, stockPurse).creator;
    },
  });
};

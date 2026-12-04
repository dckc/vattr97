/**
 * Sets the table for the negotiation game (negotiation.js): Bucks and
 * Stock, a game, and each player's purses, funded. A wallet guest
 * proposes it with `define`, with two slots: `games`, the root of a vat
 * of negotiation.js, and `issuers`, which makes issuer kits.
 *
 * The table keeps the mints: what `setUp()` hands out can spend what
 * it was given, and no more.
 */
/** @import { BuildRootObject, Remote } from '../src/types.js' */

/** @type {BuildRootObject<{ games: Remote, issuers: Remote }>} */
export const buildRootObject = ({ E, Far }, { games, issuers }) =>
  Far('negotiationTable', {
    /**
     * A new game, its seats and board, and each player's purses: Alice's
     * to give from holds `money` Bucks, Bob's `stock` Stock; each has an
     * empty one to win into. Fill a player page's `give` and `get` with
     * them.
     *
     * @param {number} [money]
     * @param {number} [stock]
     */
    async setUp(money = 50, stock = 10) {
      const [bucks, shares] = await Promise.all([
        E(issuers).makeIssuerKit('Bucks'),
        E(issuers).makeIssuerKit('Stock'),
      ]);
      const game = await E(games).makeGame(bucks.issuer, shares.issuer);
      const [alice, bob, board, aliceGive, aliceGet, bobGive, bobGet] =
        await Promise.all([
          E(game).getLeftSeat(),
          E(game).getRightSeat(),
          E(game).getBoard(),
          E(bucks.issuer).makeEmptyPurse(),
          E(shares.issuer).makeEmptyPurse(),
          E(shares.issuer).makeEmptyPurse(),
          E(bucks.issuer).makeEmptyPurse(),
        ]);
      // no promise pipelining: each payment is in hand before it's deposited
      const [gold, knight] = await Promise.all([
        E(bucks.mint).mintPayment(money),
        E(shares.mint).mintPayment(stock),
      ]);
      await Promise.all([
        E(aliceGive).deposit(gold),
        E(bobGive).deposit(knight),
      ]);
      return harden({
        alice,
        bob,
        board,
        aliceGive,
        aliceGet,
        bobGive,
        bobGet,
      });
    },
  });

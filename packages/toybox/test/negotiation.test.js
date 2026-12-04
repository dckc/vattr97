/** @file The negotiation game of "The Digital Path", Figure 3.4, in one process, with the wallet's issuers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { E, Far } from '@endo/far';
import { M } from '@endo/patterns';
import { assert as endoAssert, Fail, q } from '@endo/errors';
import { hashes } from '../src/hashes.js';
import { makeLiveslots } from '../src/vat/liveslots.js';
import { buildRootObject as buildIssuers } from '../examples/wallet/issuers.js';
import { buildRootObject as buildGames } from '../examples/negotiation.js';
import { buildRootObject as buildTable } from '../examples/negotiation-table.js';
import { makeMemoryVatstore } from './memory-vatstore.js';

/** @import { Remote, SqlDatabase } from '../src/types.js' */

/**
 * The issuers and the games, as two roots in one zone: without a kernel,
 * one vat holds another's objects only if they share a vatstore.
 *
 * @returns {{ issuers: Remote, games: Remote, table: Remote }}
 */
const makeVats = () => {
  const send = () => Promise.reject(Error('these vats import nothing'));
  const { zone } = makeLiveslots({ send, kv: makeMemoryVatstore() });
  assert.ok(zone);
  const db = /** @type {SqlDatabase} these vats use none */ (harden({}));
  const endowment = () => {
    throw Error('no endowments here');
  };
  const powers = harden({
    E,
    Far,
    M,
    zone,
    db,
    endowment,
    hashes,
    stdlib: harden({ assert: endoAssert, Fail, q, E, Far, M, hashes }),
  });
  const issuers = buildIssuers(powers, {});
  const games = buildGames(powers, {});
  return {
    issuers,
    games,
    table: buildTable(powers, { games, issuers }),
  };
};

const setup = async () => {
  const { issuers, games } = makeVats();
  const bucks = issuers.makeIssuerKit('Bucks');
  const stock = issuers.makeIssuerKit('Stock');
  const creator = await games.makeGame(bucks.issuer, stock.issuer);
  return {
    bucks,
    stock,
    alice: creator.getLeftSeat(),
    bob: creator.getRightSeat(),
    board: creator.getBoard(),
  };
};

test('A → B → D → E → F: Bob accepts, Alice claims, each ends with the other piece', async () => {
  const { bucks, stock, alice, bob, board } = await setup();
  assert.equal(board.look().state, 'A');
  assert.equal(await bob.offer(stock.mint.mintPayment(10)), 'B');
  assert.equal(await alice.bid(bucks.mint.mintPayment(50)), 'D');
  assert.deepEqual(board.look(), { state: 'D', money: 50, stock: 10 });
  const bobsPurse = bucks.issuer.makeEmptyPurse();
  bobsPurse.deposit(await bob.accept());
  assert.equal(board.look().state, 'E');
  assert.throws(() => alice.withdraw(), /the deal is struck/);
  assert.throws(() => bob.withdraw(), /the deal is struck/);
  const alicesPurse = stock.issuer.makeEmptyPurse();
  alicesPurse.deposit(await alice.claim());
  assert.equal(board.look().state, 'F');
  assert.equal(bobsPurse.getBalance(), 50);
  assert.equal(alicesPurse.getBalance(), 10);
});

test('until Bob accepts, either takes back their piece: D → C → A', async () => {
  const { bucks, stock, alice, bob, board } = await setup();
  await bob.offer(stock.mint.mintPayment(10));
  await alice.bid(bucks.mint.mintPayment(50));
  const back = await bob.withdraw();
  assert.equal(stock.issuer.isLive(back), true);
  assert.equal(board.look().state, 'C');
  assert.throws(() => bob.accept(), /state D/);
  await alice.withdraw();
  assert.equal(board.look().state, 'A');
  assert.throws(() => alice.claim(), /not accepted/);
});

test('a square holds one piece, of its own brand', async () => {
  const { bucks, stock, alice } = await setup();
  await assert.rejects(alice.bid(stock.mint.mintPayment(1)), /another brand/);
  await alice.bid(bucks.mint.mintPayment(1));
  await assert.rejects(
    alice.bid(bucks.mint.mintPayment(1)),
    /already on the board/,
  );
});

test('the table deals funded purses, and Bob wins the money from his', async () => {
  const { table } = makeVats();
  const { alice, bob, board, aliceGive, aliceGet, bobGive, bobGet } =
    await table.setUp(50, 10);
  assert.equal(alice.side(), 'left');
  await bob.offer(bobGive.withdraw(10));
  await alice.bid(aliceGive.withdraw(50));
  bobGet.deposit(await bob.accept());
  aliceGet.deposit(await alice.claim());
  assert.equal(board.look().state, 'F');
  assert.deepEqual(
    [aliceGive, aliceGet, bobGive, bobGet].map(p => p.getBalance()),
    [0, 10, 0, 50],
  );
});

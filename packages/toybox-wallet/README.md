# toybox-wallet

The [toybox wallet](../toybox/README.md#a-wallet-from-one-secret) as a Cloudflare Worker of its own, `toybox-wallet`: hosts and guests, invitations, `define` and `endow`, with [examples/](../toybox/examples/) as the source directory.

```sh
yarn build
yarn wrangler secret put OWNER_KEY < key
yarn deploy
curl --data-binary @key https://toybox-wallet.<account>.workers.dev/.toybox/owner  # #agent=…, to open after the origin
```

## Demo: rights you can hand on, and a game you can't cheat at

Each person needs a browser profile of their own: a profile keeps one link. Every step is a form on the wallet page; "call" means the row for that name in the names table.

### 1. A right to read erights.org, attenuated twice

1. Open the owner link. You hold `webApps`; call `makeWebApp` with `["http://www.erights.org/"]`, save as `erights` (already done on the deployed wallet). (The site's HTTPS certificate doesn't match its name, so plain HTTP.)
2. Call `erights` `get`: the home page. You can read all of the site.
3. Invite Sam: "someone to call" `sam`, make a link, give it to him. Send him `erights`.
4. Sam adopts it, calls `pathjoin` with `["elib/"]`, saves as `elib`, invites MH, and sends MH `elib`.
5. MH calls `elib` `get`: the E language pages. MH calls `elib` `pathjoin` with `["/history/"]`: refused, `not within /elib/`. Narrowing never widens, and nobody asked the site, or Dan, for permission.

### 2. The simple negotiation game, defined by an agent

Figure 3.4 of Miller and Stiegler's [The Digital Path](http://papers.agoric.com/papers/the-digital-path-smart-contracts-and-the-third-world/abstract/) (2003), after Tribble and Farmer: Bob puts stock on the right square, Alice money on the left; either takes theirs back until Bob accepts by taking the money, the one irreversible move; then Alice takes the stock.

1. The agent is a guest of yours: it knows only you. Open the guest link in its own profile: the page has a **Define** section, shown only to guests. Paste [examples/negotiation.js](../toybox/examples/negotiation.js) into its textarea, leave slots empty (or `{}`), and press **propose**. It asks for nothing of yours; it proposes code.
2. You see the proposal in your messages: read the source, then endow it, saved as `games`. It runs in a vat of its own; the agent gets nothing back.
3. Call `issuers` `makeIssuerKit` with `["Bucks"]`, saved as `bucks`, and again with `["Stock"]`, saved as `stock`.
4. Call `games` `makeGame` with `[{"@name":"bucks.issuer"},{"@name":"stock.issuer"}]`, saved as `game`. Call `game` `getLeftSeat`, save as `alice`; `getRightSeat`, `bob`; `getBoard`, `board`.
5. Mint `stock.mint` `mintPayment` `[10]` as `knight`, and `bucks.mint` `mintPayment` `[50]` as `gold`. Send Bob `bob` and `knight`; send Alice `alice` and `gold`. Or play both chairs yourself.
6. Play, with `board` `look` after each move:
   - `bob` `offer` `[{"@name":"knight"}]` → B
   - `alice` `bid` `[{"@name":"gold"}]` → D
   - `bob` `withdraw` → C, then `offer` again → D: still negotiating
   - `bob` `accept` → E; save the money he takes
   - `alice` `withdraw` → refused: the deal is struck
   - `alice` `claim` → F; save the stock she takes
7. Show someone else the `board`: they can look, but it has no moves.

The seats are rights like any other: Alice could hand hers to Fred, as in the paper's Figure 3.7.

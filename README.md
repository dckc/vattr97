# value-games: value attribution games for sustainable open source

Governance for [Oros](https://oros.ai/)'s clinical data infrastructure: who may steward what, and who gets credit. Contributors, stewards, and funders negotiate rights among themselves, each holding only the rights someone handed them.

## Getting started

A neighbor lends a tenant a mower, but the tenant can't take it just anywhere: what they get is a governed mower that stops at a fence three cells from where it starts. With Node 22 or later:

```sh
git clone https://github.com/dckc/value-games.git
cd value-games
corepack enable
yarn install
yarn test:mower
```

Watch the fence hold, even after a restart:

```
▶ the neighbor, as a boot directory, lends the governed mower; the fence holds, and the yard outlasts a restart
  ✔ lend the mower
  ✔ after a restart
...
```

## Negotiating rights: cooperation with limited vulnerability

[toybox](packages/toybox/) runs programs that hold only the rights they're handed. The tenant holds the governed mower, never the mower itself, so there's no way around the fence. That's a [smart contract](https://github.com/dckc/value-games/wiki/smart-contract) in miniature: the program enforces the terms, so parties who don't fully trust each other can still deal.

Stewardship works the same way. A steward can hand a domain to a reviewer without handing over everything else, and the reviewer can pass part of that on. Lending through a go-between can make it revocable: cut off the go-between and every copy stops working. The [actor model as a party game](https://github.com/dckc/value-games/wiki/actor-model-party-game) plays this out with people around a table, and the [governance architecture](https://github.com/dckc/value-games/wiki/gov-arch-w-ocaps) maps it onto stewards, funders, and credit.

## Score kept in books an accountant can read

[ertp-books](packages/ertp-books/) keeps electronic rights on the books. Double-entry bookkeeping is centuries old, and every accountant knows it, so it puts [ERTP](https://github.com/dckc/value-games/wiki/ertp)'s issuers, purses, payments, and escrow on a GnuCash database. Minting 5 BUCKS into a purse becomes one transaction with two splits, as any bookkeeper would expect; the [design doc](packages/ertp-books/test/snapshots/design-doc.test.ts.md) walks through the rest, from escrow to settlement.

## Join the games

We play by some [contributing ground rules](CONTRIBUTING.md).

Licensed under the [Apache License 2.0](LICENSE).

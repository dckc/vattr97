# toybox-wallet

The [toybox wallet](../toybox/README.md#a-wallet-from-one-secret) as a Cloudflare Worker of its own, `toybox-wallet`: hosts and guests, invitations, `define` and `endow`, with [examples/](../toybox/examples/) as the source directory.

```sh
yarn build
yarn wrangler secret put OWNER_KEY < key
yarn deploy
curl --data-binary @key https://toybox-wallet.<account>.workers.dev/.toybox/owner  # #agent=…, to open after the origin
```

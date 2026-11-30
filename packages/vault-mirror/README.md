# vault-mirror

Mirror an Obsidian vault, from a phone, into a file tree on another machine, edit by edit. Each edit goes as a patch in endo's [hashline](https://github.com/endojs/endo-but-for-bots/blob/llm/designs/cli-edit-verb.md) format: every line carries a hash, so a patch applies only to the lines it was made against. A patch the mirror refuses (it drifted, or the plugin just started) is followed by the whole file. Story 1 of [vattr97#87](https://github.com/dckc/vattr97/issues/87).

The mirror applies patches with endo's own `applyEditPatch`, [vendored](vendor/README.md); the plugin makes them without SES or any `@endo` package, as Obsidian runs it.

## The mirror

```sh
yarn build
node src/server.js ~/vault-mirror/vault --host 127.0.0.1 --port 8857
```

Or `make serve`, to run it as a systemd user service, restarted when it stops, and `make tailscale` to serve it to the tailnet over HTTPS. It listens on loopback only, so tailscale going down and up doesn't touch it.

It writes only under that directory (never into its `.git`), and prints the plugin URL. The URL's `#fragment` is the key, kept beside the directory in `.vault.vault-mirror-key`; the plugin sends it in each request's body.

## The plugin

```sh
yarn build
```

Copy `dist/vault-mirror/` into the vault's `.obsidian/plugins/`, enable **Vault mirror**, and paste the mirror's URL into its settings. Or, from Termux on the phone, let the mirror's [Makefile](termux.mk) do it, fetching the key over ssh:

```sh
curl -fsSo Makefile https://MIRROR-HOST:8857/Makefile
make obsm.key install VAULT=~/storage/shared/Documents/MyVault
```

On start, it sends each file whose hash the mirror lacks; after that, each change, 1.5 seconds after it stops. While the mirror is unreachable (the phone is offline, or tailscale is off), it keeps deletes and renames, and retries with backoff, and soon after the app comes back to the foreground. It never deletes from the mirror what the vault lacks, except as the vault deletes or renames.

## Tests

```sh
yarn test
```

The plugin test runs the bundled plugin over a fake Obsidian against a mirror in a temp dir; endo's own `applyEditPatch` checks every patch.

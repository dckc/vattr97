# Install the vault-mirror plugin into a vault on this phone, from Termux.
# The mirror serves this file with MIRROR, SSH, and KEYFILE set above.
#
#   curl -fsSo Makefile $MIRROR/Makefile
#   make obsm.key install VAULT=~/storage/shared/Documents/MyVault
#
# Then enable "Vault mirror" in Obsidian's community plugins.

PLUGIN = $(VAULT)/.obsidian/plugins/vault-mirror

help: ## list targets
	@grep -E '^[a-z.]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /\t/'

install: vault plugin $(PLUGIN)/data.json ## install the plugin into VAULT, set to this mirror

obsm.key: ## the mirror's key, fetched over ssh
	ssh $(SSH) cat $(KEYFILE) > $@.tmp
	chmod 600 $@.tmp
	mv $@.tmp $@

plugin: vault ## fetch the plugin's latest build into VAULT
	mkdir -p $(PLUGIN)
	curl -fsSo $(PLUGIN)/main.js $(MIRROR)/vault-mirror/main.js
	curl -fsSo $(PLUGIN)/manifest.json $(MIRROR)/vault-mirror/manifest.json

$(PLUGIN)/data.json: obsm.key
	printf '{"url":"%s/#%s"}\n' '$(MIRROR)' "$$(cat obsm.key)" > $@

vault:
	@test -n '$(VAULT)' || { echo 'set VAULT=path/to/vault'; exit 2; }
	@test -d '$(VAULT)/.obsidian' || { echo '$(VAULT): no .obsidian here'; exit 2; }

.PHONY: help install plugin vault

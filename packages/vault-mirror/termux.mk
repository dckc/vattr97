# Install the vault-mirror plugin into a vault on this phone, from Termux.
# The mirror serves this file with MIRROR, SSH, and KEYFILE set above.
#
#   curl -fsSo Makefile https://$host:8857/Makefile
#   make obsm.key install name=$name
#
# name is the vault's folder, found in shared storage; or give its path
# as vault.
#
# Then enable "Vault mirror" in Obsidian's community plugins.

vault ?= $(firstword $(wildcard $(HOME)/storage/shared/$(name) $(HOME)/storage/shared/*/$(name)))
PLUGIN = $(vault)/.obsidian/plugins/vault-mirror

help: ## list targets
	@grep -E '^[a-z.]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /\t/'

install: vault plugin $(PLUGIN)/data.json ## install the plugin into the vault, set to this mirror

obsm.key: ## the mirror's key, fetched over ssh
	ssh $(SSH) cat $(KEYFILE) > $@.tmp
	chmod 600 $@.tmp
	mv $@.tmp $@

plugin: vault ## fetch the plugin's latest build into the vault
	mkdir -p $(PLUGIN)
	curl -fsSo $(PLUGIN)/main.js $(MIRROR)/vault-mirror/main.js
	curl -fsSo $(PLUGIN)/manifest.json $(MIRROR)/vault-mirror/manifest.json

$(PLUGIN)/data.json: obsm.key
	printf '{"url":"%s/#%s"}\n' '$(MIRROR)' "$$(cat obsm.key)" > $@

vault:
	@test -n '$(vault)' || { echo 'no vault named "$(name)" in ~/storage/shared'; exit 2; }
	@test -d '$(vault)/.obsidian' || { echo '$(vault): no .obsidian here'; exit 2; }

.PHONY: help install plugin vault

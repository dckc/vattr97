# Run the mirror on this machine as a systemd user service.

PORT ?= 8857
VAULT_DIR ?= $(HOME)/Drafts/vault-mirror/vault
NODE ?= $(shell command -v node)
UNIT = $(HOME)/.config/systemd/user/vault-mirror.service

help: ## list targets
	@grep -E '^[a-z.]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /\t/'

serve: $(UNIT) dist/vault-mirror/main.js ## run the mirror as a user service, restarted when it stops, with this code
	systemctl --user daemon-reload
	systemctl --user enable vault-mirror
	systemctl --user restart vault-mirror
	systemctl --user is-active vault-mirror

tailscale: ## serve it to the tailnet at https://HOST:PORT (sudo)
	sudo tailscale serve --bg --https=$(PORT) http://127.0.0.1:$(PORT)

logs: ## follow the mirror's log
	journalctl --user -u vault-mirror -f

dist/vault-mirror/main.js: build.js manifest.json $(wildcard src/*.js)
	node build.js

# Rewritten each time, so a new VAULT_DIR or PORT takes effect.
# It listens on loopback only, so tailscale going down or up doesn't touch
# it; tailscale serve's config persists across restarts.
$(UNIT): FORCE
	mkdir -p $(@D)
	printf '%s\n' \
	  '[Unit]' \
	  'Description=vault mirror: an Obsidian vault, from a phone' \
	  '' \
	  '[Service]' \
	  'WorkingDirectory=$(CURDIR)' \
	  'ExecStart=$(NODE) src/server.js $(VAULT_DIR) --host 127.0.0.1 --port $(PORT)' \
	  'Restart=always' \
	  'RestartSec=5' \
	  '' \
	  '[Install]' \
	  'WantedBy=default.target' > $@

.PHONY: help serve tailscale logs FORCE

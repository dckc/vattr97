# toybox as config.capnp has it, for the backlog robot (serve-app.js): the
# kernel's fetch device reaches the public internet, where GitHub is, and
# its LAN device reaches loopback only, where the LLM bridge is.
using Workerd = import "/workerd/workerd.capnp";
using Toybox = import "../toybox/config.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = Toybox.supervisor),
    (name = "nowhere", network = (allow = [])),
    # TLS, trusting the CAs browsers do: without tlsOptions, workerd can't
    # fetch https:// ("this HttpClient doesn't support HTTPS")
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))),
    (name = "lan", network = (allow = ["local"])),
    (name = "state", disk = (path = "state", writable = true)),
    (name = "nix-store", disk = (path = "/nix/store", allowDotfiles = true)),
    (name = "git-checkout", disk = (path = "git-checkout")),
    (name = "boot", disk = (path = "boot")),
    (name = "source", disk = (path = "source")),
  ],
  sockets = [
    (name = "http", http = (), service = (name = "main", entrypoint = "Public")),
    (name = "app", http = (), service = (name = "main", entrypoint = "App")),
    (name = "admin", http = (), service = (name = "main", entrypoint = "Admin")),
  ],
);

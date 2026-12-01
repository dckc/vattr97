/**
 * Vault mirror, the phone's side: sends each change to the vault to a
 * mirror, as a hashline patch where it can and the whole file where it
 * can't.
 */
import {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  TFile,
  requestUrl,
  arrayBufferToBase64,
} from 'obsidian';
import { diffOp, sha256Hex, textSha256 } from './patch.js';

const TEXT = new Set(['md', 'txt', 'canvas', 'json', 'css', 'js', 'csv']);
const DEBOUNCE_MS = 1500;
const RETRY_MS = 10_000;
const RETRY_MAX_MS = 5 * 60_000;

/** @param {TFile} f */
const isText = f => TEXT.has(f.extension);

/** An answer from the mirror other than 200: retrying won't change it. */
class Refused extends Error {}

/**
 * Sends each change to the mirror, one request at a time. While the mirror
 * is unreachable (the phone is offline, or tailscale is off), it keeps
 * deletes and renames in a backlog, and retries with backoff, sooner when
 * the app comes back to the foreground: the backlog first, then every file
 * whose hash the mirror lacks.
 */
export default class VaultMirror extends Plugin {
  /** what the mirror has, as last sent: text for text files, else a hash */
  sent = new Map();
  /** @type {Map<string, number>} */
  timers = new Map();
  /** one request at a time, in order; never left rejected */
  turn = Promise.resolve();
  /** @type {Record<string, unknown>[]} deletes and renames not yet acknowledged */
  backlog = [];
  /** whether the last request failed to reach the mirror */
  down = false;
  retryMs = RETRY_MS;
  delay = RETRY_MS;
  /** @type {number | undefined} */
  retryTimer;

  async onload() {
    this.settings = { url: '', ...(await this.loadData()) };
    this.addSettingTab(new MirrorSettings(this.app, this));
    this.addCommand({
      id: 'resync',
      name: 'Send every file the mirror lacks',
      callback: () => this.retryNow(),
    });
    this.registerDomEvent(window, 'online', () => this.retryNow());
    if (typeof document !== 'undefined')
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.down)
          this.retryNow();
      });
    this.app.workspace.onLayoutReady(() => {
      const { vault } = this.app;
      /** @param {unknown} f */
      const changed = f => f instanceof TFile && this.soon(f);
      this.registerEvent(vault.on('modify', changed));
      this.registerEvent(vault.on('create', changed));
      this.registerEvent(
        vault.on('delete', f => {
          this.sent.delete(f.path);
          this.later({ op: 'delete', path: f.path });
        }),
      );
      this.registerEvent(
        vault.on('rename', (f, from) => {
          const was = this.sent.get(from);
          this.sent.delete(from);
          if (was !== undefined) this.sent.set(f.path, was);
          this.later({ op: 'rename', from, to: f.path });
        }),
      );
      this.resync();
    });
  }

  onunload() {
    for (const t of this.timers.values()) window.clearTimeout(t);
    window.clearTimeout(this.retryTimer);
  }

  /**
   * Run `task` after those before it.
   *
   * @template T
   * @param {() => Promise<T>} task
   */
  run(task) {
    const p = this.turn.then(task);
    this.turn = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  /** @param {TFile} f */
  soon(f) {
    window.clearTimeout(this.timers.get(f.path));
    this.timers.set(
      f.path,
      window.setTimeout(() => {
        this.timers.delete(f.path);
        this.run(() => this.send(f)).catch(e => this.trouble(e));
      }, DEBOUNCE_MS),
    );
  }

  /** @param {Record<string, unknown>} req a delete or rename */
  later(req) {
    this.backlog.push(req);
    if (!this.down) this.run(() => this.flush()).catch(e => this.trouble(e));
  }

  /** Send the backlog, in order; drop what the mirror refuses. */
  async flush() {
    while (this.backlog.length) {
      try {
        await this.post(this.backlog[0]);
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        console.warn('vault-mirror: refused; dropping', this.backlog[0], e);
      }
      this.backlog.shift();
    }
  }

  /**
   * A request failed: say so, once if the mirror is unreachable, and retry.
   *
   * @param {unknown} e
   */
  trouble(e) {
    console.error('vault-mirror', e);
    if (e instanceof Refused) {
      new Notice(`vault-mirror: ${e.message}`);
      return;
    }
    if (!this.down)
      new Notice(`vault-mirror: mirror unreachable; will retry. (${e})`);
    this.down = true;
    if (this.retryTimer !== undefined) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      this.resync();
    }, this.delay);
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
  }

  retryNow() {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.resync();
  }

  /** @param {Record<string, unknown>} req */
  async post(req) {
    const { url } = this.settings;
    const hash = url.indexOf('#');
    if (hash < 0) throw new Refused('no mirror URL with a #key in settings');
    const res = await requestUrl({
      url: url.slice(0, hash),
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ ...req, key: url.slice(hash + 1) }),
      throw: false,
    });
    if (res.status !== 200)
      throw new Refused(
        `${res.status} on ${req.op}: ${res.text.slice(0, 200)}`,
      );
    return res.json;
  }

  /**
   * Send `f` as a patch against what was last sent, or whole.
   *
   * @param {TFile} f
   */
  async send(f) {
    const { vault } = this.app;
    if (!isText(f)) {
      const bytes = await vault.readBinary(f);
      const hash = await sha256Hex(bytes);
      if (this.sent.get(f.path) === hash) return;
      await this.post({
        op: 'put',
        path: f.path,
        base64: arrayBufferToBase64(bytes),
      });
      this.sent.set(f.path, hash);
      return;
    }
    const text = await vault.read(f);
    const before = this.sent.get(f.path);
    if (typeof before === 'string') {
      const op = diffOp(before, text);
      if (op === undefined) return;
      if (op) {
        const patch = { expectedFileHash: await textSha256(before), ops: [op] };
        const result = await this.post({ op: 'edit', path: f.path, patch });
        if (result.success) {
          this.sent.set(f.path, text);
          return;
        }
        console.warn(
          'vault-mirror: patch refused; sending whole',
          f.path,
          result.failure,
        );
      }
    }
    await this.post({ op: 'put', path: f.path, text });
    this.sent.set(f.path, text);
  }

  /** Send the backlog, then each file whose hash the mirror doesn't have. */
  async resync() {
    try {
      await this.run(() => this.flush());
      /** @type {Record<string, string>} */
      const theirs = await this.run(() => this.post({ op: 'manifest' }));
      const { vault } = this.app;
      const todo = [];
      for (const f of vault.getFiles()) {
        const text = isText(f) ? await vault.read(f) : undefined;
        const hash =
          text === undefined
            ? await sha256Hex(await vault.readBinary(f))
            : await textSha256(text);
        if (theirs[f.path] === hash) this.sent.set(f.path, text ?? hash);
        else todo.push(f);
      }
      if (todo.length > 1)
        new Notice(`vault-mirror: sending ${todo.length} files…`);
      for (const f of todo) {
        this.sent.delete(f.path);
        await this.run(() => this.send(f));
      }
      this.down = false;
      this.delay = this.retryMs;
      new Notice(`vault-mirror: in sync; sent ${todo.length} file(s)`);
    } catch (e) {
      this.trouble(e);
    }
  }
}

class MirrorSettings extends PluginSettingTab {
  /** @param {any} app @param {VaultMirror} plugin */
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName('Mirror URL')
      .setDesc('As the mirror printed it, with its #key.')
      .addText(t =>
        t.setValue(this.plugin.settings.url).onChange(async url => {
          this.plugin.settings.url = url.trim();
          await this.plugin.saveData(this.plugin.settings);
        }),
      );
  }
}

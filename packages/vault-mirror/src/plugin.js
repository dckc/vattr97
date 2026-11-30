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

/** @param {TFile} f */
const isText = f => TEXT.has(f.extension);

export default class VaultMirror extends Plugin {
  /** what the mirror has, as last sent: text for text files, else a hash */
  sent = new Map();
  /** @type {Map<string, number>} */
  timers = new Map();
  /** one request at a time, in order */
  turn = Promise.resolve();

  async onload() {
    this.settings = { url: '', ...(await this.loadData()) };
    this.addSettingTab(new MirrorSettings(this.app, this));
    this.addCommand({
      id: 'resync',
      name: 'Send every file the mirror lacks',
      callback: () => this.resync(),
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
          this.queue({ op: 'delete', path: f.path });
        }),
      );
      this.registerEvent(
        vault.on('rename', (f, from) => {
          const was = this.sent.get(from);
          this.sent.delete(from);
          this.queue({ op: 'rename', from, to: f.path }).then(() => {
            if (was !== undefined) this.sent.set(f.path, was);
          });
        }),
      );
      this.resync();
    });
  }

  onunload() {
    for (const t of this.timers.values()) window.clearTimeout(t);
  }

  /** @param {TFile} f */
  soon(f) {
    window.clearTimeout(this.timers.get(f.path));
    this.timers.set(
      f.path,
      window.setTimeout(() => {
        this.timers.delete(f.path);
        this.turn = this.turn.then(() => this.send(f)).catch(e => this.fail(e));
      }, DEBOUNCE_MS),
    );
  }

  /** @param {unknown} e */
  fail(e) {
    console.error('vault-mirror', e);
    new Notice(`vault-mirror: ${/** @type {Error} */ (e).message}`);
  }

  /** @param {Record<string, unknown>} req */
  async post(req) {
    const { url } = this.settings;
    const hash = url.indexOf('#');
    if (hash < 0) throw Error('no mirror URL with a #key in settings');
    const res = await requestUrl({
      url: url.slice(0, hash),
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ ...req, key: url.slice(hash + 1) }),
      throw: false,
    });
    if (res.status !== 200)
      throw Error(`${res.status} on ${req.op}: ${res.text.slice(0, 200)}`);
    return res.json;
  }

  /** @param {Record<string, unknown>} req */
  queue(req) {
    const p = this.turn.then(() => this.post(req));
    this.turn = p.then(
      () => {},
      e => this.fail(e),
    );
    return p;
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

  /** Send each file whose hash the mirror doesn't have. */
  async resync() {
    try {
      /** @type {Record<string, string>} */
      const theirs = await this.queue({ op: 'manifest' });
      const { vault } = this.app;
      let sent = 0;
      for (const f of vault.getFiles()) {
        const text = isText(f) ? await vault.read(f) : undefined;
        const hash =
          text === undefined
            ? await sha256Hex(await vault.readBinary(f))
            : await textSha256(text);
        if (theirs[f.path] === hash) {
          this.sent.set(f.path, text ?? hash);
          continue;
        }
        this.sent.delete(f.path);
        await (this.turn = this.turn.then(() => this.send(f)));
        sent += 1;
      }
      new Notice(`vault-mirror: in sync; sent ${sent} file(s)`);
    } catch (e) {
      this.fail(e);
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

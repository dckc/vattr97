/** @file Just enough of Obsidian's API for the plugin, over a vault in memory. */
export class TFile {
  /** @param {string} path */
  constructor(path) {
    this.path = path;
    this.extension = path.split('.').pop();
  }
}
export class Plugin {
  /** @param {any} app */
  constructor(app) {
    this.app = app;
  }
  loadData = async () => this.app.data;
  saveData = async () => {};
  addSettingTab() {}
  addCommand() {}
  registerEvent() {}
  registerDomEvent() {}
}
export class PluginSettingTab {}
export class Setting {}
/** @type {string[]} */
export const notices = [];
export class Notice {
  /** @param {string} text */
  constructor(text) {
    notices.push(text);
  }
}
/** @type {{ handle: (req: any) => Promise<any> } | undefined} */
let server;
/** @param {typeof server} s */
export const answerWith = s => {
  server = s;
};
/** @type {any[]} */
export const requests = [];
let down = false;
/** As if the phone were offline, or tailscale off. @param {boolean} d */
export const setDown = d => {
  down = d;
};
/** @param {{ body: string }} req */
export const requestUrl = async ({ body }) => {
  const req = JSON.parse(body);
  if (down) throw Error('net::ERR_CONNECTION_REFUSED');
  requests.push(req);
  const json = await server?.handle(req);
  return { status: 200, json, text: JSON.stringify(json) };
};
/** @param {ArrayBuffer} b */
export const arrayBufferToBase64 = b => Buffer.from(b).toString('base64');

/** @param {Record<string, string | Uint8Array>} files */
export const makeApp = files => {
  /** @type {Record<string, Function[]>} */
  const handlers = {};
  const contents = new Map(Object.entries(files));
  const vault = {
    /** @param {string} name @param {Function} cb */
    on: (name, cb) => (handlers[name] ??= []).push(cb),
    getFiles: () => [...contents.keys()].map(p => new TFile(p)),
    /** @param {TFile} f */
    read: async f => String(contents.get(f.path)),
    /** @param {TFile} f */
    readBinary: async f => {
      const c = contents.get(f.path);
      return typeof c === 'string'
        ? new TextEncoder().encode(c).buffer
        : c?.buffer;
    },
  };
  /** @param {string} name @param {...any} args */
  const fire = (name, ...args) => handlers[name]?.forEach(h => h(...args));
  const app = {
    data: { url: 'http://mirror.example/#k' },
    vault,
    workspace: { onLayoutReady: (/** @type {Function} */ cb) => cb() },
  };
  return {
    app,
    /** @param {string} path @param {string} text */
    modify: (path, text) => {
      const created = !contents.has(path);
      contents.set(path, text);
      fire(created ? 'create' : 'modify', new TFile(path));
    },
    /** @param {string} from @param {string} to */
    rename: (from, to) => {
      contents.set(to, /** @type {string} */ (contents.get(from)));
      contents.delete(from);
      fire('rename', new TFile(to), from);
    },
    /** @param {string} path */
    remove: path => {
      contents.delete(path);
      fire('delete', new TFile(path));
    },
  };
};

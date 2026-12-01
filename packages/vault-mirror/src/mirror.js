/**
 * The box side of the mirror: a tree of files, narrowed to one directory,
 * and the requests a phone's plugin sends to change it.
 */
import { join, normalize, isAbsolute, dirname, relative, sep } from 'node:path';

/**
 * @typedef {object} FsPowers
 * @property {typeof import('node:fs/promises').readFile} readFile
 * @property {typeof import('node:fs/promises').writeFile} writeFile
 * @property {typeof import('node:fs/promises').rename} rename
 * @property {typeof import('node:fs/promises').rm} rm
 * @property {typeof import('node:fs/promises').mkdir} mkdir
 * @property {typeof import('node:fs/promises').readdir} readdir
 */

/**
 * Files under `root`, named by vault paths. A path that leaves `root`, or
 * names `.git` at the top, is refused.
 *
 * @param {string} root
 * @param {FsPowers} fs
 */
export const makeTree = (root, fs) => {
  /** @param {unknown} path */
  const at = path => {
    if (typeof path !== 'string' || !path || path.includes('\0'))
      throw Error('not a vault path');
    const rel = normalize(path);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`))
      throw Error(`${path}: not within the vault`);
    if (rel.split(sep)[0] === '.git') throw Error(`${path}: is git's`);
    return join(root, rel);
  };
  let tmp = 0;
  /** @param {string} full @param {Uint8Array | string} data */
  const writeAtomic = async (full, data) => {
    await fs.mkdir(dirname(full), { recursive: true });
    tmp += 1;
    const t = `${full}.vault-mirror-${tmp}`;
    await fs.writeFile(t, data);
    await fs.rename(t, full);
  };
  /** @param {string} dir @returns {AsyncGenerator<string>} */
  async function* walk(dir) {
    for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (dir === root && ent.name === '.git') continue;
      if (ent.isDirectory()) yield* walk(full);
      else if (ent.isFile()) yield relative(root, full).split(sep).join('/');
    }
  }
  return {
    /** @param {string} path */
    read: path => fs.readFile(at(path)),
    /** @param {string} path @param {Uint8Array | string} data */
    write: (path, data) => writeAtomic(at(path), data),
    /** @param {string} path */
    remove: path => fs.rm(at(path), { force: true }),
    /** @param {string} from @param {string} to */
    move: async (from, to) => {
      const dest = at(to);
      await fs.mkdir(dirname(dest), { recursive: true });
      await fs.rename(at(from), dest);
    },
    list: () => walk(root),
  };
};

/**
 * Answers to the plugin's requests, one at a time, so each edit applies to
 * the file the previous one left.
 *
 * @param {ReturnType<typeof makeTree>} tree
 * @param {(text: string, patch: unknown, sha256Hex: (b: Uint8Array) => string) => { result: any, newText?: string }} applyEditPatch
 * @param {(bytes: Uint8Array) => string} sha256Hex
 */
export const makeMirror = (tree, applyEditPatch, sha256Hex) => {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  /** @param {unknown} e */
  const missing = e =>
    !!e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT';

  /** @type {Record<string, (req: any) => Promise<unknown>>} */
  const ops = {
    async manifest() {
      /** @type {Record<string, string>} */
      const hashes = {};
      for await (const path of tree.list())
        hashes[path] = sha256Hex(await tree.read(path));
      return hashes;
    },
    async edit({ path, patch }) {
      let text;
      try {
        text = decoder.decode(await tree.read(path));
      } catch (e) {
        if (!missing(e)) throw e;
        return { success: false, failure: { reason: 'path-not-found' } };
      }
      const { result, newText } = applyEditPatch(text, patch, sha256Hex, {
        reapply: true,
      });
      if (result.success && newText !== undefined)
        await tree.write(path, newText);
      return result;
    },
    async put({ path, text, base64 }) {
      const data =
        typeof text === 'string' ? text : Buffer.from(String(base64), 'base64');
      await tree.write(path, data);
      return {
        sha256: sha256Hex(typeof data === 'string' ? Buffer.from(data) : data),
      };
    },
    async delete({ path }) {
      await tree.remove(path);
      return {};
    },
    async rename({ from, to }) {
      await tree.move(from, to);
      return {};
    },
  };

  let turn = Promise.resolve();
  return {
    /** @param {{ op: string }} req */
    handle(req) {
      const op = Object.hasOwn(ops, req.op) ? ops[req.op] : undefined;
      if (!op) return Promise.reject(Error(`no such op: ${req.op}`));
      const result = turn.then(() => op(req));
      turn = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
};

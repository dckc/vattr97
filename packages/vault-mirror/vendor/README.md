# vendored from endo-but-for-bots

`hashline.js`, `crc32.js`, and `encode-utf8.js` are endo's `packages/daemon/src/hashline.js`, `packages/crc32/src/crc32.js`, and `packages/utf8/src/encode.js`, and `types.d.ts` is the hashline section of `packages/daemon/src/types.d.ts`, as of [endo-but-for-bots](https://github.com/endojs/endo-but-for-bots) commit bb5f508c31, under the Apache License 2.0. `@endo/crc32` and `@endo/utf8` aren't on npm, so the imports of them point here instead, and `crc32.js` uses the global `harden` of SES in place of `@endo/harden`. Nothing else is changed.

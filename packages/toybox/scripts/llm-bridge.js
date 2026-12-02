#!/usr/bin/env node
/** @file Serve an LLM bridge on localhost, answered by `claude -p`; see src/llm-bridge.js. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/llm-bridge.js';

// claude runs where there's nothing to read: no project, no CLAUDE.md
const scratch = await mkdtemp(join(tmpdir(), 'llm-bridge-'));

await main({
  args: process.argv.slice(2),
  print: text => void process.stdout.write(text),
  log: text => void process.stderr.write(text),
  stopped: new Promise(done => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  }),
  secret: process.env.LLM_BRIDGE_SECRET,
  newSecret: () => randomBytes(24).toString('base64url'),
  run: (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.env.CLAUDE_BIN ?? 'claude', args, {
        cwd: scratch,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      /** @type {Buffer[]} */
      const out = [];
      /** @type {Buffer[]} */
      const err = [];
      child.stdout.on('data', c => out.push(c));
      child.stderr.on('data', c => err.push(c));
      child.on('error', reject);
      child.on('close', code => {
        const stdout = Buffer.concat(out).toString();
        // claude -p reports a model's failure in its JSON, with a nonzero exit
        if (code === 0 || stdout.trim().startsWith('{')) resolve(stdout);
        else reject(Error(`claude exited ${code}: ${Buffer.concat(err)}`));
      });
      child.stdin.end(stdin);
    }),
  createServer,
});

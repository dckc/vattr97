#!/usr/bin/env node
/** @file Serve an LLM bridge on localhost, answered by `claude -p`; see bridge.js and README.md. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, makeRunClaude } from './bridge.js';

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
  newSecret: () => randomUUID(),
  makeRun: timeoutMs =>
    makeRunClaude({
      spawn,
      setTimeout,
      clearTimeout,
      bin: process.env.CLAUDE_BIN ?? 'claude',
      cwd: scratch,
      timeoutMs,
    }),
  createServer,
});

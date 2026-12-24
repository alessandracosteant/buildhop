#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { text } from 'node:stream/consumers';
import { Writable } from 'node:stream';
import { systemKeychain } from '../infra/keychain.js';
import { stateDir } from '../infra/paths.js';
import { run } from '../infra/process.js';
import type { Deps } from './deps.js';
import { runCli } from './program.js';

async function ask(question: string, options: { secret?: boolean } = {}): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  // In this mode Ctrl-C reaches the prompt instead of the process.
  terminal.on('SIGINT', () => process.exit(130));
  try {
    const answer = terminal.question(question);
    muted = options.secret === true;
    return await answer;
  } finally {
    terminal.close();
    if (muted) process.stdout.write('\n');
  }
}

const deps: Deps = {
  cwd: process.cwd(),
  env: process.env,
  stateDir: stateDir(),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  ask: process.stdin.isTTY && process.stdout.isTTY ? ask : null,
  stdin: () => text(process.stdin),
  run,
  clock: { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  keychain: systemKeychain(),
};

// "buildhop status | head" closes the pipe early: that is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
  process.exit(0);
});

process.once('SIGINT', () => {
  process.stderr.write(
    '\nStopped watching. A build that already started keeps running on the provider: ' +
      'see "buildhop status", or stop it with "buildhop cancel".\n',
  );
  process.exit(130);
});

process.exitCode = await runCli(process.argv.slice(2), deps);

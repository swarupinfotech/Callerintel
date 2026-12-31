#!/usr/bin/env node
import 'dotenv/config';
import { createNodeCliIo } from './io';
import { runCli } from './program';

async function main(): Promise<void> {
  const io = createNodeCliIo();
  try {
    const exitCode = await runCli(process.argv.slice(2), { env: process.env, io });
    process.exitCode = exitCode;
  } finally {
    io.dispose?.();
  }
}

void main();

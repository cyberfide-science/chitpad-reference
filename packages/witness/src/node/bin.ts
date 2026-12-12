#!/usr/bin/env node
// Entry point of the chitpad-witness binary.
import { run } from './cli.ts';

process.exitCode = await run(process.argv.slice(2));

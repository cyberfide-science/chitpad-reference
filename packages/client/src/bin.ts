#!/usr/bin/env node
// Entry point of the chitpad binary.
import { run } from './cli.ts';

process.exitCode = await run(process.argv.slice(2));

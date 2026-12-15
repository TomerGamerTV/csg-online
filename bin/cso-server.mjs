#!/usr/bin/env node
// cso-server init | start | doctor | import   (see README.md)
import { runCli } from '../src/cli.mjs';

const code = await runCli(process.argv.slice(2));
if (code) process.exitCode = code;

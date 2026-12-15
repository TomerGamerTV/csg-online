#!/usr/bin/env node
// The v1 launcher: same as `cso-server start` (environment variables still work; server.json in the current folder
// is read too when there is one). The operator console runs on stdin.
import { runCli } from '../src/cli.mjs';

const code = await runCli(['start', ...process.argv.slice(2)]);
if (code) process.exitCode = code;

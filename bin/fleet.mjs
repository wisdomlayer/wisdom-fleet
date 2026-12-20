#!/usr/bin/env node
// Entry point for the `fleet` command. The sources are TypeScript, run by Node 24's type stripping.
import { main } from "../src/cli.ts";

main(process.argv.slice(2)).catch((e) => {
  console.error(`fleet: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
});

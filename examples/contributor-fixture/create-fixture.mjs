#!/usr/bin/env node
/* global console, process */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const destination = resolve(
  process.argv[2] ?? join(tmpdir(), `traceyard-contributor-${Date.now()}`),
);
const git = (...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=Traceyard fixture", "-c", "user.email=fixture@traceyard.test", ...args],
    {
      cwd: destination,
      encoding: "utf8",
    },
  ).trim();

if (existsSync(destination))
  throw new Error(`Refusing to overwrite existing directory: ${destination}`);
await mkdir(destination, { recursive: true });
await writeFile(
  join(destination, "package.json"),
  JSON.stringify(
    {
      name: "traceyard-contributor-fixture",
      private: true,
      type: "module",
      scripts: { test: "vitest run" },
      devDependencies: { vitest: "^5.1.0" },
    },
    null,
    2,
  ) + "\n",
);
await writeFile(join(destination, "sum.js"), "export const sum = (a, b) => a - b;\n");
await writeFile(
  join(destination, "sum.test.js"),
  "import { expect, it } from 'vitest';\nimport { sum } from './sum.js';\n\nit('adds two numbers', () => {\n  expect(sum(2, 3)).toBe(5);\n});\n",
);
await writeFile(join(destination, ".gitignore"), "node_modules/\n.traceyard/\n");
await symlink(join(root, "node_modules"), join(destination, "node_modules"), "junction");
git("init", "-q");
git("add", ".");
git("commit", "-qm", "broken fixture");
const broken = git("rev-parse", "HEAD");
console.log(`Fixture: ${destination}`);
console.log(`Broken commit: ${broken}`);
console.log(
  "Run the walkthrough in examples/contributor-fixture/README.md from the Traceyard checkout.",
);

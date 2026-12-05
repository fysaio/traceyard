#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const traceyardRoot = resolve(new URL("../..", import.meta.url).pathname);
const destination = resolve(
  process.argv[2] ?? join(tmpdir(), `traceyard-agent-calibration-${Date.now()}`),
);

if (existsSync(destination)) throw new Error(`Refusing to overwrite existing directory: ${destination}`);
await mkdir(destination, { recursive: true });

const git = (...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=Traceyard benchmark", "-c", "user.email=benchmark@traceyard.test", ...args],
    {
      cwd: destination,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    },
  ).trim();

await writeFile(
  join(destination, "package.json"),
  JSON.stringify(
    {
      name: "traceyard-agent-calibration",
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
await symlink(join(traceyardRoot, "node_modules"), join(destination, "node_modules"), "junction");

git("init", "-q");
git("add", ".");
git("commit", "-qm", "broken calibration fixture");
const broken = git("rev-parse", "HEAD");

console.log(JSON.stringify({
  taskId: "tiny-contributor-sum",
  fixture: destination,
  brokenCommit: broken,
  traceyardRoot,
  expectedChangedFiles: ["sum.js"],
}, null, 2));

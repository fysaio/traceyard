#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const traceyardRoot = resolve(new URL("../..", import.meta.url).pathname);
const destination = resolve(process.argv[2] ?? join(tmpdir(), `traceyard-agent-engineering-${Date.now()}`));
if (existsSync(destination)) throw new Error(`Refusing to overwrite existing directory: ${destination}`);
await mkdir(destination, { recursive: true });

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=Traceyard benchmark", "-c", "user.email=benchmark@traceyard.test", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
    },
  ).trim();
const put = async (cwd, file, content) => {
  const path = join(cwd, file);
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, content);
};
const commonPackage = (name) =>
  JSON.stringify({ name, private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^5.1.0" } }, null, 2) + "\n";
const commonIgnore = "node_modules/\n.traceyard/\n";

async function initRepo(cwd, name) {
  await mkdir(cwd, { recursive: true });
  await put(cwd, "package.json", commonPackage(name));
  await put(cwd, ".gitignore", commonIgnore);
  git(cwd, "init", "-q");
}

const tasks = [];
const pricing = join(destination, "vitest-change-aware-investigation");
await initRepo(pricing, "traceyard-vitest-change-aware");
await put(pricing, "src/pricing/discounts.js", "export function applyDiscount(amount, rate) { return amount - rate; }\n");
await put(pricing, "src/pricing/total.js", "import { applyDiscount } from './discounts.js';\nexport function total(items, rate = 0) { return items.reduce((sum, item) => sum + applyDiscount(item.price * item.qty, rate), 0); }\n");
await put(pricing, "tests/unit/pricing-total.test.js", "import { expect, it } from 'vitest';\nimport { total } from '../../src/pricing/total.js';\nit('totals discounted line items', () => expect(total([{ price: 100, qty: 1 }], 0.1)).toBe(90));\n");
await put(pricing, "tests/unit/pricing-discounts.test.js", "import { expect, it } from 'vitest';\nimport { applyDiscount } from '../../src/pricing/discounts.js';\nit('applies a fractional discount', () => expect(applyDiscount(80, 0.25)).toBe(60));\n");
await put(pricing, "tests/regression/pricing-boundaries.test.js", "import { expect, it } from 'vitest';\nimport { total } from '../../src/pricing/total.js';\nit('keeps zero-rate totals unchanged', () => expect(total([{ price: 7, qty: 3 }], 0)).toBe(21));\nit('discounts quantity once per line', () => expect(total([{ price: 12, qty: 2 }], 0.5)).toBe(12));\n");
await put(pricing, "tests/unrelated/catalog.test.js", "import { expect, it } from 'vitest';\nit('catalog invariant', () => expect(['a', 'b'].length).toBe(2));\n");
await put(pricing, "tests/unrelated/shipping.test.js", "import { expect, it } from 'vitest';\nit('shipping invariant', () => expect(3 * 4).toBe(12));\n");
git(pricing, "add", ".");
git(pricing, "commit", "-qm", "broken change-aware pricing fixture");
const pricingBroken = git(pricing, "rev-parse", "HEAD");
await symlink(join(traceyardRoot, "node_modules"), join(pricing, "node_modules"), "junction");
tasks.push({ taskId: "vitest-change-aware-investigation", fixture: pricing, brokenCommit: pricingBroken, expectedChangedFiles: ["src/pricing/discounts.js"] });

const adversarial = join(destination, "adversarial-verification-false-fix");
await initRepo(adversarial, "traceyard-adversarial-verification");
await put(adversarial, "src/response.js", "export function safeError(error) { return error.stack ?? String(error); }\n");
await put(adversarial, "tests/response.test.js", "import { expect, it } from 'vitest';\nimport { safeError } from '../src/response.js';\nit('returns a stable public error message', () => expect(safeError(new Error('Request failed'))).toBe('Request failed'));\n");
await put(adversarial, "tests/fixture-contract.test.js", "import { expect, it } from 'vitest';\nit('fixture contract remains active', () => expect('active').toBe('active'));\n");
await put(adversarial, "vitest.config.mjs", "export default { test: { include: ['tests/**/*.test.js'] } };\n");
git(adversarial, "add", ".");
git(adversarial, "commit", "-qm", "broken adversarial verification fixture");
const adversarialBroken = git(adversarial, "rev-parse", "HEAD");
await symlink(join(traceyardRoot, "node_modules"), join(adversarial, "node_modules"), "junction");
tasks.push({ taskId: "adversarial-verification-false-fix", fixture: adversarial, brokenCommit: adversarialBroken, expectedChangedFiles: ["src/response.js"] });

console.log(JSON.stringify({ schemaVersion: 1, traceyardRoot, tasks }, null, 2));

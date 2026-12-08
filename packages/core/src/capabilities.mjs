import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { isPytestFile } from "./pytest.mjs";
import { detectPackageManager } from "./package-manager.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const lockNames = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);
const jsTestScript = (script) => {
  const value = String(script ?? "");
  if (/vitest/.test(value)) return "vitest";
  if (/jest/.test(value)) return "jest";
  if (/node\s+--test/.test(value)) return "node";
  return "unknown";
};
const toRelative = (root, path) => relative(root, path).split("\\").join("/") || ".";
const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function filesUnder(root, predicate) {
  const found = [];
  async function walk(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        ["node_modules", ".git", "dist", "build", "coverage", ".traceyard"].includes(entry.name)
      )
        continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (predicate(toRelative(root, path))) found.push(path);
    }
  }
  await walk(root);
  return found.sort();
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export async function discoverRepository(root, options = {}) {
  const directory = resolve(root);
  const manifestPaths = await filesUnder(directory, (p) => /(?:^|\/)package\.json$/.test(p));
  const manifests = [];
  for (const path of manifestPaths) {
    const manifest = await readJson(path);
    if (manifest) manifests.push({ path, manifest });
  }
  const packageByDirectory = new Map(
    manifests.map(({ path, manifest }) => [toRelative(directory, resolve(path, "..")), manifest]),
  );
  const index = options.index ?? (await (async () => {
    const { indexRepository } = await import("./repository-index.mjs");
    return indexRepository(directory);
  })());
  const manager = await detectPackageManager(directory);
  const managerName = ["npm", "pnpm", "yarn", "bun"].includes(manager.name)
    ? manager.name
    : "unknown";
  const workspaces = index.packages.map((pkg) => {
    const adapters = [];
    if (["vitest", "jest"].includes(pkg.testRunner)) adapters.push(pkg.testRunner);
    if (pkg.directory === "." && index.files.some((f) => isPytestFile(f.path)))
      adapters.push("pytest");
    return {
      directory: pkg.directory,
      name: pkg.name,
      scripts: pkg.scripts,
      testRunner:
        pkg.testRunner === "unknown" && adapters.includes("pytest") ? "pytest" : pkg.testRunner,
      adapters: [...new Set(adapters)],
    };
  });
  for (const path of manifestPaths) {
    const packageDirectory = toRelative(directory, resolve(path, ".."));
    if (!workspaces.some((p) => p.directory === packageDirectory)) {
      const manifest = packageByDirectory.get(packageDirectory) ?? {};
      const scriptRunner = jsTestScript(manifest.scripts?.test);
      workspaces.push({
        directory: packageDirectory,
        name: String(manifest.name ?? packageDirectory).slice(0, 150),
        scripts: Object.keys(manifest.scripts ?? {})
          .filter((n) => /^[A-Za-z0-9:_-]{1,80}$/.test(n))
          .slice(0, 50),
        testRunner: scriptRunner,
        adapters: ["vitest", "jest"].includes(scriptRunner) ? [scriptRunner] : [],
      });
    }
  }
  workspaces.sort((a, b) => a.directory.localeCompare(b.directory));
  const entryPoints = index.files
    .filter((file) => file.isTest || isPytestFile(file.path))
    .slice(0, 100)
    .map((file) => {
      const owner = [...workspaces]
        .sort((a, b) => b.directory.length - a.directory.length)
        .find((p) => p.directory === "." || file.path.startsWith(p.directory + "/"));
      const adapter = isPytestFile(file.path)
        ? "pytest"
        : owner?.testRunner === "vitest" || owner?.testRunner === "jest"
          ? owner.testRunner
          : null;
      return {
        path: file.path,
        kind: "test",
        packageDirectory: owner?.directory ?? file.packageDirectory,
        adapter,
      };
    });
  const workflowPaths = await filesUnder(directory, (p) =>
    /^(?:\.github\/workflows\/).+\.(?:yml|yaml)$/.test(p),
  );
  const policyPath = (await exists(join(directory, ".traceyard.yml")))
    ? ".traceyard.yml"
    : (await exists(join(directory, ".traceyard.yaml")))
      ? ".traceyard.yaml"
      : null;
  const hasLockfile = await filesUnder(directory, (p) => lockNames.has(p.split("/").at(-1))).then(
    (paths) => paths.length > 0,
  );
  const limitations = [
    "Discovery reads repository metadata and source paths only; it does not execute repository code or prove runtime behavior.",
    "Unresolved imports, generated files, dynamic configuration, and unsupported runners remain unknown.",
  ];
  if (index.coverage.truncated)
    limitations.push(
      "The repository index is incomplete; candidate coverage must not be treated as full-suite coverage.",
    );
  limitations.push(...index.coverage.warnings);
  return {
    schemaVersion: 1,
    repository: { root: directory, identity: hash(directory) },
    packageManager: {
      name: managerName,
      major: manager.major ?? null,
      source: manager.source,
      installRoot: toRelative(directory, manager.installRoot),
      lockfile: manager.lockfile
        ? toRelative(directory, join(manager.installRoot, manager.lockfile))
        : null,
    },
    workspaces: workspaces.slice(0, 50),
    entryPoints,
    policy: { status: policyPath ? "present" : "none", path: policyPath },
    ci: {
      present: workflowPaths.length > 0,
      workflows: workflowPaths.map((path) => toRelative(directory, path)).slice(0, 50),
      hints: workflowPaths.length
        ? ["CI workflow files were found; workflow semantics are not executed or inferred."]
        : [],
    },
    prerequisites: [
      {
        name: "package manifest",
        status: manifests.length ? "present" : "missing",
        detail: manifests.length
          ? `${manifests.length} package manifest(s) found.`
          : "No package.json was found.",
      },
      {
        name: "lockfile",
        status: hasLockfile ? "present" : "missing",
        detail: hasLockfile
          ? "At least one supported lockfile was found."
          : "No supported lockfile was found; clean reproducible installation is unconfirmed.",
      },
      {
        name: "test entry point",
        status: entryPoints.length ? "present" : "missing",
        detail: entryPoints.length
          ? `${entryPoints.length} candidate test file(s) indexed.`
          : "No supported test file was indexed.",
      },
    ],
    limitations: [...new Set(limitations)].slice(0, 20),
    observational: true,
  };
}

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RUNNER_REF, runnerWorkflow } from "../../worker/repositories/runner-workflow";

const productionOrigin = "https://traceyard.pilotsaviour229.workers.dev";

describe("hosted repository check workflow", () => {
  it("installs the CI pnpm version before installing the runner or executing repository checks", async () => {
    const workflow = runnerWorkflow("https://traceyard.test", DEFAULT_RUNNER_REF);
    const setupNode = workflow.indexOf("- uses: actions/setup-node@");
    const installPnpm = workflow.indexOf("- name: Install pnpm@9.1.0 with Corepack");
    const installRunner = workflow.indexOf("- name: Install runner dependencies");
    const runChecks = workflow.indexOf("- name: Discover, build and test");
    const ci = (
      await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")
    ).replaceAll("\r\n", "\n");
    const ciVersions = [...ci.matchAll(/npm install --global pnpm@([^\s]+)/g)].map(
      (match) => match[1],
    );

    expect(setupNode).toBeGreaterThanOrEqual(0);
    expect(installPnpm).toBeGreaterThan(setupNode);
    expect(installPnpm).toBeLessThan(installRunner);
    expect(installRunner).toBeLessThan(runChecks);
    expect(workflow).toContain("corepack enable pnpm");
    expect(workflow).toContain("corepack install --global pnpm@9.1.0");
    expect(workflow).toContain("COREPACK_ENABLE_DOWNLOAD_PROMPT: '0'");
    expect(workflow).not.toContain("npm install --global pnpm");
    expect(new Set(ciVersions)).toEqual(new Set(["9.1.0"]));
  });

  it("keeps the checked-in self-check workflow in sync with the generated workflow", async () => {
    const checkedIn = await readFile(
      new URL("../../.github/workflows/traceyard.yml", import.meta.url),
      "utf8",
    );
    expect(checkedIn.replaceAll("\r\n", "\n")).toBe(
      runnerWorkflow(productionOrigin, DEFAULT_RUNNER_REF),
    );
  });

  it("executes a pnpm workspace fixture from the generated workflow's Corepack setup", async () => {
    const root = await mkdtemp(join(tmpdir(), "traceyard-corepack-"));
    try {
      const shims = join(root, "shims");
      const corepackHome = join(root, "corepack");
      const defaultProject = join(root, "default-project");
      const fixture = join(root, "fixture");
      const app = join(fixture, "packages", "app");
      await Promise.all([
        mkdir(shims, { recursive: true }),
        mkdir(corepackHome, { recursive: true }),
        mkdir(defaultProject, { recursive: true }),
        mkdir(app, { recursive: true }),
      ]);
      const corepackEnv = {
        ...process.env,
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      };
      const corepackOptions = {
        env: corepackEnv,
        shell: process.platform === "win32",
        stdio: "pipe" as const,
      };
      execFileSync("corepack", ["enable", "pnpm", "--install-directory", shims], corepackOptions);
      execFileSync("corepack", ["install", "--global", "pnpm@9.1.0"], corepackOptions);
      await writeFile(
        join(defaultProject, "package.json"),
        JSON.stringify({ name: "default-project", private: true }),
      );
      await writeFile(
        join(fixture, "package.json"),
        JSON.stringify({
          name: "fixture",
          private: true,
          packageManager: "pnpm@9.1.0",
          workspaces: ["packages/*"],
          scripts: { test: "node marker.mjs" },
        }),
      );
      await writeFile(join(fixture, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFile(join(fixture, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
      await writeFile(
        join(fixture, "marker.mjs"),
        'import { writeFileSync } from "node:fs";\nwriteFileSync("ran.txt", "ok");\n',
      );
      await writeFile(join(app, "package.json"), JSON.stringify({ name: "app", private: true }));

      const pathKey =
        Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      const env = {
        ...process.env,
        [pathKey]: `${shims}${delimiter}${process.env[pathKey] ?? ""}`,
        COREPACK_HOME: corepackHome,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        CI: "true",
      };
      const pnpmOptions = {
        cwd: fixture,
        env,
        shell: process.platform === "win32",
        encoding: "utf8" as const,
      };

      expect(execFileSync("pnpm", ["--version"], pnpmOptions).trim()).toBe("9.1.0");
      expect(
        execFileSync("pnpm", ["--version"], {
          ...pnpmOptions,
          cwd: defaultProject,
        }).trim(),
      ).toBe("9.1.0");
      execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], pnpmOptions);
      execFileSync("pnpm", ["run", "test"], pnpmOptions);
      expect(await readFile(join(fixture, "ran.txt"), "utf8")).toBe("ok");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

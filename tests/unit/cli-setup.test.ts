import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/main.mjs";
import { setupTraceyard } from "../../packages/cli/src/setup.mjs";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Praise Omosanya Oluwafisayo",
      "-c",
      "user.email=207737577+fysaio@users.noreply.github.com",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

async function invoke(args: string[], env: Record<string, string | undefined>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await main(
    [...args, "--json"],
    { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) },
    { env },
  );
  if (stdout.length !== 1)
    throw new Error(
      `Expected one JSON output line, got ${stdout.length} (exit ${code}). stderr: ${stderr.join("\n") || "(empty)"}`,
    );
  return { code, result: JSON.parse(stdout[0]!) as Record<string, unknown>, stderr };
}

describe("traceyard setup", () => {
  const roots: string[] = [];
  afterAll(async () =>
    Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))),
  );

  async function homeFixture() {
    const root = await mkdtemp(join(tmpdir(), "traceyard-setup-"));
    roots.push(root);
    const home = join(root, "home");
    const configDir = join(root, "config");
    await mkdir(home, { recursive: true });
    await mkdir(configDir, { recursive: true });
    return {
      root,
      home,
      env: {
        HOME: home,
        TRACEYARD_CONFIG_DIR: configDir,
        TRACEYARD_CREDENTIAL_STORE: "file",
        VITEST: process.env.VITEST,
      } satisfies Record<string, string | undefined>,
    };
  }

  async function repoFixture() {
    const repo = await mkdtemp(join(tmpdir(), "traceyard-setup-repo-"));
    roots.push(repo);
    git(repo, "init", "-q");
    return repo;
  }

  it("installs canonical project files in a fresh repository and preserves existing local MCP settings idempotently", async () => {
    const { home, env } = await homeFixture();
    const repo = await repoFixture();
    const directory = join(home, ".claude");
    await mkdir(directory, { recursive: true });
    const config = join(home, ".claude.json");
    await writeFile(config, '{"mcpServers":{"local":{"command":"node"}}}\n');

    const first = await setupTraceyard({ agent: "claude", repo, env });
    expect(first).toMatchObject({
      status: "LOCAL_READY",
      exitCode: 0,
      repositoryFilesModified: true,
    });
    expect(first.projectIntegration?.status).toBe("INSTALLED");
    expect(first.results[0]).toMatchObject({
      agent: "claude",
      status: "INSTALLED",
      mcpPath: config,
      mcpStatus: "INSTALLED",
      instructionStatus: "PROJECT_INTEGRATION",
    });
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
    expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md");
    await expect(readFile(join(directory, "CLAUDE.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(JSON.parse(await readFile(config, "utf8"))).toEqual({
      mcpServers: {
        local: { command: "node" },
        traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] },
      },
    });

    const second = await setupTraceyard({ agent: "claude", repo, env });
    expect(second.repositoryFilesModified).toBe(false);
    expect(second.projectIntegration?.status).toBe("ALREADY_INSTALLED");
    expect(second.results[0]).toMatchObject({ status: "ALREADY_INSTALLED", changed: false });
    expect(await readdir(directory)).toEqual([]);
  }, 15_000);

  it("honors CODEX_HOME for local MCP registration without rewriting personal instruction files", async () => {
    const { home, env: baseEnv } = await homeFixture();
    const repo = await repoFixture();
    const codexHome = join(home, "codex-profile");
    const env = { ...baseEnv, CODEX_HOME: codexHome };
    await mkdir(codexHome, { recursive: true });
    const base = join(codexHome, "AGENTS.md");
    const override = join(codexHome, "AGENTS.override.md");
    await writeFile(base, "Base personal guidance.\n");
    await writeFile(override, "Override personal guidance.\n");

    const result = await setupTraceyard({ agent: "codex", repo, env });
    expect(result.results[0]).toMatchObject({
      status: "INSTALLED",
      mcpPath: join(codexHome, "config.toml"),
      instructionStatus: "PROJECT_INTEGRATION",
    });
    expect(await readFile(base, "utf8")).toBe("Base personal guidance.\n");
    expect(await readFile(override, "utf8")).toBe("Override personal guidance.\n");
    expect(await readFile(join(codexHome, "config.toml"), "utf8")).toContain(
      "[mcp_servers.traceyard]",
    );
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
  });

  it("registers Antigravity local MCP config while project guidance stays in the repository", async () => {
    const { home, env } = await homeFixture();
    const repo = await repoFixture();
    const result = await setupTraceyard({ agent: "antigravity", repo, env });
    expect(result.results[0]).toMatchObject({
      status: "INSTALLED",
      mcpPath: join(home, ".gemini", "config", "mcp_config.json"),
    });
    await expect(readFile(join(home, ".gemini", "AGENTS.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      JSON.parse(await readFile(join(home, ".gemini", "config", "mcp_config.json"), "utf8")),
    ).toMatchObject({
      mcpServers: { traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] } },
    });
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
  });

  it("configures Cursor MCP while preserving unrelated servers and repository files", async () => {
    const { home, env } = await homeFixture();
    const repo = await repoFixture();
    const cursorHome = join(home, ".cursor");
    const mcp = join(cursorHome, "mcp.json");
    await mkdir(cursorHome, { recursive: true });
    await writeFile(mcp, '{"mcpServers":{"existing":{"command":"keep"}}}\n');
    await writeFile(join(repo, ".cursor-rules"), "repository guidance\n");

    const result = await setupTraceyard({ agent: "cursor", repo, env });
    expect(result).toMatchObject({
      status: "LOCAL_READY",
      exitCode: 0,
      repositoryFilesModified: true,
    });
    expect(result.results[0]).toMatchObject({
      agent: "cursor",
      status: "INSTALLED",
      mcpStatus: "INSTALLED",
      mcpPath: mcp,
      instructionStatus: "PROJECT_INTEGRATION",
    });
    expect(JSON.parse(await readFile(mcp, "utf8"))).toEqual({
      mcpServers: {
        existing: { command: "keep" },
        traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] },
      },
    });
    expect(await readFile(join(repo, ".cursor-rules"), "utf8")).toBe("repository guidance\n");

    const automatic = await setupTraceyard({ repo, env, hostedAuth: "skip" });
    expect(automatic).toMatchObject({ status: "LOCAL_READY", exitCode: 0, agents: ["cursor"] });
  });

  it("auto-selects detected agent homes and writes the project integration through the CLI", async () => {
    const { home, env } = await homeFixture();
    const repo = await repoFixture();
    await mkdir(join(home, ".codex"), { recursive: true });

    const { code, result } = await invoke(["setup", "--repo", repo], env);
    expect(code).toBe(0);
    expect(result).toMatchObject({
      command: "setup",
      status: "LOCAL_READY",
      agents: ["codex"],
      repositoryFilesModified: true,
    });
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
    await expect(readFile(join(home, ".codex", "AGENTS.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("migrates legacy global instruction blocks on setup while preserving user-authored content", async () => {
    const { home, env } = await homeFixture();
    const repo = await repoFixture();
    const claudeHome = join(home, ".claude");
    await mkdir(claudeHome, { recursive: true });
    await writeFile(join(home, ".claude.json"), "{}\n");
    const instructions = join(claudeHome, "CLAUDE.md");
    await writeFile(
      instructions,
      "# Personal\n\n<!-- traceyard:setup:start -->\nOld Traceyard rule\n<!-- traceyard:setup:end -->\n\nKeep tail\n",
    );

    const result = await setupTraceyard({ agent: "claude", repo, env, hostedAuth: "skip" });
    expect(result.legacyInstructions?.removed).toEqual([instructions]);
    expect(await readFile(instructions, "utf8")).toBe("# Personal\n\nKeep tail\n");
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
  });

  it("sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence", async () => {
    const { home, env } = await homeFixture();
    const setupHome = join(home, ".codex");
    const setupRepo = await repoFixture();
    await mkdir(setupHome, { recursive: true });
    const setup = await invoke(["setup", "--repo", setupRepo], env);
    expect(setup.code).toBe(0);
    expect(setup.result).toMatchObject({ status: "LOCAL_READY", agents: ["codex"] });
    expect(await readFile(join(setupRepo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );

    const repository = join(home, "pnpm-fixture");
    const app = join(repository, "packages", "app");
    await mkdir(app, { recursive: true });
    const vitest = resolve("node_modules/vitest/vitest.mjs");
    const vitestApi = pathToFileURL(resolve("node_modules/vitest/dist/index.js")).href;
    const testCommand = `node ${JSON.stringify(vitest)} run`;
    await writeFile(
      join(repository, "package.json"),
      JSON.stringify({
        name: "fixture",
        private: true,
        packageManager: "pnpm@9.1.0",
        workspaces: ["packages/*"],
        scripts: { test: testCommand },
      }),
    );
    await writeFile(join(repository, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await writeFile(join(repository, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    await writeFile(
      join(app, "package.json"),
      JSON.stringify({
        name: "app",
        scripts: { test: testCommand },
      }),
    );
    await writeFile(
      join(app, "app.test.js"),
      `import {it,expect} from ${JSON.stringify(vitestApi)};import {sum} from './sum.js';it('adds numbers',()=>expect(sum(1,2)).toBe(3));`,
    );
    await writeFile(join(app, "sum.js"), "export const sum=(a,b)=>a-b;\n");
    await writeFile(join(repository, ".gitignore"), "node_modules/\n.traceyard/\n");
    git(repository, "init", "-q");
    git(repository, "add", ".");
    git(repository, "commit", "-qm", "broken workspace fixture");
    const broken = git(repository, "rev-parse", "HEAD");

    const discovered = await invoke(["discover", "--repo", repository], process.env);
    expect(discovered.code).toBe(0);
    expect(discovered.result.profile).toMatchObject({
      packageManager: { name: "pnpm", major: 9 },
      workspaces: expect.arrayContaining([expect.objectContaining({ directory: "packages/app" })]),
    });

    const reproduced = await invoke(
      ["repro", "packages/app/app.test.js", "--at", broken, "--repo", repository],
      process.env,
    );
    if (reproduced.code !== 0 || reproduced.result.verdict !== "REPRODUCED")
      throw new Error(`Unexpected repro result: ${JSON.stringify(reproduced.result, null, 2)}`);
    expect(reproduced.result).toMatchObject({
      command: "repro",
      verdict: "REPRODUCED",
      exitCode: 0,
    });

    await writeFile(join(app, "sum.js"), "export const sum=(a,b)=>a+b;\n");
    git(repository, "add", "packages/app/sum.js");
    git(repository, "commit", "-qm", "fix workspace function");
    const fixed = git(repository, "rev-parse", "HEAD");
    const verified = await invoke(
      [
        "verify",
        "packages/app/app.test.js",
        "--before",
        broken,
        "--after",
        fixed,
        "--repo",
        repository,
      ],
      process.env,
    );
    expect(verified.result).toMatchObject({
      command: "verify",
      verdict: "FIXED",
      exitCode: 0,
      evidenceEnvelope: { claim: "FOCUSED_PASS", scope: "FOCUSED" },
    });
    expect(verified.result.runs).toMatchObject([
      { role: "baseline", commit: broken, status: "FAILED" },
      { role: "candidate", commit: fixed, status: "SUCCEEDED" },
    ]);
  }, 120_000);
});

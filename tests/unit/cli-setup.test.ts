import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/main.mjs";
import { setupTraceyard, TRACEYARD_RULE } from "../../packages/cli/src/setup.mjs";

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

  it("creates a fresh Claude Code global instruction and MCP entry idempotently without changing other settings", async () => {
    const { home, env } = await homeFixture();
    const directory = join(home, ".claude");
    await mkdir(directory, { recursive: true });
    const config = join(home, ".claude.json");
    await writeFile(config, '{"mcpServers":{"local":{"command":"node"}}}\n');

    const first = await setupTraceyard({ agent: "claude", env });
    const file = join(directory, "CLAUDE.md");
    const content = await readFile(file, "utf8");
    expect(first).toMatchObject({
      status: "LOCAL_READY",
      exitCode: 0,
      repositoryFilesModified: false,
    });
    expect(first.results[0]).toMatchObject({
      agent: "claude",
      status: "INSTALLED",
      path: file,
      mcpPath: config,
      mcpStatus: "INSTALLED",
    });
    expect(content).toContain(TRACEYARD_RULE);
    expect(JSON.parse(await readFile(config, "utf8"))).toEqual({
      mcpServers: {
        local: { command: "node" },
        traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] },
      },
    });

    const second = await setupTraceyard({ agent: "claude", env });
    expect(second.results[0]).toMatchObject({ status: "ALREADY_INSTALLED", changed: false });
    expect(await readFile(file, "utf8")).toBe(content);
    expect((await readdir(directory)).sort()).toEqual(["CLAUDE.md"]);
  }, 15_000);

  it("honors CODEX_HOME, updates only the active non-empty override, and preserves the base file", async () => {
    const { home, env: baseEnv } = await homeFixture();
    const codexHome = join(home, "codex-profile");
    const env = { ...baseEnv, CODEX_HOME: codexHome };
    await mkdir(codexHome, { recursive: true });
    const base = join(codexHome, "AGENTS.md");
    const override = join(codexHome, "AGENTS.override.md");
    await writeFile(base, "Base personal guidance.\n");
    await writeFile(override, "Override personal guidance.\n");

    const result = await setupTraceyard({ agent: "codex", env });
    expect(result.results[0]).toMatchObject({ status: "INSTALLED", path: override });
    expect(await readFile(base, "utf8")).toBe("Base personal guidance.\n");
    expect(await readFile(override, "utf8")).toContain("Override personal guidance.\n\n");
    expect(await readFile(override, "utf8")).toContain(TRACEYARD_RULE);
    expect(await readFile(join(codexHome, "config.toml"), "utf8")).toContain(
      "[mcp_servers.traceyard]",
    );
  });

  it("creates Antigravity global guidance and MCP config under the documented Gemini home", async () => {
    const { home, env } = await homeFixture();
    const result = await setupTraceyard({ agent: "antigravity", env });
    const file = join(home, ".gemini", "AGENTS.md");
    expect(result.results[0]).toMatchObject({ status: "INSTALLED", path: file });
    expect(await readFile(file, "utf8")).toContain(TRACEYARD_RULE);
    expect(
      JSON.parse(await readFile(join(home, ".gemini", "config", "mcp_config.json"), "utf8")),
    ).toMatchObject({
      mcpServers: { traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] } },
    });
  });

  it("configures Cursor MCP while preserving existing servers and keeping User Rules manual", async () => {
    const { home, root, env } = await homeFixture();
    const cursorHome = join(home, ".cursor");
    const mcp = join(cursorHome, "mcp.json");
    await mkdir(cursorHome, { recursive: true });
    await writeFile(mcp, '{"mcpServers":{"existing":{"command":"keep"}}}\n');
    await mkdir(join(root, "repository"), { recursive: true });
    await writeFile(join(root, "repository", ".cursor-rules"), "repository guidance\n");

    const result = await setupTraceyard({ agent: "cursor", env });
    expect(result).toMatchObject({
      status: "MANUAL_REQUIRED",
      exitCode: 2,
      repositoryFilesModified: false,
    });
    expect(result.results[0]).toMatchObject({
      agent: "cursor",
      status: "MANUAL_REQUIRED",
      mcpStatus: "INSTALLED",
      mcpPath: mcp,
    });
    expect(result.results[0]!.instruction).toBe(TRACEYARD_RULE);
    expect(JSON.parse(await readFile(mcp, "utf8"))).toEqual({
      mcpServers: {
        existing: { command: "keep" },
        traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] },
      },
    });
    expect(await readFile(join(root, "repository", ".cursor-rules"), "utf8")).toBe(
      "repository guidance\n",
    );

    const automatic = await setupTraceyard({ env });
    expect(automatic).toMatchObject({ status: "MANUAL_REQUIRED", exitCode: 2, agents: ["cursor"] });
  });

  it("routes setup before repository discovery and auto-selects the only existing agent home", async () => {
    const { home, env } = await homeFixture();
    await mkdir(join(home, ".codex"), { recursive: true });

    const { code, result } = await invoke(["setup"], env);
    expect(code).toBe(0);
    expect(result).toMatchObject({
      command: "setup",
      status: "LOCAL_READY",
      agents: ["codex"],
      repositoryFilesModified: false,
    });
    expect(await readFile(join(home, ".codex", "AGENTS.md"), "utf8")).toContain(TRACEYARD_RULE);
  });

  it("sets up the pnpm workspace from #83 and reaches exact-commit verified-fix evidence", async () => {
    const { home, env } = await homeFixture();
    const setupHome = join(home, ".codex");
    await mkdir(setupHome, { recursive: true });
    const setup = await invoke(["setup"], env);
    expect(setup.code).toBe(0);
    expect(setup.result).toMatchObject({ status: "LOCAL_READY", agents: ["codex"] });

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

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/main.mjs";
import { createCredentialStore } from "../../packages/cli/src/credentials.mjs";
import { LOCAL_TOOLS, routeOperation } from "../../packages/cli/src/routing.mjs";
import {
  diagnoseSetup,
  setupTraceyard,
  uninstallTraceyard,
} from "../../packages/cli/src/setup.mjs";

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

describe("agent integration production acceptance", () => {
  const roots: string[] = [];
  afterAll(async () =>
    Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))),
  );

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "traceyard-agent-acceptance-"));
    roots.push(root);
    const home = join(root, "home");
    const configDir = join(root, "config");
    const repo = join(root, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-q");
    await writeFile(join(repo, "README.md"), "# Fixture\n\nUser content stays.\n");
    const env: Record<string, string | undefined> = {
      HOME: home,
      TRACEYARD_CONFIG_DIR: configDir,
      TRACEYARD_CREDENTIAL_STORE: "file",
      TRACEYARD_NO_BROWSER: "1",
    };
    return { root, home, configDir, repo, env };
  }

  it("sets up a cloud-style workspace with no detected agent homes against its checkout", async () => {
    const { home, repo, env } = await fixture();
    const result = await setupTraceyard({ repo, env, hostedAuth: "skip" });

    expect(result.status).toBe("LOCAL_READY");
    expect(result.exitCode).toBe(0);
    expect(result.agents).toEqual([]);
    expect(result.detectedAgents).toEqual([]);
    expect(result.results).toEqual([]);
    expect(result.repositoryFilesModified).toBe(true);
    expect(result.projectIntegration?.status).toBe("INSTALLED");
    expect(result.local?.verified).toBe(true);
    expect(result.local?.mcp.tools).toEqual(expect.arrayContaining([...LOCAL_TOOLS]));
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
    expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md");
    expect(await readdir(home)).toEqual([]);

    const stdout: string[] = [];
    const code = await main(
      ["doctor", "--repo", repo, "--json"],
      { stdout: (line) => stdout.push(line), stderr: () => {} },
      { env },
    );
    expect(code).toBe(0);
    const doctor = JSON.parse(stdout[0]!) as {
      status: string;
      projectIntegration: { status: string };
      localMcp: { ok: boolean };
    };
    expect(doctor.status).toBe("HEALTHY");
    expect(doctor.projectIntegration.status).toBe("CURRENT");
    expect(doctor.localMcp.ok).toBe(true);
  });

  it("fails safely on setup and uninstall conflicts without touching user work or credentials", async () => {
    const { repo, env } = await fixture();
    await mkdir(join(repo, ".agents", "skills", "traceyard"), { recursive: true });
    const userSkill = "---\nname: traceyard\ndescription: custom\n---\n\nKeep me.\n";
    await writeFile(join(repo, ".agents/skills/traceyard/SKILL.md"), userSkill);

    const blocked = await setupTraceyard({ repo, env, hostedAuth: "skip" });
    expect(blocked.status).toBe("CONFLICT");
    expect(blocked.exitCode).toBe(2);
    expect(blocked.repositoryFilesModified).toBe(false);
    expect(blocked.projectIntegration?.conflicts[0]?.path).toBe(
      ".agents/skills/traceyard/SKILL.md",
    );
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toBe(userSkill);

    const { repo: repo2, env: env2 } = await fixture();
    await setupTraceyard({ repo: repo2, env: env2, hostedAuth: "skip", agent: "claude" });
    const store = createCredentialStore({ env: env2 });
    const origin = "https://traceyard.test";
    await store.set(origin, {
      clientId: "client_keep",
      accessToken: "tym_keep",
      refreshToken: "tyf_keep",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const mcpConfigPath = join(env2.HOME!, ".claude.json");
    const mcpBefore = await readFile(mcpConfigPath, "utf8");
    const agentsPath = join(repo2, "AGENTS.md");
    const agentsBefore = await readFile(agentsPath, "utf8");
    await writeFile(
      agentsPath,
      agentsBefore.replace("Traceyard engineering assurance", "Hand edited managed block"),
    );

    const doctor = await diagnoseSetup({ repo: repo2, origin, env: env2, store });
    expect(doctor.status).toBe("NEEDS_ATTENTION");
    expect(doctor.exitCode).toBe(1);
    expect(doctor.projectIntegration.status).toBe("MODIFIED");
    expect(doctor.warnings.some((warning) => warning.includes("MODIFIED"))).toBe(true);

    const removed = await uninstallTraceyard({
      repo: repo2,
      origin,
      env: env2,
      store,
      revokeHosted: true,
    });
    expect(removed.status).toBe("CONFLICT");
    expect(removed.exitCode).toBe(2);
    expect(removed.project?.conflicts[0]?.path).toBe("AGENTS.md");
    expect(await readFile(agentsPath, "utf8")).toContain("Hand edited managed block");
    expect(await readFile(mcpConfigPath, "utf8")).toBe(mcpBefore);
    expect(await store.get(origin)).not.toBeNull();
    expect(await readFile(join(repo2, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
  });

  it("reports legacy global blocks and removes them with --legacy-only while preserving project files and auth", async () => {
    const { home, repo, env } = await fixture();
    await setupTraceyard({ repo, env, hostedAuth: "skip" });
    const claudeHome = join(home, ".claude");
    await mkdir(claudeHome, { recursive: true });
    const instructions = join(claudeHome, "CLAUDE.md");
    await writeFile(
      instructions,
      "# Personal\n\n<!-- traceyard:setup:start -->\nOld rule\n<!-- traceyard:setup:end -->\n\nKeep this\n",
    );
    const claudeConfig = join(home, ".claude.json");
    await writeFile(
      claudeConfig,
      JSON.stringify(
        {
          mcpServers: {
            other: { command: "keep" },
            traceyard: { command: "npx", args: ["-y", "traceyard", "mcp"] },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const store = createCredentialStore({ env });
    const origin = "https://traceyard.test";
    await store.set(origin, {
      clientId: "client_legacy",
      accessToken: "tym_legacy",
      refreshToken: "tyf_legacy",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const doctor = await diagnoseSetup({ repo, origin, env, store });
    expect(doctor.status).toBe("NEEDS_ATTENTION");
    expect(doctor.legacyGlobalInstructions).toBe(true);
    expect(doctor.warnings.some((warning) => warning.includes("--legacy-only"))).toBe(true);

    const removed = await uninstallTraceyard({
      repo,
      origin,
      env,
      store,
      legacyOnly: true,
      revokeHosted: false,
    });
    expect(removed.status).toBe("DISCONNECTED");
    expect(await readFile(instructions, "utf8")).toBe("# Personal\n\nKeep this\n");
    expect(JSON.parse(await readFile(claudeConfig, "utf8"))).toEqual({
      mcpServers: { other: { command: "keep" } },
    });
    expect(await store.get(origin)).not.toBeNull();
    expect(await readFile(join(repo, ".agents/skills/traceyard/SKILL.md"), "utf8")).toContain(
      "name: traceyard",
    );
    expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toContain(
      "Traceyard engineering assurance",
    );
  });

  it("keeps local analysis available and fails closed when the hosted service is unreachable", async () => {
    const { repo, env } = await fixture();
    git(repo, "remote", "add", "origin", "https://github.com/fysaio/demo.git");
    const store = createCredentialStore({ env });
    const origin = "https://traceyard.test";
    await store.set(origin, {
      clientId: "client_network",
      accessToken: "tym_network",
      refreshToken: "tyf_network",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const fetcher = (async () => {
      throw new Error("network down");
    }) as typeof fetch;

    const hosted = await routeOperation({
      operation: "investigate",
      mode: "execute",
      commit: "a".repeat(40),
      cwd: repo,
      origin,
      env,
      store,
      fetcher,
    });
    expect(hosted).toMatchObject({
      allowed: false,
      runtime: "hosted",
      status: "HOSTED_UNREACHABLE",
    });
    expect(JSON.stringify(hosted)).not.toContain("SATISFIED");
    expect(JSON.stringify(hosted)).not.toContain("HOSTED_ATTESTED");

    const local = await routeOperation({
      operation: "check",
      cwd: repo,
      origin,
      env,
      store,
      fetcher,
    });
    expect(local).toMatchObject({
      allowed: true,
      runtime: "local",
      trustLevel: "LOCAL_PROVISIONAL",
    });
  });
});

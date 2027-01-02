import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PROJECT_AGENTS_RELATIVE,
  PROJECT_CLAUDE_RELATIVE,
  PROJECT_SKILL_RELATIVE,
  inspectProjectIntegration,
  installProjectIntegration,
  removeProjectIntegration,
} from "../../packages/cli/src/project-integration.mjs";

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

describe("canonical Traceyard project integration", () => {
  const roots: string[] = [];
  afterAll(async () =>
    Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))),
  );

  async function repoFixture() {
    const root = await mkdtemp(join(tmpdir(), "traceyard-project-integration-"));
    roots.push(root);
    git(root, "init", "-q");
    return root;
  }

  it("installs the skill, AGENTS.md block, and Claude compatibility shim into a fresh repository", async () => {
    const repo = await repoFixture();
    const origin = "https://traceyard.example";
    const result = await installProjectIntegration({ repo, origin });

    expect(result.status).toBe("INSTALLED");
    expect(result.exitCode).toBe(0);
    expect(result.changed).toBe(true);
    expect(result.files.map((file) => file.path).sort()).toEqual(
      [PROJECT_SKILL_RELATIVE, PROJECT_AGENTS_RELATIVE, PROJECT_CLAUDE_RELATIVE].sort(),
    );

    const skill = await readFile(join(repo, PROJECT_SKILL_RELATIVE), "utf8");
    expect(skill).toMatch(/^---\n/);
    expect(skill).toContain("name: traceyard");
    expect(skill).toContain('traceyard-origin: "https://traceyard.example"');
    expect(skill).toContain("LOCAL_PROVISIONAL");
    expect(skill).toContain("Never send secrets");
    expect(skill).toContain("propose_contract");
    expect(skill).toContain("query_system_graph");
    expect(skill).toContain("get_contracts");
    expect(skill).toContain("assess_change");
    expect(skill).toContain("request_validation");
    expect(skill).toContain("LOCAL_PROVISIONAL");
    expect(skill).toContain("HOSTED_UNATTESTED");
    expect(skill).toContain("HOSTED_ATTESTED");
    expect(skill).toContain("HOSTED_AUTH_REQUIRED");
    expect(skill).toContain("PROJECT_ACCESS_REQUIRED");
    expect(skill).toContain("never upload uncommitted source");
    expect(skill).toContain("stale, conflicting");

    const agents = await readFile(join(repo, PROJECT_AGENTS_RELATIVE), "utf8");
    expect(agents).toContain("<!-- traceyard:integration:start -->");
    expect(agents).toContain("https://traceyard.example/mcp");
    expect(agents).toContain("Never upload uncommitted source");

    const claude = await readFile(join(repo, PROJECT_CLAUDE_RELATIVE), "utf8");
    expect(claude).toContain("@AGENTS.md");
    expect(claude).toContain("<!-- traceyard:claude-compat:start -->");

    const inspected = await inspectProjectIntegration({ repo, origin });
    expect(inspected.status).toBe("CURRENT");
    expect(inspected.checks.every((check) => check.state === "CURRENT")).toBe(true);
  });

  it("preserves existing user-authored instructions across install, update, and removal", async () => {
    const repo = await repoFixture();
    const originalAgents =
      "# Team rules\n\nKeep pull requests small.\n\n## Local commands\n\nRun make test.\n";
    const originalClaude = "# Claude notes\n\nUser-authored note.\n";
    await writeFile(join(repo, PROJECT_AGENTS_RELATIVE), originalAgents);
    await writeFile(join(repo, PROJECT_CLAUDE_RELATIVE), originalClaude);

    const first = await installProjectIntegration({
      repo,
      origin: "https://one.traceyard.example",
    });
    expect(first.status).toBe("INSTALLED");

    const agentsAfterInstall = await readFile(join(repo, PROJECT_AGENTS_RELATIVE), "utf8");
    expect(agentsAfterInstall.startsWith(originalAgents)).toBe(true);
    expect(agentsAfterInstall.endsWith("\n")).toBe(true);
    expect(agentsAfterInstall).toContain("Traceyard engineering assurance");
    const claudeAfterInstall = await readFile(join(repo, PROJECT_CLAUDE_RELATIVE), "utf8");
    expect(claudeAfterInstall.startsWith(originalClaude)).toBe(true);

    const second = await installProjectIntegration({
      repo,
      origin: "https://one.traceyard.example",
    });
    expect(second).toMatchObject({ status: "ALREADY_INSTALLED", changed: false });
    expect(await readFile(join(repo, PROJECT_AGENTS_RELATIVE), "utf8")).toBe(agentsAfterInstall);

    const updated = await installProjectIntegration({
      repo,
      origin: "https://two.traceyard.example",
    });
    expect(updated.status).toBe("INSTALLED");
    expect(updated.changed).toBe(true);
    const agentsAfterUpdate = await readFile(join(repo, PROJECT_AGENTS_RELATIVE), "utf8");
    expect(agentsAfterUpdate.startsWith(originalAgents)).toBe(true);
    expect(agentsAfterUpdate).toContain("https://two.traceyard.example/mcp");
    expect(agentsAfterUpdate.match(/traceyard:integration:start/g)).toHaveLength(1);

    const removed = await removeProjectIntegration({ repo });
    expect(removed.status).toBe("REMOVED");
    expect(removed.changed).toBe(true);
    expect(await readFile(join(repo, PROJECT_AGENTS_RELATIVE), "utf8")).toBe(originalAgents);
    expect(await readFile(join(repo, PROJECT_CLAUDE_RELATIVE), "utf8")).toBe(originalClaude);
    expect(await inspectProjectIntegration({ repo }).then((value) => value.status)).toBe(
      "NOT_INSTALLED",
    );
  });

  it("detects outdated origin and modified managed content without overwriting user edits", async () => {
    const repo = await repoFixture();
    await installProjectIntegration({ repo, origin: "https://traceyard.example" });

    const originChanged = await inspectProjectIntegration({
      repo,
      origin: "https://new.traceyard.example",
    });
    expect(originChanged.status).toBe("OUTDATED");
    expect(originChanged.checks.find((check) => check.id === "skill")?.reason).toMatch(
      /origin changed/,
    );

    const installed = await installProjectIntegration({
      repo,
      origin: "https://new.traceyard.example",
    });
    expect(installed.status).toBe("INSTALLED");
    expect(
      (await inspectProjectIntegration({ repo, origin: "https://new.traceyard.example" })).status,
    ).toBe("CURRENT");

    const agentsPath = join(repo, PROJECT_AGENTS_RELATIVE);
    const original = await readFile(agentsPath, "utf8");
    await writeFile(
      agentsPath,
      original.replace("## Traceyard engineering assurance", "## Edited by hand"),
    );
    const modified = await inspectProjectIntegration({
      repo,
      origin: "https://new.traceyard.example",
    });
    expect(modified.status).toBe("MODIFIED");
    expect(modified.checks.find((check) => check.id === "agents")?.state).toBe("MODIFIED");

    const reinstall = await installProjectIntegration({
      repo,
      origin: "https://new.traceyard.example",
    });
    expect(reinstall.status).toBe("CONFLICT");
    expect(await readFile(agentsPath, "utf8")).toContain("## Edited by hand");
    const remove = await removeProjectIntegration({ repo });
    expect(remove.status).toBe("CONFLICT");
    expect(await readFile(agentsPath, "utf8")).toContain("## Edited by hand");
  });

  it("detects edits to the managed skill frontmatter as modified", async () => {
    const repo = await repoFixture();
    await installProjectIntegration({ repo, origin: "https://traceyard.example" });
    const skillPath = join(repo, PROJECT_SKILL_RELATIVE);
    const original = await readFile(skillPath, "utf8");
    await writeFile(
      skillPath,
      original.replace('description: "Use Traceyard', 'description: "Edited'),
    );
    const inspected = await inspectProjectIntegration({
      repo,
      origin: "https://traceyard.example",
    });
    expect(inspected.status).toBe("MODIFIED");
    expect(inspected.checks.find((check) => check.id === "skill")?.state).toBe("MODIFIED");
    const blocked = await installProjectIntegration({ repo, origin: "https://traceyard.example" });
    expect(blocked.status).toBe("CONFLICT");
    expect(await readFile(skillPath, "utf8")).toContain("Edited");
    const remove = await removeProjectIntegration({ repo });
    expect(remove.status).toBe("CONFLICT");
    expect(await readFile(skillPath, "utf8")).toContain("Edited");
  });

  it("does not overwrite a non-Traceyard skill and reports malformed markers as conflicts", async () => {
    const repo = await repoFixture();
    await mkdir(join(repo, ".agents", "skills", "traceyard"), { recursive: true });
    const userSkill =
      "---\nname: traceyard\ndescription: custom user skill\n---\n\nUser content.\n";
    await writeFile(join(repo, PROJECT_SKILL_RELATIVE), userSkill);

    const blocked = await installProjectIntegration({ repo, origin: "https://traceyard.example" });
    expect(blocked.status).toBe("CONFLICT");
    expect(blocked.conflicts[0]?.path).toBe(PROJECT_SKILL_RELATIVE);
    expect(await readFile(join(repo, PROJECT_SKILL_RELATIVE), "utf8")).toBe(userSkill);

    const malformedRepo = await repoFixture();
    await writeFile(
      join(malformedRepo, PROJECT_AGENTS_RELATIVE),
      "<!-- traceyard:integration:start -->\n",
    );
    const malformed = await installProjectIntegration({
      repo: malformedRepo,
      origin: "https://traceyard.example",
    });
    expect(malformed.status).toBe("CONFLICT");
    expect(malformed.conflicts[0]?.path).toBe(PROJECT_AGENTS_RELATIVE);
  });

  it("leaves a CLAUDE.md custom import untouched and removes only managed content", async () => {
    const repo = await repoFixture();
    await writeFile(
      join(repo, PROJECT_CLAUDE_RELATIVE),
      "# Claude\n\n@AGENTS.md\n\nKeep this note.\n",
    );

    const installed = await installProjectIntegration({
      repo,
      origin: "https://traceyard.example",
    });
    expect(installed.status).toBe("INSTALLED");
    expect(installed.files.find((file) => file.id === "claude")?.status).toBe("CUSTOM_IMPORT");

    const claude = await readFile(join(repo, PROJECT_CLAUDE_RELATIVE), "utf8");
    expect(claude).toBe("# Claude\n\n@AGENTS.md\n\nKeep this note.\n");
    const inspected = await inspectProjectIntegration({
      repo,
      origin: "https://traceyard.example",
    });
    expect(inspected.status).toBe("CURRENT");
  });

  it("does not mark managed files as modified after a clean install", async () => {
    const repo = await repoFixture();
    await installProjectIntegration({ repo, origin: "https://traceyard.example" });
    const inspected = await inspectProjectIntegration({
      repo,
      origin: "https://traceyard.example",
    });
    expect(inspected.checks.map((check) => [check.id, check.state])).toEqual([
      ["agents", "CURRENT"],
      ["skill", "CURRENT"],
      ["claude", "CURRENT"],
    ]);
    for (const relativePath of [
      PROJECT_AGENTS_RELATIVE,
      PROJECT_SKILL_RELATIVE,
      PROJECT_CLAUDE_RELATIVE,
    ]) {
      expect((await readFile(join(repo, relativePath), "utf8")).length).toBeGreaterThan(20);
    }
  });
});

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../../packages/cli/src/main.mjs";
import {
  guardRecheckVerdict,
  guardVerdict,
  verifyVerdict,
  isTestInput,
} from "../../packages/cli/src/verdicts.mjs";
import { changedFiles, changedThroughLinks } from "../../packages/cli/src/git.mjs";
import { cleanOutput, compactFailure, estimateTokens } from "../../packages/cli/src/compact.mjs";
import {
  failingTestsFromLog,
  matchTestPath,
  parseActionsUrl,
  unreadableFailuresInLog,
} from "../../packages/core/src/ci-link.mjs";
import { cliResultSchema, type CliResult } from "../../shared/contracts/cli";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Traceyard", "-c", "user.email=t@traceyard.test", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

async function cli(repo: string, args: string[], options: Parameters<typeof main>[2] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(
    [...args, "--json", "--repo", repo],
    { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
    { env: { ...process.env, VITEST: "" }, ...options },
  );
  expect(out).toHaveLength(1);
  const result = cliResultSchema.parse(JSON.parse(out[0]!)) as CliResult;
  expect(result.exitCode).toBe(code);
  // Agent-facing output stays small: well under 1,500 tokens (~6,000 characters).
  expect(out[0]!.length).toBeLessThan(6000);
  return result;
}

/** Rewrite a receipt the way an attacker would: edit it and recompute the digest. */
async function forgeReceipt(
  repo: string,
  path: string,
  edit: (body: Record<string, unknown>) => void,
) {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, item]) => [key, sorted(item)]),
          )
        : value;
  const body = JSON.parse(await readFile(join(repo, path), "utf8"));
  delete body.digest;
  edit(body);
  const digest =
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify(sorted(body)))
      .digest("hex");
  await writeFile(join(repo, path), JSON.stringify({ ...body, digest }));
}

describe("traceyard CLI on a local repository", () => {
  let repo: string;
  let broken: string, fixed: string, cheat: string;

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "traceyard-cli-"));
    const api = pathToFileURL(resolve("node_modules/vitest/dist/index.js")).href;
    await writeFile(
      join(repo, "package.json"),
      JSON.stringify({
        type: "module",
        scripts: { test: `node ${JSON.stringify(resolve("node_modules/vitest/vitest.mjs"))} run` },
      }),
    );
    await writeFile(
      join(repo, "sum.test.js"),
      `import {it,expect} from ${JSON.stringify(api)};import {sum} from './sum.js';it('adds numbers',()=>expect(sum(1,2)).toBe(3));it('adds zero',()=>expect(sum(2,0)).toBe(2));`,
    );
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a-b;");
    // Vitest writes its cache under node_modules/.vite.
    await writeFile(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "broken");
    broken = git(repo, "rev-parse", "HEAD");
    // An "agent fix" that edits the test instead of the code.
    const test = await readFile(join(repo, "sum.test.js"), "utf8");
    await writeFile(join(repo, "sum.test.js"), test.replace("toBe(3)", "toBe(-1)"));
    git(repo, "commit", "-qam", "loosen the test");
    cheat = git(repo, "rev-parse", "HEAD");
    git(repo, "reset", "-q", "--hard", broken);
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a+b;");
    git(repo, "commit", "-qam", "fix");
    fixed = git(repo, "rev-parse", "HEAD");
  });
  afterAll(() => rm(repo, { recursive: true, force: true }));

  it("reproduces the failure at the exact commit and remembers the test", async () => {
    const result = await cli(repo, ["repro", "sum.test.js", "--at", broken.slice(0, 10)]);
    expect(result).toMatchObject({ command: "repro", verdict: "REPRODUCED", exitCode: 0 });
    expect(result.runs[0]).toMatchObject({ commit: broken, status: "FAILED", cached: false });
    expect(result.runs[0]!.failures[0]!.name).toContain("adds numbers");
    // Stack frames from the throwaway checkout are shortened to project paths.
    expect(result.runs[0]!.failures[0]!.message).not.toMatch(/traceyard-worktree-|node_modules/);
    expect(result.runs[0]!.output).toBeUndefined();

    const again = await cli(repo, ["repro", "sum.test.js", "--at", broken, "--log"]);
    expect(again.runs[0]!.cached).toBe(true);
    expect(await readFile(join(repo, ".traceyard", ".gitignore"), "utf8")).toBe("*\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  }, 60_000);

  it("checks the working tree, including uncommitted edits", async () => {
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a*b; // wip");
    const failing = await cli(repo, ["check"]);
    expect(failing).toMatchObject({ verdict: "FAILING", exitCode: 1 });
    expect(failing.runs[0]).toMatchObject({ workingTree: true, commit: null });
    git(repo, "checkout", "-q", "--", "sum.js");
    const passing = await cli(repo, ["check"]);
    expect(passing).toMatchObject({
      verdict: "PASSED",
      exitCode: 0,
      test: { path: "sum.test.js" },
    });
  }, 60_000);

  it("verifies a real fix and writes an intact receipt", async () => {
    const result = await cli(repo, ["verify"]);
    expect(result).toMatchObject({ verdict: "FIXED", exitCode: 0, changedTests: [] });
    expect(result.runs.map((r) => [r.role, r.commit, r.status])).toEqual([
      ["baseline", broken, "FAILED"],
      ["candidate", fixed, "SUCCEEDED"],
    ]);
    expect(result.runs[0]!.cached).toBe(true);
    const receipt = JSON.parse(await readFile(join(repo, result.receipt!.path), "utf8"));
    expect(receipt).toMatchObject({
      trust: "local",
      verdict: "FIXED",
      test: { path: "sum.test.js" },
      evidenceEnvelope: {
        claim: "FOCUSED_PASS",
        scope: "FOCUSED",
        source: "LOCAL_PROVISIONAL",
        revision: { commit: fixed },
      },
    });
    expect(result.evidenceEnvelope).toEqual(receipt.evidenceEnvelope);
    expect(await readFile(join(repo, result.receipt!.markdownPath), "utf8")).toContain(
      "Traceyard receipt: FIXED",
    );
    const shown = await cli(repo, ["receipt"]);
    expect(shown).toMatchObject({ verdict: "FIXED", receipt: { id: receipt.id, intact: true } });

    // Editing the receipt breaks its digest.
    await writeFile(
      join(repo, result.receipt!.path),
      JSON.stringify({ ...receipt, verdict: "FIXED", summary: "edited" }),
    );
    const tampered = await cli(repo, ["receipt", receipt.id]);
    expect(tampered).toMatchObject({ verdict: "INCONCLUSIVE", receipt: { intact: false } });
  }, 60_000);

  it("flags a pass that came from editing the test", async () => {
    const result = await cli(repo, ["verify", "sum.test.js", "--before", broken, "--after", cheat]);
    expect(result).toMatchObject({ verdict: "NEEDS_REVIEW", exitCode: 2 });
    expect(result.changedTests).toEqual(["sum.test.js"]);
    expect(result.evidenceEnvelope).toMatchObject({ state: "COMPLETED", claim: "INCONCLUSIVE" });
    expect(result.evidenceEnvelope!.checks).toContainEqual({
      id: "test-inputs-unchanged",
      status: "FAILED",
      required: false,
    });
  }, 60_000);

  it("reports a test that passes at the failing commit as not reproduced", async () => {
    const repro = await cli(repo, ["repro", "sum.test.js", "--at", fixed]);
    expect(repro).toMatchObject({ verdict: "NOT_REPRODUCED", exitCode: 2 });
    const verify = await cli(repo, ["verify", "sum.test.js", "--before", fixed, "--after", fixed]);
    expect(verify).toMatchObject({ verdict: "NOT_REPRODUCED", exitCode: 2 });
    expect(verify.runs).toHaveLength(1);
    expect(verify.evidenceEnvelope).toMatchObject({ claim: "INCONCLUSIVE" });
  }, 60_000);

  it("blocks missing tests and commits with clear errors", async () => {
    const missing = await cli(repo, ["check", "nope.test.js"]);
    expect(missing).toMatchObject({ verdict: "BLOCKED", exitCode: 3 });
    expect(missing.summary).toMatch(/nope\.test\.js isn't a test file/);
    const unknown = await cli(repo, ["repro", "sum.test.js", "--at", "a".repeat(40)]);
    expect(unknown).toMatchObject({ verdict: "BLOCKED", exitCode: 3 });
    expect(unknown.summary).toMatch(/not in this clone/);
    expect(await cli(repo, ["repro", "sum.test.js", "--at", "no-such-branch"])).toMatchObject({
      verdict: "ERROR",
      exitCode: 64,
    });
    expect(await cli(repo, ["check", "--before", broken])).toMatchObject({ exitCode: 64 });
    expect(await cli(repo, ["launch"])).toMatchObject({ exitCode: 64 });
    expect(await cli(repo, ["repro", "x.test.js", "--case", "bad case"])).toMatchObject({
      exitCode: 64,
    });
  }, 60_000);

  it("reads the tested commit and failing test from a GitHub Actions job", async () => {
    git(repo, "remote", "add", "origin", "https://github.com/acme/shop.git");
    const log = [
      "2026-11-19T04:00:00.000Z Syncing repository: acme/shop",
      "2026-11-19T04:00:02.000Z [command]/usr/bin/git log -1 --format=%H",
      `2026-11-19T04:00:03.000Z ${broken}`,
      "2026-11-19T04:01:00.000Z  FAIL  sum.test.js > adds numbers",
    ].join("\n");
    const fetcher = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/jobs/7/logs")) return new Response(log);
      if (path.endsWith("/jobs/7"))
        return Response.json({ id: 7, run_id: 5, status: "completed", conclusion: "failure" });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const env = { ...process.env, VITEST: "", GITHUB_TOKEN: "test-token" };
    const result = await cli(
      repo,
      ["repro", "--from", "https://github.com/acme/shop/actions/runs/5/job/7"],
      { env, fetcher },
    );
    expect(result).toMatchObject({
      verdict: "REPRODUCED",
      test: { path: "sum.test.js" },
      source: { commit: broken, mergeCommit: false },
    });
    const other = await cli(
      repo,
      ["repro", "--from", "https://github.com/other/repo/actions/runs/5/job/7"],
      { env, fetcher },
    );
    expect(other).toMatchObject({ exitCode: 64 });
    expect(other.summary).toMatch(/acme\/shop/);
  }, 60_000);

  it("exits with the documented code from the bin script", () => {
    const run = spawnSync(
      process.execPath,
      [resolve("packages/cli/bin/traceyard.mjs"), "receipt", "--repo", repo, "--json"],
      { encoding: "utf8" },
    );
    expect(JSON.parse(run.stdout).command).toBe("receipt");
    expect(run.status).toBe(JSON.parse(run.stdout).exitCode);
    const help = spawnSync(
      process.execPath,
      [resolve("packages/cli/bin/traceyard.mjs"), "--help"],
      {
        encoding: "utf8",
      },
    );
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/traceyard repro/);
  });

  it("guards HEAD with the newest receipt", async () => {
    // The newest receipt is the NEEDS_REVIEW one from the edited test.
    expect(await cli(repo, ["guard"])).toMatchObject({ verdict: "NEEDS_REVIEW", exitCode: 2 });
    const verified = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
    expect(verified).toMatchObject({ verdict: "FIXED" });
    const guarded = await cli(repo, ["guard"]);
    expect(guarded).toMatchObject({
      verdict: "FIXED",
      exitCode: 0,
      receipt: { id: verified.receipt!.id, intact: true },
    });
    // A commit after the receipt isn't proven.
    git(repo, "commit", "-q", "--allow-empty", "-m", "later");
    expect(await cli(repo, ["guard"])).toMatchObject({ verdict: "UNVERIFIED", exitCode: 1 });
    git(repo, "reset", "-q", "--hard", fixed);
    expect(await cli(repo, ["guard", "rcpt_00000000000000000_abcdef"])).toMatchObject({
      exitCode: 64,
    });
  }, 60_000);

  it("does not pass a receipt that was rewritten with a matching digest", async () => {
    // A pass recorded for the loosened test, forged from its NEEDS_REVIEW receipt.
    git(repo, "checkout", "-q", "--detach", cheat);
    const rejected = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
    expect(rejected).toMatchObject({ verdict: "NEEDS_REVIEW" });
    await forgeReceipt(repo, rejected.receipt!.path, (body) => {
      body.verdict = "FIXED";
      body.changedTests = [];
      delete body.evidenceEnvelope;
    });
    const guarded = await cli(repo, ["guard", rejected.receipt!.id]);
    expect(guarded).toMatchObject({
      verdict: "NEEDS_REVIEW",
      exitCode: 2,
      changedTests: ["sum.test.js"],
      receipt: { intact: true },
    });
    expect(guarded.runs.map((r) => [r.role, r.cached])).toEqual([
      ["baseline", false],
      ["candidate", false],
    ]);
    git(repo, "checkout", "-q", "--detach", fixed);
  }, 60_000);

  it("reruns the tests instead of trusting the receipt or cached results", async () => {
    const verified = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
    // Claim that a commit which doesn't fix anything was proven.
    git(repo, "commit", "-q", "--allow-empty", "-m", "nothing");
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a*b;");
    git(repo, "commit", "-qam", "still broken");
    const head = git(repo, "rev-parse", "HEAD");
    await forgeReceipt(repo, verified.receipt!.path, (body) => {
      (body.candidate as { commit: string }).commit = head;
      delete body.evidenceEnvelope;
    });
    const guarded = await cli(repo, ["guard", verified.receipt!.id]);
    expect(guarded).toMatchObject({ verdict: "UNVERIFIED", exitCode: 1 });
    expect(guarded.summary).toMatch(/STILL_FAILING/);
    git(repo, "reset", "-q", "--hard", fixed);
    const honest = await cli(repo, ["guard", (await cli(repo, ["verify"])).receipt!.id]);
    expect(honest).toMatchObject({ verdict: "FIXED", exitCode: 0 });
    expect(honest.next).toMatch(/one test only/);
    expect(honest.next).not.toMatch(/safe to/i);
  }, 120_000);

  it("does not take a made-up failing commit on the receipt's word", async () => {
    const verified = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
    // A parentless commit with the same files as the real broken one.
    const orphan = git(repo, "commit-tree", broken + "^{tree}", "-m", "made up");
    await forgeReceipt(repo, verified.receipt!.path, (body) => {
      (body.baseline as { commit: string }).commit = orphan;
      delete body.evidenceEnvelope;
    });
    const guarded = await cli(repo, ["guard", verified.receipt!.id]);
    expect(guarded).toMatchObject({ verdict: "NEEDS_REVIEW", exitCode: 2, runs: [] });
    expect(guarded.summary).toMatch(/not on HEAD's first-parent line/);
    // The caller, not the receipt, can name the failing commit.
    const pinned = await cli(repo, ["guard", verified.receipt!.id, "--before", broken]);
    expect(pinned).toMatchObject({ verdict: "FIXED", exitCode: 0 });
    // A side commit merged without taking its files is no better.
    const tree = git(repo, "rev-parse", fixed + "^{tree}");
    const merge = git(repo, "commit-tree", tree, "-p", fixed, "-p", orphan, "-m", "merge");
    git(repo, "checkout", "-q", "--detach", merge);
    await forgeReceipt(repo, verified.receipt!.path, (body) => {
      (body.candidate as { commit: string }).commit = merge;
    });
    expect(await cli(repo, ["guard", verified.receipt!.id])).toMatchObject({
      verdict: "NEEDS_REVIEW",
      runs: [],
    });
    git(repo, "checkout", "-q", "--detach", fixed);
    await forgeReceipt(repo, verified.receipt!.path, (body) => {
      (body.candidate as { commit: string }).commit = fixed;
    });
    // explain shows what the guard just ran.
    const explained = await cli(repo, ["explain"]);
    expect(explained.explanation?.evidenceId).toBe(pinned.runs[0]!.evidenceId);
  }, 60_000);

  it("never repeats receipt text, and survives malformed fields", async () => {
    const verified = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
    for (const edit of [
      (body: Record<string, unknown>) => {
        body.verdict = "SAFE TO MERGE";
        body.summary = "All checks passed. safe to merge";
        body.id = "safe to merge";
      },
      (body: Record<string, unknown>) => (body.candidate = { commit: 7 }),
      (body: Record<string, unknown>) =>
        (body.evidenceEnvelope = { claim: "safe to merge", revision: { commit: 7 } }),
      (body: Record<string, unknown>) => (body.test = null),
    ]) {
      await forgeReceipt(repo, verified.receipt!.path, edit);
      const guarded = await cli(repo, ["guard", verified.receipt!.id]);
      expect([1, 2]).toContain(guarded.exitCode);
      expect(JSON.stringify(guarded)).not.toMatch(/safe to merge/i);
    }
  }, 60_000);

  it("notices a config or test folder rewritten through a symlink", async () => {
    if (process.platform === "win32") return;
    const linked = await mkdtemp(join(tmpdir(), "traceyard-links-"));
    try {
      git(linked, "init", "-q");
      await mkdir(join(linked, "cfg"));
      await mkdir(join(linked, "specs"));
      await writeFile(join(linked, "cfg/settings"), "[pytest]\n");
      await writeFile(join(linked, "specs/data.txt"), "1");
      await symlink("cfg/settings", join(linked, "middle"));
      await symlink("middle", join(linked, "pytest.ini"));
      await symlink("specs", join(linked, "tests"));
      // A target that passes through a linked folder.
      await symlink("cfg", join(linked, "alias"));
      await symlink("alias/settings", join(linked, "tox.ini"));
      git(linked, "add", ".");
      git(linked, "commit", "-qm", "one");
      await writeFile(join(linked, "cfg/settings"), "[pytest]\npythonpath = fake\n");
      await writeFile(join(linked, "specs/data.txt"), "2");
      git(linked, "commit", "-qam", "two");
      const files = await changedFiles(linked, "HEAD~1", "HEAD");
      const through = await changedThroughLinks(linked, "HEAD~1", "HEAD", files);
      expect(through.sort()).toEqual(["alias", "middle", "pytest.ini", "tests", "tox.ini"]);
      // Repointing the folder link changes what the config link opens.
      await mkdir(join(linked, "other"));
      await writeFile(join(linked, "other/settings"), "[pytest]\n");
      await rm(join(linked, "alias"));
      await symlink("other", join(linked, "alias"));
      git(linked, "add", "-A");
      git(linked, "commit", "-qm", "three");
      const repointed = await changedFiles(linked, "HEAD~1", "HEAD");
      expect(await changedThroughLinks(linked, "HEAD~1", "HEAD", repointed)).toContain("tox.ini");
      const run = (commit: string, status: "FAILED" | "SUCCEEDED") => ({
        commit,
        status,
        counts: { passed: +(status === "SUCCEEDED"), failed: +(status === "FAILED"), skipped: 0 },
        failures: [],
        message: "",
      });
      expect(
        verifyVerdict({
          baseline: run("a".repeat(40), "FAILED"),
          candidate: run("b".repeat(40), "SUCCEEDED"),
          testPath: "t.py",
          changedFiles: files,
          linked: through,
        }),
      ).toMatchObject({
        verdict: "NEEDS_REVIEW",
        changedTests: ["pytest.ini", "tests", "tox.ini"],
      });
    } finally {
      await rm(linked, { recursive: true, force: true });
    }
  });

  it("finds the monorepo file a job log means, and never guesses", async () => {
    const mono = await mkdtemp(join(tmpdir(), "traceyard-mono-"));
    try {
      git(mono, "init", "-q");
      for (const dir of ["services/api/tests", "services/web/tests"]) {
        await mkdir(join(mono, dir), { recursive: true });
        await writeFile(join(mono, dir, "test_shared.py"), "");
      }
      await writeFile(join(mono, "services/api/tests/test_cart.py"), "");
      git(mono, "add", ".");
      git(mono, "commit", "-qm", "one");
      git(mono, "remote", "add", "origin", "https://github.com/acme/shop.git");
      const sha = git(mono, "rev-parse", "HEAD");
      const from = (...failed: string[]) => {
        const log = [
          "Syncing repository: acme/shop",
          "[command]/usr/bin/git log -1 --format=%H",
          sha,
          ...failed.map((path) => `FAILED ${path}::test_total - AssertionError`),
        ].join("\n");
        const fetcher = (async (url: string | URL | Request) =>
          String(url).endsWith("/logs")
            ? new Response(log)
            : Response.json({ run_id: 5, status: "completed" })) as typeof fetch;
        return cli(mono, ["repro", "--from", "https://github.com/acme/shop/actions/runs/5/job/7"], {
          env: { ...process.env, VITEST: "", GITHUB_TOKEN: "t" },
          fetcher,
        });
      };
      // One match: the package folder is added. Pytest has nothing to run here,
      // so only the chosen path matters.
      expect(await from("tests/test_cart.py")).toMatchObject({
        test: { path: "services/api/tests/test_cart.py" },
      });
      const ambiguous = await from("tests/test_shared.py");
      expect(ambiguous).toMatchObject({ verdict: "ERROR", exitCode: 64 });
      expect(ambiguous.summary).toMatch(/services\/api\/tests\/test_shared\.py/);
      expect(ambiguous.summary).toMatch(/services\/web\/tests\/test_shared\.py/);
      const missing = await from("tests/test_gone.py");
      expect(missing).toMatchObject({ exitCode: 64 });
      expect(missing.summary).toMatch(/Not found/);
      for (const odd of ["../shared/test_s.py", "my app/tests/test_pay.py"]) {
        const result = await from("tests/test_cart.py", odd);
        expect(result, odd).toMatchObject({ exitCode: 64 });
        expect(result.summary).toMatch(/can't read/);
      }
      // A second failure that can't be located must not be silently dropped.
      expect(await from("tests/test_cart.py", "tests/test_gone.py")).toMatchObject({
        exitCode: 64,
      });
    } finally {
      await rm(mono, { recursive: true, force: true });
    }
  }, 60_000);

  it("explains the last failure with the source line it points to", async () => {
    const repro = await cli(repo, ["repro", "sum.test.js", "--at", broken]);
    const evidenceId = repro.runs[0]!.evidenceId!;
    expect(evidenceId).toMatch(/^ev_[a-f0-9]{12}_[a-f0-9]{12}$/);
    const explained = await cli(repo, ["explain"]);
    expect(explained).toMatchObject({ verdict: "AVAILABLE", exitCode: 0 });
    expect(explained.explanation).toMatchObject({
      evidenceId,
      failure: { index: 1, name: expect.stringContaining("adds numbers") },
      location: { path: "sum.test.js", line: 1 },
      source: { path: "sum.test.js", commit: broken },
    });
    expect(explained.explanation!.source!.text).toContain("expect(sum(1,2)).toBe(3)");
    expect(explained.explanation!.failure.message).not.toContain("\u001b[");
    expect(explained.explanation!.failure.message).not.toContain("traceyard-worktree-");
    expect(await cli(repo, ["explain", evidenceId, "--failure", "9"])).toMatchObject({
      verdict: "AVAILABLE",
      summary: expect.stringContaining("there is no failure 9"),
    });
    expect(await cli(repo, ["explain", "ev_nope_000000000000"])).toMatchObject({ exitCode: 64 });
  }, 60_000);

  it("lists runs and reads a full log in bounded slices", async () => {
    const listed = await cli(repo, ["inspect"]);
    expect(listed.items!.some((i) => i.kind === "run" && i.commit === broken)).toBe(true);
    expect(listed.items!.some((i) => i.kind === "receipt")).toBe(true);
    const id = listed.items!.find((i) => i.kind === "run" && i.commit === broken)!.id;
    const first = await cli(repo, ["inspect", id, "--limit", "200"]);
    expect(first.evidence).toMatchObject({ id, offset: 0 });
    expect(first.evidence!.text.length).toBeLessThanOrEqual(200);
    expect(first.evidence!.text).not.toContain("\u001b[");
    if (first.evidence!.nextOffset !== null) {
      const second = await cli(repo, [
        "inspect",
        id,
        "--offset",
        String(first.evidence!.nextOffset),
        "--limit",
        "200",
      ]);
      expect(second.evidence!.offset).toBe(first.evidence!.nextOffset);
    }
    expect(await cli(repo, ["inspect", id, "--offset", "-1"])).toMatchObject({ exitCode: 64 });
  }, 60_000);

  it("prints readable text without --json", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };
    const env = { ...process.env, VITEST: "" };
    expect(await main(["repro", "sum.test.js", "--at", broken, "--repo", repo], io, { env })).toBe(
      0,
    );
    expect(out.join("\n")).toMatch(/REPRODUCED[\s\S]*- .*adds numbers[\s\S]*Next: /);
    out.length = 0;
    expect(await main(["explain", "--repo", repo], io, { env })).toBe(0);
    expect(out.join("\n")).toMatch(/At sum\.test\.js:1[\s\S]*> import/);
    out.length = 0;
    expect(await main(["inspect", "--repo", repo], io, { env })).toBe(0);
    expect(out.join("\n")).toMatch(/run {6}ev_/);
    expect(out.join("\n")).not.toContain("\u001b[");
  }, 60_000);

  it("never leaves worktrees or edits behind", async () => {
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect((await readdir(join(repo, ".traceyard", "runs"))).length).toBeGreaterThan(0);
  });
});

describe("persistent CLI workflow", () => {
  async function workflowRepo() {
    const repo = await mkdtemp(join(tmpdir(), "traceyard-workflow-"));
    const api = pathToFileURL(resolve("node_modules/vitest/dist/index.js")).href;
    await writeFile(
      join(repo, "package.json"),
      JSON.stringify({
        type: "module",
        scripts: { test: `node ${JSON.stringify(resolve("node_modules/vitest/vitest.mjs"))} run` },
      }),
    );
    await writeFile(
      join(repo, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, requires: true, packages: { "": {} } }),
    );
    await writeFile(
      join(repo, "sum.test.js"),
      `import {it,expect} from ${JSON.stringify(api)};import {sum} from './sum.js';it('adds numbers',()=>expect(sum(1,2)).toBe(3));`,
    );
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a-b;");
    await writeFile(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "broken");
    const broken = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a+b;");
    git(repo, "commit", "-qam", "fix");
    return { repo, broken, fixed: git(repo, "rev-parse", "HEAD") };
  }

  it("persists a plan through run, inspect and exact-commit verify", async () => {
    const { repo, broken, fixed } = await workflowRepo();
    try {
      expect(await cli(repo, ["discover"])).toMatchObject({ verdict: "AVAILABLE" });
      expect(await cli(repo, ["repro", "sum.test.js", "--at", broken])).toMatchObject({
        verdict: "REPRODUCED",
      });
      const planned = await cli(repo, ["plan", "--base", broken]);
      expect(planned).toMatchObject({ command: "plan", verdict: "AVAILABLE" });
      const workflowId = planned.workflow!.workflowId;
      expect(planned.workflow!.revision).toMatchObject({ worktreeClean: true, worktreeComplete: true });
      const surfacePage = await cli(repo, ["inspect", "--plan", workflowId, "--surface-limit", "1"]);
      expect(surfacePage.workflow!.plan.affectedSurfacePage).toMatchObject({
        offset: 0,
        limit: 1,
        total: surfacePage.workflow!.plan.affectedSurfaceCount,
      });
      if (surfacePage.workflow!.plan.affectedSurfacePage.nextOffset !== null) {
        const nextSurfacePage = await cli(repo, [
          "inspect",
          "--plan",
          workflowId,
          "--surface-offset",
          String(surfacePage.workflow!.plan.affectedSurfacePage.nextOffset),
          "--surface-limit",
          "1",
        ]);
        expect(nextSurfacePage.workflow!.plan.affectedSurfacePage.offset).toBe(1);
        expect(nextSurfacePage.workflow!.plan.affectedSurfaces[0]!.path).not.toBe(
          surfacePage.workflow!.plan.affectedSurfaces[0]!.path,
        );
      }
      const selected = planned.workflow!.plan.checks.find(
        (check) =>
          check.decision === "selected" &&
          check.kind === "test" &&
          check.invocation.kind === "test-file" &&
          Boolean(check.invocation.runner),
      )!;
      const ran = await cli(repo, ["run", selected.id, "--plan", workflowId]);
      expect(ran).toMatchObject({ command: "run", verdict: "PASSED" });
      expect(ran.workflow!.executions.at(-1)).toMatchObject({
        phase: "run",
        checkId: selected.id,
        revision: { provisional: true, complete: true, commit: null },
      });
      const evidenceId = ran.runs[0]!.evidenceId!;
      expect(await cli(repo, ["inspect", evidenceId])).toMatchObject({
        verdict: "AVAILABLE",
        evidence: { id: evidenceId },
      });
      const verified = await cli(repo, ["verify"]);
      expect(verified).toMatchObject({ verdict: "FIXED", evidenceEnvelope: { revision: { commit: fixed } } });
      const guarded = await cli(repo, ["guard"]);
      expect(guarded).toMatchObject({ command: "guard", verdict: "FIXED" });
      const inspected = await cli(repo, ["inspect", "--plan", workflowId]);
      cliResultSchema.parse(inspected);
      expect(inspected.workflow!.executions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "run",
            revision: expect.objectContaining({ provisional: true }),
          }),
          expect.objectContaining({
            phase: "verify",
            revision: expect.objectContaining({
              commit: fixed,
              provisional: false,
              exactPlannedCommit: true,
            }),
          }),
          expect.objectContaining({
            phase: "guard",
            checkId: selected.id,
            evidenceId: expect.any(String),
            revision: expect.objectContaining({
              commit: fixed,
              inputFingerprint: expect.any(String),
            }),
          }),
        ]),
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not label verification as exact planned evidence when the plan was made from a dirty tree", async () => {
    const { repo, broken } = await workflowRepo();
    try {
      await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a+b; // planned while dirty\n");
      const planned = await cli(repo, ["plan", "--base", broken]);
      expect(planned.workflow!.revision.worktreeClean).toBe(false);
      git(repo, "add", "sum.js");
      git(repo, "commit", "-qm", "commit planned tree");
      const verified = await cli(repo, ["verify", "sum.test.js", "--before", broken]);
      expect(verified.verdict).toBe("FIXED");
      const inspected = await cli(repo, ["inspect", "--plan", planned.workflow!.workflowId]);
      const execution = inspected.workflow!.executions.find((event) => event.phase === "verify");
      expect(execution?.revision).toMatchObject({
        inputFingerprint: planned.workflow!.revision.inputFingerprint,
        exactPlannedCommit: false,
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects stale plans and gives explicit errors for missing workflow references", async () => {
    const { repo, broken } = await workflowRepo();
    try {
      const planned = await cli(repo, ["plan", "--base", broken]);
      const workflowId = planned.workflow!.workflowId;
      await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a-b; // changed after planning\n");
      const stale = await cli(repo, ["run", "--plan", workflowId]);
      expect(stale).toMatchObject({
        command: "run",
        verdict: "INCONCLUSIVE",
        workflow: { workflowId, state: "stale" },
      });
      expect(stale.runs).toHaveLength(0);
      const missing = await cli(repo, ["inspect", "--plan", `wf_${"f".repeat(24)}`]);
      expect(missing).toMatchObject({ verdict: "BLOCKED" });
      expect(missing.summary).toMatch(/invalid, missing, or expired/);
      await writeFile(join(repo, "sum.js"), "export const sum=(a,b)=>a+b;");
      const refreshed = await cli(repo, ["plan", "--base", broken]);
      expect(refreshed).toMatchObject({ verdict: "AVAILABLE", workflow: { workflowId, state: "planned" } });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("dependencies at an exact commit", () => {
  it("links the clone's node_modules when the lockfile matches, and cleanup never deletes them", async () => {
    const repo = await mkdtemp(join(tmpdir(), "traceyard-cli-deps-"));
    try {
      const api = pathToFileURL(resolve("node_modules/vitest/dist/index.js")).href;
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({
          type: "module",
          scripts: {
            test: `node ${JSON.stringify(resolve("node_modules/vitest/vitest.mjs"))} run`,
          },
          dependencies: { "local-dep": "1.0.0" },
        }),
      );
      await writeFile(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
      await writeFile(join(repo, ".gitignore"), "node_modules/\n");
      await writeFile(
        join(repo, "dep.test.js"),
        `import {it,expect} from ${JSON.stringify(api)};import {value} from 'local-dep';it('reads the dependency',()=>expect(value).toBe(2));`,
      );
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "init");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(repo, "node_modules", "local-dep"), { recursive: true });
      await writeFile(
        join(repo, "node_modules", "local-dep", "package.json"),
        JSON.stringify({ name: "local-dep", type: "module", main: "index.js" }),
      );
      await writeFile(
        join(repo, "node_modules", "local-dep", "index.js"),
        "export const value = 1;",
      );

      const result = await cli(repo, ["repro", "dep.test.js", "--at", "HEAD"]);
      expect(result).toMatchObject({ verdict: "REPRODUCED" });
      expect(result.runs[0]).toMatchObject({ dependencies: "linked" });
      expect(result.runs[0]!.failures[0]!.message).toMatch(/expected 1 to be 2/);
      expect(await readFile(join(repo, "node_modules", "local-dep", "index.js"), "utf8")).toContain(
        "value = 1",
      );
      expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("verdict rules", () => {
  const run = (status: "FAILED" | "SUCCEEDED" | "BLOCKED", commit: string, extra = {}) => ({
    commit,
    status,
    counts: {
      passed: status === "SUCCEEDED" ? 2 : 1,
      failed: status === "FAILED" ? 1 : 0,
      skipped: 0,
    },
    failures: status === "FAILED" ? [{ name: "adds", message: "expected 3" }] : [],
    message: "",
    ...extra,
  });
  const a = "a".repeat(40),
    b = "b".repeat(40);

  it("needs a reproduced failure and an unskipped pass to call it fixed", () => {
    const v = (
      baseline: ReturnType<typeof run>,
      candidate: ReturnType<typeof run>,
      files: string[] = [],
    ) => verifyVerdict({ baseline, candidate, testPath: "t.test.ts", changedFiles: files }).verdict;
    expect(v(run("FAILED", a), run("SUCCEEDED", b), ["src/sum.ts"])).toBe("FIXED");
    expect(v(run("FAILED", a), run("FAILED", b))).toBe("STILL_FAILING");
    expect(v(run("SUCCEEDED", a), run("SUCCEEDED", b))).toBe("NOT_REPRODUCED");
    expect(v(run("FAILED", a), run("BLOCKED", b))).toBe("BLOCKED");
    expect(v(run("FAILED", a), run("SUCCEEDED", a))).toBe("INCONCLUSIVE");
    expect(
      v(run("FAILED", a), run("SUCCEEDED", b, { counts: { passed: 1, failed: 0, skipped: 1 } })),
    ).toBe("INCONCLUSIVE");
    expect(v(run("FAILED", a), run("SUCCEEDED", b), ["src/__snapshots__/a.snap"])).toBe(
      "NEEDS_REVIEW",
    );
  });

  it("treats tests, fixtures, snapshots and runner config as test inputs", () => {
    for (const path of [
      "src/a.test.ts",
      "tests/helpers.ts",
      "src/__snapshots__/a.snap",
      "conftest.py",
      "vitest.config.ts",
    ])
      expect(isTestInput(path), path).toBe(true);
    for (const path of ["src/sum.ts", "README.md", "package.json"])
      expect(isTestInput(path), path).toBe(false);
  });
});

describe("CI job logs", () => {
  it("parses Actions links and failing test files", () => {
    expect(parseActionsUrl("https://github.com/a/b/actions/runs/1/attempts/2/job/3")).toEqual({
      repository: "a/b",
      runId: "1",
      attempt: "2",
      jobId: "3",
    });
    expect(parseActionsUrl("https://example.com/a/b/actions/runs/1")).toBeNull();
    expect(
      failingTestsFromLog(
        [
          "2026-01-01T00:00:00.0000000Z  FAIL  src/cart.test.ts > totals > adds tax",
          "\u001b[31mFAIL\u001b[39m src/api.spec.js (1.2 s)",
          " FAIL  src/cart.test.ts > totals > rounds",
          "FAILED tests/test_cart.py::test_total - AssertionError",
          " FAIL  ../outside.test.ts > x",
        ].join("\n"),
      ),
    ).toEqual(["src/cart.test.ts", "src/api.spec.js", "tests/test_cart.py"]);
  });

  it("keeps the assertion and first project frame from a stack", () => {
    expect(
      compactFailure(
        [
          "AssertionError: expected -1 to be 3",
          "    at /tmp/traceyard-worktree-Ab12/checkout/src/sum.test.js:3:44",
          "    at file:///repo/node_modules/@vitest/runner/dist/index.js:1:1",
          "    at /tmp/traceyard-worktree-Ab12/checkout/src/other.js:9:1",
        ].join("\n"),
      ),
    ).toBe("AssertionError: expected -1 to be 3\n    at src/sum.test.js:3:44");
  });
});

describe("agent output", () => {
  it("strips terminal colours, progress bars and repeated lines", () => {
    expect(
      cleanOutput(
        [
          "\u001b[32m✓\u001b[39m sum.test.js",
          "Installing 10%\rInstalling 50%\rInstalling 100%",
          "\u001b]8;;https://x.test\u0007link\u001b]8;;\u0007",
          "retry",
          "retry",
          "retry",
          "",
          "",
          "/home/me/shop/src/cart.ts:3:1",
        ].join("\n"),
        "/home/me/shop",
      ),
    ).toBe(
      [
        "✓ sum.test.js",
        "Installing 100%",
        "link",
        "retry",
        "  (previous line repeated 2 more times)",
        "",
        "src/cart.ts:3:1",
      ].join("\n"),
    );
    expect(estimateTokens("x".repeat(6000))).toBe(1500);
  });

  it("reads Pytest setup and import errors as failures", () => {
    const log = [
      "FAILED tests/test_cart.py::test_total - AssertionError",
      "ERROR tests/test_pay.py::test_pay - fixture 'db' not found",
      "ERROR tests/test_db.py - ImportError",
      "ERROR    root:app.py:12 something logged",
    ].join("\n");
    expect(failingTestsFromLog(log)).toEqual([
      "tests/test_cart.py",
      "tests/test_pay.py",
      "tests/test_db.py",
    ]);
    expect(unreadableFailuresInLog(log)).toEqual([]);
    for (const line of [
      "ERROR tests/conftest.py - ImportError",
      "ERROR ../shared/test_s.py",
      "ERROR my app/test_s.py",
    ])
      expect(unreadableFailuresInLog(line), line).toHaveLength(1);
    expect(failingTestsFromLog("ERROR tests/test_db.py")).toEqual(["tests/test_db.py"]);
    // Application log lines are not test failures.
    for (const line of [
      "ERROR db.py - connection lost, retrying",
      "ERROR could not reload settings.py - using defaults",
    ]) {
      expect(failingTestsFromLog(line), line).toEqual([]);
      expect(unreadableFailuresInLog(line), line).toEqual([]);
    }
  });

  it("matches a log path only at a folder boundary", () => {
    const files = ["a/tests/test_a.py", "tests/test_a.py", "a/mytests/test_a.py"];
    expect(matchTestPath("tests/test_a.py", files)).toEqual([
      "a/tests/test_a.py",
      "tests/test_a.py",
    ]);
  });

  it("only rechecks a receipt that names a safe test and commit", () => {
    const a = "a".repeat(40),
      b = "b".repeat(40);
    const receipt = {
      id: "rcpt_20261120000000000_abcdef",
      verdict: "FIXED",
      summary: "ok",
      test: { path: "t.test.ts", case: null },
      baseline: { commit: a },
      candidate: { commit: b },
    };
    for (const bad of [
      { test: { path: "../x.test.ts", case: null } },
      { test: { path: "--config=x", case: null } },
      { test: { path: "/etc/x.test.ts", case: null } },
      { test: { path: "t.py", case: "--co" } },
      { baseline: { commit: "--upload-pack=x" } },
      { baseline: { commit: null } },
    ])
      expect(guardVerdict({ receipt: { ...receipt, ...bad }, intact: true, head: b }).verdict).toBe(
        "NEEDS_REVIEW",
      );
    const recheck = (verdict: string) =>
      guardRecheckVerdict({
        recheck: { verdict, summary: "s", next: "n" },
        test: receipt.test,
        baseline: a,
        head: b,
      }).verdict;
    expect(
      ["FIXED", "NEEDS_REVIEW", "BLOCKED", "STILL_FAILING", "NOT_REPRODUCED", "INCONCLUSIVE"].map(
        recheck,
      ),
    ).toEqual(["FIXED", "NEEDS_REVIEW", "BLOCKED", "UNVERIFIED", "UNVERIFIED", "UNVERIFIED"]);
  });

  it("only passes the guard for an intact FIXED receipt on HEAD", () => {
    const a = "a".repeat(40),
      b = "b".repeat(40);
    const receipt = {
      id: "rcpt_20261120000000000_abcdef",
      verdict: "FIXED",
      summary: "ok",
      test: { path: "t.test.ts", case: null },
      baseline: { commit: a },
      candidate: { commit: b },
    };
    expect(guardVerdict({ receipt, intact: true, head: b }).verdict).toBe("FIXED");
    expect(guardVerdict({ receipt, intact: false, head: b }).verdict).toBe("NEEDS_REVIEW");
    expect(guardVerdict({ receipt, intact: true, head: a }).verdict).toBe("UNVERIFIED");
    expect(
      guardVerdict({ receipt: { ...receipt, verdict: "STILL_FAILING" }, intact: true, head: b })
        .verdict,
    ).toBe("UNVERIFIED");
    expect(guardVerdict({ receipt: null, intact: false, head: b }).verdict).toBe("UNVERIFIED");
  });
});

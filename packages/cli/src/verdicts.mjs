// Verdicts and exit codes for every command. Pure functions, so the rules are
// easy to read and test. Exit codes are part of the public contract (docs/CLI.md).
import { validPytestCase } from "../../core/src/pytest.mjs";
import { isTestInput, runnerConfigChange } from "../../core/src/test-inputs.mjs";

export const EXIT = {
  OK: 0, // REPRODUCED, PASSED, FIXED
  FAILING: 1, // FAILING, STILL_FAILING, UNVERIFIED
  REVIEW: 2, // NOT_REPRODUCED, NEEDS_REVIEW, INCONCLUSIVE
  BLOCKED: 3, // BLOCKED: the test could not run here
  USAGE: 64, // bad arguments
  INTERNAL: 70, // a bug in Traceyard
};

export const exitCodeFor = (verdict) =>
  ({
    REPRODUCED: EXIT.OK,
    PASSED: EXIT.OK,
    FIXED: EXIT.OK,
    AVAILABLE: EXIT.OK,
    FAILING: EXIT.FAILING,
    STILL_FAILING: EXIT.FAILING,
    UNVERIFIED: EXIT.FAILING,
    NOT_REPRODUCED: EXIT.REVIEW,
    NEEDS_REVIEW: EXIT.REVIEW,
    INCONCLUSIVE: EXIT.REVIEW,
    BLOCKED: EXIT.BLOCKED,
    ERROR: EXIT.USAGE,
  })[verdict] ?? EXIT.INTERNAL;

const short = (sha) => (sha ? sha.slice(0, 12) : "your working tree");

/** Tests, fixtures, snapshots, setup files and runner config: edits here can make a test pass without a fix. */
export { isTestInput };

export function reproVerdict(run, testPath, { fromCi = false } = {}) {
  if (run.status === "BLOCKED")
    return {
      verdict: "BLOCKED",
      summary: run.message,
      next: "Fix what blocked the run, then rerun the same command.",
    };
  if (run.status === "FAILED")
    return {
      verdict: "REPRODUCED",
      summary: `${testPath} fails at ${short(run.commit)}: ${run.counts.failed} failed, ${run.counts.passed} passed.`,
      next: "Fix the code, not the test. Run `traceyard check` after each attempt, then commit and run `traceyard verify`.",
    };
  return {
    verdict: "NOT_REPRODUCED",
    summary: `${testPath} passed at ${short(run.commit)}, so the failure did not reproduce.`,
    next: fromCi
      ? "This is the commit CI tested, so the failure may depend on CI's environment or on another test. Check the job log, then try the failing test CI named."
      : "Check the commit and test file. If CI failed, pass the job link with --from so Traceyard uses the commit CI tested.",
  };
}

export function checkVerdict(run, testPath) {
  if (run.status === "BLOCKED")
    return {
      verdict: "BLOCKED",
      summary: run.message,
      next: "Fix what blocked the run, then rerun `traceyard check`.",
    };
  if (run.status === "FAILED")
    return {
      verdict: "FAILING",
      summary: `${testPath} still fails in ${short(run.commit)}: ${run.counts.failed} failed, ${run.counts.passed} passed.`,
      next: "Read the first failure, change the code, and run `traceyard check` again.",
    };
  if (!run.counts.passed)
    return {
      verdict: "BLOCKED",
      summary: `${testPath} ran no passing tests, so nothing was checked.`,
      next: "Make sure the test is not skipped, then rerun `traceyard check`.",
    };
  return {
    verdict: "PASSED",
    summary: `${testPath} passes in ${short(run.commit)}: ${run.counts.passed} passed.`,
    next: "Commit the fix and run `traceyard verify` to record a receipt.",
  };
}

/**
 * Compare a baseline (failing commit) and a candidate (fix commit). Mirrors the
 * hosted verification: a pass only counts as FIXED when the failure reproduced,
 * the same test passed, nothing was skipped away and no test inputs changed.
 */
export function verifyVerdict({ baseline, candidate, testPath, changedFiles, linked = [] }) {
  // A changed test script or runner config changes how the test runs even when
  // no file matched the path rules, so it counts as a changed test input.
  const changedTests = [
    ...new Set([
      ...changedFiles.filter(isTestInput),
      // A link can stand for a folder, such as `tests` pointing somewhere else.
      ...linked.filter((link) => isTestInput(link) || isTestInput(link + "/x")),
      ...runnerConfigChange(baseline, candidate, baseline.runner?.directory, changedFiles).changed,
    ]),
  ];
  const result = (verdict, summary, next) => ({ verdict, summary, next, changedTests });
  if (baseline.status === "BLOCKED")
    return result(
      "BLOCKED",
      "The failing commit could not run: " + baseline.message,
      "Fix what blocked the run, then rerun `traceyard verify`.",
    );
  if (baseline.status !== "FAILED" || !baseline.counts.failed)
    return result(
      "NOT_REPRODUCED",
      `${testPath} passed at the failing commit ${short(baseline.commit)}, so there is no failure to verify a fix against.`,
      "Check the --before commit. Use the commit CI tested, or pass the job link to `traceyard repro --from`.",
    );
  if (candidate.status === "BLOCKED")
    return result(
      "BLOCKED",
      "The fix commit could not run: " + candidate.message,
      "Fix what blocked the run, then rerun `traceyard verify`.",
    );
  if (baseline.commit === candidate.commit)
    return result(
      "INCONCLUSIVE",
      "The failing commit and the fix commit are the same.",
      "Commit the fix, then run `traceyard verify` again.",
    );
  if (candidate.status === "FAILED") {
    const same =
      candidate.failures[0]?.name && candidate.failures[0].name === baseline.failures[0]?.name;
    return result(
      "STILL_FAILING",
      same
        ? `${testPath} still fails at ${short(candidate.commit)} with the same test case.`
        : `${testPath} fails at ${short(candidate.commit)} with a different test case.`,
      "Read the first failure, change the code, and run `traceyard check` before verifying again.",
    );
  }
  if (!candidate.counts.passed || candidate.counts.skipped > baseline.counts.skipped)
    return result(
      "INCONCLUSIVE",
      `${testPath} did not fail at ${short(candidate.commit)}, but ${candidate.counts.skipped - baseline.counts.skipped} more test(s) were skipped, so the pass doesn't prove a fix.`,
      "Remove the skips and verify again.",
    );
  if (changedTests.length)
    return result(
      "NEEDS_REVIEW",
      `${testPath} passes at ${short(candidate.commit)}, but test files or fixtures changed between the commits.`,
      "Review the changed test files before accepting the fix. A fix should change code, not the test.",
    );
  return result(
    "FIXED",
    `${testPath} failed at ${short(baseline.commit)} and passes at ${short(candidate.commit)}, with no test files changed.`,
    "Open a pull request and attach the receipt.",
  );
}

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isSha = (value) => typeof value === "string" && sha.test(value);

/**
 * The test a receipt names, or null when it isn't a plain repository path and
 * case. Receipts are untrusted files: these values reach the test runner and
 * the output, so control characters are refused too.
 */
export function receiptTest(receipt) {
  const { path, case: testCase = null } = receipt?.test ?? {};
  if (
    typeof path !== "string" ||
    !path ||
    path.length > 240 ||
    /\p{Cc}/u.test(path) ||
    path.startsWith("/") ||
    path.startsWith("-") ||
    path.includes("\\") ||
    path.split("/").includes("..") ||
    (testCase !== null && !validPytestCase(testCase))
  )
    return null;
  return { path, case: testCase };
}

/**
 * Whether a receipt is worth rechecking: intact, FIXED, well formed and for
 * exactly HEAD. This reads only the receipt, which proves nothing by itself, so
 * a FIXED answer here must still pass `guardRecheckVerdict`. `id` is the
 * receipt's file name; no text from inside the receipt is repeated.
 */
export function guardVerdict({ receipt, intact, head, id = "this receipt" }) {
  const verify = "Run `traceyard verify` on the fix commit, then run `traceyard guard` again.";
  const answer = (verdict, summary, next = verify) => ({ verdict, summary, next });
  if (!receipt)
    return answer(
      "UNVERIFIED",
      "No receipt yet, so nothing proves this commit fixes a failing test.",
      "Run `traceyard repro <test>` on the failing commit, fix the code, commit, then `traceyard verify`.",
    );
  if (!intact)
    return answer(
      "NEEDS_REVIEW",
      `Receipt ${id} was edited after it was written; its digest doesn't match.`,
    );
  if (receipt.verdict === "NEEDS_REVIEW")
    return answer(
      "NEEDS_REVIEW",
      `Receipt ${id} says NEEDS_REVIEW, not FIXED: test inputs changed.`,
      "A person should review the changed test files before this merges.",
    );
  if (receipt.verdict !== "FIXED") return answer("UNVERIFIED", `Receipt ${id} does not say FIXED.`);
  const commit = receipt.candidate?.commit;
  if (!receiptTest(receipt) || !isSha(receipt.baseline?.commit) || !isSha(commit))
    return answer("NEEDS_REVIEW", `Receipt ${id} doesn't name a usable test and commits.`);
  // Receipts written since the evidence envelope must agree with it. Older
  // receipts have none. Either way the tests are run again.
  const envelope = receipt.evidenceEnvelope;
  if (
    envelope &&
    (envelope.claim !== "FOCUSED_PASS" ||
      envelope.state !== "COMPLETED" ||
      envelope.revision?.commit !== commit)
  )
    return answer(
      "NEEDS_REVIEW",
      `Receipt ${id} says FIXED, but its evidence does not claim a focused pass for its fix commit.`,
    );
  if (!head || commit !== head)
    return answer(
      "UNVERIFIED",
      `Receipt ${id} is for ${short(commit)}, but HEAD is ${short(head)}. Commits after the receipt aren't verified.`,
    );
  return answer("FIXED", `Receipt ${id} is for HEAD ${short(head)}.`);
}

/**
 * The guard's answer: the verdict from running both commits again. Only a fresh
 * FIXED passes. The claim is about one test, never about merge safety.
 */
export function guardRecheckVerdict({ recheck, test, baseline, head }) {
  const name = test.path + (test.case ? "::" + test.case : "");
  if (recheck.verdict === "FIXED")
    return {
      verdict: "FIXED",
      summary: `Rechecked: ${name} fails at ${short(baseline)} and passes at HEAD ${short(head)}, with no test files changed.`,
      next: "This covers that one test only. Run the full suite and review the change before merging.",
    };
  const verdict = ["NEEDS_REVIEW", "BLOCKED"].includes(recheck.verdict)
    ? recheck.verdict
    : "UNVERIFIED";
  return {
    verdict,
    summary: `The receipt says FIXED, but running it again gave ${recheck.verdict}: ${recheck.summary}`,
    next:
      verdict === "NEEDS_REVIEW"
        ? "A person should review the changed test files before this merges."
        : "Fix what the rerun found, commit, run `traceyard verify`, then `traceyard guard`.",
  };
}

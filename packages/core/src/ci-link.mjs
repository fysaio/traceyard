// Pure helpers for GitHub Actions links and job logs. Shared by the hosted
// service (worker/services/ci-revision.ts) and the local `traceyard` CLI.

const shaPattern = /^[a-f0-9]{40}$/i;

/**
 * Parse a GitHub Actions run, attempt or job link. Returns null for anything
 * else, including links with credentials or a non-GitHub origin.
 */
export function parseActionsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const match = url.pathname.match(
    /^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/([1-9]\d{0,17})(?:\/attempts\/([1-9]\d{0,17}))?(?:\/job\/([1-9]\d{0,17}))?\/?$/,
  );
  if (url.origin !== "https://github.com" || url.username || url.password || !match?.[1])
    return null;
  return { repository: match[1], runId: match[2], attempt: match[3], jobId: match[4] };
}

const cleanLines = (log) =>
  log.split(/\r?\n/).map((line) =>
    line
      .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "")
      // eslint-disable-next-line no-control-regex -- GitHub can colorize job logs.
      .replace(/\x1b\[[\d;]*m/g, "")
      .trim(),
  );

/**
 * Find the single commit that actions/checkout checked out for `repository`.
 * Returns null when there is no checkout or more than one, so callers never
 * guess between revisions.
 */
export function readCheckoutRevision(log, repository) {
  const lines = cleanLines(log);
  const checkouts = [];
  let observing = false,
    merge = false;
  for (const [index, line] of lines.entries()) {
    const checkout = line.match(/^(?:##\[group\])?Syncing repository: (\S+)$/i);
    if (checkout?.[1]) {
      observing = checkout[1].toLowerCase() === repository.toLowerCase();
      merge = false;
    }
    if (!observing) continue;
    if (/^\[command\].*\s(?:checkout|fetch)\s.*refs\/(?:remotes\/)?pull\/\d+\/merge\b/.test(line))
      merge = true;
    if (/^\[command\].*\bgit\s+log\s+-1\s+--format=%H$/.test(line)) {
      const commit = lines[index + 1];
      if (commit && shaPattern.test(commit))
        checkouts.push({ commit: commit.toLowerCase(), merge });
      observing = false;
    }
  }
  return checkouts.length === 1 ? checkouts[0] : null;
}

const testPathPattern = /^[A-Za-z0-9_./@-]+$/;

/**
 * Read failing test files from a Vitest, Jest or Pytest job log. Returns
 * repository-relative paths in first-seen order, without duplicates.
 */
export function failingTestsFromLog(log) {
  return readFailures(log).found;
}

/**
 * Failure lines that name a test file Traceyard can't read as a plain path,
 * such as one with spaces, brackets or `../`. A caller that ignored these
 * could pick another failure as if it were the only one.
 */
export function unreadableFailuresInLog(log) {
  return readFailures(log).unreadable;
}

const pytestFile = /(?:^|\/)(?:test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$/;

function readFailures(log) {
  const found = [];
  const unreadable = [];
  const add = (path) => {
    const clean = path.replace(/^\.\//, "");
    if (!testPathPattern.test(clean) || clean.startsWith("..")) return false;
    // conftest.py holds fixtures, not a test that can be run on its own.
    if (/(?:^|\/)conftest\.py$/.test(clean)) return false;
    if (!found.includes(clean)) found.push(clean);
    return true;
  };
  for (const line of cleanLines(log)) {
    // Vitest: " FAIL  src/a.test.ts > suite > case", Jest: "FAIL src/a.test.ts (1.2 s)"
    const js = line.match(
      /^(?:[×✗❯]\s*)?FAIL\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b/,
    );
    // Pytest short summary: "FAILED tests/test_a.py::test_case - AssertionError"
    const py = line.match(/^FAILED\s+(\S+?\.py)::/);
    // Setup, fixture and import failures: "ERROR tests/test_a.py::case - ...".
    // Applications log "ERROR ..." too, so only a test case or a test file
    // name counts. The subject may hold spaces; `add` then refuses it.
    const error = line.match(/^ERROR\s+(.*?\.py)(::|\s+-\s|\s*$)/);
    const pyError =
      error && (error[2] === "::" || pytestFile.test(error[1])) ? error[1] : undefined;
    const path = js?.[1] ?? py?.[1] ?? pyError;
    if (path && add(path)) continue;
    const looksFailed =
      /^(?:[×✗❯]\s*)?FAIL\s.*\.(?:test|spec)\.[cm]?[jt]sx?\b/.test(line) ||
      /^FAILED\s.*\.py::/.test(line) ||
      pyError !== undefined;
    if (looksFailed) {
      const text = line.slice(0, 160);
      if (!unreadable.includes(text)) unreadable.push(text);
    }
  }
  return { found, unreadable };
}

/**
 * Match a path from a job log to the files at the tested commit. Test runners
 * print paths relative to the directory they ran in, so in a monorepo
 * `tests/a.py` may mean `services/api/tests/a.py`. Returns every file that
 * could be meant; callers must not choose between them.
 */
export function matchTestPath(logPath, files) {
  return files.filter((file) => file === logPath || file.endsWith("/" + logPath));
}

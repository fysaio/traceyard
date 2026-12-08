import { createHash } from "node:crypto";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const pathWithin = (path, directory) =>
  directory === "." || path === directory || path.startsWith(`${directory}/`);
const parentDirectory = (path) => {
  const at = path.lastIndexOf("/");
  return at < 0 ? "." : path.slice(0, at) || ".";
};
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const normalizeChangedPath = (value) => {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError("Changed paths must be non-empty repository-relative strings.");
  const path = value.trim().replace(/^\.\//, "");
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes(".."))
    throw new TypeError(`Invalid repository-relative changed path: ${value}`);
  return path;
};
const closestWorkspace = (path, workspaces) =>
  [...workspaces]
    .sort((a, b) => b.directory.length - a.directory.length || compare(a.directory, b.directory))
    .find((workspace) => pathWithin(path, workspace.directory)) ?? null;
const scriptKind = (name) => {
  if (/^(?:test|test:[\w:-]+|unit|integration|e2e|spec|check|verify|ci)$/i.test(name))
    return "test";
  if (/^(?:lint|typecheck|type-check|types|build|validate|format:check)$/i.test(name))
    return "script";
  return null;
};
const structuralKind = (path) => {
  const base = path.split("/").at(-1).toLowerCase();
  if (
    base === "package.json" ||
    /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(
      base,
    )
  )
    return "package-metadata";
  if (
    /^(?:vitest|jest|playwright|mocha|pytest|tox|pyproject|pytest\.ini|setup\.cfg|tsconfig|babel|eslint|biome|webpack|vite|rollup|next|turbo|nx|pnpm-workspace|lerna)(?:[.-].*)?(?:\.config)?\.(?:[cm]?[jt]s|json|ya?ml|toml|ini)$/.test(
      base,
    ) ||
    /^(?:\.babelrc|\.eslintrc|\.prettierrc)(?:\..*)?$/.test(base)
  )
    return "tool-configuration";
  if (/^(?:requirements(?:-test)?\.txt|tox\.ini|pytest\.ini|makefile|justfile)$/i.test(base))
    return "tool-configuration";
  return null;
};
const changeHint = (path, workspaces) => {
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const workspace = closestWorkspace(path, workspaces);
  const sharedWorkspace = /(?:^|[/@:-])(?:shared|common|public|contracts?)(?:$|[/@:-])/.test(
    (workspace?.name ?? "").toLowerCase(),
  );
  if (
    sharedWorkspace ||
    segments.some((segment) => ["shared", "common", "public", "contract", "contracts"].includes(segment))
  )
    return "public-or-shared-surface";
  if (
    segments.some((segment) => ["generated", "gen", "codegen", "migrations", "migration"].includes(segment)) ||
    /(?:\.generated|\.gen)\.[^.]+$/.test(lower)
  )
    return "generated-or-migration-surface";
  if (
    segments.some((segment) => ["events", "event", "handlers", "handler", "hooks"].includes(segment)) ||
    /(?:^|[._-])(?:event|events|handler|handlers)(?:[._-]|$)/.test(lower)
  )
    return "event-or-handler-surface";
  return null;
};
const costFor = (kind, scope) =>
  kind === "test" ? (scope === "direct" ? "low" : "medium") : "medium";
const latencyFor = (kind, scope) =>
  kind === "test" ? (scope === "direct" ? "short" : "moderate") : "moderate";

/**
 * Produce a deterministic, observational plan of candidate checks for explicit changed paths.
 * Static import edges are only hints; the plan does not prove runtime reachability or completeness.
 */
export function planChangedChecks(index, profile, changedPaths, options = {}) {
  if (!index || !Array.isArray(index.files) || !Array.isArray(index.packages) || !index.coverage)
    throw new TypeError("A repository index is required.");
  if (!profile || !Array.isArray(profile.workspaces) || !Array.isArray(profile.entryPoints))
    throw new TypeError("A repository capability profile is required.");
  if (!Array.isArray(changedPaths) || changedPaths.length === 0)
    throw new TypeError("At least one explicit changed path is required.");

  const policy = options.policy ?? {};
  const maxChecks = policy.maxChecks ?? 12;
  const maxChecksPerWorkspace = policy.maxChecksPerWorkspace ?? 4;
  const includeScripts = policy.includeScripts ?? true;
  if (!Number.isInteger(maxChecks) || maxChecks < 1 || maxChecks > 100)
    throw new RangeError("policy.maxChecks must be an integer from 1 to 100.");
  if (
    !Number.isInteger(maxChecksPerWorkspace) ||
    maxChecksPerWorkspace < 1 ||
    maxChecksPerWorkspace > 100
  )
    throw new RangeError("policy.maxChecksPerWorkspace must be an integer from 1 to 100.");
  if (typeof includeScripts !== "boolean")
    throw new TypeError("policy.includeScripts must be a boolean.");

  const changes = [...new Set(changedPaths.map(normalizeChangedPath))].sort(compare);
  const files = [...index.files].sort((a, b) => compare(a.path, b.path));
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const workspaces = [...profile.workspaces].sort((a, b) => compare(a.directory, b.directory));
  const workspaceByDirectory = new Map(
    workspaces.map((workspace) => [workspace.directory, workspace]),
  );
  const changedIndexed = changes.filter((path) => fileByPath.has(path));
  const missingChanged = changes.filter((path) => !fileByPath.has(path));
  const reverseRelated = new Set(changedIndexed);
  const reverseDepth = new Map(changedIndexed.map((path) => [path, 0]));
  const queue = [...changedIndexed];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const target = queue[cursor];
    for (const file of files) {
      if (reverseRelated.has(file.path) || !file.imports.some((edge) => edge.resolved === target))
        continue;
      reverseRelated.add(file.path);
      reverseDepth.set(file.path, (reverseDepth.get(target) ?? 0) + 1);
      queue.push(file.path);
    }
  }

  const unresolved = files.some((file) => file.imports.some((edge) => edge.resolved === null));
  const truncated = index.coverage.truncated === true || (index.coverage.skipped ?? 0) > 0;
  const indexWarnings = Array.isArray(index.coverage.warnings) ? index.coverage.warnings : [];
  const indexIncomplete = truncated || indexWarnings.length > 0;
  const changedStructural = changes
    .map((path) => ({ path, kind: structuralKind(path) }))
    .filter((item) => item.kind);
  const hintedChanges = changes
    .map((path) => ({ path, hint: changeHint(path, workspaces) }))
    .filter((item) => item.hint);
  const changedDirs = new Set(
    changes.map((path) => closestWorkspace(path, workspaces)?.directory ?? "."),
  );
  const structuralDirs = new Map();
  for (const item of changedStructural) {
    const workspace = closestWorkspace(item.path, workspaces);
    structuralDirs.set(workspace?.directory ?? ".", item.kind);
    if (item.kind === "package-metadata") {
      const directory = parentDirectory(item.path);
      structuralDirs.set(workspace?.directory ?? directory, item.kind);
    }
  }
  const broadened =
    missingChanged.length > 0 ||
    unresolved ||
    indexIncomplete ||
    changedStructural.length > 0 ||
    hintedChanges.length > 0;
  const reasonRefsForCoverage = [];
  if (missingChanged.length)
    reasonRefsForCoverage.push(...missingChanged.map((path) => `input:changed:${path}`));
  if (unresolved) reasonRefsForCoverage.push("index:coverage:unresolved-imports");
  if (truncated) reasonRefsForCoverage.push("index:coverage:truncated");
  if (indexWarnings.length) reasonRefsForCoverage.push("index:coverage:warnings");
  if (hintedChanges.length)
    reasonRefsForCoverage.push(...hintedChanges.map((item) => `input:changed:${item.path}`));

  const candidates = new Map();
  const addCandidate = (candidate) => {
    const key = `${candidate.kind}\0${candidate.packageDirectory}\0${candidate.target}`;
    const prior = candidates.get(key);
    if (!prior || candidate.priority > prior.priority) candidates.set(key, candidate);
  };
  const allTests = files.filter((file) => file.isTest);
  for (const file of allTests) {
    const entryPoint = profile.entryPoints.find((entry) => entry.path === file.path);
    const direct = changes.includes(file.path);
    const related = reverseRelated.has(file.path) && !direct;
    const structuralWorkspace = structuralDirs.has(file.packageDirectory);
    const uncertainBroadening =
      broadened &&
      (unresolved || indexIncomplete || missingChanged.length > 0 || hintedChanges.length > 0);
    let scope;
    let priority = 0;
    let reason =
      "No indexed direct-test or reverse-import relationship to the changed paths was found.";
    let evidence = [`index:file:${file.path}`];
    if (direct) {
      scope = "direct";
      priority = 100;
      reason = "The test file itself is explicitly changed.";
      evidence = [`input:changed:${file.path}`, `index:file:${file.path}`];
    } else if (related) {
      scope = "reverse-import";
      priority = 80 - Math.min(20, reverseDepth.get(file.path) ?? 0);
      reason =
        "The indexed test imports a file in the static reverse-import closure of a changed path.";
      evidence = [
        ...changes.map((path) => `input:changed:${path}`),
        `index:file:${file.path}`,
        "index:edges:resolved-static",
      ];
    } else if (
      structuralWorkspace ||
      changedStructural.some(
        (item) =>
          item.kind === "package-metadata" && pathWithin(file.path, parentDirectory(item.path)),
      )
    ) {
      scope = "structural";
      priority = 70;
      reason =
        "A changed package or test-tool configuration can affect test discovery or execution in this workspace.";
      evidence = [
        ...changedStructural
          .filter((item) =>
            pathWithin(file.path, closestWorkspace(item.path, workspaces)?.directory ?? "."),
          )
          .map((item) => `input:changed:${item.path}`),
        `index:file:${file.path}`,
      ];
    } else if (uncertainBroadening) {
      scope = "coverage-broadened";
      priority = 35;
      reason = hintedChanges.length
        ? "A changed public/shared, generated, migration, event, or handler surface broadens candidates; this relationship is not proven."
        : "Coverage uncertainty broadens candidates beyond statically related tests; this candidate is not proven related.";
      evidence = [...reasonRefsForCoverage, `index:file:${file.path}`];
    } else {
      scope = "unrelated";
    }
    if (scope) {
      const runner = entryPoint?.adapter ?? null;
      const workspace = workspaceByDirectory.get(file.packageDirectory);
      const manager =
        workspace?.directory === "." ? profile.packageManager?.name : profile.packageManager?.name;
      const prereqs = [];
      if (!runner) prereqs.push("No supported test adapter is declared for this entry point.");
      const lock = profile.prerequisites?.find((item) => item.name === "lockfile");
      if (lock && lock.status !== "present")
        prereqs.push("A supported lockfile is not confirmed by the capability profile.");
      // This is an ordinal heuristic for ranking and disclosure, not a calibrated
      // probability that the test is affected.
      const confidence =
        scope === "direct"
          ? 0.99
          : scope === "reverse-import"
            ? 0.82
            : scope === "structural"
              ? 0.65
              : 0.35;
      addCandidate({
        kind: "test",
        target: file.path,
        packageDirectory: file.packageDirectory,
        scope,
        priority,
        reason,
        evidence,
        prerequisites: prereqs,
        cost: costFor("test", scope),
        latency: latencyFor("test", scope),
        confidence,
        invocation: {
          kind: "test-file",
          path: file.path,
          packageManager: manager ?? "unknown",
          runner,
        },
      });
    }
  }

  if (includeScripts) {
    for (const workspace of workspaces) {
      for (const script of [...workspace.scripts].sort(compare)) {
        const kind = scriptKind(script);
        if (!kind) continue;
        const structural =
          structuralDirs.has(workspace.directory) ||
          changedStructural.some((item) => pathWithin(item.path, workspace.directory));
        const affected = changedDirs.has(workspace.directory);
        const uncertainBroadening =
          broadened &&
          (unresolved || indexIncomplete || missingChanged.length > 0 || hintedChanges.length > 0);
        let scope;
        let priority = 0;
        let reason = "No changed-path/workspace signal selected this package script.";
        let evidence = [`profile:workspace:${workspace.directory}`];
        if (structural) {
          scope = "structural";
          priority = kind === "test" ? 65 : 60;
          reason = "A changed package or tool configuration can affect this workspace script.";
          evidence = [
            ...changedStructural
              .filter((item) => pathWithin(item.path, workspace.directory))
              .map((item) => `input:changed:${item.path}`),
            `profile:workspace:${workspace.directory}`,
          ];
        } else if (affected) {
          scope = "workspace";
          priority = kind === "test" ? 55 : 45;
          reason = "The script belongs to the workspace containing an explicitly changed path.";
          evidence = [
            ...changes
              .filter(
                (path) =>
                  (closestWorkspace(path, workspaces)?.directory ?? ".") === workspace.directory,
              )
              .map((path) => `input:changed:${path}`),
            `profile:workspace:${workspace.directory}`,
          ];
        } else if (uncertainBroadening) {
          scope = "coverage-broadened";
          priority = kind === "test" ? 30 : 25;
          reason = hintedChanges.length
            ? "A changed public/shared, generated, migration, event, or handler surface broadens script candidates; relevance is not proven."
            : "Coverage uncertainty broadens script candidates; workspace relevance is not established.";
          evidence = [...reasonRefsForCoverage, `profile:workspace:${workspace.directory}`];
        } else {
          scope = "unrelated";
        }
        const manager = profile.packageManager?.name ?? "unknown";
        const prereqs = [];
        if (workspace.testRunner === "unknown" && kind === "test")
          prereqs.push("The profile does not identify a supported test runner for this workspace.");
        const lock = profile.prerequisites?.find((item) => item.name === "lockfile");
        if (lock && lock.status !== "present")
          prereqs.push("A supported lockfile is not confirmed by the capability profile.");
        addCandidate({
          kind: kind === "test" ? "script-test" : "script",
          target: script,
          packageDirectory: workspace.directory,
          scope,
          priority,
          reason,
          evidence,
          prerequisites: prereqs,
          cost: "medium",
          latency: "moderate",
          // Keep the numeric contract for compatibility; these values are not
          // calibrated probabilities.
          confidence: scope === "structural" ? 0.62 : scope === "workspace" ? 0.56 : 0.3,
          invocation: { kind: "package-script", script, packageManager: manager },
        });
      }
    }
  }

  const rank = (a, b) =>
    b.priority - a.priority ||
    compare(a.packageDirectory, b.packageDirectory) ||
    compare(a.target, b.target) ||
    compare(a.kind, b.kind);
  const ordered = [...candidates.values()].sort(rank);
  const counts = new Map();
  const selected = [];
  const omitted = [];
  const omit = (candidate, omissionReason) => {
    const check = { ...candidate };
    delete check.priority;
    delete check.scope;
    omitted.push({
      ...check,
      id: `check_${sha(`${check.kind}\n${check.packageDirectory}\n${check.target}`).slice(0, 20)}`,
      omissionReason,
    });
  };
  for (const candidate of ordered.filter((item) => item.priority > 0)) {
    const workspaceCount = counts.get(candidate.packageDirectory) ?? 0;
    if (selected.length < maxChecks && workspaceCount < maxChecksPerWorkspace) {
      counts.set(candidate.packageDirectory, workspaceCount + 1);
      const check = { ...candidate };
      delete check.priority;
      delete check.scope;
      selected.push({
        ...check,
        id: `check_${sha(`${check.kind}\n${check.packageDirectory}\n${check.target}`).slice(0, 20)}`,
      });
    } else {
      omit(candidate, selected.length >= maxChecks ? "selection_budget" : "workspace_budget");
    }
  }
  for (const candidate of ordered.filter((item) => item.priority === 0))
    omit(candidate, "no_detected_relationship");
  omitted.sort(
    (a, b) =>
      compare(a.packageDirectory, b.packageDirectory) ||
      compare(a.target, b.target) ||
      compare(a.kind, b.kind),
  );

  const affectedSurfaces = changes.map((path) => ({
    path,
    kind: "changed",
    evidence: [`input:changed:${path}`],
  }));
  for (const file of files) {
    if (!reverseRelated.has(file.path) || changes.includes(file.path)) continue;
    affectedSurfaces.push({
      path: file.path,
      kind: "reverse_dependent",
      evidence: [`index:file:${file.path}`, "index:edges:resolved-static"],
    });
  }
  for (const directory of [...new Set([...changedDirs, ...structuralDirs.keys()])].sort(compare))
    affectedSurfaces.push({
      path: directory,
      kind: "workspace",
      evidence: [`profile:workspace:${directory}`],
    });
  const uniqueAffected = [
    ...new Map(
      affectedSurfaces.map((surface) => [`${surface.kind}\0${surface.path}`, surface]),
    ).values(),
  ].sort((a, b) => compare(a.path, b.path) || compare(a.kind, b.kind));
  const unexaminedSurfaces = [
    {
      surface: "runtime reachability and dynamic imports",
      reason:
        "The index records static syntax-level import relationships only; runtime loading is not analyzed.",
      evidence: ["index:edges:resolved-static"],
    },
    {
      surface: "generated code and external dependency behavior",
      reason: "Generated files and behavior outside the indexed repository are not modeled.",
      evidence: ["planner:boundary:static-index"],
    },
    {
      surface: "CI workflow semantics, deployment, and operational compatibility",
      reason:
        "Workflow files and environment-dependent execution are not evaluated by this pure planner.",
      evidence: ["planner:boundary:non-execution"],
    },
  ];
  for (const hint of [...new Set(hintedChanges.map((item) => item.hint))])
    unexaminedSurfaces.push({
      surface: hint,
      reason:
        "The path is a conservative architectural hint only; the planner does not interpret generated artifacts, migration effects, public API compatibility, or event-driven runtime reachability.",
      evidence: hintedChanges
        .filter((item) => item.hint === hint)
        .map((item) => `input:changed:${item.path}`),
    });
  if (omitted.length)
    unexaminedSurfaces.push({
      surface: "omitted candidate checks",
      reason:
        "Some enumerated candidate checks were not selected because of the configured selection budget.",
      evidence: omitted.map((check) => `check:${check.id}`).slice(0, 100),
    });
  const coverageWarnings = [...(index.coverage.warnings ?? [])];
  if (missingChanged.length)
    coverageWarnings.push(
      "One or more changed paths were absent from the supplied index; dependency impact is unknown.",
    );
  if (unresolved)
    coverageWarnings.push(
      "One or more indexed imports are unresolved; reverse-import coverage may be incomplete.",
    );
  if (truncated)
    coverageWarnings.push(
      "The repository index is truncated or has skipped files; candidate coverage is incomplete.",
    );
  if (indexWarnings.length)
    coverageWarnings.push(
      "The repository index reported parsing or metadata warnings; candidate coverage is incomplete and was broadened conservatively.",
    );
  if (hintedChanges.length)
    coverageWarnings.push(
      "Changed public/shared, generated, migration, event, or handler paths broadened candidates conservatively; runtime or architectural impact is unknown.",
    );
  const metadata =
    options.metadata && typeof options.metadata === "object"
      ? {
          ...(typeof options.metadata.changeId === "string"
            ? { changeId: options.metadata.changeId.slice(0, 120) }
            : {}),
          ...(typeof options.metadata.source === "string"
            ? { source: options.metadata.source.slice(0, 120) }
            : {}),
        }
      : undefined;

  return {
    schemaVersion: 1,
    planId: `plan_${sha(JSON.stringify({ snapshotId: index.snapshotId, changes, selected: selected.map((check) => check.id), policy: { maxChecks, maxChecksPerWorkspace, includeScripts }, metadata: metadata ?? null })).slice(0, 24)}`,
    snapshotId: index.snapshotId,
    changedPaths: changes,
    ...(metadata ? { metadata } : {}),
    policy: { maxChecks, maxChecksPerWorkspace, includeScripts },
    coverage: {
      status: indexIncomplete ? "incomplete" : broadened ? "broadened" : "targeted",
      indexTruncated: truncated,
      unresolvedImportsPresent: unresolved,
      unknownChangedPaths: missingChanged,
      warnings: [...new Set(coverageWarnings)].slice(0, 30),
    },
    selected,
    omitted,
    affectedSurfaces: uniqueAffected,
    unexaminedSurfaces,
    unsupportedBoundaries: [
      "Static import edges do not prove runtime reachability, compatibility, or architecture-level coverage.",
      "This plan proposes checks only; it does not execute checks or assert that a successful check proves correctness.",
      "Unresolved imports, dynamic loading, generated code, environment, and incomplete indexes may hide affected behavior.",
    ],
    observational: true,
  };
}

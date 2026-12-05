#!/usr/bin/env node
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";

const { values } = parseArgs({
  options: {
    replay: { type: "string" },
    metadata: { type: "string" },
    verifier: { type: "string" },
    annotations: { type: "string" },
    out: { type: "string" },
  },
});
if (!values.replay || !values.metadata || !values.verifier || !values.out)
  throw new Error("Usage: node scripts/collect-agent-run.mjs --replay <jsonl> --metadata <json> --verifier <json> --out <dir> [--annotations <json>]");

const replayPath = resolve(values.replay);
const metadataPath = resolve(values.metadata);
const verifierPath = resolve(values.verifier);
const out = resolve(values.out);
await mkdir(out, { recursive: true });
await copyFile(replayPath, join(out, "replay.jsonl"));
await copyFile(metadataPath, join(out, "task-metadata.json"));
await copyFile(verifierPath, join(out, "verifier.json"));

const lines = (await readFile(replayPath, "utf8")).split("\n").filter(Boolean);
const events = lines.flatMap((line) => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const annotations = values.annotations ? JSON.parse(await readFile(resolve(values.annotations), "utf8")) : {};
const timestamps = events.map((event) => event.timestamp).filter((value) => typeof value === "number");
const first = timestamps.length ? Math.min(...timestamps) : null;
const last = timestamps.length ? Math.max(...timestamps) : null;
const textOf = (event) => JSON.stringify(event).toLowerCase();
const firstMatching = (patterns) => {
  const event = events.find((item) => patterns.some((pattern) => textOf(item).includes(pattern)));
  return event?.timestamp ?? null;
};
const elapsedFromFirst = (timestamp) => first !== null && timestamp !== null ? timestamp - first : null;
const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
const verifier = JSON.parse(await readFile(verifierPath, "utf8"));
const result = {
  schemaVersion: 1,
  taskId: metadata.taskId ?? null,
  condition: metadata.condition ?? null,
  pairId: metadata.pairId ?? null,
  manuscriptTaskId: metadata.manuscriptTaskId ?? null,
  agentProfile: metadata.agentProfile ?? null,
  fixtureCommit: metadata.fixtureCommit ?? null,
  promptSha256: metadata.promptSha256 ?? null,
  tokenMeasurement: "unavailable",
  tokenUnavailableReason: "Manus task replay exposes no provider usage metadata",
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
  events: {
    firstTimestamp: first,
    lastTimestamp: last,
    totalElapsedMs: first !== null && last !== null ? last - first : null,
    timeToFirstUsefulSignalMs: annotations.firstUsefulSignalTimestamp && first !== null ? annotations.firstUsefulSignalTimestamp - first : null,
    timeToCandidateFixMs: annotations.candidateFixTimestamp && first !== null ? annotations.candidateFixTimestamp - first : elapsedFromFirst(firstMatching(["candidate fix", "candidate patch"])),
    timeToFirstEditMs: elapsedFromFirst(firstMatching(["write file", "editing file", "edit file", "apply_patch", "file written"])),
    timeToFirstTestMs: elapsedFromFirst(firstMatching(["npm test", "vitest", "pytest", "test run", "running tests"])),
    timeToCorrectFixMs: verifier.status === "CORRECT" && first !== null && last !== null ? last - first : null,
  },
  observable: {
    traceyardMentioned: events.some((event) => textOf(event).includes("traceyard")),
    failedAttemptAnnotations: annotations.failedAttempts ?? null,
    usefulSignalEvidence: annotations.usefulSignalEvidence ?? null,
  },
  verifierStatus: verifier.status ?? null,
  artifactHashes: {
    replaySha256: createHash("sha256").update(await readFile(replayPath)).digest("hex"),
    metadataSha256: createHash("sha256").update(await readFile(metadataPath)).digest("hex"),
    verifierSha256: createHash("sha256").update(await readFile(verifierPath)).digest("hex"),
  },
};
await writeFile(join(out, "run.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));

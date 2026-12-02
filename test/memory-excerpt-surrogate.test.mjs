import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, copyFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// MemoryService is exercised with a recording provider; no Core checkout is needed.
const fixture = await mkdtemp(path.join(os.tmpdir(), "memory-excerpt-"));
await copyFile(new URL("../src/memory-service.ts", import.meta.url), path.join(fixture, "memory-service.ts"));
await writeFile(path.join(fixture, "package.json"), '{"type":"module"}');
await writeFile(path.join(fixture, "durable.js"), "export async function writeFileDurable(){}");
await writeFile(path.join(fixture, "memory.js"), "export {}");
const { MemoryService } = await import(pathToFileURL(path.join(fixture, "memory-service.ts")).href);
test.after(() => rm(fixture, { recursive: true, force: true }));

const lone = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

async function capture(turn) {
  const puts = [];
  const service = new MemoryService({ enabled: true, autoCapture: true }, () => {});
  service.provider = { async put(_scope, entry) { puts.push(entry); return { ...entry, id: "x" }; } };
  service.remember = async () => {};
  await service.capture({ id: "t", sessionKey: "s", outcome: "completed", tools: 1, recordedAt: 1800000000000, ...turn });
  return puts[0];
}

// excerpt(reply, 2600) keeps slice(0, 2520) and slice(-60).
test("handoff result excerpt does not split a surrogate pair at the head cut", async () => {
  const reply = "a".repeat(2519) + "\u{1F600}" + "b".repeat(3000);
  const entry = await capture({ text: "request", reply });
  assert.equal(lone(entry.text), false);
});

test("handoff result excerpt does not split a surrogate pair at the tail cut", async () => {
  const reply = "a".repeat(3000) + "\u{1F600}" + "b".repeat(59); // slice(-60) starts at the low half
  const entry = await capture({ text: "request", reply });
  assert.equal(lone(entry.text), false);
});

test("handoff title does not split a surrogate pair at 220 units", async () => {
  const entry = await capture({ text: "x".repeat(219) + "\u{1F600} rest", reply: "ok" });
  assert.equal(lone(entry.title), false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { boxPcLine } from "./boxPcState.ts";

const now = Date.UTC(2026, 11, 26, 12, 0, 0);

test("a heard box says what its PC is doing and when it was heard", () => {
  assert.equal(boxPcLine("running", now - 2 * 60000, true, now), "PC is running · heard 2 min ago");
  assert.equal(boxPcLine("bios", now - 10000, true, now), "PC is in its BIOS or boot menu · heard just now");
  assert.equal(boxPcLine("stuck", now - 3 * 3600000, true, now), "PC seems stuck · heard 3 h ago");
});

test("a silent box never keeps saying its PC is running", () => {
  const line = boxPcLine("running", now - 3 * 3600000, false, now);
  assert.equal(line, "Box not heard from since 3 h ago. Last said: PC is running");
  assert.ok(!line.startsWith("PC is running"));
});

test("unknown words and a box that never reported", () => {
  assert.equal(boxPcLine("hacked<script>", now - 60000, true, now), "Box online · heard 1 min ago");
  assert.equal(boxPcLine(undefined, now - 60000, true, now), "Box online · heard 1 min ago");
  assert.equal(boxPcLine("running", 0, false, now), "Not heard from yet");
});

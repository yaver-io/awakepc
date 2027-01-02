import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { leaveDelay, OPENING } from "./openingPlan.ts";

test("a re-render of the host cannot restart the opening", () => {
  const source = readFileSync(new URL("../components/YaverSplash.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\[[^\]]*onDone[^\]]*\]\)/);
  assert.match(source, /done\.current\?\.\(\)/);
});

test("the opening plays to its end even when the app is ready at once", () => {
  assert.equal(leaveDelay(0, true, false), OPENING.shown);
  assert.equal(leaveDelay(OPENING.shown + 500, true, false), 0);
  assert.ok(OPENING.set + OPENING.rise * 0.45 + OPENING.name < OPENING.shown, "the name must be readable before we leave");
});

test("it waits for the account check, but never past the limit", () => {
  assert.equal(leaveDelay(OPENING.shown, false, false), null);
  assert.equal(leaveDelay(OPENING.limit, false, false), 0);
});

test("Reduce Motion gets a shorter, still opening", () => {
  assert.equal(leaveDelay(0, true, true), OPENING.stillShown);
  assert.ok(OPENING.stillShown < OPENING.shown);
});

test("the opening starts on the picture of the system launch screen", () => {
  const app = JSON.parse(readFileSync(new URL("../../app.json", import.meta.url), "utf8")).expo;
  const mark = readFileSync(new URL("../components/AwakeMark.tsx", import.meta.url), "utf8");
  const splash = readFileSync(new URL("../components/YaverSplash.tsx", import.meta.url), "utf8");
  assert.equal(app.splash.backgroundColor.toLowerCase(), mark.match(/RUST = "(#\w+)"/)?.[1]);
  assert.ok(splash.includes(`MARK = ${app.splash.imageWidth} * MARK_PER_ICON`));
});

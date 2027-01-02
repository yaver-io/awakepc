"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");

test("the first window never flashes white and plays the opening once", () => {
  const main = read("src/main.js");
  const launcher = main.slice(main.indexOf("launcherWindow = new BrowserWindow"), main.indexOf("async function openProgram"));
  assert.match(launcher, /show: false/);
  assert.match(launcher, /backgroundColor: "#b8431a"/);
  assert.match(launcher, /once\("ready-to-show"/);
  assert.match(launcher, /openingShown \? \{\} : \{ search: "first" \}/);
  assert.match(read("src/launcher-page.js"), /location\.search === "\?first"/);
});

test("a waiting window covers the first load of My PCs and always goes away", () => {
  const main = read("src/main.js");
  assert.match(main, /const waiting = openingWindow \? null : showWaiting\(\)/);
  assert.match(main, /finally\(\(\) => \{[^}]*waiting\.destroy\(\)/s);
});

test("opening pages load nothing from outside and respect Reduce Motion", () => {
  for (const page of ["src/opening.html", "src/launcher.html"]) {
    const html = read(page);
    assert.match(html, /default-src 'none'/);
    assert.match(html, /prefers-reduced-motion: no-preference/);
    assert.doesNotMatch(html, /https?:\/\/(?!www\.w3\.org)/);
  }
});

test("the Store package carries our own tiles, not electron-builder's samples", () => {
  const { appx } = require("../electron-builder.microsoft-store.cjs");
  assert.equal(appx.backgroundColor, "#B8431A");
  const size = (name) => { const b = fs.readFileSync(path.join(__dirname, "..", "assets", "appx", `${name}.png`)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
  assert.deepEqual(size("StoreLogo"), [50, 50]);
  assert.deepEqual(size("Square44x44Logo"), [44, 44]);
  assert.deepEqual(size("Square150x150Logo"), [150, 150]);
  assert.deepEqual(size("Wide310x150Logo"), [310, 150]);
});

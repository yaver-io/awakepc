import test from "node:test";
import assert from "node:assert/strict";
import { newAddress, passSignInOn, startedOnOldSite } from "./oldName.ts";

const SAFARI = "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15";
const OLD_DESKTOP = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Yaver/0.1.20 Chrome/140.0 Electron/38.0 Safari/537.36";
const ask = (url: string, over: Record<string, string | null> = {}) =>
  newAddress({ url, host: new URL(url).host, method: "GET", accept: "text/html,*/*", userAgent: SAFARI, ...over } as never);

test("a person on an old page goes to the same page on the new site", () => {
  assert.equal(ask("https://yaver.io/"), "https://awakepc.com/?from=yaver");
  assert.equal(ask("http://www.yaver.io/faq?a=1"), "https://awakepc.com/faq?a=1");
  assert.equal(ask("https://yaver.io/auth/device?code=AB-12"), "https://awakepc.com/auth/device?code=AB-12");
  assert.equal(ask("https://www.awakepc.com/faq"), "https://awakepc.com/faq");
});

test("the new site and local work stay where they are", () => {
  assert.equal(ask("https://awakepc.com/"), null);
  assert.equal(ask("http://localhost:3000/"), null);
});

test("programs keep getting their answer on yaver.io", () => {
  for (const p of ["/api/auth/session", "/d/abc/health", "/.well-known/apple-app-site-association", "/_next/data/x"]) {
    assert.equal(ask("https://yaver.io" + p), null, p);
  }
  assert.equal(ask("https://yaver.io/install.sh", { accept: "*/*" }), null);
  assert.equal(ask("https://yaver.io/pcs", { method: "POST" }), null);
  assert.equal(ask("https://yaver.io/pcs", { userAgent: OLD_DESKTOP }), null);
});

test("sign-in ends on the site it has to end on", () => {
  const back = "https://yaver.io/api/auth/oauth/google/callback?code=x%2By&state=s";
  assert.equal(passSignInOn(back, "yaver.io", false), "https://awakepc.com/api/auth/oauth/google/callback?code=x%2By&state=s");
  assert.equal(passSignInOn(back, "yaver.io", true), null);
  assert.equal(passSignInOn(back.replace("yaver.io", "awakepc.com"), "awakepc.com", false), null);
  assert.equal(startedOnOldSite("yaver.io", OLD_DESKTOP), true);
  assert.equal(startedOnOldSite("yaver.io", SAFARI), false);
  assert.equal(startedOnOldSite("awakepc.com", OLD_DESKTOP), false);
});

test("a crafted path cannot send anyone to another site", () => {
  for (const p of ["//evil.example/x", "/\\\\evil.example", "///evil.example"]) {
    assert.equal(new URL(ask("https://yaver.io" + p, { host: "yaver.io" })!).host, "awakepc.com");
  }
});

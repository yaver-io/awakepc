import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";


const httpSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "http.ts"), "utf8");

function httpRouteBlock(path: string, method?: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const routeMatches = [...httpSource.matchAll(new RegExp(`http\\.route\\(\\{\\s*path: "${escaped}"`, "gm"))];
  assert.ok(routeMatches.length > 0, `route ${path} exists`);
  const match = routeMatches.find((candidate) => {
    const start = candidate.index ?? 0;
    const next = httpSource.indexOf("http.route({", start + 1);
    const block = httpSource.slice(start, next === -1 ? undefined : next);
    return !method || block.includes(`method: "${method}"`);
  });
  assert.ok(match, method ? `route ${method} ${path} exists` : `route ${path} exists`);
  const start = match.index ?? 0;
  const next = httpSource.indexOf("http.route({", start + 1);
  return httpSource.slice(start, next === -1 ? undefined : next);
}

test("anonymous TV device-code creation is rate-limited and input-bounded", () => {
  const block = httpRouteBlock("/auth/device-code", "POST");
  assert.match(block, /limitName: "device-code-ip"/);
  assert.match(block, /limitName: "device-code-global"/);
  assert.match(block, /clientIpFromRequest\(request\)/);
  assert.match(block, /\.trim\(\)\.slice\(0, max\)/);
  assert.match(block, /deviceId: bounded\(body\?\.deviceId, 128\)/);
  assert.match(block, /ownerUserIdHint: bounded\(body\?\.ownerUserIdHint, 80\)/);
});

test("TV approval inherits the phone session identity, not an OAuth provider", () => {
  const block = httpRouteBlock("/auth/device-code/authorize", "POST");
  assert.match(block, /authenticateRequest\(ctx, request\)/);
  assert.match(block, /getUserDocId/);
  assert.match(block, /authorizeDeviceCode/);
  assert.doesNotMatch(block, /github|gitlab|google|microsoft|apple/i);
});

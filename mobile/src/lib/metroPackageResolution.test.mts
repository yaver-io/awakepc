import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

test("Metro keeps isomorphic-git on its portable ESM entries", () => {
  const config = require("../../metro.config.js");
  const requested: string[] = [];
  const context = {
    resolveRequest(_context: unknown, moduleName: string) {
      requested.push(moduleName);
      return { filePath: moduleName, type: "sourceFile" };
    },
  };

  config.resolver.resolveRequest(context, "isomorphic-git", "ios");
  config.resolver.resolveRequest(context, "isomorphic-git/http/web", "ios");

  const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  assert.deepEqual(requested, [
    path.join(mobileRoot, "node_modules", "isomorphic-git", "index.js"),
    path.join(mobileRoot, "node_modules", "isomorphic-git", "http", "web", "index.js"),
  ]);
});

test("every image registers in Expo's one asset list, also when our own code requires it", () => {
  const config = require("../../metro.config.js");
  const origins: string[] = [];
  const context = {
    originModulePath: "/app/mobile/assets/icon.png",
    resolveRequest(asked: { originModulePath: string }, moduleName: string) {
      origins.push(asked.originModulePath);
      return { filePath: moduleName, type: "sourceFile" };
    },
  };
  config.resolver.resolveRequest(context, "@react-native/assets-registry/registry", "ios");
  config.resolver.resolveRequest(context, "./other", "ios");
  assert.match(origins[0], /[\\/]node_modules[\\/]react-native[\\/]/);
  assert.equal(origins[1], context.originModulePath);
});

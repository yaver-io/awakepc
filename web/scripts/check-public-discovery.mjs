import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");
const requireText = (source, expected, label) => {
  if (!source.includes(expected)) {
    throw new Error(label + " is missing: " + expected);
  }
};

const sitemap = read("app/sitemap.ts");
for (const route of ["/download", "/about"]) {
  requireText(sitemap, route, "sitemap");
}

const robots = read("public/robots.txt");
for (const agent of ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User"]) {
  requireText(robots, agent, "robots policy");
}
for (const path of ["/api/", "/auth/"]) {
  requireText(robots, path, "private crawler exclusions");
}

const llms = read("public/llms.txt");
requireText(llms, "see and control a PC from your phone", "llms.txt category");
requireText(llms, "https://github.com/yaver-io/awakepc", "llms.txt repository authority");
requireText(llms, "https://yaver.io/about", "llms.txt company page");

console.log("AwakePC public discovery metadata is internally consistent.");

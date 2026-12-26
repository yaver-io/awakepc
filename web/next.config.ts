import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

if (process.env.NODE_ENV === "development") {
  initOpenNextCloudflareForDev();
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Don't 308 `/foo/` → `/foo`: the box proxy under /d/<id>/ passes
  // paths through unchanged (it goes when guest access moves to grants).
  skipTrailingSlashRedirect: true,
  // Apple App Site Association lives under /.well-known/ but the
  // dotted segment can't be a folder in app/. Rewrite the canonical
  // URL to a regular route handler that returns the JSON with the
  // application/json content-type Apple requires.
  async rewrites() {
    return [
      {
        source: "/.well-known/apple-app-site-association",
        destination: "/api/apple-app-site-association",
      },
    ];
  },
};

export default nextConfig;

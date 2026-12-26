/**
 * The product was called Yaver and lived on yaver.io. A person who opens an old page is sent to the
 * same page on awakepc.com. Everything a program calls stays answered on yaver.io, because:
 *  - a redirect to another site makes apps drop their sign-in header (/api, /d);
 *  - desktop apps installed before the new name refuse to open any other site;
 *  - Apple and Google read /.well-known without following redirects.
 * The sign-in return address is handled in its own route (signInSite below).
 */
export const NEW_SITE = "https://awakepc.com";
export const OLD_SITE = "https://yaver.io";

type Ask = { url: string; host: string | null; method: string; accept: string | null; userAgent: string | null };

export function hostName(host: string | null): string {
  return (host ?? "").toLowerCase().replace(/:\d+$/, "");
}

export function isOldSite(host: string | null): boolean {
  const name = hostName(host);
  return name === "yaver.io" || name === "www.yaver.io";
}

const isOldDesktopApp = (userAgent: string | null) => /\bElectron\//.test(userAgent ?? "");
const PROGRAM_PATHS = ["/api/", "/d/", "/.well-known/", "/_next/"];

export function newAddress(ask: Ask): string | null {
  const old = new URL(ask.url);
  if (hostName(ask.host ?? old.host) === "www.awakepc.com") return build(old);
  if (!isOldSite(ask.host ?? old.host)) return null;
  if (ask.method !== "GET" && ask.method !== "HEAD") return null;
  if (isOldDesktopApp(ask.userAgent)) return null;
  if (PROGRAM_PATHS.some((p) => old.pathname.startsWith(p))) return null;
  if (!(ask.accept ?? "").includes("text/html")) return null;
  return build(old, old.pathname === "/");
}

function build(old: URL, sayIt = false): string {
  const url = new URL(NEW_SITE);
  url.pathname = old.pathname.replace(/^[/\\]+/, "/");
  url.search = old.search;
  if (sayIt) url.searchParams.set("from", "yaver");
  return url.toString();
}

/** Remembered in the signed sign-in state: only the old desktop app has to finish on yaver.io. */
export function startedOnOldSite(host: string | null, userAgent: string | null): boolean {
  return isOldSite(host) && isOldDesktopApp(userAgent);
}

/**
 * Providers still answer on yaver.io. Returns where to pass the answer on (307 keeps Apple's POST
 * body), or null when this site is the right one to finish on.
 */
export function passSignInOn(rawUrl: string, host: string | null, finishOnOldSite: boolean): string | null {
  if (!isOldSite(host) || finishOnOldSite) return null;
  return build(new URL(rawUrl));
}

// Sign in here with a phone that is already signed in: this page shows a QR
// code, the AwakePC app scans it and asks for Face ID or the fingerprint, and
// this page gets its own sign-in. The same waiting code as the TVs use
// (backend/convex/deviceCode.ts).
//
// The code for the phone is in the picture. The other half, `deviceCode`, is
// what fetches the sign-in, so it stays in this page and is never shown.
//
// Pure parts, no imports: tested by lib/phoneSignIn.test.ts.

export type PhoneCode = { userCode: string; deviceCode: string; expiresAt: number };
export type PhoneAnswer = { kind: "waiting" } | { kind: "expired" } | { kind: "signed-in"; token: string };

/** How often an open page asks. A hidden page does not ask at all. */
export const ASK_EVERY_MS = 3000;

/** The address in the picture. The app opens it, and so does any phone's camera. */
export function phoneApproveUrl(userCode: string): string {
  return `https://awakepc.com/auth/device?code=${encodeURIComponent(userCode)}`;
}

/** A user code exactly as the server makes them, or "". */
export function userCodeOf(raw: unknown): string {
  return typeof raw === "string" && /^[A-Z]{4}-[0-9]{4}$/.test(raw) ? raw : "";
}

/** What the phone shows before it approves: the browser and the kind of computer. */
export function thisComputer(userAgent: string): string {
  const system = /iPhone|iPad/.test(userAgent) ? "iPhone or iPad" : /Android/.test(userAgent) ? "Android"
    : /Windows/.test(userAgent) ? "Windows" : /Mac OS X|Macintosh/.test(userAgent) ? "Mac"
    : /CrOS/.test(userAgent) ? "Chromebook" : /Linux/.test(userAgent) ? "Linux" : "a computer";
  const program = inDesktopApp(userAgent) ? "AwakePC" : /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox"
    : /OPR\//.test(userAgent) ? "Opera" : /Chrome\//.test(userAgent) ? "Chrome" : /Safari\//.test(userAgent) ? "Safari" : "A browser";
  return `${program} on ${system}`;
}

/** The AwakePC program for Windows, Mac and Linux shows this same page. */
export function inDesktopApp(userAgent: string): boolean {
  return /\bElectron\//.test(userAgent);
}

/** Reads the server's answer to "has the phone approved?". */
export function phoneAnswer(body: unknown, expiresAt: number, now: number): PhoneAnswer {
  const b = (body ?? {}) as { status?: unknown; token?: unknown };
  if (b.status === "authorized" && typeof b.token === "string" && b.token) return { kind: "signed-in", token: b.token };
  // "authorized" without a sign-in: it was already fetched once. Start again.
  if (b.status === "authorized" || b.status === "expired" || now >= expiresAt) return { kind: "expired" };
  return { kind: "waiting" };
}

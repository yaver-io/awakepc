import { httpRouter } from "convex/server";
import { v } from "convex/values";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import type { SessionScope } from "./auth";
import { sha256Hex } from "./auth";
import { usableIceServers } from "./boxPolicy";
import { inheritedScope, mayApproveDeviceCode, relayCallerGate, serverSecretGate, UNPROVEN_RELAY_ESCAPE_ENV, UNSET_SECRET_ESCAPE_ENV, type NarrowScope } from "./ownership";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { isOwner } from "./ownerAllowlist";
import { decryptStoredOidcSecret } from "./admin";
import { emailPasswordAuthEnabled, emailPasswordEmailAllowed, hashPassword, verifyPassword } from "./authPasswordPolicy";
import { clientIpFromRequest } from "./rateLimiter";
import { rawSecretFieldsInSettings, settingsWithoutSecrets } from "./settingsSecretPolicy";

// Apple Sign-In identity-token verification (audit 2026-07-13). JWKS is fetched
// + cached by jose. Audience = the native app bundle id; override via env if the
// bundle id changes so this never needs a code edit to stay correct.
const APPLE_JWKS = createRemoteJWKSet(
  new URL("https://appleid.apple.com/auth/keys"),
);
const APPLE_NATIVE_AUDIENCE = process.env.APPLE_NATIVE_AUDIENCE || "io.yaver.mobile";

const http = httpRouter();

// ── Helpers ──────────────────────────────────────────────────────────

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      // Vary: Authorization — the anonymous and signed-in answers share a URL.
      //
      // GET /config returns the SAME url to everyone but a DIFFERENT body: an
      // anonymous caller gets the public relay list, a signed-in caller gets the
      // same list with their per-user relay password attached. Without this
      // header a cache is entitled to serve the anonymous copy to an
      // authenticated request — and it did.
      //
      // Measured 2026-08-01. Fetching /config with a bearer token returned relay
      // servers with NO password, byte-identical to the anonymous response; the
      // identical same fetch with `cache: "no-store"` returned the password
      // (48 chars). The browser had a password-less copy cached under that URL.
      //
      // The user-visible shape was three layers away from the cause: every relay
      // dial answered 401 relay_password_missing, the dashboard rendered
      // "Relay refused: account relay password missing or stale", and its remedy
      // said "sign in again" — which CANNOT work, because signing in re-fetches
      // the same cached response. Two machines were unreachable from the web for
      // days behind that, while a third stayed usable only because it had a
      // direct LAN path that never touches the relay.
      //
      // Set on the shared helper rather than on /config alone: every endpoint
      // here varies its body by Authorization, so any of them can be poisoned
      // the same way. Declaring a Vary on the few responses that do not depend
      // on the header costs nothing.
      Vary: "Authorization",
    },
  });
}

function errorResponse(message: string, status = 400, code?: string): Response {
  return jsonResponse(code ? { error: message, code } : { error: message }, status);
}

/**
 * AwakePC's code-entry failures are thrown as bare sentinels inside mutations
 * (`throw new Error("INVALID_CODE")` in deviceCode.ts / totp.ts) and read back
 * here, in an httpAction, after crossing a Convex boundary — and the boundary
 * DECORATES the message. What arrives is not "INVALID_CODE" but roughly:
 *
 *     [CONVEX M(deviceCode:authorizeDeviceCode)] [Request ID: …] Server Error
 *     Uncaught Error: INVALID_CODE
 *         at handler (../convex/deviceCode.ts:319:13)
 *
 * so every `e.message === "INVALID_CODE"` comparison was false, and every wrong
 * code in the product fell through to its catch-all. Measured against prod
 * 2026-08-01, signed in, POST /auth/device-code/authorize with a mistyped code:
 *
 *     500 {"error":"Failed to authorize"}
 *
 * A server error for a typo — on the one path an unreachable box is rescued
 * through. The specific, actionable answers existed at BOTH ends (this file
 * mapped four sentinels to 404/410/409/429; DeviceCodeClient.tsx rendered a
 * distinct sentence for each) and neither could ever run. It hit five sites:
 * device-code authorize, TOTP enable, TOTP disable, and TOTP login.
 *
 * Substring, not equality, because it is correct for BOTH the bare sentinel and
 * the decorated form — so this keeps working whichever way the boundary behaves
 * in a future Convex release, rather than silently reverting to 500s.
 */
const CODE_ENTRY_SENTINELS = [
  "INVALID_CODE",
  "CODE_EXPIRED",
  "CODE_ALREADY_USED",
  "TOO_MANY_ATTEMPTS",
  "INVALID_PENDING",
  "PENDING_EXPIRED",
  // LAN approval (2026-08-13): the beacon nonce looked up nothing live.
  "INVALID_NONCE",
  // Account linking / merge threw the same way and drifted the same way: a bad
  // link token answered 400 with a decorated stack instead of 410.
  "INVALID_LINK_TOKEN",
  "TARGET_USER_NOT_FOUND",
  "IDENTITY_ALREADY_LINKED",
  // Mutations that reject an unauthenticated caller throw this bare string, so
  // it lost its 401 to the same boundary and surfaced as a 400.
  "Unauthorized",
] as const;

type CodeEntrySentinel = (typeof CODE_ENTRY_SENTINELS)[number];

function thrownSentinel(e: unknown): CodeEntrySentinel | null {
  const raw = String((e as { message?: unknown } | null)?.message ?? e ?? "");
  for (const s of CODE_ENTRY_SENTINELS) {
    if (raw.includes(s)) return s;
  }
  return null;
}

/** The machine-readable code that rides beside the sentence, so surfaces key off
 *  a stable token instead of an HTTP status or a regex over prose. Clients that
 *  match on status keep working; clients that match on this cannot drift. */
function sentinelCode(s: CodeEntrySentinel): string {
  return s.toLowerCase();
}

function errorMessageIncludes(err: any, code: string): boolean {
  return String(err?.message || "").includes(code);
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") return false;
  return fallback;
}

function requireEmailPasswordAuthEnabled(): Response | null {
  if (emailPasswordAuthEnabled()) return null;
  return errorResponse("Email/password sign-in is disabled on this deployment", 403);
}

function requireEmailPasswordEmailAllowed(email: unknown): Response | null {
  if (emailPasswordEmailAllowed(email)) return null;
  return errorResponse("Email/password sign-in is not enabled for this email", 403);
}

/** Extract Bearer token from Authorization header, hash it, and validate. */
async function authenticateRequest(
  ctx: { runQuery: (query: any, args: any) => Promise<any> },
  request: Request
): Promise<{
  userDocId: string;
  userId: string;
  email: string;
  fullName: string;
  provider: string;
  avatarUrl?: string;
  surveyCompleted: boolean;
  emailVerified: boolean;
  isOwner: boolean;
  /** Auth scope. Non-full scopes are route-limited surface tokens and are
   *  denied on account-level + spend routes. */
  scope: SessionScope;
} | null> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;

  const token = authHeader.slice(7);
  const tokenHash = await sha256Hex(token);

  const result = await ctx.runQuery(api.auth.validateSession, { tokenHash });
  if (!result) return null;
  return {
    userDocId: String(result.userDocId),
    userId: result.userId,
    email: result.email,
    fullName: result.fullName,
    provider: result.provider,
    avatarUrl: result.avatarUrl,
    // Forward survey state so /auth/validate's response includes it.
    // Without this, mobile's AuthContext sees surveyCompleted=false on
    // every cold start and falls back to /survey — and any hiccup on
    // that fallback (5s timeout, transient 5xx) silently shows the
    // onboarding form to a returning user.
    surveyCompleted: !!result.surveyCompleted,
    // emailVerified gates the "Add OAuth provider via email match" flow
    // and powers Settings UI banners. OAuth-signup users are verified
    // by construction; email + passkey signups start unverified and
    // graduate via /auth/verify-email/confirm.
    emailVerified: result.emailVerified === true,
    // Owner flag drives owner-only hardware-cell visibility on every client
    // (web/mobile/daemon) without shipping any owner identity to the client.
    isOwner: (result as { isOwner?: boolean }).isOwner === true,
    scope: normalizeSessionScope((result as { scope?: string }).scope),
  };
}

function normalizeSessionScope(scope: string | undefined): SessionScope {
  switch (scope) {
    case "machine":
    case "tv":
    case "watch":
    case "vision":
    case "spatial":
      return scope;
    default:
      return "full";
  }
}

/**
 * requireFullScope — deny a MACHINE-scoped token (a managed box's session) on
 * account-level / spend routes. A rooted box holds a full-owner *bearer* today;
 * this collapses its blast radius: the box can heartbeat + run its own tasks,
 * but it can NEVER provision, spend, or park/wake machines from the billing API.
 * Returns an error Response to return early, or null to proceed.
 */
function requireFullScope(
  auth: { scope: SessionScope },
): Response | null {
  if (auth.scope !== "full") {
    return errorResponse(scopedSessionDeniedMessage(auth.scope), 403);
  }
  return null;
}

export function scopedSessionDeniedMessage(scope: SessionScope): string {
  if (scope === "machine") return machineScopeDeniedMessage();
  return `${scopeLabel(scope)}-scoped tokens cannot perform account-level operations. Open AwakePC on your phone or desktop to continue.`;
}

export function machineScopeDeniedMessage(): string {
  return "This token is machine-scoped and cannot perform account-level operations.";
}

function scopeLabel(scope: SessionScope): string {
  switch (scope) {
    case "tv": return "TV";
    case "watch": return "Watch";
    case "vision": return "Vision";
    case "spatial": return "Spatial";
    case "machine": return "Machine";
    default: return "Full";
  }
}

/**
 * requireServerSecret — gate the server-to-server auth-provisioning routes
 * (`/auth/create-session`, `/auth/upsert-user`, `/auth/totp/create-pending`).
 * These are called by the web OAuth callback AFTER it has verified the provider
 * assertion; they trust a body-supplied `userId`/`email`, so without this gate
 * anyone who knows the deployment URL can mint a session or upsert-identity for
 * an arbitrary user (full account takeover — audit C1/C2/C7).
 *
 * The caller proves it is our own web backend by presenting the shared secret
 * `CONVEX_INTERNAL_SECRET` in the `X-Internal-Secret` header. Compared via SHA-256
 * hex (constant-length, constant-time) so neither the value nor its length leaks.
 *
 * FAIL CLOSED (ownership.ts, serverSecretGate). When `CONVEX_INTERNAL_SECRET`
 * is not set these routes answer 503 and name the setting. They used to let
 * every caller through, so one missing setting opened sign-in as any user.
 * For a transition the owner can set `YAVER_ALLOW_UNSET_INTERNAL_SECRET=1`
 * on the backend: the routes then run with no secret and log every call.
 */
async function requireServerSecret(request: Request): Promise<Response | null> {
  const expected = process.env.CONVEX_INTERNAL_SECRET || "";
  const provided = request.headers.get("X-Internal-Secret") || "";
  const [a, b] = await Promise.all([sha256Hex(provided), sha256Hex(expected)]);
  const gate = serverSecretGate({ secretSet: expected !== "", headerMatches: expected !== "" && a === b, escape: process.env[UNSET_SECRET_ESCAPE_ENV] });
  if (gate === "allow") return null;
  const path = new URL(request.url).pathname;
  if (gate === "allow_unsafe") {
    console.error(`[SECURITY] ${path} ran WITHOUT a server secret: CONVEX_INTERNAL_SECRET is not set and ${UNSET_SECRET_ESCAPE_ENV}=1. Anyone can sign in as any user. Set CONVEX_INTERNAL_SECRET on the backend and on the web deploy, then remove ${UNSET_SECRET_ESCAPE_ENV}.`);
    return null;
  }
  if (gate === "unconfigured") {
    console.error(`[SECURITY] ${path} refused: CONVEX_INTERNAL_SECRET is not set on the backend. Sign-in through the web server is off until it is set (same value on the web deploy).`);
    return errorResponse("Sign-in is not configured on this server: CONVEX_INTERNAL_SECRET is not set on the backend.", 503, "SERVER_SECRET_NOT_CONFIGURED");
  }
  return errorResponse("Forbidden", 403);
}

async function createSessionToken(
  ctx: { runMutation: (m: any, args: any) => Promise<any> },
  userId: any,
  deviceId?: string,
  // The scope of the token that asked for this one (ownership.ts,
  // inheritedScope). Omitted = a full sign-in.
  scope?: NarrowScope,
) {
  const tokenBytes = new Uint8Array(32);
  crypto.getRandomValues(tokenBytes);
  const token = Array.from(tokenBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const tokenHash = await sha256Hex(token);
  const expiresAt = Date.now() + 365 * 24 * 60 * 60 * 1000;
  await ctx.runMutation(internal.auth.createSession, { tokenHash, userId, deviceId, expiresAt, ...(scope ? { scope } : {}) });
  return token;
}

// Best-effort per-instance login throttling. Convex may run multiple action
// instances, but this still blocks rapid password spraying against a hot shard.
type LoginAttempt = {
  failures: number;
  resetAt: number;
  lockedUntil: number;
};

const loginAttempts = new Map<string, LoginAttempt>();
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

function clientIp(request: Request): string {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf) return cf.trim();
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return request.headers.get("X-Real-IP")?.trim() || "unknown";
}

function loginAttemptKey(request: Request, email: string): string {
  return `${email.toLowerCase().trim()}|${clientIp(request)}`;
}

function loginLocked(key: string): boolean {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  const now = Date.now();
  if (entry.lockedUntil > now) return true;
  if (entry.resetAt <= now) loginAttempts.delete(key);
  return false;
}

function recordLoginFailure(key: string) {
  const now = Date.now();
  const current = loginAttempts.get(key);
  const entry: LoginAttempt = current && current.resetAt > now
    ? current
    : { failures: 0, resetAt: now + LOGIN_FAILURE_WINDOW_MS, lockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= LOGIN_MAX_FAILURES) {
    entry.lockedUntil = now + LOGIN_LOCK_MS;
  }
  loginAttempts.set(key, entry);
}

function clearLoginFailures(key: string) {
  loginAttempts.delete(key);
}

// ── CORS Preflight for Auth Endpoints ───────────────────────────────
// Browsers send OPTIONS preflight when requests include Authorization headers.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Cache-Control",
  "Access-Control-Max-Age": "86400",
};

function corsPreflightResponse(): Response {
  return new Response(null, { status: 204, headers: corsHeaders });
}

for (const path of [
  "/auth/config", "/auth/validate", "/auth/signup", "/auth/login", "/auth/refresh", "/auth/logout",
  "/auth/update-profile", "/auth/delete-account", "/auth/forgot-password", "/auth/reset-password",
  "/auth/change-password", "/auth/set-password", "/auth/verify-totp", "/auth/providers",
  "/auth/oauth-link/start", "/auth/oauth-link/complete", "/auth/test/oauth-signin",
  "/auth/device-code/authorize", "/auth/device-code/broker", "/auth/device-code/poll",
  "/auth/device-code/claim", "/auth/device-code/events", "/auth/device-code/pending",
  "/auth/passkey/register/start", "/auth/passkey/register/finish", "/auth/passkey/login/start",
  "/auth/passkey/login/finish", "/auth/passkey/signup/start", "/auth/passkey/signup/finish",
  "/auth/passkey/list", "/auth/passkey/remove", "/auth/passkey/check", "/auth/email-providers",
  "/auth/verify-email/request", "/auth/verify-email/confirm", "/devices/list",
  "/devices/owner-by-hardware", "/devices/pending-list", "/devices/pending-claim",
  "/devices/alias", "/devices/request-update", "/devices/claim-update", "/config", "/settings",
  "/agent-rescue/queue", "/agent-rescue/list",
]) {
  http.route({
    path,
    method: "OPTIONS",
    handler: httpAction(async () => corsPreflightResponse()),
  });
}

// ── Email/Password Auth Endpoints ───────────────────────────────────

/** GET /auth/config — public auth capability flags for every surface. */
http.route({
  path: "/auth/config",
  method: "GET",
  handler: httpAction(async () => {
    return jsonResponse({
      emailPasswordEnabled: emailPasswordAuthEnabled(),
      emailPasswordRequiresAllowlist: true,
      passwordMinLength: 8,
      passwordStorage: "pbkdf2-sha256:100000",
    });
  }),
});

/** POST /auth/signup — Email/password signup. */
http.route({
  path: "/auth/signup",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const body = await request.json();
    const { email, fullName, password } = body;

    if (!email || !fullName || !password) {
      return errorResponse("Missing required fields", 400);
    }
    const notAllowed = requireEmailPasswordEmailAllowed(email);
    if (notAllowed) return notAllowed;
    if (password.length < 8) {
      return errorResponse("Password must be at least 8 characters", 400);
    }

    const passwordHash = await hashPassword(password);

    let userId;
    try {
      userId = await ctx.runMutation(internal.auth.createEmailUser, {
        email: email.toLowerCase().trim(),
        fullName: fullName.trim(),
        passwordHash,
      });
    } catch (e: any) {
      if (e.message?.includes("EMAIL_EXISTS")) {
        return errorResponse("An account with this email already exists", 409);
      }
      return errorResponse("Signup failed", 500);
    }

    const token = await createSessionToken(ctx, userId);
    // userId returned to the client is the public userId string (stable,
    // shareable). Keep userDocId in its own field for back-compat.
    const publicUser = await ctx.runQuery(internal.auth.getUserPublicProfile, { userDocId: userId });
    return jsonResponse({
      token,
      userId: publicUser?.userId ?? String(userId),
      userDocId: String(userId),
    });
  }),
});

/** POST /auth/login — Email/password login. */
http.route({
  path: "/auth/login",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const body = await request.json();
    const { email, password } = body;

    if (!email || !password) {
      return errorResponse("Missing email or password", 400);
    }

    const normEmail = email.toLowerCase().trim();
    const notAllowed = requireEmailPasswordEmailAllowed(normEmail);
    if (notAllowed) return notAllowed;
    const attemptKey = loginAttemptKey(request, normEmail);
    if (loginLocked(attemptKey)) {
      return errorResponse("Too many failed attempts. Try again later.", 429);
    }

    const user = await ctx.runQuery(internal.auth.lookupEmailUser, {
      email: normEmail,
    });

    if (!user || !user.passwordHash) {
      recordLoginFailure(attemptKey);
      return errorResponse("Invalid email or password", 401);
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      recordLoginFailure(attemptKey);
      return errorResponse("Invalid email or password", 401);
    }
    clearLoginFailures(attemptKey);

    // Check if 2FA is enabled
    const fullUser = await ctx.runQuery(internal.auth.getUserWithTotp, { userId: user._id });
    if (fullUser?.totpEnabled) {
      const { pendingToken } = await ctx.runMutation(internal.totp.createPendingAuth, { userId: user._id });
      return jsonResponse({ requires2fa: true, pendingToken });
    }

    const token = await createSessionToken(ctx, user._id);
    return jsonResponse({ token, userId: user.userId });
  }),
});

// ── Passkey (WebAuthn) Endpoints ───────────────────────────────────
// Strictly additive to the existing email/OAuth flows. The four
// routes below mint the same session token /auth/login does, so all
// downstream auth (validate/refresh/etc.) is unchanged. Origin is
// validated inside the action against an allowlist.

/** POST /auth/passkey/register/start — signed-in user begins enrollment. */
http.route({
  path: "/auth/passkey/register/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const session = await authenticateRequest(ctx, request);
    if (!session) return errorResponse("Unauthorized", 401);
    const body = await request.json().catch(() => ({} as any));
    const origin = request.headers.get("Origin") || "";
    try {
      const options = await ctx.runAction(internal.passkeys.registerStart, {
        userDocId: session.userDocId as any,
        origin,
        deviceLabel: typeof body?.deviceLabel === "string" ? body.deviceLabel : undefined,
      });
      return jsonResponse({ options });
    } catch (e: any) {
      return errorResponse(e?.message || "registerStart failed", 400);
    }
  }),
});

/** POST /auth/passkey/register/finish — signed-in user completes enrollment. */
http.route({
  path: "/auth/passkey/register/finish",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const session = await authenticateRequest(ctx, request);
    if (!session) return errorResponse("Unauthorized", 401);
    const body = await request.json().catch(() => ({} as any));
    if (!body?.response) return errorResponse("Missing response", 400);
    const origin = request.headers.get("Origin") || "";
    try {
      const result = await ctx.runAction(internal.passkeys.registerFinish, {
        userDocId: session.userDocId as any,
        origin,
        response: body.response,
        deviceLabel: typeof body?.deviceLabel === "string" ? body.deviceLabel : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      return errorResponse(e?.message || "registerFinish failed", 400);
    }
  }),
});

/** POST /auth/passkey/signup/start — anonymous; brand-new email + display name.
 *  Returns either { ok:true, options } or { ok:false, error, hasPasskey } so
 *  the client can route email-already-registered users to sign-in instead. */
http.route({
  path: "/auth/passkey/signup/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({} as any));
    const email = String(body?.email || "").trim();
    const fullName = String(body?.fullName || "").trim();
    if (!email) return errorResponse("Missing email", 400);
    const origin = request.headers.get("Origin") || "";
    try {
      const result = await ctx.runAction(api.passkeys.signupStart, {
        origin,
        email,
        fullName,
      });
      return jsonResponse(result);
    } catch (e: any) {
      return errorResponse(e?.message || "signupStart failed", 400);
    }
  }),
});

/** POST /auth/passkey/signup/finish — anonymous; mints session for the new user. */
http.route({
  path: "/auth/passkey/signup/finish",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({} as any));
    if (!body?.response) return errorResponse("Missing response", 400);
    const email = String(body?.email || "").trim();
    const fullName = String(body?.fullName || "").trim();
    if (!email) return errorResponse("Missing email", 400);
    const origin = request.headers.get("Origin") || "";
    try {
      const result = await ctx.runAction(api.passkeys.signupFinish, {
        origin,
        email,
        fullName,
        response: body.response,
        deviceLabel: body?.deviceLabel,
      });
      return jsonResponse(result);
    } catch (e: any) {
      return errorResponse(e?.message || "signupFinish failed", 400);
    }
  }),
});

/** POST /auth/passkey/login/start — anonymous; returns assertion challenge. */
http.route({
  path: "/auth/passkey/login/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const origin = request.headers.get("Origin") || "";
    try {
      const options = await ctx.runAction(api.passkeys.loginStart, { origin });
      return jsonResponse({ options });
    } catch (e: any) {
      return errorResponse(e?.message || "loginStart failed", 400);
    }
  }),
});

/** POST /auth/passkey/login/finish — anonymous; mints session on success. */
http.route({
  path: "/auth/passkey/login/finish",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({} as any));
    if (!body?.response) return errorResponse("Missing response", 400);
    const origin = request.headers.get("Origin") || "";
    try {
      const result = await ctx.runAction(api.passkeys.loginFinish, {
        origin,
        response: body.response,
      });
      return jsonResponse(result);
    } catch (e: any) {
      return errorResponse(e?.message || "loginFinish failed", 401);
    }
  }),
});

/**
 * GET /auth/email-providers?email=X — anonymous lookup of which sign-in
 * methods are already attached to an email address. Used by mobile / web
 * after a signup collision (EMAIL_EXISTS) so the UI can route the user
 * to "Continue with Apple to link" instead of dead-ending at the error.
 *
 * Returns the same shape regardless of whether the email exists, so
 * timing differences are minimal and an attacker can't enumerate by
 * response shape. Existence + provider hints DO leak — same signal as
 * /auth/login wrong-password vs unknown-user, which is unavoidable.
 */
http.route({
  path: "/auth/email-providers",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) {
      return jsonResponse({
        exists: false,
        providers: [] as string[],
        hasPasskey: false,
        emailPasswordEnabled: false,
      });
    }
    const url = new URL(request.url);
    const email = (url.searchParams.get("email") || "").trim().toLowerCase();
    const notAllowed = requireEmailPasswordEmailAllowed(email);
    if (notAllowed) {
      return jsonResponse({
        exists: false,
        providers: [] as string[],
        hasPasskey: false,
        emailPasswordEnabled: true,
      });
    }
    const data = await ctx.runQuery(internal.auth.lookupExistingProvidersByEmail, { email });
    return jsonResponse({ ...data, emailPasswordEnabled: true });
  }),
});

/**
 * POST /auth/verify-email/request — authenticated user asks for a
 * fresh verification email (re-send path or post-signup banner).
 */
http.route({
  path: "/auth/verify-email/request",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    try {
      const result = await ctx.runMutation(api.auth.requestEmailVerification, { tokenHash });
      return jsonResponse(result);
    } catch (e: any) {
      if (thrownSentinel(e) === "Unauthorized") return errorResponse("Unauthorized", 401, "unauthorized");
      return errorResponse("Could not request verification email", 400);
    }
  }),
});

/**
 * POST /auth/verify-email/confirm — anonymous: consume the token from
 * the email link, flip users.emailVerified=true. Body: { token }.
 */
http.route({
  path: "/auth/verify-email/confirm",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({} as any));
    const token = String(body?.token || "");
    if (!token) return errorResponse("token required", 400);
    const result = await ctx.runMutation(api.auth.confirmEmailVerification, { token });
    return jsonResponse(result);
  }),
});

/**
 * GET /auth/passkey/check?email=X — anonymous preflight.
 *
 * iOS returns ASAuthorizationError.canceled (1001) for BOTH "user
 * dismissed the sheet" and "no credentials found for this rpId" — the
 * sheet never appears in the no-credentials case. Without a preflight
 * the mobile UI looks dead: tap → spinner → silent revert.
 *
 * Mobile calls this with the email the user typed so it can decide
 * whether to invoke the platform sheet at all. Returns:
 *   { hasPasskey: true,  emailRegistered: true  }  — passkey available
 *   { hasPasskey: false, emailRegistered: true  }  — OAuth/email user
 *                                                    needs to enroll first
 *   { hasPasskey: false, emailRegistered: false }  — brand-new email
 *
 * Reveals "this email is registered" to anonymous callers — but
 * /auth/passkey/signup/start and /auth/login already leak the same
 * signal (EMAIL_EXISTS / wrong-password), so net new surface is zero.
 */
http.route({
  path: "/auth/passkey/check",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const email = (url.searchParams.get("email") || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return jsonResponse({ hasPasskey: false, emailRegistered: false });
    }
    const result = await ctx.runQuery(internal.passkeysDb.emailAvailable, { email });
    return jsonResponse({
      hasPasskey: result.available === false && result.hasPasskey === true,
      emailRegistered: result.available === false,
    });
  }),
});

/** GET /auth/passkey/list — signed-in user lists their passkeys. */
http.route({
  path: "/auth/passkey/list",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const session = await authenticateRequest(ctx, request);
    if (!session) return errorResponse("Unauthorized", 401);
    const rows = await ctx.runQuery(internal.passkeysDb.listForUser, {
      userId: session.userDocId as any,
    });
    return jsonResponse({ passkeys: rows });
  }),
});

/** POST /auth/passkey/remove — signed-in user revokes one of their passkeys. */
http.route({
  path: "/auth/passkey/remove",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const session = await authenticateRequest(ctx, request);
    if (!session) return errorResponse("Unauthorized", 401);
    const body = await request.json().catch(() => ({} as any));
    const credentialId = String(body?.credentialId || "").trim();
    if (!credentialId) return errorResponse("Missing credentialId", 400);
    try {
      const result = await ctx.runMutation(internal.passkeysDb.removeCredential, {
        userId: session.userDocId as any,
        credentialId,
      });
      return jsonResponse(result);
    } catch (e: any) {
      return errorResponse(e?.message || "remove failed", 400);
    }
  }),
});

// ── Password Reset Endpoints ────────────────────────────────────────

/** POST /auth/forgot-password — Request a password reset email. */
http.route({
  path: "/auth/forgot-password",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const body = await request.json();
    const { email } = body;

    if (!email) return errorResponse("Email is required", 400);
    const notAllowed = requireEmailPasswordEmailAllowed(email);
    if (notAllowed) return notAllowed;

    // Generate a random reset token
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const rawToken = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const tokenHash = await sha256Hex(rawToken);

    const result = await ctx.runMutation(internal.auth.createPasswordReset, {
      email: email.toLowerCase().trim(),
      tokenHash,
    });

    // Send email only if a valid email user was found and not rate-limited
    if (result.sent) {
      const { passwordResetHtml } = await import("./email");
      const resetUrl = `https://awakepc.com/auth/reset-password?token=${rawToken}`;
      await ctx.scheduler.runAfter(0, internal.email.send, {
        from: "AwakePC <noreply@yaver.io>",
        to: email.toLowerCase().trim(),
        subject: "Reset your AwakePC password",
        html: passwordResetHtml(resetUrl),
      });
    }

    // Always return success — don't reveal whether the email exists
    return jsonResponse({ ok: true });
  }),
});

/** POST /auth/reset-password — Set a new password using a reset token. */
http.route({
  path: "/auth/reset-password",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const body = await request.json();
    const { token, password } = body;

    if (!token || !password) {
      return errorResponse("Token and password are required", 400);
    }
    if (password.length < 8) {
      return errorResponse("Password must be at least 8 characters", 400);
    }

    const tokenHash = await sha256Hex(token);
    const resetTarget = await ctx.runQuery(internal.auth.lookupPasswordResetTarget, { tokenHash });
    if (!resetTarget) return errorResponse("Invalid or expired reset link", 400);
    const notAllowed = requireEmailPasswordEmailAllowed(resetTarget.email);
    if (notAllowed) return notAllowed;
    const newPasswordHash = await hashPassword(password);

    try {
      await ctx.runMutation(internal.auth.resetPassword, {
        tokenHash,
        newPasswordHash,
      });
      return jsonResponse({ ok: true });
    } catch (e: any) {
      const msg = e.message || "";
      if (msg.includes("INVALID_TOKEN")) {
        return errorResponse("Invalid or expired reset link", 400);
      }
      if (msg.includes("TOKEN_USED")) {
        return errorResponse("This reset link has already been used", 400);
      }
      if (msg.includes("TOKEN_EXPIRED")) {
        return errorResponse("This reset link has expired", 400);
      }
      return errorResponse("Password reset failed", 500);
    }
  }),
});

/** POST /auth/change-password — Change password while logged in (email users only). */
http.route({
  path: "/auth/change-password",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const user = await ctx.runQuery(api.auth.validateSession, { tokenHash });
    if (!user) return errorResponse("Unauthorized", 401);

    const body = await request.json();
    const { currentPassword, newPassword } = body;
    const notAllowed = requireEmailPasswordEmailAllowed(user.email);
    if (notAllowed) return notAllowed;

    if (!currentPassword || !newPassword) {
      return errorResponse("Current password and new password are required", 400);
    }
    if (newPassword.length < 8) {
      return errorResponse("New password must be at least 8 characters", 400);
    }

    // Look up the email user to get the password hash
    const emailUser = await ctx.runQuery(internal.auth.lookupEmailUser, { email: user.email });
    if (!emailUser || !emailUser.passwordHash) {
      return errorResponse("Password change is only available for email accounts", 400);
    }

    // Verify current password
    const valid = await verifyPassword(currentPassword, emailUser.passwordHash);
    if (!valid) {
      return errorResponse("Current password is incorrect", 401);
    }

    const newPasswordHash = await hashPassword(newPassword);
    await ctx.runMutation(internal.auth.changePassword, {
      tokenHash,
      newPasswordHash,
    });

    return jsonResponse({ ok: true });
  }),
});

/** POST /auth/set-password — Add first email/password credential to the signed-in account. */
http.route({
  path: "/auth/set-password",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const disabled = requireEmailPasswordAuthEnabled();
    if (disabled) return disabled;
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const user = await ctx.runQuery(api.auth.validateSession, { tokenHash });
    if (!user) return errorResponse("Unauthorized", 401);

    const body = await request.json();
    const { password } = body;
    if (!password) return errorResponse("Password is required", 400);
    if (password.length < 8) return errorResponse("Password must be at least 8 characters", 400);
    if (!user.email) return errorResponse("This account has no email address", 400);
    const notAllowed = requireEmailPasswordEmailAllowed(user.email);
    if (notAllowed) return notAllowed;

    // No 409 on an existing credential any more. It used to send the caller to
    // /auth/change-password, which needs the OLD password — unobtainable for an
    // account created through Apple/Microsoft/Google OAuth, so a signed-in user
    // had no way to change their own password from inside the product. The
    // mutation now treats a replace as a destructive action and gates it on 2FA
    // instead of on prior knowledge; see auth.ts::setOwnPassword.
    const passwordHash = await hashPassword(password);
    try {
      const out = await ctx.runMutation(internal.auth.setOwnPassword, {
        tokenHash,
        passwordHash,
        totp: typeof body?.totp === "string" ? body.totp : undefined,
      });
      return jsonResponse({ ok: true, replaced: (out as any)?.replaced === true });
    } catch (e: any) {
      const msg = e?.message || "";
      if (msg === "Unauthorized") return errorResponse("Unauthorized", 401);
      // Surface the 2FA contract as its own status so a client can prompt for a
      // code instead of showing a generic 400 the user cannot act on.
      if (msg.includes("TOTP_REQUIRED")) {
        return errorResponse("TOTP_REQUIRED: enter your two-factor code to replace an existing password", 428);
      }
      if (msg.includes("INVALID_TOTP")) {
        return errorResponse("INVALID_TOTP: that two-factor code is not valid", 401);
      }
      if (msg.includes("TOTP_MISCONFIGURED")) {
        return errorResponse("TOTP_MISCONFIGURED: two-factor is enabled on this account but has no seed — contact support", 409);
      }
      return errorResponse(msg || "Failed to set password", 400);
    }
  }),
});

// ── Survey Endpoints ────────────────────────────────────────────────

// ── Auth Endpoints (called by Next.js API routes) ────────────────────

/** POST /auth/upsert-user — Create or update a user (called from web server). */
http.route({
  path: "/auth/upsert-user",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await requireServerSecret(request);
    if (denied) return denied;
    const body = await request.json();
    const userId = await ctx.runMutation(internal.auth.createOrUpdateUser, {
      email: body.email,
      fullName: body.fullName,
      provider: body.provider,
      providerId: body.providerId,
      avatarUrl: body.avatarUrl,
    });
    return jsonResponse({ userId });
  }),
});

/** GET /auth/providers — List linked sign-in methods for current account. */
http.route({
  path: "/auth/providers",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const identities = await ctx.runQuery(api.auth.listAuthIdentities, { tokenHash });
    if (identities === null) return errorResponse("Unauthorized", 401);
    return jsonResponse({ identities });
  }),
});

/** POST /auth/oauth-link/start — Start linking another OAuth provider to this account. */
http.route({
  path: "/auth/oauth-link/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    if (!body.provider) return errorResponse("provider required", 400);
    try {
      const result = await ctx.runMutation(api.auth.createOAuthLinkIntent, {
        tokenHash,
        provider: body.provider,
        client: body.client || "web",
        returnTo: body.returnTo || undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      if (thrownSentinel(e) === "Unauthorized") return errorResponse("Unauthorized", 401, "unauthorized");
      return errorResponse("Failed to start OAuth linking", 400);
    }
  }),
});

/** POST /auth/oauth-link/complete — Complete provider linking/merge using a one-time intent token. */
http.route({
  path: "/auth/oauth-link/complete",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await requireServerSecret(request);
    if (denied) return denied;
    const body = await request.json().catch(() => ({}));
    if (!body.linkToken || !body.provider || !body.providerId || !body.email) {
      return errorResponse("linkToken, provider, providerId, email required", 400);
    }
    try {
      const result = await ctx.runMutation(internal.auth.completeOAuthLink, {
        linkToken: body.linkToken,
        provider: body.provider,
        providerId: body.providerId,
        email: body.email,
        fullName: body.fullName || "",
        avatarUrl: body.avatarUrl || undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      const s = thrownSentinel(e);
      if (s === "INVALID_LINK_TOKEN") return errorResponse("Invalid or expired link token", 410, sentinelCode(s));
      if (s === "TARGET_USER_NOT_FOUND") return errorResponse("Target user not found", 404, sentinelCode(s));
      if (s === "IDENTITY_ALREADY_LINKED") return errorResponse("Identity already linked to another account", 409, sentinelCode(s));
      return errorResponse("Failed to complete OAuth linking", 400);
    }
  }),
});

/** DELETE /auth/oauth-link/:provider — Unlink an OAuth provider from the current account. */
http.route({
  pathPrefix: "/auth/oauth-link/",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const url = new URL(request.url);
    const provider = url.pathname.replace(/^.*\/auth\/oauth-link\//, "").trim();
    if (!provider || !["google", "microsoft", "apple", "github", "gitlab", "email"].includes(provider)) {
      return errorResponse("unknown provider", 400);
    }
    const body = await request.json().catch(() => ({}));
    try {
      const result = await ctx.runMutation(api.auth.unlinkAuthIdentity, {
        tokenHash,
        provider: provider as "google" | "microsoft" | "apple" | "github" | "gitlab" | "email",
        totpCode: typeof body?.totpCode === "string" ? body.totpCode : undefined,
      });
      if (!result.ok) {
        return errorResponse(result.reason || "not linked", 404);
      }
      return jsonResponse(result);
    } catch (e: any) {
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse("Unauthorized", 401);
      if (errorMessageIncludes(e, "ONLY_IDENTITY")) {
        return errorResponse("Refusing to unlink the only sign-in method — add another provider first.", 409);
      }
      if (errorMessageIncludes(e, "TOTP_REQUIRED")) {
        return errorResponse("TOTP code required (2FA is enabled on this account).", 412);
      }
      if (errorMessageIncludes(e, "INVALID_TOTP")) {
        return errorResponse("Invalid 2FA code.", 403);
      }
      return errorResponse(e?.message || "Failed to unlink provider", 400);
    }
  }),
});

/** POST /auth/account/merge/start — Target user starts a merge intent. */
http.route({
  path: "/auth/account/merge/start",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    try {
      const result = await ctx.runMutation(api.auth.createAccountMergeIntent, {
        tokenHash,
        client: body?.client || undefined,
        totpCode: typeof body?.totpCode === "string" ? body.totpCode : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse("Unauthorized", 401);
      if (errorMessageIncludes(e, "TOTP_REQUIRED")) {
        return errorResponse("TOTP code required (2FA is enabled on this account).", 412);
      }
      if (errorMessageIncludes(e, "INVALID_TOTP")) {
        return errorResponse("Invalid 2FA code.", 403);
      }
      if (errorMessageIncludes(e, "TOO_MANY_PENDING_MERGES")) {
        return errorResponse("Too many pending merge intents. Cancel an existing one first.", 429);
      }
      if (errorMessageIncludes(e, "MERGE_RATE_LIMIT")) {
        return errorResponse("Too many merge requests in the last hour. Try again later.", 429);
      }
      return errorResponse(e?.message || "Failed to start merge", 400);
    }
  }),
});

/** GET /auth/account/merge/status?token=... — Public status for approval-page UX. */
http.route({
  path: "/auth/account/merge/status",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const token = url.searchParams.get("token");
    if (!token) return errorResponse("token required", 400);
    const result = await ctx.runQuery(api.auth.getAccountMergeIntentStatus, { token });
    return jsonResponse(result);
  }),
});

/**
 * POST /auth/account/merge/complete
 *
 * Called from a session signed into the SOURCE account (the one that will
 * be merged away). Body: { mergeToken }. The Authorization header carries
 * the source's bearer token.
 */
http.route({
  path: "/auth/account/merge/complete",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const sourceTokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    if (!body?.mergeToken) return errorResponse("mergeToken required", 400);
    try {
      const result = await ctx.runMutation(api.auth.completeAccountMerge, {
        mergeToken: body.mergeToken,
        sourceTokenHash,
        sourceTotpCode: typeof body?.sourceTotpCode === "string" ? body.sourceTotpCode : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse("Unauthorized", 401);
      if (errorMessageIncludes(e, "INVALID_MERGE_TOKEN")) return errorResponse("Invalid merge token", 404);
      if (errorMessageIncludes(e, "MERGE_ALREADY_RESOLVED")) return errorResponse("Merge already completed or cancelled", 409);
      if (errorMessageIncludes(e, "MERGE_TOKEN_EXPIRED")) return errorResponse("Merge token expired", 410);
      if (errorMessageIncludes(e, "CANNOT_MERGE_SELF")) return errorResponse("Cannot merge an account into itself", 400);
      if (errorMessageIncludes(e, "TARGET_USER_NOT_FOUND")) return errorResponse("Target account no longer exists", 404);
      if (errorMessageIncludes(e, "TOTP_REQUIRED")) {
        return errorResponse("TOTP code required (source account has 2FA enabled).", 412);
      }
      if (errorMessageIncludes(e, "INVALID_TOTP")) {
        return errorResponse("Invalid 2FA code.", 403);
      }
      return errorResponse(e?.message || "Merge failed", 400);
    }
  }),
});

/** POST /auth/account/merge/cancel — target cancels a pending merge intent. */
http.route({
  path: "/auth/account/merge/cancel",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    if (!body?.mergeToken) return errorResponse("mergeToken required", 400);
    try {
      const result = await ctx.runMutation(api.auth.cancelAccountMergeIntent, {
        tokenHash,
        mergeToken: body.mergeToken,
      });
      return jsonResponse(result);
    } catch (e: any) {
      if (thrownSentinel(e) === "Unauthorized") return errorResponse("Unauthorized", 401, "unauthorized");
      return errorResponse("Failed to cancel merge", 400);
    }
  }),
});

/** POST /auth/create-session — Create a session (called from web server). */
http.route({
  path: "/auth/create-session",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await requireServerSecret(request);
    if (denied) return denied;
    const body = await request.json();
    const sessionId = await ctx.runMutation(internal.auth.createSession, {
      tokenHash: body.tokenHash,
      userId: body.userId,
      deviceId: body.deviceId,
      expiresAt: body.expiresAt,
    });
    return jsonResponse({ sessionId });
  }),
});

/** POST /auth/test/oauth-signin — Test-only OAuth shortcut for mocked-provider CI. */
http.route({
  path: "/auth/test/oauth-signin",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!parseBooleanEnv(process.env.TEST_MODE_ENABLED, false)) {
      return errorResponse("Not found", 404);
    }

    const body = await request.json().catch(() => ({}));
    if (!body?.provider || !body?.providerId || !body?.email) {
      return errorResponse("provider, providerId, email required", 400);
    }

    const provider = String(body.provider).trim();
    if (!["google", "microsoft", "apple", "github", "gitlab", "email"].includes(provider)) {
      return errorResponse("unknown provider", 400);
    }

    const userId = await ctx.runMutation(internal.auth.createOrUpdateUser, {
      email: String(body.email).trim().toLowerCase(),
      fullName: typeof body.fullName === "string" ? body.fullName.trim() : "",
      provider: provider as "google" | "microsoft" | "apple" | "github" | "gitlab" | "email",
      providerId: String(body.providerId).trim(),
      avatarUrl: typeof body.avatarUrl === "string" ? body.avatarUrl : undefined,
    });

    const token = await createSessionToken(ctx, userId, typeof body.deviceId === "string" ? body.deviceId : undefined);
    return jsonResponse({ ok: true, token, userId: String(userId) });
  }),
});

// ── Profile Update Endpoint ──────────────────────────────────────────

/** POST /auth/update-profile — Update user profile (authed). */
http.route({
  path: "/auth/update-profile",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json();
    try {
      await ctx.runMutation(api.auth.updateProfile, {
        tokenHash,
        fullName: body.fullName,
      });
      return jsonResponse({ ok: true });
    } catch {
      return errorResponse("Failed to update profile", 500);
    }
  }),
});

// ── Auth Validation Endpoint ─────────────────────────────────────────

/** GET /auth/validate — Validate bearer token, return user info. */
http.route({
  path: "/auth/validate",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) {
      return errorResponse("Unauthorized", 401);
    }

    return jsonResponse({ user });
  }),
});

// ── Token Refresh ────────────────────────────────────────────────────

/**
 * POST /auth/refresh — Extend session by 1 year + rotate the bearer
 * token so a leaked token only lives until the next daily refresh
 * (~24 h max blast radius). The agent writes the returned `token` back
 * to ~/.yaver/config.json atomically. Older agents that ignore the
 * `token` field still work — they just don't get the rotation benefit.
 *
 * Query param `?rotate=0` disables rotation for tooling that wants a
 * simple "extend only" refresh (rare).
 */
http.route({
  path: "/auth/refresh",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    // Capture the server-computed preview entitlement before an opt-in token
    // rotation invalidates the old hash. Native lean-back clients use this to
    // fail closed without embedding an account identity in the public bundle.
    const session = await authenticateRequest(ctx, request);
    if (!session) return errorResponse("Session expired or invalid", 401);

    // Rotation is OPT-IN, not default-on. An older agent (<1.99.12)
    // that hits this endpoint calls POST /auth/refresh with no opt-in
    // signal and only reads {ok, expiresAt} from the response — if
    // we rotated unconditionally, the server would move to a new
    // tokenHash while the agent keeps writing the old one to disk,
    // locking that device out on the next call. Require explicit
    // opt-in via ?rotate=1 OR X-Yaver-Rotate-Token: 1 so only agents
    // that know how to persist the new token trigger a rotation.
    const url = new URL(request.url);
    const optInFromQuery = url.searchParams.get("rotate") === "1";
    const optInFromHeader = request.headers.get("X-Yaver-Rotate-Token") === "1";
    const wantRotation = optInFromQuery || optInFromHeader;

    let newToken: string | undefined;
    let newTokenHash: string | undefined;
    if (wantRotation) {
      const tokenBytes = new Uint8Array(32);
      crypto.getRandomValues(tokenBytes);
      newToken = Array.from(tokenBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      newTokenHash = await sha256Hex(newToken);
    }

    const result = await ctx.runMutation(api.auth.refreshSession, {
      tokenHash,
      newTokenHash,
    });
    if (!result) {
      return errorResponse("Session expired or invalid", 401);
    }
    // Additive: the caller's own user doc id. TVs/headsets store it as the
    // owner HINT for their next device-code sign-in, so the owner's phone
    // can be shown a proactive approve event (see /auth/device-code/pending).
    // Opaque id, grants nothing by itself; approval always requires the
    // hinted user's authenticated session.
    const userDocId = await ctx.runQuery(api.auth.getUserDocId, { tokenHash: newTokenHash && result.rotated ? newTokenHash : tokenHash });
    return jsonResponse({
      ok: true,
      expiresAt: result.expiresAt,
      // Only surface the new token when the backend actually rotated
      // (guarded against hash collision). Otherwise omit so old agents
      // don't accidentally persist an identical value.
      token: result.rotated ? newToken : undefined,
      rotated: !!result.rotated,
      userId: userDocId ?? undefined,
      isOwner: session.isOwner,
    });
  }),
});

// ── Apple Sign-In ────────────────────────────────────────────────────

/** POST /auth/apple-native — Native iOS Apple Sign-In (receives identityToken). */
http.route({
  path: "/auth/apple-native",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json();
    const { identityToken, fullName } = body;
    const expectedNonce =
      typeof body?.nonce === "string" ? body.nonce.trim() : "";

    if (!identityToken) {
      return errorResponse("Missing identityToken", 400);
    }

    // SECURITY (audit 2026-07-13): VERIFY Apple's identity token signature
    // against Apple's JWKS before trusting any claim. Previously this handler
    // base64-decoded the payload WITHOUT verifying the signature, so anyone
    // could POST a self-crafted unsigned JWT carrying a victim's email and mint
    // a session for that account (zero-secret account takeover). jwtVerify
    // checks the RS256 signature, issuer, audience, and expiry.
    let payload: Record<string, unknown>;
    try {
      const { payload: verified } = await jwtVerify(identityToken, APPLE_JWKS, {
        issuer: "https://appleid.apple.com",
        audience: APPLE_NATIVE_AUDIENCE,
      });
      payload = verified as Record<string, unknown>;
    } catch (e: any) {
      console.error("[apple-native] identity token verification failed:", e?.message);
      return errorResponse("Invalid Apple identity token", 401);
    }

    const email = payload.email as string;
    const sub = payload.sub as string;

    if (!email || !sub) {
      return errorResponse("Token missing email or sub", 400);
    }
    if (expectedNonce && payload.nonce !== expectedNonce) {
      return errorResponse("Apple identity token nonce mismatch", 401);
    }
    // Apple sets email_verified as string "true"/"false" or boolean.
    const emailVerifiedClaim = payload.email_verified;
    const emailVerified =
      emailVerifiedClaim === true || emailVerifiedClaim === "true";
    if (!emailVerified && !payload.is_private_email) {
      // Only trust the email for auto-link/verified-provider flows when Apple
      // says it's verified (private-relay emails are Apple-controlled → trusted).
      return errorResponse("Apple email not verified", 401);
    }

    // Upsert user
    const userId = await ctx.runMutation(internal.auth.createOrUpdateUser, {
      email: email.toLowerCase(),
      fullName: fullName || "",
      provider: "apple",
      providerId: sub,
    });

    // Check if 2FA is enabled
    const totpCheck = await ctx.runQuery(internal.auth.getUserWithTotp, { userId });
    if (totpCheck?.totpEnabled) {
      const { pendingToken } = await ctx.runMutation(internal.totp.createPendingAuth, { userId });
      return jsonResponse({ requires2fa: true, pendingToken });
    }

    // Create session
    const tokenBytes = new Uint8Array(32);
    crypto.getRandomValues(tokenBytes);
    const token = Array.from(tokenBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const tokenHash = await sha256Hex(token);
    const expiresAt = Date.now() + 365 * 24 * 60 * 60 * 1000; // 30 days

    await ctx.runMutation(internal.auth.createSession, {
      tokenHash,
      userId,
      deviceId: body.deviceId || undefined,
      expiresAt,
    });

    return jsonResponse({ token, userId });
  }),
});

/** POST /auth/apple-notifications — Apple sends account events here. */
http.route({
  path: "/auth/apple-notifications",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json();
    console.log("Apple notification received:", JSON.stringify(body));
    return new Response(null, { status: 200 });
  }),
});

// ── Device Endpoints ─────────────────────────────────────────────────

/** POST /devices/register — Register a device (authed). */
http.route({
  path: "/devices/register",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json();
    let deviceId: unknown;
    try {
      deviceId = await ctx.runMutation(api.devices.registerDevice, {
      tokenHash,
      deviceId: body.deviceId,
      name: body.name,
      platform: body.platform,
      deviceClass: body.deviceClass || undefined,
      edgeProfile: body.edgeProfile || undefined,
      publicKey: body.publicKey || undefined,
      quicHost: undefined,
      quicPort: body.quicPort,
      publicEndpoints: undefined,
      hardwareId: body.hardwareId || undefined,
      hardwareProfile: body.hardwareProfile || undefined,
      recoveryPosture: body.recoveryPosture || undefined,
      connectionPreferences: Array.isArray(body.connectionPreferences)
        ? body.connectionPreferences
        : body.connectionPreferences === null
          ? []
          : undefined,
      agentVersion: typeof body.agentVersion === "string" ? body.agentVersion : undefined,
      });
    } catch (e: any) {
      // A removed box and a token from before the removal: say so by name
      // instead of a server error (ownership.ts, mayReviveRemovedDevice).
      if (String(e?.message || "").includes("DEVICE_REMOVED")) {
        return errorResponse("This device was removed from the account. Sign in again on the device to add it back.", 410, "device_removed");
      }
      throw e;
    }

    const session = await ctx.runQuery(api.auth.validateSession, { tokenHash });
    if (!session?.userDocId) {
      return errorResponse("Unauthorized", 401);
    }

    await ctx.runMutation(internal.auth.deleteSessionsByDeviceId, {
      userId: session.userDocId,
      deviceId: body.deviceId,
    });
    // The device's own token never gets more than the token that registered
    // it: before this, a box, TV or watch token could call this route and
    // come out with a full sign-in for the whole account.
    const dedicatedToken = await createSessionToken(ctx, session.userDocId, body.deviceId, inheritedScope(session.scope));

    return jsonResponse({ deviceId, token: dedicatedToken });
  }),
});

/**
 * POST /devices/owner-by-hardware — Look up the owner of a
 * device by stable hardware fingerprint. Used by the agent's
 * /auth/recover handler to verify that a Convex bearer token
 * (presented by a mobile app trying to remote-reauth a box)
 * actually belongs to the same user that originally registered
 * this hardware. The agent makes the call on behalf of the
 * caller; we authenticate the bearer token here and reply with
 * a simple boolean + the device record.
 *
 * Body: { hardwareId: string }
 * Headers: Authorization: Bearer <caller's convex token>
 */
http.route({
  path: "/devices/owner-by-hardware",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const caller = await authenticateRequest(ctx, request);
    if (!caller) return errorResponse("Unauthorized", 401);

    const body = await request.json();
    if (!body.hardwareId || typeof body.hardwareId !== "string") {
      return errorResponse("hardwareId required", 400);
    }
    // Use caller-aware lookup so duplicate device rows with the same
    // hardwareId (test fixtures, prior owners, re-claims) don't shadow
    // the row the caller actually owns. The agent's verifyHostToken
    // (auth_recover.go) requires isOwner=true; with .first() on a
    // non-unique index this was deterministically returning whichever
    // row the index encountered first — frequently NOT the caller's,
    // breaking remote re-auth for users whose hardwareId is shared.
    // A caller with no owned row for this hardware id still fails closed.
    const owner = await ctx.runQuery(internal.devices.ownerByHardwareIdForCaller, {
      hardwareId: body.hardwareId,
      callerUserId: caller.userDocId,
    });
    if (!owner) {
      return jsonResponse({ ok: true, isOwner: false, deviceFound: false });
    }
    return jsonResponse({
      ok: true,
      isOwner: String(owner.ownerUserId) === caller.userDocId,
      deviceFound: true,
      deviceId: owner.deviceId,
      name: owner.name,
      duplicateCount: owner.duplicateCount,
    });
  }),
});

/** POST /devices/bootstrap — Mark device as in bootstrap mode (no token; uses hardwareId+publicKey). */
http.route({
  path: "/devices/bootstrap",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => null);
    if (!body || !body.deviceId || !body.hardwareId || !body.publicKey) {
      return errorResponse("deviceId, hardwareId, publicKey required", 400);
    }
    try {
      const res = await ctx.runMutation(internal.devices.markBootstrap, {
        deviceId: body.deviceId,
        hardwareId: body.hardwareId,
        publicKey: body.publicKey,
        quicHost: undefined,
        quicPort: body.quicPort || undefined,
      });
      // SECURITY (audit 2026-07-13): do NOT return the owning account's userId
      // to this route's caller — it authenticates only by the device triple
      // (deviceId+hardwareId+publicKey), and the agent needs nothing beyond
      // {ok:true}. Returning userId leaked device→account linkage.
      void res;
      return jsonResponse({ ok: true });
    } catch (e: any) {
      // "Device not found" is the structured signal an agent uses to
      // decide whether to fall back to /devices/bootstrap-pending.
      // Return 404 (not 400) so the agent's retry path is unambiguous.
      if (errorMessageIncludes(e, "Device not found")) {
        return errorResponse("Device not found", 404);
      }
      return errorResponse(e?.message || "bootstrap failed", 400);
    }
  }),
});

/** POST /devices/bootstrap-pending — A truly-fresh box (no prior Convex
 *  row) registers itself for later claim by its relay-password-bearing
 *  user. The agent calls this only after /devices/bootstrap returned 404.
 *
 *  Why a separate endpoint: the original /devices/bootstrap requires a
 *  pre-existing devices row keyed by (deviceId, hardwareId, publicKey)
 *  for trust. There is no pre-existing row for a clean install, but we
 *  still need a way to make the box visible to ITS owner — the user
 *  whose relay password is configured on the box. We hash the relay
 *  password server-side and store it on a holding row in
 *  `pendingDeviceClaims`. The dashboard scopes its listing to the
 *  caller's managedRelay password hash, so only the rightful user
 *  ever sees the pending row.
 *
 *  Auth: relay password presence is the proof. We rely on the fact
 *  that the agent could only have registered its tunnel with the relay
 *  by also presenting that password — i.e. the password is already
 *  validated by the relay before this endpoint sees it. The user
 *  proves possession on their end by hashing managedRelays.password
 *  and matching it to relayPasswordHash on the row they want to claim.
 */
http.route({
  path: "/devices/bootstrap-pending",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => null);
    if (
      !body ||
      !body.deviceId ||
      !body.hardwareId ||
      !body.publicKey ||
      !body.relayPassword
    ) {
      return errorResponse(
        "deviceId, hardwareId, publicKey, relayPassword required",
        400,
      );
    }
    try {
      const relayPasswordHash = await sha256Hex(String(body.relayPassword));
      const result = await ctx.runMutation(internal.pendingDeviceClaims.createOrUpdate, {
        deviceId: String(body.deviceId),
        hardwareId: String(body.hardwareId),
        publicKey: String(body.publicKey),
        relayPasswordHash,
        name: typeof body.name === "string" ? body.name : undefined,
        platform: typeof body.platform === "string" ? body.platform : undefined,
        quicHost: undefined,
        quicPort: typeof body.quicPort === "number" ? body.quicPort : undefined,
        relayLabel: typeof body.relayLabel === "string" ? body.relayLabel : undefined,
      });
      // alreadyClaimed=true means the agent got confused: a real
      // devices row exists for this triple, the agent should have
      // succeeded on /devices/bootstrap. We answer 200 anyway so the
      // agent stops retrying, but flag it so log forwarders can spot
      // misrouted calls.
      return jsonResponse({
        ok: true,
        pending: !result.alreadyClaimed,
        alreadyClaimed: !!result.alreadyClaimed,
      });
    } catch (e: any) {
      return errorResponse(e?.message || "bootstrap-pending failed", 400);
    }
  }),
});

/**
 * POST /devices/provision-attest — zero-touch first-boot attestation.
 *
 * No bearer. The proof is cryptographic: the device signs
 * `provision-attest|<deviceId>|<timestampMs>` with the Ed25519 private key
 * baked into its SD seed at flash time, and presents the one-time
 * claimSecret. Convex verifies both against the public key + secret-hash
 * registered at mint time. Responses:
 *   200 {status:"active", token}   — proofs ok + a human has claimed it
 *   202 {status:"awaiting-claim"}  — proofs ok but unclaimed; keep polling
 *   403 {status:"revoked"}         — ownership reset; stop
 *   401 {status:"bad-*"|"stale"}   — proof failed
 *   404 {status:"not-found"}       — no such provisioned device
 * See provisioning.ts for the full trust model.
 */
http.route({
  path: "/devices/provision-attest",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => null);
    if (
      !body ||
      typeof body.deviceId !== "string" ||
      typeof body.claimSecret !== "string" ||
      typeof body.signature !== "string" ||
      typeof body.timestampMs !== "number"
    ) {
      return errorResponse(
        "deviceId, claimSecret, timestampMs, signature required",
        400,
      );
    }
    let result;
    try {
      result = await ctx.runMutation(internal.provisioning.attest, {
        deviceId: body.deviceId,
        claimSecret: body.claimSecret,
        timestampMs: body.timestampMs,
        signature: body.signature,
      });
    } catch (e: any) {
      return errorResponse(e?.message || "attest failed", 500);
    }
    switch (result.status) {
      case "active":
        return jsonResponse(result, 200);
      case "awaiting-claim":
        return jsonResponse(result, 202);
      case "revoked":
        return jsonResponse(result, 403);
      case "not-found":
        return jsonResponse(result, 404);
      default:
        // bad-secret / bad-signature / stale — don't leak which check
        // failed beyond the status string; all are 401.
        return jsonResponse(result, 401);
    }
  }),
});

/**
 * POST /devices/provision-claim — claim a provisioned device by scanned QR
 * (HTTP variant for CLI / non-Convex-client callers; the mobile/web apps
 * can also call the api.provisioning.claimProvisionedDevice mutation
 * directly). Bearer-authed; body carries the scanned {deviceId,
 * claimSecret} and an optional name.
 */
http.route({
  path: "/devices/provision-claim",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string" || typeof body.claimSecret !== "string") {
      return errorResponse("deviceId, claimSecret required", 400);
    }
    try {
      const result = await ctx.runMutation(api.provisioning.claimProvisionedDevice, {
        tokenHash,
        deviceId: body.deviceId,
        claimSecret: body.claimSecret,
        name: typeof body.name === "string" ? body.name : undefined,
      });
      return jsonResponse(result, 200);
    } catch (e: any) {
      return errorResponse(e?.message || "claim failed", 400);
    }
  }),
});

/**
 * POST /devices/provision-mint — register a flash-time device identity
 * (builder/manufacturer side). Bearer-authed. The CLI generates the
 * Ed25519 keypair + claimSecret locally and sends only the PUBLIC key +
 * the claimSecret HASH; Convex never sees the private key or raw secret.
 */
http.route({
  path: "/devices/provision-mint",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => null);
    if (
      !body ||
      typeof body.deviceId !== "string" ||
      typeof body.publicKey !== "string" ||
      typeof body.claimSecretHash !== "string"
    ) {
      return errorResponse("deviceId, publicKey, claimSecretHash required", 400);
    }
    try {
      const result = await ctx.runMutation(api.provisioning.mintProvisionedDevice, {
        tokenHash,
        deviceId: body.deviceId,
        publicKey: body.publicKey,
        claimSecretHash: body.claimSecretHash,
        productId: typeof body.productId === "string" ? body.productId : undefined,
        name: typeof body.name === "string" ? body.name : undefined,
        platform: typeof body.platform === "string" ? body.platform : undefined,
      });
      return jsonResponse(result, 200);
    } catch (e: any) {
      return errorResponse(e?.message || "mint failed", 400);
    }
  }),
});

/** POST /devices/provision-register-product — builder declares a SKU. */
http.route({
  path: "/devices/provision-register-product",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => null);
    if (!body || typeof body.productId !== "string" || typeof body.name !== "string") {
      return errorResponse("productId, name required", 400);
    }
    try {
      const result = await ctx.runMutation(api.provisioning.registerProduct, {
        tokenHash,
        productId: body.productId,
        name: body.name,
        vendor: typeof body.vendor === "string" ? body.vendor : undefined,
        defaultServices: Array.isArray(body.defaultServices) ? body.defaultServices : undefined,
      });
      return jsonResponse(result, 200);
    } catch (e: any) {
      return errorResponse(e?.message || "register-product failed", 400);
    }
  }),
});

/** POST /devices/heartbeat — Device heartbeat (authed). */
http.route({
  path: "/devices/heartbeat",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    // Validate session at HTTP layer — return 401, not 500
    const user = await authenticateRequest(ctx, request);
    if (!user) {
      return errorResponse("Session expired", 401);
    }

    // Auto-extend session on heartbeat (keeps CLI sessions alive indefinitely)
    await ctx.runMutation(api.auth.refreshSession, { tokenHash }).catch(() => {});

    const body = await request.json();
    const heartbeatResult = await ctx.runMutation(api.devices.heartbeat, {
      tokenHash,
      deviceId: body.deviceId,
      runners: body.runners,
      installedRunnerIds: Array.isArray(body.installedRunnerIds)
        ? body.installedRunnerIds
        : body.installedRunnerIds === null
          ? []
          : undefined,
      // Legacy request fields are accepted for rolling upgrades but discarded.
      quicHost: undefined,
      localIps: undefined,
      publicEndpoints: undefined,
      relayConnected:
        typeof body.relayConnected === "boolean" ? body.relayConnected : undefined,
      canReboot:
        typeof body.canReboot === "boolean" ? body.canReboot : undefined,
      // Bounded and shape-checked: a device code is ABCD-1234. Anything else is
      // dropped rather than stored, so this field can never become a channel for
      // arbitrary agent-controlled text on a row every surface renders.
      pendingAuthCode:
        typeof body.pendingAuthCode === "string" &&
        /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(body.pendingAuthCode)
          ? body.pendingAuthCode
          : typeof body.pendingAuthCode === "string"
            ? ""
            : undefined,
      hardwareId: body.hardwareId || undefined,
      hardwareProfile: body.hardwareProfile || undefined,
      deviceClass: body.deviceClass || undefined,
      pcState: typeof body.pcState === "string" ? body.pcState.slice(0, 32) : undefined,
      pcStateSince: typeof body.pcStateSince === "number" ? body.pcStateSince : undefined,
      geoRegion: typeof body.geoRegion === "string" ? body.geoRegion : undefined,
      edgeProfile: body.edgeProfile || undefined,
      recoveryPosture: body.recoveryPosture || undefined,
      agentVersion: typeof body.agentVersion === "string" ? body.agentVersion : undefined,
      publishCapabilities: Array.isArray(body.publishCapabilities)
        ? body.publishCapabilities
        : body.publishCapabilities === null
          ? []
          : undefined,
      // Probed deploy capability. Unlike publishCapabilities there is no
      // null->[] coercion: the agent omits these entirely until its first
      // probe completes, and an omitted field must leave the stored result
      // alone rather than clear it.
      connStatus:
        body.connStatus && typeof body.connStatus === "object" ? body.connStatus : undefined,
      deployCapabilities: Array.isArray(body.deployCapabilities)
        ? body.deployCapabilities
        : undefined,
      deployCapabilitiesBlocked: Array.isArray(body.deployCapabilitiesBlocked)
        ? body.deployCapabilitiesBlocked
        : undefined,
      deployCapabilitiesAt:
        typeof body.deployCapabilitiesAt === "string" ? body.deployCapabilitiesAt : undefined,
      realDevices: Array.isArray(body.realDevices) ? body.realDevices.slice(0, 16) : undefined,
      // Batched CPU/RAM samples folded into the heartbeat (replaces the
      // separate /devices/metrics 60s poll). Validated by the mutation's
      // array schema; only forwarded when it's actually an array.
      // Cap the batch: one HTTP request must not become thousands of row
      // inserts (60 samples = ~1h at the 60s cadence; older ones are pruned).
      metricsSamples: Array.isArray(body.metricsSamples) ? body.metricsSamples.slice(-60) : undefined,
      // Resource envelope from the agent's in-process watchdog
      // (desktop/agent/resource_warden.go): level + counters only, allowlist
      // rebuilt here so nothing beyond these fields can ride the payload.
      // This is how a phone learns "the box is starving" BEFORE it goes
      // dark (2026-07-27 double box-death).
      resourcePressure:
        body.resourcePressure && typeof body.resourcePressure === "object" &&
        ["ok", "degraded", "critical"].includes(body.resourcePressure.level)
          ? {
              level: body.resourcePressure.level as "ok" | "degraded" | "critical",
              canFork: typeof body.resourcePressure.canFork === "boolean" ? body.resourcePressure.canFork : undefined,
              availableMb: typeof body.resourcePressure.availableMb === "number" ? body.resourcePressure.availableMb : undefined,
              swapUsedMb: typeof body.resourcePressure.swapUsedMb === "number" ? body.resourcePressure.swapUsedMb : undefined,
              agentRssMb: typeof body.resourcePressure.agentRssMb === "number" ? body.resourcePressure.agentRssMb : undefined,
              children: typeof body.resourcePressure.children === "number" ? body.resourcePressure.children : undefined,
              reasons: Array.isArray(body.resourcePressure.reasons)
                ? body.resourcePressure.reasons.slice(0, 4).map((r: unknown) => String(r).slice(0, 160))
                : undefined,
              at: Date.now(),
            }
          : undefined,
    });

    return jsonResponse({
      ok: true,
      connectionPreferences: heartbeatResult?.connectionPreferences ?? [],
      // Tell the agent whether to bother polling the claim endpoints this
      // cycle — a quiet box then makes zero rescue/publish claim calls.
      pendingRescue: heartbeatResult?.pendingRescue ?? false,
      pendingPublish: heartbeatResult?.pendingPublish ?? false,
      // Non-null when some surface asked this box to update while it
      // was unreachable. `?? null` (not `?? false`) so the agent can
      // tell "no request" from "a request for a version". Absent on an
      // old backend, which older agents correctly read as no request.
      desiredAgentVersion: heartbeatResult?.desiredAgentVersion ?? null,
      // Present only when devices.heartbeat repaired a stale local device_id
      // by matching the authenticated owner + stable hardware fingerprint.
      canonicalDeviceId: heartbeatResult?.canonicalDeviceId ?? null,
      repairedDeviceIdFrom: heartbeatResult?.repairedDeviceIdFrom ?? null,
    });
  }),
});

/** POST /devices/request-update — Any surface: ask a box to update its
 *  agent, reachable or not. Owner-only.
 *
 *  Unlike /agent-rescue/queue this never expires, which is the whole
 *  point: the caller may be a TV on a different network, or a watch
 *  that has no route to the box at all. The request waits on the device
 *  row until the box next heartbeats. Body: {deviceId, version?}. */
http.route({
  path: "/devices/request-update",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string") {
      return errorResponse("deviceId required", 400);
    }
    // Refuse a pin the agent cannot honour, HERE, where the caller is still
    // listening.
    //
    // claimAndApplyAgentUpdateRequest only ever installs `latest`. Anything else
    // it logs and drops — and it drops it AFTER ClaimAgentUpdateRequest has
    // already cleared desiredAgentVersion, so a pinned request is consumed and
    // discarded in one motion. Until now this endpoint answered
    // {ok:true, requestedVersion:"1.99.395"} to exactly that, and nothing ever
    // reported the loss.
    //
    // Measured 2026-08-01: six machines queued for 1.99.395, every request
    // acknowledged, all six silently unchanged 12 minutes later. Re-queued as
    // "latest" and three updated within four minutes — the pin was the only
    // difference. That is a false green on the one lever that works when a box
    // cannot be reached by anything else.
    //
    // Rejecting beats accepting-then-losing: the caller finds out at the moment
    // it asks, and the remedy is in the sentence.
    const requestedVersion =
      typeof body.version === "string" ? body.version.trim() : "";
    if (requestedVersion && requestedVersion.toLowerCase() !== "latest") {
      return errorResponse(
        `AwakePC agents can only update to "latest", not a pinned version like ${requestedVersion}. ` +
          `Request "latest" instead, or run \`yaver update\` on the machine to pin it.`,
        400,
        "pinned_version_unsupported",
      );
    }
    try {
      const out = await ctx.runMutation(api.devices.requestAgentUpdate, {
        tokenHash,
        deviceId: body.deviceId,
        version: requestedVersion || undefined,
      });
      return jsonResponse({ ...out, ok: true });
    } catch (e: any) {
      // Never echo e.message: after a Convex boundary it is a decorated stack
      // with file paths and a request id. thrownSentinel decodes what matters.
      const s = thrownSentinel(e);
      if (s === "Unauthorized") return errorResponse("Unauthorized", 401, "unauthorized");
      return errorResponse("Could not queue the update for that machine.", 400);
    }
  }),
});

/** POST /devices/claim-update — Agent: atomically read-and-clear its own
 *  pending update request. Called only when a heartbeat response carried
 *  a non-null desiredAgentVersion. */
http.route({
  path: "/devices/claim-update",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string") {
      return errorResponse("deviceId required", 400);
    }
    try {
      const out = await ctx.runMutation(api.devices.claimAgentUpdateRequest, {
        tokenHash,
        deviceId: body.deviceId,
      });
      return jsonResponse({ ok: true, version: out.version });
    } catch (e: any) {
      return errorResponse(e?.message || "claim failed", 400);
    }
  }),
});

/** POST /agent-rescue/queue — Web/mobile/CLI: queue a rescue command
 *  for a wedged device. Owner-only. Returns the existing pending row
 *  if one with the same (deviceId, command) is still alive (5-min
 *  TTL) so impatient double-clicks don't pile up restarts. */
http.route({
  path: "/agent-rescue/queue",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string" || typeof body.command !== "string") {
      return errorResponse("deviceId + command required", 400);
    }
    if (!["restart", "reinstall-latest", "tunnel-reset", "auth-reset"].includes(body.command)) {
      return errorResponse("unknown command", 400);
    }
    try {
      const out = await ctx.runMutation(api.agentRescue.queueRescueCommand, {
        tokenHash,
        deviceId: body.deviceId,
        command: body.command,
        params: body.params,
        sourceSurface: typeof body.sourceSurface === "string" ? body.sourceSurface : undefined,
      });
      return jsonResponse({ ...out, ok: true });
    } catch (e: any) {
      return errorResponse(e?.message || "queue failed", 400);
    }
  }),
});

/** POST /agent-rescue/claim — Agent: pull next pending command for
 *  its own device. Atomically transitions pending → claimed. The
 *  agent calls this from its heartbeat loop; null result is the
 *  steady state (nothing to do). */
http.route({
  path: "/agent-rescue/claim",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string") {
      return errorResponse("deviceId required", 400);
    }
    try {
      const out = await ctx.runMutation(api.agentRescue.claimNextRescueCommand, {
        tokenHash,
        deviceId: body.deviceId,
      });
      return jsonResponse({ ok: true, command: out });
    } catch (e: any) {
      return errorResponse(e?.message || "claim failed", 400);
    }
  }),
});

/** POST /agent-rescue/report — Agent: report claimed command's
 *  outcome (completed/failed + short result tail). Idempotent —
 *  retries after a network hiccup are safe. */
http.route({
  path: "/agent-rescue/report",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || typeof body.commandId !== "string" || typeof body.status !== "string") {
      return errorResponse("commandId + status required", 400);
    }
    if (!["completed", "failed"].includes(body.status)) {
      return errorResponse("status must be completed|failed", 400);
    }
    try {
      const out = await ctx.runMutation(api.agentRescue.reportRescueResult, {
        tokenHash,
        commandId: body.commandId as any,
        status: body.status,
        result: typeof body.result === "string" ? body.result.slice(0, 2048) : undefined,
      });
      return jsonResponse({ ...out, ok: true });
    } catch (e: any) {
      return errorResponse(e?.message || "report failed", 400);
    }
  }),
});

/** GET /agent-rescue/list?deviceId=... — UI: list recent rescue
 *  commands for a device. Owner-only. */
http.route({
  path: "/agent-rescue/list",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const url = new URL(request.url);
    const deviceId = url.searchParams.get("deviceId") || "";
    if (!deviceId) {
      return errorResponse("deviceId required", 400);
    }
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Math.max(1, Math.min(parseInt(limitParam, 10) || 10, 50)) : 10;
    try {
      const rows = await ctx.runQuery(api.agentRescue.listRescueCommandsForDevice, {
        tokenHash,
        deviceId,
        limit,
      });
      return jsonResponse({ ok: true, commands: rows ?? [] });
    } catch (e: any) {
      return errorResponse(e?.message || "list failed", 400);
    }
  }),
});

// ── Publish-job queue (Phase 2 — async "tap Publish, walk away"). ──
// Same shape as /agent-rescue/* above, pairing with publishJobs.ts +
// desktop/agent/publish_worker.go. Privacy: app NAME + targets only,
// never a path or build log.

/** POST /devices/report-version — Owner-side seed for agentVersion.
 *
 * The dashboard probes /info on a device it can reach, observes the
 * `version` string, and pushes it here so Convex has the value even
 * before the agent itself is upgraded to a build that sends it in
 * register/heartbeat.
 */
http.route({
  path: "/devices/report-version",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (
      !body ||
      typeof body.deviceId !== "string" ||
      typeof body.agentVersion !== "string" ||
      !body.agentVersion.trim()
    ) {
      return errorResponse("deviceId + agentVersion required", 400);
    }
    try {
      await ctx.runMutation(api.devices.reportAgentVersion, {
        tokenHash,
        deviceId: body.deviceId,
        agentVersion: body.agentVersion,
      });
    } catch (e: any) {
      return errorResponse(e?.message || "report failed", 400);
    }
    return jsonResponse({ ok: true });
  }),
});

/** POST /devices/presence — Relay-driven tunnel-up/down notifier.
 *
 * Called by the AwakePC relay binary when a device's QUIC tunnel opens or
 * closes. Lets the reactive Convex UI flip online/offline within ~100ms
 * of the event, without waiting for the device's 30s heartbeat.
 *
 * Auth is a shared secret header (X-Relay-Secret) matched against
 * `platformConfig["relay_presence_secret"]`. The relay is trusted
 * platform infrastructure; this is distinct from user session auth.
 * Dropping the platformConfig entry disables the endpoint (every call
 * returns 401). Rotation = write a new entry + update the relay's
 * CONVEX_PRESENCE_SECRET env var.
 */
http.route({
  path: "/devices/presence",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const provided = request.headers.get("X-Relay-Secret") ?? "";
    if (!provided) return errorResponse("Missing X-Relay-Secret", 401);
    const expected = await ctx.runQuery(internal.platformConfig.get, {
      key: "relay_presence_secret",
    });
    if (!expected) {
      // Feature not enabled on this deployment — opt in by writing the
      // secret via `npx convex run platformConfig:set --key=relay_presence_secret --value=<secret>`.
      return errorResponse("Presence endpoint disabled", 404);
    }
    if (provided !== expected) {
      return errorResponse("Bad relay secret", 401);
    }
    const body = await request.json().catch(() => ({}));
    if (!body?.deviceId || typeof body.deviceId !== "string") {
      return errorResponse("deviceId required", 400);
    }
    await ctx.runMutation(internal.devices.presenceUpdate, {
      deviceId: body.deviceId,
      online: body.online === true,
      peerAddr: undefined,
      connectedAt: typeof body.connectedAt === "number" ? body.connectedAt : undefined,
      durationSec: typeof body.durationSec === "number" ? body.durationSec : undefined,
      // Legacy relay coordinates are discarded; presence is state only.
      assignedUrl: undefined,
    });
    return jsonResponse({ ok: true });
  }),
});

/** GET /devices/list — List user's devices (authed). */
http.route({
  path: "/devices/list",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    // listMyDevices THROWS "Unauthorized" when the session token is
    // stale/rotated/revoked. An uncaught throw in an httpAction returns
    // HTTP 500 — which clients (mobile, web) treat as a transient server
    // error and silently swallow, leaving the user "signed in" but with
    // an empty device list and no hint to re-auth (a registered Mac goes
    // invisible on the phone). Map the auth throw to a real 401 so every
    // client can route it through its token-refresh / sign-in recovery.
    let devices;
    try {
      devices = await ctx.runQuery(api.devices.listMyDevices, { tokenHash });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Unauthorized")) {
        return errorResponse("Unauthorized", 401);
      }
      throw err;
    }

    return jsonResponse({ devices });
  }),
});

/** Public-key directory for same-account, direct credential handoff.
 * Deliberately has no envelope upload route: Convex never receives secrets,
 * even encrypted ones. */
http.route({
  path: "/credential-handoff/devices",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    try {
      const devices = await ctx.runQuery((api as any).credentialHandoffDevices.list, { tokenHash });
      return jsonResponse({ ok: true, devices });
    } catch (error) {
      return errorResponse(String((error as Error)?.message || error).includes("Unauthorized") ? "Unauthorized" : "Handoff directory unavailable", 401);
    }
  }),
});

http.route({
  path: "/credential-handoff/devices",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    let body: any;
    try { body = await request.json(); } catch { return errorResponse("Body must be JSON", 400); }
    try {
      await ctx.runMutation((api as any).credentialHandoffDevices.register, {
        tokenHash,
        deviceId: String(body?.deviceId || ""),
        publicKey: String(body?.publicKey || ""),
        platform: String(body?.platform || ""),
      });
      return jsonResponse({ ok: true });
    } catch (error) {
      const message = String((error as Error)?.message || error);
      return errorResponse(message.includes("Unauthorized") ? "Unauthorized" : "Invalid handoff device metadata", message.includes("Unauthorized") ? 401 : 400);
    }
  }),
});

/** GET /devices/pending-list — list bootstrap-pending claims that came
 *  in via the caller's managed-relay password. Returns [] when the
 *  user has no managed relay or no pending claims. The dashboard polls
 *  this alongside /devices/list and surfaces "pending" rows so a
 *  freshly-installed remote box becomes claimable in one tap. */
http.route({
  path: "/devices/pending-list",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const result = await ctx.runQuery(api.pendingDeviceClaims.listForUser, {
      tokenHash,
    });
    return jsonResponse(result);
  }),
});

/** POST /devices/pending-claim — claim a bootstrap-pending box. The
 *  agent's relay-password hash must match the caller's managedRelay
 *  password hash; on success, a real `devices` row is created with
 *  needsAuth=true so the existing reauth/owner-claim UI can take over
 *  and finish the pairing handshake. */
http.route({
  path: "/devices/pending-claim",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => null);
    if (!body || !body.deviceId) {
      return errorResponse("deviceId required", 400);
    }
    try {
      const result = await ctx.runMutation(api.pendingDeviceClaims.claim, {
        tokenHash,
        deviceId: String(body.deviceId),
        name: typeof body.name === "string" ? body.name : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      const msg = e?.message || "claim failed";
      // Map known shapes to clean status codes so the dashboard can
      // distinguish 404 (no row) from 403 (relay-password mismatch)
      // from 409 (already owned by another user).
      if (errorMessageIncludes(e, "no pending claim")) return errorResponse(msg, 404);
      if (errorMessageIncludes(e, "another user")) return errorResponse(msg, 409);
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse(msg, 401);
      if (errorMessageIncludes(e, "relay-password mismatch")) return errorResponse(msg, 403);
      if (errorMessageIncludes(e, "no managed relay")) return errorResponse(msg, 403);
      return errorResponse(msg, 400);
    }
  }),
});

/** POST /devices/offline — Mark device offline (authed). */
http.route({
  path: "/devices/offline",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json();
    await ctx.runMutation(api.devices.markOffline, {
      tokenHash,
      deviceId: body.deviceId,
    });

    return jsonResponse({ ok: true });
  }),
});

/** POST /devices/remove — Remove a device (authed). */
http.route({
  path: "/devices/remove",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string" || !body.deviceId.trim()) {
      return errorResponse("deviceId required", 400);
    }
    try {
      await ctx.runMutation(api.devices.removeDevice, {
        tokenHash,
        deviceId: body.deviceId.trim(),
      });
      return jsonResponse({ ok: true, removed: true });
    } catch (e: any) {
      const message = e?.message || "device removal failed";
      if (errorMessageIncludes(e, "YAVER_HOSTED_DECOMMISSION_REQUIRED")) {
        return errorResponse(message, 409);
      }
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse(message, 401);
      if (errorMessageIncludes(e, "Device not found")) return errorResponse(message, 404);
      return errorResponse(message, 400);
    }
  }),
});

/** POST /devices/alias — Set or clear a device alias (authed).
 *  Body: { deviceId, alias?: string }. Pass alias: "" or omit to
 *  clear. Aliases are scoped to the caller's user and must be unique
 *  across that user's devices — used by `yaver ssh <alias>`, the
 *  dashboard device list, and the mobile app. */
http.route({
  path: "/devices/alias",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json().catch(() => null);
    if (!body || typeof body.deviceId !== "string" || !body.deviceId.trim()) {
      return errorResponse("deviceId required", 400);
    }
    try {
      const result = await ctx.runMutation(api.devices.setDeviceAlias, {
        tokenHash,
        deviceId: body.deviceId,
        alias: typeof body.alias === "string" ? body.alias : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      const msg = e?.message || "alias update failed";
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse(msg, 401);
      if (errorMessageIncludes(e, "Device not found")) return errorResponse(msg, 404);
      if (errorMessageIncludes(e, "alias already used")) return errorResponse(msg, 409);
      if (errorMessageIncludes(e, "alias invalid")) return errorResponse(msg, 400);
      return errorResponse(msg, 400);
    }
  }),
});

// ── Device Metrics & Events ──────────────────────────────────────────

/** POST /devices/metrics — Report CPU/RAM metrics (authed, called by agent every 60s). */
http.route({
  path: "/devices/metrics",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }

    // Validate session at HTTP layer — return 401, not 500
    const user = await authenticateRequest(ctx, request);
    if (!user) {
      return errorResponse("Session expired", 401);
    }

    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json();
    try {
      await ctx.runMutation(api.deviceMetrics.report, {
        tokenHash,
        deviceId: body.deviceId,
        cpuPercent: body.cpuPercent,
        memoryUsedMb: body.memoryUsedMb,
        memoryTotalMb: body.memoryTotalMb,
      });
      return jsonResponse({ ok: true });
    } catch (e: any) {
      return errorResponse(e.message || "Failed to report metrics", 500);
    }
  }),
});

/** GET /devices/metrics?deviceId=xxx — Get metrics for a device (authed). */
http.route({
  path: "/devices/metrics",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const url = new URL(request.url);
    const deviceId = url.searchParams.get("deviceId");
    if (!deviceId) return errorResponse("deviceId required", 400);

    const metrics = await ctx.runQuery(api.deviceMetrics.getMetrics, {
      tokenHash,
      deviceId,
    });
    return jsonResponse({ metrics });
  }),
});

/** POST /devices/event — Record a device event (crash, restart, etc.) (authed). */
http.route({
  path: "/devices/event",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const body = await request.json();
    try {
      const safeEvent: "restart" | "crash" | "oom" | "started" | "stopped" =
        body.event === "restart" ||
        body.event === "crash" ||
        body.event === "oom" ||
        body.event === "stopped"
          ? body.event
          : "started";
      await ctx.runMutation(api.deviceEvents.record, {
        tokenHash,
        deviceId: body.deviceId,
        event: safeEvent,
        details: undefined,
      });
      return jsonResponse({ ok: true });
    } catch (e: any) {
      return errorResponse(e.message || "Failed to record event", 500);
    }
  }),
});

/** GET /devices/events?deviceId=xxx — Get recent events for a device (authed). */
http.route({
  path: "/devices/events",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const url = new URL(request.url);
    const deviceId = url.searchParams.get("deviceId");
    if (!deviceId) return errorResponse("deviceId required", 400);

    const events = await ctx.runQuery(api.deviceEvents.getEvents, {
      tokenHash,
      deviceId,
    });
    return jsonResponse({ events });
  }),
});

// ── Logout (current session only — other devices stay signed in) ─────

/** POST /auth/logout — Delete the current session only.
 *  Mobile signout does NOT kill CLI or other device sessions. */
http.route({
  path: "/auth/logout",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    try {
      await ctx.runMutation(api.auth.deleteSession, { tokenHash });
      return jsonResponse({ ok: true });
    } catch {
      return errorResponse("Failed to logout", 500);
    }
  }),
});

/** POST /auth/logout-all — Delete ALL sessions (sign out everywhere).
 *  Only for explicit "sign out all devices" action. */
http.route({
  path: "/auth/logout-all",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    try {
      await ctx.runMutation(api.auth.deleteAllSessions, { tokenHash });
      return jsonResponse({ ok: true });
    } catch {
      return errorResponse("Failed to logout", 500);
    }
  }),
});

// ── Account Deletion ────────────────────────────────────────────────

/** POST /auth/delete-account — Delete user account and all data (authed). */
http.route({
  path: "/auth/delete-account",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    try {
      await ctx.runMutation(api.auth.deleteAccount, { tokenHash });
      return jsonResponse({ ok: true });
    } catch {
      return errorResponse("Failed to delete account", 500);
    }
  }),
});

// ── Auth Logging (unauthenticated — for debugging OAuth) ───────────

/** POST /auth/log — Log an auth event (unauthenticated, called from web OAuth flow). */
http.route({
  path: "/auth/log",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = await request.json();
      const safeToken = (value: unknown, fallback: string) => {
        const candidate = String(value ?? "").slice(0, 80);
        return /^[a-zA-Z0-9_.:-]+$/.test(candidate) ? candidate : fallback;
      };
      const allowedLevels = new Set(["info", "warn", "error"]);
      await ctx.runMutation(internal.authLogs.writeLog, {
        level: allowedLevels.has(body.level) ? body.level : "info",
        provider: safeToken(body.provider, "unknown"),
        step: safeToken(body.step, "unknown"),
        message: "auth_event",
        details: undefined,
      });
      return jsonResponse({ ok: true });
    } catch (e) {
      console.error("Auth log error:", e);
      return jsonResponse({ ok: false }, 500);
    }
  }),
});

// ── User Settings ───────────────────────────────────────────────────

http.route({
  path: "/settings",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const settings = await ctx.runQuery(api.userSettings.getByToken, { tokenHash });
    const safeSettings = settings ? settingsWithoutSecrets({ ...settings }) : null;
    return jsonResponse({
      ok: true,
      settings: safeSettings || { forceRelay: false, runnerId: undefined, customRunnerCommand: undefined, relayUrl: undefined, relayPassword: undefined, tunnelUrl: undefined },
    });
  }),
});

/** POST /settings — write user settings.
 *
 *  GUARDED ON PURPOSE (incident 2026-07-27). `userSettings.setByToken` throws
 *  a plain `Error("Unauthorized")` when the bearer token no longer validates.
 *  An uncaught throw inside an httpAction becomes Convex's own 500 envelope,
 *  and that envelope carries NO `Access-Control-Allow-Origin` — so a browser
 *  cannot read the status at all and reports the whole exchange as
 *  `TypeError: Failed to fetch`. That is exactly what a user saw on Vibing →
 *  Runtime → "Save for machine": an expired session rendered as a network
 *  error, on a page where GET /settings still answered 200 with defaults, so
 *  nothing upstream hinted that the session was dead.
 *
 *  Verified live before the fix:
 *    curl -i -X POST .../settings -H 'Origin: https://awakepc.com' \
 *         -H 'Authorization: Bearer <invalid>' -d '{}'
 *      → HTTP/2 500, no access-control-allow-origin
 *  Every reply must go through jsonResponse/errorResponse, which set the
 *  header, so the client always gets a readable status to act on. */
http.route({
  path: "/settings",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    let body: any;
    try {
      body = await request.json();
    } catch {
      return errorResponse("Body must be JSON", 400);
    }
    const rawSecretFields = rawSecretFieldsInSettings(body);
    if (rawSecretFields.length > 0) {
      return jsonResponse({
        ok: false,
        code: "SETTINGS_RAW_SECRET_FORBIDDEN",
        error: "Provider keys and credentials must use device secure storage, a local vault, or AwakePC Secure Handoff — never /settings.",
        fields: rawSecretFields,
      }, 400);
    }
    try {
      await ctx.runMutation(api.userSettings.setByToken, {
        tokenHash,
        forceRelay: body.forceRelay,
        runnerId: body.runnerId,
        customRunnerCommand: body.customRunnerCommand,
        relayUrl: body.relayUrl,
        relayPassword: body.relayPassword,
        tunnelUrl: body.tunnelUrl,
        speechProvider: body.speechProvider,
        ttsEnabled: body.ttsEnabled,
        ttsProvider: body.ttsProvider,
        keyStorage: body.keyStorage,
        multiTargetMode: body.multiTargetMode,
        autoRenderVibing: body.autoRenderVibing,
        appearanceThemeForSurface: body.appearanceThemeForSurface,
        moreOptionalTools: body.moreOptionalTools,
        // Client sends null to clear the preference, undefined to leave untouched.
        primaryDeviceId: body.primaryDeviceId,
        workerDeviceIds: body.workerDeviceIds,
        showWorkerDevices: body.showWorkerDevices,
        opportunisticFleet: body.opportunisticFleet,
        secondaryDeviceId: body.secondaryDeviceId,
        // Per-device coding agent — forwarded to the mutation's
        // primaryRunnerByDevice merge logic. Without this forward the
        // field was silently dropped at the HTTP boundary, every
        // Confirm click no-op'd, and the sidebar kept falling back
        // to whichever runner was first in device.runners[]
        // (= Claude Code on a Linux box that happens to have it
        // installed).
        primaryRunnerForDevice: body.primaryRunnerForDevice,
        // Non-secret OpenCode config metadata cache. The live agent remains the
        // source of truth; this just lets clients render provider/model/agent
        // details immediately on startup. API keys are not accepted by the
        // Convex validator and must stay on the machine.
        opencodeConfigForDevice: body.opencodeConfigForDevice,
        // Runtime project memory is privacy-limited: project name plus remote
        // repo identity per machine, never local absolute paths.
        defaultRuntimeProjectForDevice: body.defaultRuntimeProjectForDevice,
        // Saved render target per (device, project) — pairs with the default
        // project to auto-render the Vibing tab. Identity only, never URLs.
        defaultRuntimeTargetForDevice: body.defaultRuntimeTargetForDevice,
        // Optional machine-role slicing: runner device vs render device per
        // project (row without projectName = account favorite).
        machineRolesForProject: body.machineRolesForProject,
        runtimeProjectCatalogForDevice: body.runtimeProjectCatalogForDevice,
        // Per-subsystem managed toggle. Client sends only the
        // subsystem(s) it's changing; backend merges the patch into
        // the existing record so other subsystems' toggles are
        // preserved. null on any key clears that subsystem.
        managed: body.managed,
        deployPreferences: body.deployPreferences,
        // Legal/business metadata used to prefill official publisher portals.
        // Credentials, payment details, tax IDs and signing material are not
        // accepted by this profile and must use the platform/vault lanes.
        publisherProfile: body.publisherProfile,
      });
    } catch (err) {
      // Name the cause with a status the browser is allowed to READ. An
      // unhandled throw here would return Convex's CORS-less 500 and every
      // client would print "failed to fetch" for an expired session.
      const message = err instanceof Error ? err.message : String(err);
      if (/unauthorized/i.test(message)) {
        return errorResponse("Session expired — sign in again", 401);
      }
      return errorResponse(`Could not save settings: ${message}`, 500);
    }
    return jsonResponse({ ok: true });
  }),
});

// ── User Shortcuts (mobile Shortcuts tab) ────────────────────────────
// One-tap action chains. See backend/convex/shortcuts.ts for the privacy
// contract: deviceId + slug + flags + labels only, never paths/prompts.

// ── AwakePC Boxes ──────────────────────────────────────────────────────

/** Cloudflare carries the video when phone and box cannot meet directly.
 *  Without its keys the answer is honest: direct only. */
async function boxIceServers(deviceId: string) {
  const direct = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
  const key = process.env.CLOUDFLARE_TURN_KEY_ID;
  const secret = process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!key || !secret) return { iceServers: direct, relay: false };
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${key}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 3600, customIdentifier: (await sha256Hex(deviceId)).slice(0, 32) }),
      signal: AbortSignal.timeout(4000),
    });
    const iceServers = res.ok ? usableIceServers((await res.json()).iceServers) : [];
    return iceServers.length ? { iceServers, relay: true } : { iceServers: direct, relay: false };
  } catch {
    return { iceServers: direct, relay: false };
  }
}

/** POST /box {do, ...} — sharing, guest tickets and relayed video. See boxes.ts. */
http.route({
  path: "/box",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    const deviceId = String(body.deviceId ?? "").slice(0, 128);
    const id = String(body.id ?? "").slice(0, 128);
    const done = (r: { ok: boolean; code?: string }) =>
      jsonResponse(r, r.ok ? 200 : r.code === "SIGNED_OUT" ? 401 : r.code === "NOT_YOUR_BOX" || r.code === "NO_ACCESS" ? 403 : 400);
    switch (body.do) {
      case "share": return done(await ctx.runMutation(internal.boxes.share, { tokenHash, deviceId, email: String(body.email ?? "").slice(0, 300) }));
      case "people": return done(await ctx.runQuery(internal.boxes.people, { tokenHash, deviceId }));
      case "unshare": return done(await ctx.runMutation(internal.boxes.unshare, { tokenHash, id }));
      case "for_me": return done(await ctx.runQuery(internal.boxes.forMe, { tokenHash }));
      case "accept": return done(await ctx.runMutation(internal.boxes.accept, { tokenHash, id }));
      case "ticket": {
        const ticket = `ybt_${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
        const made = await ctx.runMutation(internal.boxes.newTicket, { tokenHash, deviceId, ticketHash: await sha256Hex(ticket) });
        return done(made.ok ? { ...made, ticket } as { ok: boolean } : made);
      }
      case "check_ticket":
        return done(await ctx.runQuery(internal.boxes.checkTicket, { tokenHash, deviceId, ticketHash: await sha256Hex(String(body.ticket ?? "")) }));
      case "allowance": return done(await ctx.runQuery(internal.boxes.allowance, { tokenHash, deviceId }));
      case "ice": {
        const allowance = await ctx.runQuery(internal.boxes.allowance, { tokenHash, deviceId });
        if (!allowance.ok) return done(allowance);
        if (allowance.left <= 0) return jsonResponse({ ok: true, iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }], relay: false, limit: true });
        return jsonResponse({ ok: true, ...(await boxIceServers(deviceId)) });
      }
      case "use": return done(await ctx.runMutation(internal.boxes.recordUse, { tokenHash, deviceId, bytes: Number(body.bytes) || 0 }));
      default: return errorResponse("Unknown box action", 400);
    }
  }),
});

// ── Relay Password Validation ────────────────────────────────────────

/**
 * Who is asking a relay route? (ownership.ts, relayCallerGate.) Both routes
 * hand out an owner's user id and tell a right credential from a wrong one,
 * so only our relay may ask. It sends the relay secret in X-Relay-Secret:
 * the value of `RELAY_BACKEND_SECRET` on the backend, or else the stored
 * `relay_presence_secret` that /devices/presence already uses (the relay has
 * it as CONVEX_PRESENCE_SECRET). Compared by SHA-256, like the server secret.
 *
 * A caller without it is refused with ONE answer, whatever it asked. 503 and
 * not 401 on purpose: the relay reads 503 as "could not check" and does not
 * tell a user that their password is wrong.
 */
async function relayCaller(ctx: { runQuery: (q: any, args: any) => Promise<any> }, request: Request, route: string): Promise<Response | null> {
  const expected = String(process.env.RELAY_BACKEND_SECRET || (await ctx.runQuery(internal.platformConfig.get, { key: "relay_presence_secret" })) || "");
  const provided = request.headers.get("X-Relay-Secret") || "";
  const [a, b] = await Promise.all([sha256Hex(provided), sha256Hex(expected)]);
  const gate = relayCallerGate({ secretSet: expected !== "", headerMatches: expected !== "" && provided !== "" && a === b, escape: process.env[UNPROVEN_RELAY_ESCAPE_ENV] });
  if (gate === "proven") return null;
  if (gate === "unsafe") {
    console.error(`[SECURITY] ${route} answered a caller that did not prove it is our relay (${UNPROVEN_RELAY_ESCAPE_ENV}=1). Anyone can ask who owns a device. Make the relay send X-Relay-Secret, then remove ${UNPROVEN_RELAY_ESCAPE_ENV}.`);
    return null;
  }
  console.error(`[SECURITY] ${route} refused: the caller sent no valid X-Relay-Secret${expected ? "" : " and no relay secret is set on the backend (RELAY_BACKEND_SECRET)"}.`);
  return jsonResponse({ ok: false, reason: "relay_caller_unproven", error: "This relay did not prove itself to the backend (X-Relay-Secret)." }, 503);
}

/** POST /relay/validate — our relay asks whether a relay password or a guest's ticket opens a device. */
http.route({
  path: "/relay/validate",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const unproven = await relayCaller(ctx, request, "/relay/validate");
      if (unproven) return unproven;
      const body = await request.json();
      if (!body.password || typeof body.password !== "string") {
        return jsonResponse({ ok: false, error: "password required" }, 400);
      }
      const tokenHash =
        typeof body.token === "string" && body.token
          ? await sha256Hex(body.token)
          : undefined;
      // A guest's ticket opens exactly one box. It is marked, so the relay limits
      // it to the box screens and never treats it as the owner's password.
      if (body.password.startsWith("ybt_")) {
        const open = body.action === "proxy" && typeof body.deviceId === "string"
          ? await ctx.runQuery(internal.boxes.relayTicket, { ticketHash: await sha256Hex(body.password), deviceId: body.deviceId })
          : null;
        return open?.ok
          ? jsonResponse({ ok: true, userId: open.userId, plan: "free", isPaid: false, viaShare: true })
          : jsonResponse({ ok: false, reason: "bad_password" }, 401);
      }
      const result = await ctx.runQuery(internal.userSettings.validateRelayPassword, {
        password: body.password,
        deviceId: typeof body.deviceId === "string" ? body.deviceId : undefined,
        action: typeof body.action === "string" ? body.action : undefined,
        tokenHash,
      });
      // Audit §3 (2026-07-19): reason distinguishes bad-password from
      // dead-token from device-mismatch. The relay maps that to a distinct
      // client-facing rejection so the desktop's recovery routes to re-auth
      // instead of a hopeless password refetch.
      if (!result || result.ok !== true) {
        return jsonResponse(
          { ok: false, reason: result?.reason ?? "bad_password" },
          401,
        );
      }
      return jsonResponse({
        ok: true,
        userId: result.userId,
        plan: result.plan ?? "free",
        isPaid: result.isPaid === true,
      });
    } catch {
      return jsonResponse({ ok: false, error: "internal error" }, 500);
    }
  }),
});

/** POST /relay/resolve-sig — the relay's asymmetric-auth resolver. Given the
 *  SIGNER device and the TARGET device, returns the signer's ed25519 signing
 *  PUBLIC key (so the relay verifies the signature locally) and whether the
 *  signer may address the target — either same-owner or via an active
 *  cross-account access grant (`viaGrant: true`). Only our relay may ask
 *  (relayCaller above): the answer carries the owner's user id.
 *  docs/yaver-relay-asymmetric-auth.md */
http.route({
  path: "/relay/resolve-sig",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const unproven = await relayCaller(ctx, request, "/relay/resolve-sig");
      if (unproven) return unproven;
      const body = await request.json();
      if (!body.signerDeviceId || typeof body.signerDeviceId !== "string") {
        return jsonResponse({ ok: false, error: "signerDeviceId required" }, 400);
      }
      const res = await ctx.runQuery(internal.devices.resolveDeviceSig, {
        signerDeviceId: body.signerDeviceId,
        targetDeviceId:
          typeof body.targetDeviceId === "string" ? body.targetDeviceId : undefined,
      });
      if (!res.ok) return jsonResponse({ ok: false }, 401);
      return jsonResponse({
        ok: true,
        userId: res.userId,
        signerPublicKey: res.signerPublicKey,
        viaGrant: res.viaGrant === true,
        // Signer entitlement — lets the relay meter sig-authenticated
        // traffic by plan (owner-dev = unmetered) instead of defaulting
        // everyone to the free-tier cap. Not a secret: plan labels only.
        plan: (res as any).plan ?? "free",
        isPaid: (res as any).isPaid === true,
      });
    } catch {
      return jsonResponse({ ok: false, error: "internal error" }, 500);
    }
  }),
});

// ── Push token registration (device-auth approval channel, P2) ──────

/** POST /push/register — a signed-in phone registers its push token so a
 *  remote box's re-auth can ring it for Face ID approval. Authed. */
http.route({
  path: "/push/register",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const body = await request.json().catch(() => ({}));
    if (!body.installId || !body.pushToken) {
      return errorResponse("installId and pushToken required", 400);
    }
    try {
      await ctx.runMutation(api.pushNotifications.registerPushToken, {
        tokenHash,
        installId: String(body.installId),
        pushToken: String(body.pushToken),
        transport: String(body.transport || "expo"),
        platform: String(body.platform || "unknown"),
        appVersion: typeof body.appVersion === "string" ? body.appVersion.slice(0, 80) : undefined,
        buildNumber: typeof body.buildNumber === "string" ? body.buildNumber.slice(0, 80) : undefined,
        runtimeMode: body.runtimeMode === "dogfood" ? "dogfood" : "native",
      });
      return jsonResponse({ ok: true });
    } catch (e: any) {
      if (thrownSentinel(e) === "Unauthorized") return errorResponse("Unauthorized", 401, "unauthorized");
      return errorResponse("Failed to register push token", 400);
    }
  }),
});

// ── Mobile Stream Logs ──────────────────────────────────────────────

// ── Developer Logs (developer-only debugging) ──────────────────────

// ── TOTP 2FA Endpoints ──────────────────────────────────────────────

/** POST /auth/totp/setup — Generate TOTP secret (authenticated). */
http.route({
  path: "/auth/totp/setup",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));

    try {
      const result = await ctx.runMutation(api.totp.setupTotp, { tokenHash });
      return jsonResponse(result);
    } catch (e: any) {
      if (errorMessageIncludes(e, "Unauthorized")) return errorResponse("Unauthorized", 401, "unauthorized");
      if (errorMessageIncludes(e, "already enabled")) return errorResponse("2FA is already enabled", 409, "already_enabled");
      return errorResponse("Failed to set up TOTP", 400);
    }
  }),
});

/** POST /auth/totp/enable — Verify code and enable 2FA (authenticated). */
http.route({
  path: "/auth/totp/enable",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));

    const body = await request.json();
    if (!body.code) return errorResponse("code required", 400);

    try {
      const result = await ctx.runMutation(api.totp.verifyAndEnableTotp, {
        tokenHash,
        code: body.code,
      });
      return jsonResponse(result);
    } catch (e: any) {
      const s = thrownSentinel(e);
      if (s === "INVALID_CODE") return errorResponse("Invalid verification code", 401, sentinelCode(s));
      return errorResponse("Failed to enable TOTP", 400);
    }
  }),
});

/** POST /auth/totp/disable — Disable 2FA (authenticated, TOTP or recovery code). */
http.route({
  path: "/auth/totp/disable",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));

    const body = await request.json();
    if (!body.code) return errorResponse("code required", 400);

    try {
      await ctx.runMutation(api.totp.disableTotp, { tokenHash, code: body.code });
      return jsonResponse({ ok: true });
    } catch (e: any) {
      const s = thrownSentinel(e);
      if (s === "INVALID_CODE") return errorResponse("Invalid verification code", 401, sentinelCode(s));
      return errorResponse("Failed to disable TOTP", 400);
    }
  }),
});

/** GET /auth/totp/status — Get 2FA status (authenticated). */
http.route({
  path: "/auth/totp/status",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return errorResponse("Unauthorized", 401);
    const tokenHash = await sha256Hex(authHeader.slice(7));

    const status = await ctx.runQuery(api.totp.getTotpStatus, { tokenHash });
    if (!status) return errorResponse("Unauthorized", 401);
    return jsonResponse(status);
  }),
});

/** POST /auth/totp/check-user — Check if a user has 2FA enabled (server-to-server, takes userId). */
http.route({
  path: "/auth/totp/check-user",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await requireServerSecret(request);
    if (denied) return denied;
    const body = await request.json();
    if (!body.userId) return errorResponse("userId required", 400);
    const result = await ctx.runQuery(internal.auth.getUserWithTotp, { userId: body.userId });
    return jsonResponse({ totpEnabled: result?.totpEnabled ?? false });
  }),
});

/** POST /auth/totp/create-pending — Create a pending auth for 2FA (server-to-server, takes userId). */
http.route({
  path: "/auth/totp/create-pending",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const denied = await requireServerSecret(request);
    if (denied) return denied;
    const body = await request.json();
    if (!body.userId) return errorResponse("userId required", 400);
    const result = await ctx.runMutation(internal.totp.createPendingAuth, { userId: body.userId });
    return jsonResponse(result);
  }),
});

/** POST /auth/verify-totp — Verify TOTP for pending auth, get session token (unauthenticated). */
http.route({
  path: "/auth/verify-totp",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const perIp = await ctx.runMutation(internal.rateLimiter.enforceRateLimit, {
      limitName: "auth-totp-ip",
      subject: clientIpFromRequest(request),
    });
    if (!perIp.allowed) {
      return errorResponse("Too many two-factor attempts. Wait a moment and sign in again.", 429, "rate_limited");
    }
    const body = await request.json();
    if (!body.pendingToken || !body.code) {
      return errorResponse("pendingToken and code required", 400);
    }

    try {
      const result = await ctx.runMutation(internal.totp.verifyTotpForLogin, {
        pendingToken: body.pendingToken,
        code: body.code,
      });
      if (result.ok) return jsonResponse({ token: result.token });
      const s = result.code;
      if (s === "INVALID_CODE") return errorResponse("Invalid code", 401, sentinelCode(s));
      if (s === "INVALID_PENDING") return errorResponse("Invalid or expired session", 404, sentinelCode(s));
      if (s === "PENDING_EXPIRED") return errorResponse("Session expired, please login again", 410, sentinelCode(s));
      if (s === "TOO_MANY_ATTEMPTS") return errorResponse("Too many attempts, please login again", 429, sentinelCode(s));
      return errorResponse("Verification failed", 400);
    } catch (e: any) {
      const s = thrownSentinel(e);
      if (s === "INVALID_CODE") return errorResponse("Invalid code", 401, sentinelCode(s));
      if (s === "INVALID_PENDING") return errorResponse("Invalid or expired session", 404, sentinelCode(s));
      if (s === "PENDING_EXPIRED") return errorResponse("Session expired, please login again", 410, sentinelCode(s));
      if (s === "TOO_MANY_ATTEMPTS") return errorResponse("Too many attempts, please login again", 429, sentinelCode(s));
      // Never echo e.message: after the boundary it is a decorated Convex stack
      // trace with file paths and a request id, which is both unreadable to the
      // user and more than a login form should disclose.
      return errorResponse("Verification failed", 400);
    }
  }),
});

// ── Device Code Auth (Headless) ─────────────────────────────────────

/** POST /auth/device-code — Create a new device code for headless auth (unauthenticated). */
http.route({
  path: "/auth/device-code",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const ip = clientIpFromRequest(request);
    const perIp = await ctx.runMutation(internal.rateLimiter.enforceRateLimit, {
      limitName: "device-code-ip",
      subject: ip,
    });
    const global = await ctx.runMutation(internal.rateLimiter.enforceRateLimit, {
      limitName: "device-code-global",
      subject: "all",
    });
    if (!perIp.allowed || !global.allowed) {
      return errorResponse("Too many TV sign-in requests. Wait a moment and try again.", 429, "rate_limited");
    }
    const body = await request.json().catch(() => ({}));
    // This route is anonymous by design. Bound every stored label before it
    // crosses into Convex so a QR-code flood cannot also become oversized-row
    // storage abuse. Empty strings are absent, not device identities.
    const bounded = (value: unknown, max: number): string | undefined => {
      if (typeof value !== "string") return undefined;
      const clean = value.trim().slice(0, max);
      return clean || undefined;
    };
    const result = await ctx.runMutation(internal.deviceCode.createDeviceCode, {
      machineName: bounded(body?.machineName, 120),
      platform: bounded(body?.platform, 40),
      arch: bounded(body?.arch, 40),
      shell: bounded(body?.shell, 80),
      environment: bounded(body?.environment, 40),
      runtimeVersion: bounded(body?.runtimeVersion, 80),
      preferredProvider: bounded(body?.preferredProvider, 40),
      isWsl: typeof body?.isWsl === "boolean" ? body.isWsl : undefined,
      deviceId: bounded(body?.deviceId, 128),
      ownerUserIdHint: bounded(body?.ownerUserIdHint, 80),
    });
    return jsonResponse(result);
  }),
});

/** GET /auth/device-code/poll — Poll device code status (unauthenticated, called by CLI). */
http.route({
  path: "/auth/device-code/poll",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const deviceCode = url.searchParams.get("device_code");
    if (!deviceCode) {
      return errorResponse("device_code required", 400);
    }
    const result = await ctx.runMutation(internal.deviceCode.pollDeviceCode, { deviceCode });
    return jsonResponse(result);
  }),
});

/** GET /auth/device-code/events — SSE state stream for TV sign-in.
 *  Emits non-secret state only. The TV claims the token separately through
 *  /auth/device-code/claim, so an event stream never carries a bearer token. */
http.route({
  path: "/auth/device-code/events",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const deviceCode = url.searchParams.get("device_code");
    if (!deviceCode) {
      return errorResponse("device_code required", 400);
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let last = "";
        const started = Date.now();
        const maxMs = 60_000;
        const write = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        };

        while (!request.signal.aborted && Date.now() - started < maxMs) {
          const event = await ctx.runQuery(internal.deviceCode.getDeviceCodeEvent, { deviceCode });
          const serialized = JSON.stringify(event);
          if (serialized !== last) {
            last = serialized;
            write("device-code", event);
          }
          const status = (event as { status?: string }).status;
          if (status === "authorized" || status === "expired") break;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        controller.close();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "Connection": "keep-alive",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }),
});

/** POST /auth/device-code/claim — one-time token claim for an authorized code. */
http.route({
  path: "/auth/device-code/claim",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({}));
    const deviceCode = typeof body?.deviceCode === "string" ? body.deviceCode : "";
    const claimHandle = typeof body?.claimHandle === "string" ? body.claimHandle : undefined;
    if (!deviceCode) {
      return errorResponse("deviceCode required", 400);
    }
    const result = await ctx.runMutation(internal.deviceCode.claimDeviceCode, {
      deviceCode,
      claimHandle,
    });
    return jsonResponse(result);
  }),
});

/** POST /auth/device-code/lan-approve — LAN approval, phase 1 (authenticated).
 *  An authenticated surface that discovered the waiting device's local beacon
 *  (which carries the approveNonce — never the userCode) requests approval.
 *  The waiting device's poll then shows the approver's identity and the user
 *  confirms on the TV itself (phase 2, /auth/device-code/lan-confirm). */
http.route({
  path: "/auth/device-code/lan-approve",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) return errorResponse("Unauthorized", 401);
    // Approving signs the waiting device in as the approver (ownership.ts).
    if (!mayApproveDeviceCode(user.scope)) return errorResponse(scopedSessionDeniedMessage(user.scope), 403);

    const authHeader = request.headers.get("Authorization")!;
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const session = await ctx.runQuery(api.auth.validateSession, { tokenHash });
    if (!session) return errorResponse("Unauthorized", 401);
    const userDoc = await ctx.runQuery(api.auth.getUserDocId, { tokenHash });
    if (!userDoc) return errorResponse("User not found", 404);

    const body = await request.json().catch(() => ({}));
    const approveNonce = typeof body?.approveNonce === "string" ? body.approveNonce : "";
    if (!approveNonce) {
      return errorResponse("approveNonce required", 400);
    }
    // The waiting screen asks "Approve sign-in from <address>?". That address
    // is the approver's own, from the session. It used to come from the
    // request body, so a stranger on the same network could show the owner's
    // address and have the owner approve a sign-in into the stranger's account.
    const email = user.email || undefined;
    try {
      const result = await ctx.runMutation(internal.deviceCode.lanApproveDeviceCode, {
        approveNonce,
        userId: userDoc,
        ...(email ? { email } : {}),
      });
      return jsonResponse(result);
    } catch (e: any) {
      const s = thrownSentinel(e);
      if (s === "INVALID_NONCE") {
        return errorResponse("That approval link is not valid — the TV may have generated a fresh code.", 404, sentinelCode(s));
      }
      if (s === "CODE_ALREADY_USED") {
        return errorResponse("That device was already approved.", 409, sentinelCode(s));
      }
      if (s === "CODE_EXPIRED") {
        return errorResponse("That code expired — the TV is generating a fresh one.", 410, sentinelCode(s));
      }
      if (s === "TOO_MANY_ATTEMPTS") {
        return errorResponse("Too many attempts on that code. Get a fresh one and try again.", 429, sentinelCode(s));
      }
      throw e;
    }
  }),
});

/** POST /auth/device-code/lan-confirm — LAN approval, phase 2 (waiting device).
 *  The TV shows "Approve sign-in from <email>?" and the user presses Allow/Deny.
 *  Trusted by possession of the deviceCode (the secret only the waiting device
 *  holds — same trust anchor as /claim). Allow authorizes as the pending
 *  approver; Deny clears the pending window and the code stays usable. */
http.route({
  path: "/auth/device-code/lan-confirm",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json().catch(() => ({}));
    const deviceCode = typeof body?.deviceCode === "string" ? body.deviceCode : "";
    const allow = body?.allow === true;
    if (!deviceCode) {
      return errorResponse("deviceCode required", 400);
    }
    const result = await ctx.runMutation(internal.deviceCode.lanConfirmDeviceCode, {
      deviceCode,
      allow,
    });
    return jsonResponse(result);
  }),
});

/** GET /auth/device-code/info — Public machine info for a waiting device code. */
http.route({
  path: "/auth/device-code/info",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const userCode = (url.searchParams.get("user_code") || "").toUpperCase().trim();
    if (!userCode) {
      return errorResponse("user_code required", 400);
    }
    // Asked with no sign-in, so this is where a stranger would guess codes.
    // Wrong guesses are counted; an unknown and an expired code answer alike.
    const result = await ctx.runMutation(internal.deviceCode.lookUpDeviceCode, { userCode: userCode.slice(0, 32), address: clientIpFromRequest(request) });
    if (result.blocked) {
      return errorResponse("Too many wrong codes from this network. Wait 15 minutes, then type the code shown on the machine.", 429, "too_many_attempts");
    }
    if (!result.found) {
      return errorResponse("Not found", 404, "invalid_code");
    }
    return jsonResponse(result.info);
  }),
});

/** GET /auth/device-code/pending — pending sign-ins that HINT the caller as
 *  their owner (a re-authing TV/headset remembering its last user). Drives
 *  the phone's proactive approve event: the app shows machine + code, the
 *  user number-matches against the TV screen and taps Approve (the existing
 *  /authorize route). Bearer-authenticated; the user is derived from the
 *  session, NEVER from a client arg — a pending userCode is
 *  approval-capable, so leaking another user's rows would let an attacker
 *  bind that device to the attacker's account. */
http.route({
  path: "/auth/device-code/pending",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) {
      return errorResponse("Unauthorized", 401);
    }
    const authHeader = request.headers.get("Authorization")!;
    const tokenHash = await sha256Hex(authHeader.slice(7));
    const userDoc = await ctx.runQuery(api.auth.getUserDocId, { tokenHash });
    if (!userDoc) {
      return errorResponse("User not found", 404);
    }
    const pending = await ctx.runQuery(internal.deviceCode.pendingApprovalsForUser, { userId: userDoc });
    return jsonResponse({ ok: true, pending });
  }),
});

/** POST /auth/device-code/authorize — Authorize a device code (authenticated). */
http.route({
  path: "/auth/device-code/authorize",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) {
      return errorResponse("Unauthorized", 401);
    }
    // Approving signs the waiting device in as the approver, with a full
    // sign-in. A box, TV or watch token must not be able to approve a code it
    // made itself and come out with more than it was given (ownership.ts).
    if (!mayApproveDeviceCode(user.scope)) return errorResponse(scopedSessionDeniedMessage(user.scope), 403);

    const body = await request.json();
    const { userCode } = body;
    if (!userCode) {
      return errorResponse("userCode required", 400);
    }

    // Look up the user's _id from the session
    const authHeader = request.headers.get("Authorization")!;
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const session = await ctx.runQuery(api.auth.validateSession, { tokenHash });
    if (!session) {
      return errorResponse("Unauthorized", 401);
    }

    // We need the user's document _id for the mutation. Get it via a dedicated query.
    const userDoc = await ctx.runQuery(api.auth.getUserDocId, { tokenHash });
    if (!userDoc) {
      return errorResponse("User not found", 404);
    }

    // The rule is in deviceCode.ts and ownership.ts (approveCodeVerdict): a
    // code works once; unknown, expired and used by somebody else are one
    // answer; five wrong codes pause this account for 15 minutes.
    const result = await ctx.runMutation(internal.deviceCode.authorizeDeviceCode, {
      userCode: String(userCode).toUpperCase().trim().slice(0, 32),
      userId: userDoc,
    });
    if (result.ok) return jsonResponse({ ok: true });
    if (result.reason === "too_many") {
      return errorResponse("Too many wrong codes. Wait 15 minutes, then type the code shown on the machine.", 429, "too_many_attempts");
    }
    return errorResponse(
      "That code does not match any machine waiting to be signed in. It may be mistyped, expired or already used. Check it, or get a fresh one from the machine.",
      404, "invalid_code");
  }),
});

/** POST /auth/device-code/broker — Seamless remote-box onboarding. An
 *  AUTHENTICATED caller (the user's CLI daemon or mobile app) mints a
 *  PRE-AUTHORIZED device code for a NEW box, so the box inherits the caller's
 *  identity with NO interactive OAuth on the box. Returns the short-TTL
 *  deviceCode HANDLE to inject into the box's cloud-init; the box exchanges it
 *  exactly once via GET /auth/device-code/poll. Bound to the caller's own user —
 *  you can only broker a box into your OWN account. */
http.route({
  path: "/auth/device-code/broker",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) return errorResponse("Unauthorized", 401);
    const scopeDenied = requireFullScope(user);
    if (scopeDenied) return scopeDenied;
    const authHeader = request.headers.get("Authorization")!;
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);
    const body = await request.json().catch(() => ({}) as any);
    try {
      const result = await ctx.runMutation(internal.deviceCode.createAuthorizedDeviceCode, {
        tokenHash,
        machineName: typeof body?.machineName === "string" ? body.machineName : undefined,
        platform: typeof body?.platform === "string" ? body.platform : undefined,
        arch: typeof body?.arch === "string" ? body.arch : undefined,
        deviceId: typeof body?.deviceId === "string" ? body.deviceId : undefined,
      });
      return jsonResponse(result);
    } catch (e: any) {
      if (String(e?.message || "").includes("Unauthorized")) return errorResponse("Unauthorized", 401);
      return errorResponse("Failed to broker device code", 500);
    }
  }),
});

// ── Download Endpoints ──────────────────────────────────────────────

/** GET /downloads/list — List all available downloads (public, no auth). */
http.route({
  path: "/downloads/list",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const downloads = await ctx.runQuery(internal.downloads.listDownloads, {});
    return new Response(JSON.stringify({ downloads }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }),
});

// ── Platform Config ──────────────────────────────────────────────────

/** GET /config — Platform config (relay servers, client versions).
 *
 * No auth: public relay metadata only.
 * Bearer auth: same public metadata plus the caller's per-user relay password
 * on relay server entries, so browser dashboards can reach owned boxes through
 * /d/<deviceId>/... without ever receiving the platform relay secret.
 */
http.route({
  path: "/config",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    let userRelayPassword: string | undefined;
    const authHeader = request.headers.get("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      const tokenHash = await sha256Hex(authHeader.slice(7));
      const settings = await ctx.runQuery(api.userSettings.getByToken, { tokenHash });
      userRelayPassword = typeof settings?.relayPassword === "string" ? settings.relayPassword : undefined;
    }
    const config = await ctx.runQuery(internal.platformConfig.getClientConfig, {});
    // Parse relay_servers from JSON string to array for client convenience
    let relayServers: unknown[] = [];
    if (config.relay_servers) {
      try {
        const parsed = JSON.parse(config.relay_servers);
        relayServers = Array.isArray(parsed)
          ? parsed.map((server) => {
              if (!server || typeof server !== "object" || Array.isArray(server)) return server;
              const { password: _password, ...publicServer } = server as Record<string, unknown>;
              // Attach the caller's PER-USER relay password to every platform
              // free-relay entry whenever they have one — NOT only when their
              // relayUrl IS the free relay (the old condition).
              //
              // WHY (joint-inclusive Free + Relay Pro, 2026-08-09): the
              // per-user password is validated at /relay/validate against the
              // user's row on ANY AwakePC relay, so it is valid on the shared
              // free relay regardless of where the user's primary relayUrl
              // points. A Relay Pro user whose devices are wired to their
              // private managed relay still needs the free shared relay as a
              // working OFF-LAN fallback — a private relay that is down or
              // out of capacity must not make the device unreachable. Without
              // the password here, the agent's fallback dial answers 401 and
              // the "private primary + free fallback" ladder is dead on
              // arrival.
              if (userRelayPassword) {
                return { ...publicServer, password: userRelayPassword };
              }
              return publicServer;
            })
          : [];
      } catch {
        // ignore parse errors
      }
    }
    return new Response(
      JSON.stringify({
        relayServers,
        // The coding product is gone; old clients still read these as lists.
        runners: [],
        models: [],
        cliVersion: config.cli_version || null,
        mobileVersion: config.mobile_version || null,
        relayVersion: config.relay_version || null,
        webVersion: config.web_version || null,
        backendVersion: config.backend_version || null,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": userRelayPassword ? "private, no-store" : "public, max-age=300",
          // MUST accompany the line above. Cacheability here depends on WHO is
          // asking, but the URL does not — so without Vary a cache is entitled
          // to hand an authenticated caller the anonymous body it stored.
          //
          // That is not theoretical; it is this account's outage. Measured
          // 2026-08-01: GET /config with a bearer token returned relay servers
          // with NO password, byte-identical to the anonymous response, while
          // the same request with `cache: "no-store"` returned the 48-char
          // password. One logged-out fetch makes a password-less body public
          // and cacheable for five minutes; every signed-in fetch in that window
          // can be served it.
          //
          // The symptom was three layers downstream and pointed the wrong way:
          // every relay dial answered 401 relay_password_missing, the dashboard
          // rendered "Relay refused: account relay password missing or stale",
          // and the remedy read "sign in again" — which CANNOT work, because
          // signing in re-fetches the very response that is cached. Two machines
          // were unreachable from the web behind that, and repair-relay kept
          // answering "already in sync" because the account was never wrong.
          // A third machine stayed usable only because it had a direct LAN path
          // that never touches the relay, which is what made it look per-machine.
          Vary: "Authorization",
        },
      }
    );
  }),
});

// ── Security Events ─────────────────────────────────────────────────

/** POST /security/event — Report a security event from the agent. */
http.route({
  path: "/security/event",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    let body: { eventType: string; details?: string };
    try {
      body = await request.json();
    } catch {
      return errorResponse("Invalid body", 400);
    }

    const eventType = /^[a-zA-Z0-9_.:-]{1,80}$/.test(String(body.eventType ?? ""))
      ? String(body.eventType)
      : "unknown";
    await ctx.runMutation(api.auth.reportSecurityEvent, {
      tokenHash,
      eventType,
      details: "redacted_at_ingress",
    });

    return jsonResponse({ ok: true });
  }),
});

/** GET /security/events — List recent security events for the authenticated user. */
http.route({
  path: "/security/events",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("Unauthorized", 401);
    }
    const token = authHeader.slice(7);
    const tokenHash = await sha256Hex(token);

    const events = await ctx.runQuery(api.auth.listSecurityEvents, { tokenHash });
    return jsonResponse({ events });
  }),
});

// ── AwakePC Gateway (inference arbitrage) trust boundary ──────────────
// The gateway (Cloudflare Worker / relay) holds upstream provider keys
// server-side and resells per-token inference into the prepaid wallet.
// Two routes: /gateway/authorize (user bearer → userId + balance, so the
// gateway never sees a key — "the wallet IS the key") and /gateway/meter
// (gateway-secret → debit). Both fail-closed pre-launch. See
// docs/yaver-gateway-spec.md and managedMeter.ts.

// ── AwakePC Gateway: operator-only management (policy + scoped tokens) ──
// All gated by isOwner (ownerAllowlist env). A tenant has NO route here —
// they cannot read/raise their own caps or mint themselves a token.

// External cron runner — Hetzner systemd timers POST { name } here instead
// of using Convex built-in crons. Bearer auth via CRON_TRIGGER_SECRET env
// (verified through internal.cronSecret.verify for httpAction-runtime parity).
const runCron = httpAction(async (ctx, req) => {
  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  const check = await ctx.runAction(internal.cronSecret.verify, { token });
  if (!check.secretConfigured) {
    return new Response("CRON_TRIGGER_SECRET not set", { status: 500 });
  }
  if (!check.ok) {
    return new Response("Unauthorized", { status: 401 });
  }
  let body: { name?: string };
  try {
    body = await req.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const name = body.name;
  switch (name) {
    case "pruneAuthLogs":
      await ctx.scheduler.runAfter(0, internal.cleanup.pruneAuthLogs, {});
      break;
    case "pruneDeviceEvents":
      await ctx.scheduler.runAfter(0, internal.cleanup.pruneDeviceEvents, {});
      break;
    case "pruneExpiredSessions":
      await ctx.scheduler.runAfter(0, internal.cleanup.pruneExpiredSessions, {});
      break;
    case "sweepStalePendingClaims":
      // Daily sweep so unclaimed bootstrap-pending rows don't pile up
      // when a fresh box joins the relay and the user never visits
      // their dashboard. 24h is enough for a real claim while still
      // bounding the table.
      await ctx.scheduler.runAfter(0, internal.pendingDeviceClaims.sweepStale, {});
      break;
    default:
      return new Response(`Unknown cron: ${name}`, { status: 404 });
  }
  return new Response(JSON.stringify({ ok: true, scheduled: name }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

http.route({ path: "/crons/run", method: "POST", handler: runCron });

// ── Org admin console (/admin/*) ─────────────────────────────────────
//
// Gate: a caller is an admin if (a) the request carries a valid Bearer
// session, AND (b) the session user's email/userId is in the env-var
// owner allowlist (ownerAllowlist.ts). The platformRole DB flag is the
// future authoritative source — see admin.ts comment. Every admin route
// goes through requireAdminRequest below so the gate lives in one place.

async function requireAdminRequest(
  ctx: { runQuery: (query: any, args: any) => Promise<any> },
  request: Request,
): Promise<
  | { ok: true; user: NonNullable<Awaited<ReturnType<typeof authenticateRequest>>> }
  | { ok: false; response: Response }
> {
  const user = await authenticateRequest(ctx, request);
  if (!user) {
    return { ok: false, response: errorResponse("Unauthorized", 401) };
  }
  // A box, TV or watch token of an admin is not an admin.
  if (!mayApproveDeviceCode(user.scope)) {
    return { ok: false, response: errorResponse(scopedSessionDeniedMessage(user.scope), 403) };
  }

  // Three-source gate, evaluated in order:
  //   1) env-var owner allowlist (solo-dev bootstrap; ALWAYS allowed).
  //   2) users.platformRole === "admin" (post-promotion path).
  // The env-var path is permanent — it stays as the escape hatch so
  // the solo dev can never lock themselves out by misconfiguring a
  // policy. Schema-promoted admins are additionally subject to the
  // MFA gate below if org policy turns it on.
  const isAllowlistAdmin = isOwner(user.email, user.userId);
  let isSchemaAdmin = false;
  if (!isAllowlistAdmin) {
    try {
      const userDoc = await ctx.runQuery(internal.auth.getUserByDocId, {
        userDocId: user.userDocId,
      });
      isSchemaAdmin = userDoc?.platformRole === "admin";
    } catch {
      // getUserByDocId may not exist on every deployment until the
      // generated API regenerates — be permissive on lookup failure
      // so the env-var allowlist still works.
      isSchemaAdmin = false;
    }
  }
  if (!isAllowlistAdmin && !isSchemaAdmin) {
    return {
      ok: false,
      response: errorResponse(
        "Forbidden — caller is not a platform admin",
        403,
      ),
    };
  }

  // MFA-for-admins enforcement. Reads org policy; absence ⇒ disabled.
  // Solo-dev safety: env-var bootstrap admins are exempt unconditionally
  // (the policy could otherwise lock everyone out). Only schema-promoted
  // admins fall through to this check.
  if (!isAllowlistAdmin) {
    try {
      const policy = await ctx.runQuery(internal.admin.getOrgPolicy, {});
      if (policy?.requireMfaForAdmins) {
        const userDoc = await ctx.runQuery(internal.auth.getUserByDocId, {
          userDocId: user.userDocId,
        });
        if (!userDoc?.totpEnabled) {
          return {
            ok: false,
            response: errorResponse(
              "MFA required for platform admins — enroll TOTP in your account settings first.",
              403,
            ),
          };
        }
      }
    } catch {
      // Policy lookup failure should not lock out a schema admin who
      // is otherwise valid.
    }
  }

  return { ok: true, user };
}

http.route({
  path: "/admin/overview",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const [counts, recent] = await Promise.all([
      ctx.runQuery(internal.admin.dashboardCounts, {}),
      ctx.runQuery(internal.admin.recentAuditEvents, { limit: 5 }),
    ]);
    return jsonResponse({ ...counts, recent });
  }),
});

http.route({
  path: "/admin/devices",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const rows = await ctx.runQuery(internal.admin.fleetDevices, {});
    return jsonResponse({ rows });
  }),
});

http.route({
  path: "/admin/sessions",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const rows = await ctx.runQuery(internal.admin.activeSessionsForAdmin, {});
    return jsonResponse({ rows });
  }),
});

http.route({
  path: "/admin/users",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const rows = await ctx.runQuery(internal.admin.allUsersForAdmin, {});
    return jsonResponse({ rows });
  }),
});

http.route({
  path: "/admin/audit",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const url = new URL(request.url);
    const params = url.searchParams;
    const numOrUndef = (key: string): number | undefined => {
      const v = params.get(key);
      if (v === null || v === "") return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const strOrUndef = (key: string): string | undefined => {
      const v = params.get(key);
      return v === null || v === "" ? undefined : v;
    };
    const result = await ctx.runQuery(internal.admin.mergedAuditFeed, {
      limit: numOrUndef("limit") ?? 50,
      cursor: numOrUndef("cursor"),
      actorEmail: strOrUndef("actor"),
      eventType: strOrUndef("event"),
      sinceMs: numOrUndef("since"),
      untilMs: numOrUndef("until"),
    });
    return jsonResponse(result);
  }),
});

// Identity check for the layout role guard. Both gates are consulted
// — env-var allowlist (solo-dev bootstrap) and users.platformRole
// (post-promotion). The layout uses isAdmin to decide whether to
// render the admin chrome or redirect to /dashboard.
http.route({
  path: "/admin/identity",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const user = await authenticateRequest(ctx, request);
    if (!user) return errorResponse("Unauthorized", 401);
    let schemaAdmin = false;
    try {
      const doc = await ctx.runQuery(internal.auth.getUserByDocId, {
        userDocId: user.userDocId as any,
      });
      schemaAdmin = doc?.platformRole === "admin";
    } catch {}
    const allowlistAdmin = isOwner(user.email, user.userId);
    return jsonResponse({
      isAdmin: allowlistAdmin || schemaAdmin,
      via: allowlistAdmin ? "allowlist" : schemaAdmin ? "platformRole" : null,
      email: user.email,
      userId: user.userId,
    });
  }),
});

// CORS preflights for every /admin/* path. The dashboard fetches from
// CONVEX_URL with Authorization: Bearer, so the preflight has to
// answer for that header. The user dashboard already advertises the
// permissive header set, so we mirror it here.
http.route({
  pathPrefix: "/admin/",
  method: "OPTIONS",
  handler: httpAction(async () => {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Cache-Control",
        "Access-Control-Max-Age": "86400",
      },
    });
  }),
});

// ── Admin action POSTs ───────────────────────────────────────────────
//
// Every action POST goes through requireAdminRequest. Body is JSON;
// the caller's userDocId is passed to mutations so audit rows record
// who-did-what. Soft-fails (target already gone, etc.) return ok=true
// with a flag rather than a 404, so the UI can stay congruent.

async function parseJsonBody(req: Request): Promise<any> {
  try {
    const text = await req.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function getCallerDocId(
  ctx: { runQuery: (q: any, args: any) => Promise<any> },
  request: Request,
): Promise<any | null> {
  // Convex `Id<"users">` is a branded string at the type level. The
  // generated API accepts it as-is when returned from a query, so we
  // pass it straight through with no runtime work — the `any` here
  // sidesteps the brand mismatch without losing safety (the mutation
  // arg schemas re-validate at the convex boundary).
  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  const tokenHash = await sha256Hex(authHeader.slice(7));
  return await ctx.runQuery(api.auth.getUserDocId, { tokenHash });
}

// ── Devices ──────────────────────────────────────────────────────────

http.route({
  path: "/admin/devices/rescue",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.deviceDocId || !body?.command) {
      return errorResponse("deviceDocId and command required", 400);
    }
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.queueAgentRescue, {
        deviceDocId: body.deviceDocId,
        command: body.command,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/devices/revoke",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.deviceDocId) return errorResponse("deviceDocId required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.revokeDevice, {
        deviceDocId: body.deviceDocId,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

// ── Sessions ─────────────────────────────────────────────────────────

http.route({
  path: "/admin/sessions/revoke",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.sessionDocId) {
      return errorResponse("sessionDocId required", 400);
    }
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.revokeSession, {
        sessionDocId: body.sessionDocId,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

// ── Users ────────────────────────────────────────────────────────────

http.route({
  path: "/admin/users/promote",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.targetEmail) return errorResponse("targetEmail required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.promoteToAdmin, {
        targetEmail: body.targetEmail,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/users/demote",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.targetDocId) return errorResponse("targetDocId required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.demoteFromAdmin, {
        targetDocId: body.targetDocId,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/users/sign-out",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.targetDocId) return errorResponse("targetDocId required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.signOutUserAllSessions, {
        targetDocId: body.targetDocId,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/users/export",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.targetDocId) return errorResponse("targetDocId required", 400);
    try {
      const bundle = await ctx.runQuery(internal.admin.exportUserBundleById, {
        targetDocId: body.targetDocId,
      });
      if (!bundle) return errorResponse("User not found", 404);
      return new Response(JSON.stringify(bundle, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename=\"yaver-user-${body.targetDocId}.json\"`,
          "Access-Control-Allow-Origin": "*",
        },
      });
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/users/delete",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.targetDocId) return errorResponse("targetDocId required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.deleteUserCascade, {
        targetDocId: body.targetDocId,
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

// ── Org policy ───────────────────────────────────────────────────────

http.route({
  path: "/admin/policy",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const policy = await ctx.runQuery(internal.admin.getOrgPolicy, {});
    return jsonResponse({ policy });
  }),
});

http.route({
  path: "/admin/policy",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body) return errorResponse("JSON body required", 400);
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.setOrgPolicy, {
        callerDocId,
        enforceRelay: body.enforceRelay,
        allowedRunners: body.allowedRunners,
        allowedProviders: body.allowedProviders,
        idleTimeoutMin: body.idleTimeoutMin,
        auditRetentionDays: body.auditRetentionDays,
        requireMfaForAdmins: body.requireMfaForAdmins,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

// ── OIDC config ──────────────────────────────────────────────────────

// Public, no auth — used by the /auth sign-in page to decide whether
// to render the "Sign in with company SSO" button. Returns the SAFE
// shape (no secret, no internal endpoints), only what the button needs:
// {enabled, issuerUrl, label}. Returns {enabled:false} for the
// solo-dev / default case where no OIDC has been configured.
http.route({
  path: "/auth/oidc/info",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const cfg = await ctx.runQuery(internal.admin.getOidcConfig, {});
    if (!cfg || !cfg.enabled) {
      return jsonResponse({ enabled: false });
    }
    let label = cfg.issuerUrl;
    try {
      label = new URL(cfg.issuerUrl).host;
    } catch {}
    return jsonResponse({ enabled: true, label });
  }),
});

http.route({
  path: "/admin/sso/oidc",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const cfg = await ctx.runQuery(internal.admin.getOidcConfig, {});
    return jsonResponse({ config: cfg });
  }),
});

/** Resolve an OIDC issuer's .well-known/openid-configuration. Returns
 *  the four endpoints we need + a normalized status. Used by both
 *  Test-connection and Save. */
async function discoverOidc(issuerUrl: string): Promise<{
  ok: boolean;
  status: string;
  endpoints?: {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userinfoEndpoint: string;
    jwksUri: string;
  };
}> {
  try {
    const trimmed = issuerUrl.trim().replace(/\/$/, "");
    const wellKnownUrl = `${trimmed}/.well-known/openid-configuration`;
    const res = await fetch(wellKnownUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return { ok: false, status: `${wellKnownUrl} returned ${res.status}` };
    }
    const json: any = await res.json();
    const required = ["authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri"];
    for (const key of required) {
      if (!json[key] || typeof json[key] !== "string") {
        return { ok: false, status: `${wellKnownUrl} response missing ${key}` };
      }
    }
    return {
      ok: true,
      status: `OK — discovered ${json.issuer ?? trimmed}`,
      endpoints: {
        authorizationEndpoint: json.authorization_endpoint,
        tokenEndpoint: json.token_endpoint,
        userinfoEndpoint: json.userinfo_endpoint,
        jwksUri: json.jwks_uri,
      },
    };
  } catch (err: any) {
    return { ok: false, status: String(err?.message || err) };
  }
}

http.route({
  path: "/admin/sso/oidc/test",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.issuerUrl) return errorResponse("issuerUrl required", 400);
    const result = await discoverOidc(body.issuerUrl);
    return jsonResponse(result);
  }),
});

http.route({
  path: "/admin/sso/oidc",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const body = await parseJsonBody(request);
    if (!body?.issuerUrl || !body?.clientId) {
      return errorResponse("issuerUrl and clientId required", 400);
    }
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    // Discover endpoints inside Save so the saved config is always
    // current. If discovery fails AND we have no prior discovery,
    // refuse — better to surface the bad config than save a useless
    // row.
    const discovery = await discoverOidc(body.issuerUrl);
    if (!discovery.ok) {
      const existing = await ctx.runQuery(internal.admin.getOidcConfig, {});
      if (!existing || !existing.authorizationEndpoint) {
        return errorResponse(
          `Discovery failed: ${discovery.status}. Fix the issuer URL or test from the Test button first.`,
          400,
        );
      }
    }
    try {
      const result = await ctx.runMutation(internal.admin.setOidcConfig, {
        callerDocId,
        enabled: body.enabled === true,
        issuerUrl: body.issuerUrl,
        clientId: body.clientId,
        clientSecret: body.clientSecret ?? "",
        tenant: body.tenant ?? undefined,
        discovered: discovery.ok ? discovery.endpoints : undefined,
      });
      return jsonResponse({ ...result, discovered: discovery.ok });
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

http.route({
  path: "/admin/sso/oidc",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const gate = await requireAdminRequest(ctx, request);
    if (!gate.ok) return gate.response;
    const callerDocId = await getCallerDocId(ctx, request);
    if (!callerDocId) return errorResponse("Unauthorized", 401);
    try {
      const result = await ctx.runMutation(internal.admin.clearOidcConfig, {
        callerDocId,
      });
      return jsonResponse(result);
    } catch (err: any) {
      return errorResponse(String(err?.message || err), 400);
    }
  }),
});

// ── OIDC sign-in flow ────────────────────────────────────────────────
//
// The "company SSO" button on /auth → /auth/oidc/start (this server)
// → 302 to IdP authorize endpoint with PKCE + state. After the user
// authenticates the IdP redirects to /auth/oidc/callback (this
// server) which verifies state, exchanges code for tokens, fetches
// userinfo, enforces tenant restriction, upserts the user, mints a
// AwakePC session, and redirects to the web client with the session
// token in the URL (same shape as the existing OAuth callbacks).

function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBase64Url(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(hash));
}

/** The web base URL the OIDC callback redirects back to with the
 *  session token. Configured via WEB_BASE_URL env; falls back to
 *  the request origin so a self-host deployment Just Works without
 *  setting an env var. */
function resolveWebBaseUrl(request: Request): string {
  const env = (process.env.WEB_BASE_URL || "").trim().replace(/\/$/, "");
  if (env) return env;
  try {
    const u = new URL(request.url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "";
  }
}

http.route({
  path: "/auth/oidc/start",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const cfg = await ctx.runQuery(internal.admin.getOidcConfig, {});
    if (!cfg || !cfg.enabled || !cfg.authorizationEndpoint) {
      return errorResponse(
        "OIDC is not configured on this deployment.",
        404,
      );
    }
    const url = new URL(request.url);
    const returnTo = url.searchParams.get("return_to") || undefined;

    const state = randomBase64Url(24);
    const verifier = randomBase64Url(48);
    const challenge = await pkceChallenge(verifier);
    const nonce = randomBase64Url(16);

    await ctx.runMutation(internal.admin.startOidcAttempt, {
      state,
      codeVerifier: verifier,
      nonce,
      returnTo,
    });

    const webBase = resolveWebBaseUrl(request);
    const callbackUrl = `${webBase}/auth/oidc/callback`;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: callbackUrl,
      scope: "openid email profile",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const authorizeUrl = `${cfg.authorizationEndpoint}?${params.toString()}`;
    return new Response(null, {
      status: 302,
      headers: { Location: authorizeUrl },
    });
  }),
});

http.route({
  path: "/auth/oidc/callback",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const errParam = url.searchParams.get("error");
    const webBase = resolveWebBaseUrl(request);

    function redirectToAuth(query: Record<string, string>) {
      const sp = new URLSearchParams(query);
      return new Response(null, {
        status: 302,
        headers: { Location: `${webBase}/auth?${sp.toString()}` },
      });
    }

    if (errParam) return redirectToAuth({ oidc_error: errParam });
    if (!code || !state) return redirectToAuth({ oidc_error: "missing_params" });

    const cfg = await ctx.runQuery(internal.admin.getOidcConfigRaw, {});
    if (!cfg || !cfg.enabled || !cfg.tokenEndpoint || !cfg.userinfoEndpoint) {
      return redirectToAuth({ oidc_error: "config_missing" });
    }

    const attempt = await ctx.runMutation(internal.admin.consumeOidcAttempt, { state });
    if (!attempt) return redirectToAuth({ oidc_error: "invalid_state" });

    // Exchange code → tokens.
    let clientSecret = "";
    try {
      clientSecret = await decryptStoredOidcSecret(cfg.clientSecretEnc);
    } catch (err: any) {
      console.error("[oidc] secret decrypt failed:", err);
      return redirectToAuth({ oidc_error: "secret_decrypt_failed" });
    }

    const callbackUrl = `${webBase}/auth/oidc/callback`;
    const tokenForm = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callbackUrl,
      client_id: cfg.clientId,
      client_secret: clientSecret,
      code_verifier: attempt.codeVerifier,
    });

    let tokens: any;
    try {
      const tokenRes = await fetch(cfg.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: tokenForm.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (!tokenRes.ok) {
        const detail = await tokenRes.text().catch(() => "");
        console.error("[oidc] token endpoint", tokenRes.status, detail);
        return redirectToAuth({ oidc_error: "token_exchange_failed" });
      }
      tokens = await tokenRes.json();
    } catch (err: any) {
      console.error("[oidc] token fetch:", err);
      return redirectToAuth({ oidc_error: "token_fetch_error" });
    }

    if (!tokens?.access_token) {
      return redirectToAuth({ oidc_error: "no_access_token" });
    }

    // Fetch userinfo. We rely on userinfo for identity (email, sub)
    // rather than parsing the ID token here — keeps the implementation
    // small and works against any compliant OIDC server. Tenant
    // restriction is enforced after userinfo so an unfederated user
    // never makes it to the upsert.
    let userinfo: any;
    try {
      const uiRes = await fetch(cfg.userinfoEndpoint, {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!uiRes.ok) {
        return redirectToAuth({ oidc_error: "userinfo_failed" });
      }
      userinfo = await uiRes.json();
    } catch (err) {
      return redirectToAuth({ oidc_error: "userinfo_error" });
    }

    const sub = String(userinfo?.sub || "").trim();
    const email = String(userinfo?.email || "").trim().toLowerCase();
    const name = String(userinfo?.name || userinfo?.preferred_username || email || "").trim();
    const picture = userinfo?.picture ? String(userinfo.picture) : undefined;
    if (!sub) return redirectToAuth({ oidc_error: "userinfo_no_sub" });

    // Tenant restriction. Empty tenant string ⇒ no restriction. Two
    // common shapes: email-domain match (eng.example.com matches
    // alice@eng.example.com) and exact tenant id match (Azure AD's
    // `tid` claim or hosted-domain `hd`).
    const tenant = (cfg.tenant ?? "").trim().toLowerCase();
    if (tenant) {
      const emailDomain = email.split("@")[1] || "";
      const hd = String(userinfo?.hd || "").toLowerCase();
      const tid = String(userinfo?.tid || "").toLowerCase();
      const matched = emailDomain === tenant || hd === tenant || tid === tenant;
      if (!matched) {
        return redirectToAuth({ oidc_error: "tenant_denied" });
      }
    }

    if (!email) return redirectToAuth({ oidc_error: "no_email" });

    // Upsert, then apply the SAME second-factor gate as email, passkey,
    // Apple-native, and the provider-specific OAuth callback. This callback
    // used to mint a full session directly, so enabling generic enterprise
    // OIDC silently bypassed TOTP for the account.
    const upserted = await ctx.runMutation(internal.admin.upsertOidcUser, {
      issuer: cfg.issuerUrl,
      sub,
      email,
      name: name || undefined,
      avatarUrl: picture,
    });

    const totpCheck = await ctx.runQuery(internal.auth.getUserWithTotp, {
      userId: upserted.userDocId,
    });
    if (totpCheck?.totpEnabled) {
      const { pendingToken } = await ctx.runMutation(internal.totp.createPendingAuth, {
        userId: upserted.userDocId,
      });
      const challenge = new URL("/auth/totp", webBase);
      challenge.searchParams.set("pendingToken", pendingToken);
      challenge.searchParams.set("client", "web");
      if (attempt.returnTo) challenge.searchParams.set("return", attempt.returnTo);
      return new Response(null, {
        status: 302,
        headers: { Location: challenge.toString() },
      });
    }

    // Mint an AwakePC session via the existing helper. The raw token
    // returned here is what the web client persists, mirroring the
    // other OAuth callbacks.
    const rawToken = randomBase64Url(32);
    const tokenHash = await sha256Hex(rawToken);
    const expiresAt = Date.now() + 365 * 24 * 60 * 60 * 1000;
    await ctx.runMutation(internal.auth.createSession, {
      tokenHash,
      userId: upserted.userDocId,
      expiresAt,
    });

    // Hand the token back to /auth on the web client. The page already
    // knows how to consume `token=…` in the URL fragment for its
    // existing OAuth flows.
    const finalParams = new URLSearchParams({
      token: rawToken,
      provider: "oidc",
    });
    const returnTo = attempt.returnTo || "";
    if (returnTo) finalParams.set("return_to", returnTo);
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${webBase}/auth#${finalParams.toString()}`,
      },
    });
  }),
});

export default http;

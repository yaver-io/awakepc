import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const recoveryPosture = v.object({
  status: v.string(),
  mobileApprovedTransports: v.array(v.string()),
  webApprovedTransports: v.array(v.string()),
  hasPrivateTransport: v.boolean(),
  hasBrowserTransport: v.boolean(),
  publicDirectRecoveryClosed: v.boolean(),
  summary: v.string(),
});

const connectionPreference = v.object({
  kind: v.union(
    v.literal("direct-lan"),
    v.literal("tailscale"),
    v.literal("headscale"),
    v.literal("own-vpn"),
    v.literal("https-tunnel"),
    v.literal("free-relay"),
    v.literal("private-relay")
  ),
  active: v.boolean(),
  preferred: v.boolean(),
  source: v.union(
    v.literal("agent-detected"),
    v.literal("user-config"),
    v.literal("platform-config"),
    v.literal("relay-presence")
  ),
});

const hardwareProfile = v.object({
  os: v.optional(v.string()),
  osVersion: v.optional(v.string()),
  cpu: v.optional(v.string()),
  gpu: v.optional(v.string()),
  ramMb: v.optional(v.number()),
  vramMb: v.optional(v.number()),
  numCores: v.optional(v.number()),
  arch: v.optional(v.string()),
  iosSimulators: v.optional(v.array(v.string())),
  androidEmulators: v.optional(v.array(v.string())),
  // isWsl was in the mutation's arg validator and patched through verbatim,
  // but missing here — so a heartbeat from a WSL box (the only case where the
  // agent sends it, since Go tags it omitempty) failed table validation on
  // write. Adding it closes that.
  isWsl: v.optional(v.boolean()),
  // Total disk capacity. Belongs with the other static specs: it changes only
  // when the hardware does, so it rides the same 24h-gated profile. Live
  // free/used lives in `storage` below, which every heartbeat refreshes.
  diskTotalGb: v.optional(v.number()),
});

// storageSnapshot is the live disk gauge, refreshed on every heartbeat.
//
// Numbers ONLY. The agent knows exactly which project's DerivedData is eating
// 12 GB, but that detail — paths, project names — stays P2P and never lands
// here: absolute paths leak the user's home-dir username, and the privacy
// contract forbids them in Convex. What Convex needs is enough to render a
// gauge and decide "this box is nearly full", which is a handful of floats.
const storageSnapshot = v.object({
  totalGb: v.optional(v.number()),
  usedGb: v.optional(v.number()),
  freeGb: v.optional(v.number()),
  usedPct: v.optional(v.number()),
  // reclaimableGb is the aggregate the scanner found — the number that makes
  // "92% full" actionable rather than merely alarming.
  reclaimableGb: v.optional(v.number()),
  updatedAt: v.optional(v.number()),
});

export default defineSchema({
  users: defineTable({
    userId: v.string(),
    email: v.string(),
    fullName: v.string(),
    provider: v.union(
      v.literal("google"),
      v.literal("microsoft"),
      v.literal("apple"),
      v.literal("github"),
      v.literal("gitlab"),
      v.literal("email"),
      v.literal("passkey"),
      // "oidc" is org-configured SSO via the generic OIDC handler in
      // http.ts (/auth/oidc/*). Distinct from individual provider
      // OAuth so the admin can enforce "OIDC only" and tell at a
      // glance which users came in via SSO.
      v.literal("oidc"),
    ),
    passwordHash: v.optional(v.string()),
    surveyCompleted: v.optional(v.boolean()),
    providerId: v.string(),
    avatarUrl: v.optional(v.string()),
    totpSecret: v.optional(v.string()),
    totpEnabled: v.optional(v.boolean()),
    totpRecoveryCodes: v.optional(v.string()),
    // Highest 30-second RFC 6238 counter successfully used by this account.
    // TOTP is only a one-time password if a verifier remembers successful
    // use: accepting the same code through a second pending login inside the
    // same time window is a replay (RFC 6238 section 5.2).
    totpLastUsedStep: v.optional(v.number()),
    // emailVerified gates email-keyed auto-linking. OAuth-signup users
    // are verified-by-construction (the IdP attested the address).
    // Email + passkey signups start unverified and graduate to true
    // once the user clicks the verify-email link. Backfill is a
    // best-effort scan based on provider; see migrations.
    emailVerified: v.optional(v.boolean()),
    emailVerifiedAt: v.optional(v.number()),
    createdAt: v.number(),
    // Org-wide admin role. The first user is bootstrapped via the
    // env-var owner allowlist (ownerAllowlist.ts) which keeps
    // working as a fall-back; this field is the authoritative gate
    // for everyone promoted via the admin console afterwards.
    platformRole: v.optional(v.union(v.literal("admin"))),
  })
    .index("by_email", ["email"])
    .index("by_provider", ["provider", "providerId"])
    .index("by_platformRole", ["platformRole"]),

  authIdentities: defineTable({
    userId: v.id("users"),
    provider: v.union(
      v.literal("google"),
      v.literal("microsoft"),
      v.literal("apple"),
      v.literal("github"),
      v.literal("gitlab"),
      v.literal("email"),
      v.literal("passkey"),
      v.literal("oidc"),
    ),
    providerId: v.string(),
    email: v.optional(v.string()),
    createdAt: v.number(),
    lastUsedAt: v.number(),
  })
    .index("by_provider", ["provider", "providerId"])
    .index("by_userId", ["userId"]),

  oauthLinkIntents: defineTable({
    token: v.string(),
    userId: v.id("users"),
    provider: v.union(
      v.literal("google"),
      v.literal("microsoft"),
      v.literal("apple"),
      v.literal("github"),
      v.literal("gitlab"),
    ),
    client: v.optional(v.string()),
    returnTo: v.optional(v.string()),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_token", ["token"])
    .index("by_userId", ["userId"]),

  // accountMergeIntents let a signed-in user request that another of their
  // accounts be merged INTO the current one. The target (currently signed
  // in) creates an intent and gets a short-lived token. Someone signed
  // into the SOURCE account then exchanges that token + their own session
  // to complete the merge — merging is irreversible so we require the
  // source user to actively consent by signing in on the approval URL.
  accountMergeIntents: defineTable({
    token: v.string(),           // short random token carried in URL
    targetUserId: v.id("users"), // account that stays; receives source's data
    targetEmail: v.string(),     // cached for approval-page UX
    status: v.union(v.literal("pending"), v.literal("completed"), v.literal("cancelled")),
    client: v.optional(v.string()),
    expiresAt: v.number(),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_targetUserId", ["targetUserId"]),

  passwordResets: defineTable({
    tokenHash: v.string(),          // SHA-256 of the reset token
    email: v.string(),              // email this reset is for
    userId: v.id("users"),
    expiresAt: v.number(),          // 1 hour TTL
    usedAt: v.optional(v.number()), // set when token is consumed
    createdAt: v.number(),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_email", ["email"]),

  pendingAuth: defineTable({
    pendingToken: v.string(),
    userId: v.id("users"),
    attempts: v.number(),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_pendingToken", ["pendingToken"])
    .index("by_userId", ["userId"]),

  // WebAuthn / passkey credentials. Strictly additive to the existing
  // password + OAuth flows: a user can have N passkeys attached to a
  // single users row alongside any other identity. Public-key only —
  // private material lives on the user's device / iCloud Keychain.
  // credentialId is base64url; counter monotonically increases on each
  // assertion to detect cloned authenticators (informational; iCloud-
  // synced passkeys legitimately keep counter=0).
  passkeys: defineTable({
    userId: v.id("users"),
    credentialId: v.string(),       // base64url; unique per credential
    publicKey: v.string(),          // base64url COSE public key
    counter: v.number(),
    transports: v.optional(v.array(v.string())), // "internal" | "hybrid" | ...
    deviceLabel: v.optional(v.string()),         // user-supplied nickname
    backedUp: v.optional(v.boolean()),           // synced via iCloud / Google
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
  })
    .index("by_credentialId", ["credentialId"])
    .index("by_userId", ["userId"]),

  // Short-lived WebAuthn challenges. Issued by registerStart / loginStart
  // and consumed by the Finish steps. Two flavours so a stolen-but-still-
  // valid challenge can't be cross-used between flows. Anonymous challenges
  // (login without a known userId) carry email==null and are matched by
  // challenge value alone — login completes against whichever user owns
  // the credential the browser produced.
  passkeyChallenges: defineTable({
    challenge: v.string(),         // base64url, ~32 random bytes
    purpose: v.union(v.literal("register"), v.literal("login"), v.literal("signup")),
    userId: v.optional(v.id("users")),  // null for anonymous login start
    expiresAt: v.number(),         // ~5 minutes from issuance
    createdAt: v.number(),
  })
    .index("by_challenge", ["challenge"])
    .index("by_expiresAt", ["expiresAt"]),

  // Email verification tokens — issued at email/passkey signup and on
  // explicit re-send from settings. Click the link → users.emailVerified
  // flips true → email-keyed auto-link unlocks. Tokens are single-use,
  // 24-hour TTL, scoped to a specific email + userId so a token leaked
  // from one inbox can't be redeemed against a different account.
  emailVerifications: defineTable({
    token: v.string(),
    userId: v.id("users"),
    email: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_userId", ["userId"])
    .index("by_expiresAt", ["expiresAt"]),

  sessions: defineTable({
    tokenHash: v.string(),
    userId: v.id("users"),
    deviceId: v.optional(v.string()),
    expiresAt: v.number(),
    createdAt: v.number(),
    // Auth SCOPE (machine-asymmetric-auth-design.md Phase 0). Undefined ⇒
    // "full" (a normal owner login — every existing session is unaffected).
    // "machine" = a managed-cloud box's token: it may heartbeat, report its own
    // state, and pull its OWN resources, but account-level + destructive ops
    // (spend, provision, act on OTHER devices) must reject it. Companion scopes
    // are constrained long-lived tokens for lean-back / tiny / headset surfaces.
    // Undefined remains "full" for backwards compatibility.
    scope: v.optional(v.union(
      v.literal("full"),
      v.literal("machine"),
      v.literal("tv"),
      v.literal("watch"),
      v.literal("vision"),
      v.literal("spatial"),
    )),
    // Rotation grace: when a token is rotated (X-Yaver-Rotate-Token),
    // the immediately-previous tokenHash stays valid until this time
    // (~2 min). Token rotation is otherwise instant-and-permanent, so
    // any client that rotates fire-and-forget (mobile has several
    // independent triggers) could strand an in-flight/concurrent
    // request on the now-dead token → blanket 401. This window lets
    // the new token propagate without the old one dying mid-flight.
    prevTokenHash: v.optional(v.string()),
    prevTokenValidUntil: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_userId", ["userId"])
    .index("by_deviceId", ["deviceId"])
    .index("by_prevTokenHash", ["prevTokenHash"])
    // Lets the daily cleanup cron prune long-expired sessions without
    // scanning the whole table (see cleanup.pruneExpiredSessions).
    .index("by_expiresAt", ["expiresAt"]),

  devices: defineTable({
    userId: v.id("users"),
    deviceId: v.string(),
    // Account-level removal is a tombstone, not a hard delete. Every
    // user-facing inventory filters this row, while keeping the deviceId lets
    // register/heartbeat reject a stale installation instead of letting it
    // silently reappear. A factory-reset machine receives a fresh deviceId
    // when the owner explicitly pairs it again.
    removed: v.optional(v.boolean()),
    removedAt: v.optional(v.number()),
    name: v.string(),
    // User-set short alias used by `yaver ssh <alias>`, the dashboard,
    // and the mobile app. Per-user uniqueness is enforced in the
    // setDeviceAlias mutation. Lower-cased and trimmed before storage
    // so lookups don't have to re-normalize.
    alias: v.optional(v.string()),
    // Owner-chosen interactive shell profile used by `yaver ssh`, the relay
    // terminal, web, and mobile. Deliberately structured rather than an
    // arbitrary command: a compromised control-plane session must not become
    // a silent remote-code-execution primitive. Tool installation is an
    // explicit, streamed action through /install/<tool>.
    sshProfile: v.optional(v.object({
      shell: v.union(v.literal("default"), v.literal("bash"), v.literal("zsh"), v.literal("fish")),
      tmux: v.boolean(),
      tmuxSession: v.optional(v.string()),
      updatedAt: v.number(),
    })),
    // Free-form spoken names for this machine — "my mac mini", "the box at
    // maltepe", "work laptop". Unlike `alias` (one, short, unique, typed at a
    // shell) these are MANY, natural, and never typed: they exist so a driver
    // can say "switch to my mac mini" on CarPlay, where no device picker is
    // allowed on screen. Matched fuzzily on-device (carMachineSwitch.ts), so
    // STT mangling is tolerated. Display/label data only — same privacy class
    // as `alias` and `name`; never a path, IP, or secret.
    voiceHints: v.optional(v.array(v.string())),
    // Fleet labels for selector-based ops ("run on all gpu/arm64/edge
    // machines"). Auto-seeded at first registration from platform +
    // hardware (os, arch, gpu, docker, edge); thereafter user-owned via
    // setDeviceTags. Lower-cased, deduped. Powers Fleet.select({tags}) in
    // the yaver SDK and selectDevices below. Privacy-safe: static
    // capability/affinity labels, never a path or secret.
    tags: v.optional(v.array(v.string())),
    // Coarse egress region (eu|us|ap|na|sa|af|oc) — the region a source sees for
    // this box's outbound traffic, for the multi-vantage device picker. Privacy:
    // COARSE region only, never the egress IP (which stays local). Same class as
    // cloudMachines.region; populated from the agent's cached egress identity.
    geoRegion: v.optional(v.string()),
    platform: v.union(
      v.literal("macos"),
      v.literal("windows"),
      v.literal("linux"),
      v.literal("android"),
      v.literal("ios")
    ),
    deviceClass: v.optional(
      v.union(
        v.literal("desktop"),
        v.literal("edge-mobile"),
        v.literal("server"),
        v.literal("box")
      )
    ),
    // What the PC next to a box is doing, as the box last reported it in its
    // heartbeat (desktop/agent/box_status.go). pcStateSince is the box's clock;
    // whether the box is still heard is lastHeartbeat on this server's clock.
    pcState: v.optional(v.string()),
    pcStateSince: v.optional(v.number()),
    edgeProfile: v.optional(v.object({
      supportsLocalInference: v.boolean(),
      maxModelClass: v.union(
        v.literal("none"),
        v.literal("tiny"),
        v.literal("small"),
        v.literal("medium")
      ),
      preferredTasks: v.array(v.union(
        v.literal("speech"),
        v.literal("ocr"),
        v.literal("vision"),
        v.literal("embedding"),
        v.literal("rerank"),
        v.literal("automation"),
        v.literal("small-llm")
      )),
      memoryMb: v.optional(v.number()),
      batteryPct: v.optional(v.number()),
      isCharging: v.optional(v.boolean()),
      thermalState: v.optional(
        v.union(
          v.literal("nominal"),
          v.literal("warm"),
          v.literal("hot")
        )
      ),
    })),
    // Which app stores this device can build+publish to, e.g.
    // ["ios","android"] on macOS, ["android"] on Linux. A device that
    // advertises any of these IS a publish-farm node — there is no
    // separate farmNodes table for self-hosted machines (the device
    // row is the registration). Privacy-safe: a static capability
    // list, never a path or secret.
    publishCapabilities: v.optional(v.array(v.string())),
    // PROBED deploy capability — which deploy targets this box can actually
    // ship to right now ("testflight", "playstore", "convex", "cloudflare",
    // "npm", …). The honest counterpart to publishCapabilities above, which is
    // a pure OS switch and will claim any Mac can publish iOS even with no
    // Xcode, no signing identity and a keychain that cannot be unlocked
    // headlessly. These lists come from ComputeDeployCapability, which runs the
    // toolchain rather than looking for it.
    //
    // `Blocked` holds only targets this OS COULD satisfy but currently cannot —
    // a Linux box does not report TestFlight as blocked, it reports nothing,
    // because a wall of permanent red says nothing.
    //
    // Privacy: target NAMES only, same class as publishCapabilities. Never tool
    // paths (they carry the home-dir username), versions, secret names, or
    // reason strings. The detail lives behind the device's own P2P
    // GET /deploy/capabilities and never reaches our servers.
    runtimeProjectCatalog: v.optional(v.array(v.object({
      projectName: v.string(),
      repoName: v.optional(v.string()),
      gitProvider: v.optional(v.string()),
      gitRemote: v.optional(v.string()),
      branch: v.optional(v.string()),
      framework: v.optional(v.string()),
      updatedAt: v.number(),
    }))),
    defaultRuntimeProject: v.optional(v.object({
      projectName: v.string(),
      repoName: v.optional(v.string()),
      gitProvider: v.optional(v.string()),
      gitRemote: v.optional(v.string()),
      branch: v.optional(v.string()),
      framework: v.optional(v.string()),
      updatedAt: v.number(),
    })),
    // Connectivity shape + intent, published only on CHANGE (see
    // desktop/agent/conn_status.go). Scalars only — endpoints and candidate
    // addresses are volatile AND forbidden here; they travel peer-to-peer over
    // the relay. This is the SHAPE of the network, never its addresses.
    connStatus: v.optional(
      v.object({
        intent: v.string(),
        tier: v.optional(v.string()),
        onTailnet: v.optional(v.boolean()),
        meshOk: v.optional(v.boolean()),
        nat: v.optional(v.string()),
        at: v.optional(v.number()),
      }),
    ),
    // Resource envelope from the agent's in-process watchdog
    // (desktop/agent/resource_warden.go): pressure level + counters only —
    // never a path, command, or process name. Lets every surface say "this
    // box is starving" BEFORE it goes dark instead of after (2026-07-27
    // fork-exhaustion + OOM double box-death).
    resourcePressure: v.optional(
      v.object({
        level: v.union(v.literal("ok"), v.literal("degraded"), v.literal("critical")),
        canFork: v.optional(v.boolean()),
        availableMb: v.optional(v.number()),
        swapUsedMb: v.optional(v.number()),
        agentRssMb: v.optional(v.number()),
        children: v.optional(v.number()),
        reasons: v.optional(v.array(v.string())),
        at: v.optional(v.number()),
      }),
    ),
    deployCapabilities: v.optional(v.array(v.string())),
    deployCapabilitiesBlocked: v.optional(v.array(v.string())),
    // RFC3339, when the probe last ran. Refreshed every ~6h, so the UI must
    // show the age rather than implying this is live.
    deployCapabilitiesAt: v.optional(v.string()),
    publicKey: v.optional(v.string()),
    // ed25519 signing public key (base64), distinct from `publicKey` (X25519
    // box, encryption-only). Published so the relay can verify per-device
    // request signatures holding only public material — no shared secret on the
    // relay. See docs/yaver-relay-asymmetric-auth.md.
    signPublicKey: v.optional(v.string()),
    // Legacy migration fields. New agents never send network coordinates;
    // heartbeat removes any old values and list APIs redact them.
    quicHost: v.optional(v.string()),
    // Legacy migration field. New writes clear it; clients receive [] and use
    // their Keychain/Keystore-backed device-to-device access profile instead.
    localIps: v.optional(v.array(v.string())),
    // Legacy migration field; new writes clear it.
    publicEndpoints: v.optional(v.array(v.string())),
    quicPort: v.number(),
    isOnline: v.boolean(),
    runnerDown: v.optional(v.boolean()),  // true when runner crashed and all retries exhausted
    runners: v.optional(v.array(v.object({
      taskId: v.string(),
      runnerId: v.string(),
      model: v.optional(v.string()),
      pid: v.number(),
      status: v.string(),
      title: v.string(),
      // checkedAt — when the AGENT last looked at local state (epoch ms).
      // Freshness of the ROW.
      checkedAt: v.optional(v.number()),
      installed: v.optional(v.boolean()),
      ready: v.optional(v.boolean()),
      authConfigured: v.optional(v.boolean()),
      // authPresent — the runner's own CLI says a credential is on that
      // machine. LOCAL evidence: it cannot see a server-side revocation.
      authPresent: v.optional(v.boolean()),
      // authVerified — the credential was EXERCISED against the provider and
      // the provider answered (a completed turn / OAuth exchange), or was
      // explicitly refused by it (in which case authConfigured is false).
      //
      // These are two fields because on 2026-07-27 they were one, and it
      // claimed a revoked Claude token was verified. See
      // RunnerRuntimeStatus.AuthVerified in desktop/agent/runner_auth.go.
      authVerified: v.optional(v.boolean()),
      // authVerifiedAt — when the PROVIDER last spoke (epoch ms). Freshness of
      // the VERDICT, which is NOT the same as freshness of the row. Without
      // it, persisting "authenticated" would just relocate the false green
      // from the agent's memory into this table.
      authVerifiedAt: v.optional(v.number()),
      // authSource — a LABEL ("claude.ai · max", "codex login status", or a
      // home-relative "~/.codex/auth.json"). Never an absolute path: the agent
      // sanitizes these in sanitizeRunnerInfosForConvex because an absolute
      // path leaks the user's home-directory username.
      authSource: v.optional(v.string()),
      warning: v.optional(v.string()),
      error: v.optional(v.string()),
    }))),
    // Durable device capability inventory: which first-class coding CLIs
    // are installed on this machine. Intentionally narrow: presence only,
    // never auth state or credentials.
    installedRunnerIds: v.optional(v.array(v.string())),
    lastHeartbeat: v.number(),
    // Real-time tunnel state pushed by the relay server when an
    // agent's QUIC tunnel registers / deregisters. Optional because
    // only deployments with CONVEX_PRESENCE_URL + _SECRET wired on
    // the relay populate it. When present, clients show tunnel
    // connect/disconnect within ~2s end-to-end.
    lastTunnelEvent: v.optional(v.object({
      online:      v.boolean(),
      at:          v.number(),                     // epoch ms
      peerAddr:    v.optional(v.string()),         // relay-observed source
      connectedAt: v.optional(v.number()),         // epoch ms; matches the connect event
      durationSec: v.optional(v.number()),         // populated on disconnect
    })),
    // Self-reported by the agent on every heartbeat: does this box currently
    // have a LIVE relay tunnel (registered + serving)? Distinct from
    // lastTunnelEvent (relay-pushed, opt-in). Lets clients show "online · no
    // relay path" instead of a bare "online" that 502s when the phone is
    // off-LAN. Stored in-place (last value only, no history).
    relayConnected: v.optional(v.boolean()),
    // Can this agent actually reboot its host? Verified on the box (root, or
    // passwordless sudo) — NOT inferred from the OS. Published so every surface
    // can say "reboot unavailable — no permission on this machine" without
    // probing the box, and offer the opt-in grant instead of a dead button.
    // A boolean capability: no paths, no secrets (privacy contract).
    canReboot: v.optional(v.boolean()),
    // Short-lived device code this box is offering so an owner who is already
    // signed in elsewhere can sign it back in with one tap. Present only while
    // the box's own session is dead, which is precisely when no other channel
    // to it works. An invitation, not a credential: redeeming it requires the
    // approver's bearer token, so publishing it grants a stranger nothing.
    pendingAuthCode: v.optional(v.string()),
    pendingAuthCodeAt: v.optional(v.number()),
    createdAt: v.number(),
    // Bootstrap state: true when agent is running without a valid token.
    // Clients show a "NEEDS AUTH" badge and can auto-pair via relay.
    needsAuth: v.optional(v.boolean()),
    // hardwareId is a stable per-machine fingerprint reported by
    // the agent on registration and every heartbeat. Used by the
    // remote-OAuth-trigger flow: when an agent loses its token
    // and re-enters bootstrap mode, the original host can call
    // /auth/recover with their Convex token and we look up the
    // device by hardwareId to confirm they own it.
    hardwareId: v.optional(v.string()),
    hardwareProfile: v.optional(hardwareProfile),
    // Live disk gauge, refreshed every heartbeat. Lets any surface show
    // "this box is 92% full" without first connecting to the agent.
    storage: v.optional(storageSnapshot),
    recoveryPosture: v.optional(recoveryPosture),
    // First-class connection policy/state for this machine. This is a
    // privacy-safe control-plane summary: transport kind + active/preferred,
    // never relay hostnames, VPN IPs, or secrets. Heartbeat seeds it from
    // current config/detection so clients do not have to infer whether
    // "100.x" means Tailscale, Headscale, or an arbitrary CGNAT address.
    connectionPreferences: v.optional(v.array(connectionPreference)),
    // Version string of the Go agent binary currently running on this
    // device (e.g. "1.99.36"). Reported on register and refreshed at
    // most once every 24 hours via heartbeat — the mutation side is
    // what enforces the cadence so older agents that send on every
    // heartbeat still don't generate unnecessary writes. Missing =
    // "no version info" in the dashboard.
    agentVersion: v.optional(v.string()),
    agentVersionReportedAt: v.optional(v.number()),

    // Desired-state update request. Set by any surface that wants this
    // box on a newer agent; the agent reads it back off its own
    // heartbeat response and self-updates, then clears it by reporting
    // the new agentVersion.
    //
    // Why a field on the row rather than agentRescueCommands, which
    // already has a `reinstall-latest` command: that queue carries a
    // 5-minute TTL (a deliberate replay-window cap on a shell-adjacent
    // channel) and its executor is Linux/.deb-only. A box that is
    // offline for six minutes — the whole case this exists for — would
    // never see the command. Desired state has no expiry: whenever the
    // box comes back, it converges. The two are different lifetimes,
    // not duplicates: rescue is "do this now, while I'm watching",
    // this is "be on this version whenever you next wake up".
    //
    // This is also the ONLY update trigger that works from tvOS,
    // watchOS and Wear OS. Those surfaces can reach Convex but cannot
    // reach the box (tvOS is direct-LAN with no relay; the watches hold
    // no box host at all when phone-paired), so the POST /agent/update
    // path web and mobile use is unavailable to them.
    //
    // Empty string is not a valid value — absent means "nothing
    // requested". "latest" means "whatever GitHub says is newest at the
    // time you read this", which is what every surface sends today; a
    // concrete "1.99.309" pins a specific release.
    desiredAgentVersion: v.optional(v.string()),
    desiredAgentVersionRequestedAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_deviceId", ["deviceId"])
    .index("by_hardwareId", ["hardwareId"]),

  // Physical phones/tablets attached to an AwakePC agent host. This is discovery
  // metadata only: opaque id + model/capability state. ADB serials, network
  // addresses, screen pixels and input events remain on the host/P2P path.
  realDevices: defineTable({
    userId: v.id("users"),
    realDeviceId: v.string(),
    hostDeviceId: v.string(),
    name: v.string(),
    platform: v.union(v.literal("android"), v.literal("ios")),
    kind: v.string(),
    osVersion: v.optional(v.string()),
    transport: v.union(v.literal("usb"), v.literal("wifi")),
    capabilities: v.array(v.string()),
    capture: v.string(),
    online: v.boolean(),
    lastSeen: v.number(),
    registeredAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_real_device", ["realDeviceId"])
    .index("by_host", ["hostDeviceId"]),

  // Public client keys for direct credential handoff. This table is a device
  // directory, never a mailbox: API keys, encrypted envelopes, nonces and QR
  // payloads are forbidden here. A sender uses the authenticated account list
  // to prove that a scanned request's deviceId + X25519 key belong to its own
  // account before it reveals which credentials are available.
  credentialHandoffDevices: defineTable({
    userId: v.id("users"),
    deviceId: v.string(),
    publicKey: v.string(),
    platform: v.string(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_device", ["userId", "deviceId"]),

  // Pending device claims — bootstrap-mode boxes that registered a relay
  // tunnel but have no Convex row yet. Created when a fresh agent runs
  // `yaver serve` with no token AND no prior Convex device record:
  // /devices/bootstrap returns "Device not found", and the agent retries
  // against /devices/bootstrap-pending with its relay password. The
  // password's SHA-256 hash is the only per-user signal we have without
  // a session token — it lets the user's dashboard list "boxes that just
  // joined my relay but I haven't claimed yet" and convert them into
  // owned `devices` rows with one tap.
  //
  // Why a separate table instead of allowing devices.userId to be optional:
  //   - keeps every devices.userId-scoped query (the vast majority) free
  //     of "is this row actually mine" branching;
  //   - the row only lives until the user claims it OR the cron sweeps
  //     stale entries — short-lived state, not real device state;
  //   - mismatch between agent-supplied identity (deviceId/hardwareId/
  //     publicKey) and an existing devices row is a hard rejection
  //     instead of an accidental ownership flip.
  //
  // Lifecycle: created on bootstrap-pending; refreshed on every retry;
  // deleted on claimPendingDevice or by stale-claim sweep (>24h since
  // lastSeenAt with no claim).
  pendingDeviceClaims: defineTable({
    deviceId: v.string(),
    hardwareId: v.string(),
    publicKey: v.string(),
    name: v.optional(v.string()),
    platform: v.optional(v.string()),
    quicHost: v.optional(v.string()),
    quicPort: v.optional(v.number()),
    // SHA-256 hex of the relay password the agent registered with.
    // We never store the plaintext — the user's managedRelays.password
    // gets hashed for the same comparison.
    relayPasswordHash: v.string(),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    // Best-effort label populated when we can resolve the hash to a
    // managedRelay (helps the UI explain "this came in via your relay
    // 'home-mac'"). Optional: self-hosted shared-password setups won't
    // have it.
    relayLabel: v.optional(v.string()),
  })
    .index("by_relayPasswordHash", ["relayPasswordHash"])
    .index("by_deviceId", ["deviceId"])
    .index("by_hardwareId", ["hardwareId"])
    .index("by_lastSeenAt", ["lastSeenAt"]),

  // deviceProducts — the manufacturer/3rd-party registry for zero-touch
  // (DPP-style) provisioned hardware. A "product" is a SKU/model that a
  // builder (Talos, or any third party shipping AwakePC-powered boxes)
  // mints device identities under: "Talos Edge Node", "yaver blackbox",
  // etc. Owned by the builder's user account; surfaced in the claim UI so
  // an end user scanning a QR sees a friendly model name instead of a raw
  // deviceId. Privacy-safe: a slug + display strings, no secrets, no paths.
  //
  // The flow this enables: builder runs `yaver provision mint --model
  // <productId>` at flash time, which generates a per-device Ed25519
  // bootstrap keypair, prints the PUBLIC key + a one-time claimSecret as a
  // QR on the label, and registers a provisionedDevices row here. End user
  // scans the QR (device still powered off) → claimProvisionedDevice binds
  // the device to them → the box attests with its private key on first
  // boot and self-credentials. See provisioning.ts.
  deviceProducts: defineTable({
    // Stable slug, unique per builder account (e.g. "talos-edge-v1").
    productId: v.string(),
    // The builder/manufacturer account that owns this product line and is
    // authorized to mint devices under it.
    ownerUserId: v.id("users"),
    // Human-facing model name shown in the claim UI ("Talos Edge Node").
    name: v.string(),
    vendor: v.optional(v.string()),
    // Informational list of services the image auto-starts post-claim
    // (companion/onboarding wires the actual execution). Display only.
    defaultServices: v.optional(v.array(v.string())),
    createdAt: v.number(),
  })
    .index("by_productId", ["productId"])
    .index("by_owner", ["ownerUserId"]),

  // provisionedDevices — the pre-claim holding + attestation table for
  // zero-touch hardware. This is the DPP "bootstrapping public key" store:
  // the device's Ed25519 PUBLIC key and a hash of its one-time claimSecret
  // are registered here at flash/mint time, before the device has ever
  // powered on. Convex never sees the private key (it lives only on the SD
  // seed) nor the raw claimSecret (only its SHA-256, like relay passwords).
  //
  // Lifecycle / status:
  //   minted   — keypair registered, nobody owns it yet. A booting device
  //              attesting here gets {awaiting-claim} and keeps polling.
  //   claimed  — an end user scanned the QR and bound ownership; the next
  //              successful attestation mints them a session token.
  //   active   — device has attested and is credentialed (devices row
  //              created via the normal registerDevice path).
  //   revoked  — ownership reset (re-flash / factory reset / admin).
  //
  // Why separate from pendingDeviceClaims: that table is relay-password-
  // scoped and requires the box to already be online; this one is
  // cryptographic (pre-shared public key + claimSecret) and works
  // scan-before-boot, through NAT, on any network. Different trust model.
  provisionedDevices: defineTable({
    deviceId: v.string(),
    // Ed25519 bootstrap public key (base64 std), minted at flash time and
    // printed in the QR. Attestation signatures are verified against this.
    publicKey: v.string(),
    // SHA-256 hex of the one-time claimSecret. Proves possession of the
    // physical QR/label at claim time and the SD seed at attest time.
    // Plaintext secret never stored (privacy contract, mirrors relay pw).
    claimSecretHash: v.string(),
    productId: v.optional(v.string()),
    // Denormalized model name for the claim UI without a join.
    model: v.optional(v.string()),
    // Null until an end user claims via scanning the QR. First-claim-wins.
    ownerUserId: v.optional(v.id("users")),
    // Who made this row at flash time. Only that account may write new keys
    // onto it or revoke it while nobody has claimed it (ownership.ts).
    mintedByUserId: v.optional(v.id("users")),
    status: v.union(
      v.literal("minted"),
      v.literal("claimed"),
      v.literal("active"),
      v.literal("revoked")
    ),
    name: v.optional(v.string()),
    platform: v.optional(v.string()),
    mintedAt: v.number(),
    claimedAt: v.optional(v.number()),
    activatedAt: v.optional(v.number()),
    // Last time the device attempted attestation — lets the claim UI show
    // "device is waiting to be claimed (last seen 2m ago)".
    lastAttestAt: v.optional(v.number()),
  })
    .index("by_deviceId", ["deviceId"])
    .index("by_owner", ["ownerUserId"])
    .index("by_publicKey", ["publicKey"]),

  // Rescue command queue — the *only* control channel that survives a
  // broken relay tunnel. The agent's heartbeat (independent network
  // path from the relay) polls here for pending commands and executes
  // them. Web UI / mobile / CLI write into this table when a device
  // is wedged and the normal /agent/* endpoints aren't reachable.
  //
  // Security: command is a strict enum (no arbitrary shell), only the
  // device's owner can queue (enforced in agentRescue.ts), 5-minute
  // TTL caps the replay window, single-claim semantics enforced via
  // status transition. Every queue/claim/result row is mirrored into
  // securityEvents for the audit trail.
  agentRescueCommands: defineTable({
    deviceId: v.string(),
    ownerUserId: v.id("users"),
    // Strict enum so a compromised UI cannot inject arbitrary shell.
    // Add new variants here AND in the agent's rescue.go dispatch.
    command: v.union(
      v.literal("restart"),
      v.literal("reinstall-latest"),
      v.literal("tunnel-reset"),
      v.literal("auth-reset"),
    ),
    // Per-command params. `version` is for `reinstall-latest`.
    // Empty for `restart`, `tunnel-reset`, `auth-reset`.
    params: v.optional(v.object({
      version: v.optional(v.string()),
    })),
    status: v.union(
      v.literal("pending"),
      v.literal("claimed"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("expired"),
    ),
    result: v.optional(v.string()),       // stdout tail or error
    createdAt: v.number(),
    claimedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    expiresAt: v.number(),                // createdAt + 5*60*1000
    sourceSurface: v.optional(v.string()), // "web" | "mobile" | "cli" — for audit
  })
    .index("by_device_status", ["deviceId", "status"])
    .index("by_owner", ["ownerUserId"]),

  downloads: defineTable({
    platform: v.union(
      v.literal("macos"),
      v.literal("windows"),
      v.literal("linux"),
      v.literal("android"),
      v.literal("ios")
    ),
    arch: v.string(),
    format: v.string(),
    version: v.string(),
    filename: v.string(),
    storageId: v.id("_storage"),
    size: v.number(),
    createdAt: v.number(),
  })
    .index("by_platform", ["platform"])
    .index("by_platform_arch_format", ["platform", "arch", "format"]),

  developerSurveys: defineTable({
    userId: v.id("users"),
    isDeveloper: v.boolean(),
    languages: v.optional(v.array(v.string())),
    experienceLevel: v.optional(v.string()),
    role: v.optional(v.string()),
    companySize: v.optional(v.string()),
    useCase: v.optional(v.string()),
    completedAt: v.number(),
  }).index("by_userId", ["userId"]),

  platformConfig: defineTable({
    key: v.string(),
    value: v.string(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  authLogs: defineTable({
    level: v.union(v.literal("info"), v.literal("error"), v.literal("warn")),
    provider: v.string(),
    step: v.string(),
    message: v.string(),
    details: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),

  userSettings: defineTable({
    userId: v.id("users"),
    // Per-client appearance rather than one account-wide switch: a bright TV
    // room may prefer light while the phone remains dark. Unset means dark on
    // every surface, preserving AwakePC's existing factory default.
    appearanceThemeBySurface: v.optional(
      v.array(v.object({
        surface: v.string(),
        theme: v.union(v.literal("light"), v.literal("dark")),
        updatedAt: v.number(),
      })),
    ),
    // Which tab the mobile app opens on ("projects" | "tasks"). Account-scoped
    // so it follows the user across devices. Not a secret and not derivable
    // from anything else, so it belongs in Convex rather than on the box.
    startupScreen: v.optional(v.string()),
    // Vibing render consent. Undefined is deliberately OFF: a coding turn may
    // suggest a render, but only this opt-in may execute it automatically.
    autoRenderVibing: v.optional(v.boolean()),
    forceRelay: v.optional(v.boolean()),
    runnerId: v.optional(v.string()),
    customRunnerCommand: v.optional(v.string()),
    relayUrl: v.optional(v.string()),
    relayPassword: v.optional(v.string()),
    tunnelUrl: v.optional(v.string()),
    // Speech-to-text settings
    speechProvider: v.optional(v.string()),      // "on-device" | "openai" | "deepgram" | "assemblyai"
    speechApiKey: v.optional(v.string()),         // legacy only; never returned/updated by /settings
    ttsEnabled: v.optional(v.boolean()),          // read responses aloud
    ttsProvider: v.optional(v.string()),          // "device" | "openai" | "cartesia" preference only
    ttsTaskMode: v.optional(v.boolean()),         // run tasks in TTS mode: agent leads replies with a spoken-style summary (text only; no audio synthesized)
    // Legacy storage compatibility only. The response-detail control was
    // removed in d2d3c53fc, but existing production rows still carry this
    // field. Convex validates stored documents before deploying a new schema,
    // so removing the validator before migrating those rows makes every
    // backend release fail closed. Keep accepting the dormant value until a
    // deployed migration has removed it from all environments.
    verbosity: v.optional(v.number()),
    keyStorage: v.optional(v.string()),            // legacy preference; provider keys stay local/vault-only
    // When true, the mobile + (eventually) web tasks `+` button opens a
    // device + agent picker before the compose modal. Lets one task
    // route to a specific machine + runner instead of always using the
    // currently-connected device. Default: undefined → off. Stored on
    // the user record (not per-device) so the preference roams across
    // phones/web logins.
    multiTargetMode: v.optional(v.boolean()),
    // How many machines a surface connects to at once: "all" (default) or
    // "single". Unset means "all" — fan-out is the product default and this
    // field exists only to let a user downgrade. Read by every surface out of
    // the /settings payload they already fetch, so it costs no extra call.
    connectionMode: v.optional(v.string()),
    // Rare/specialized More-tab tools the user explicitly wants visible.
    // Stored as string IDs only, no per-device details or sensitive data.
    // Omitted/empty = keep the default More menu focused.
    moreOptionalTools: v.optional(v.array(v.string())),
    // Preferred device for auto-connect when the user has more than one
    // machine registered. When set, mobile / desktop / web will attach
    // to this device on login if it's online, skipping the "pick one"
    // prompt. Cleared (undefined) = no preference → manual pick only
    // when N > 1. When N == 1 we always auto-connect regardless.
    // Value is devices.deviceId (uuid), not an Id<"devices">, so the
    // pref survives a device record being deleted and re-created.
    primaryDeviceId: v.optional(v.string()),
    // Fleet roles: primaryDeviceId is the single user-selected master;
    // workerDeviceIds are eligible execution nodes. A device may be in both so
    // Codex/Claude can coordinate OpenCode locally on one machine.
    // showWorkerDevices controls
    // progressive disclosure across clients, not authorization or routing.
    workerDeviceIds: v.optional(v.array(v.string())),
    showWorkerDevices: v.optional(v.boolean()),
    opportunisticFleet: v.optional(v.boolean()),
    // Optional second elevated device. Surfaced via `yaver secondary
    // {set,unset,status}`, `yaver ssh secondary`, the mobile + web
    // pickers, and the watchdog (gets the same tight 90s staleness
    // threshold as primary). Same validation as primary: must be one
    // of the caller's owned devices. Most users will leave this unset.
    secondaryDeviceId: v.optional(v.string()),
    // Per-device primary coding agent preference. The dashboard reads
    // this when it connects to a device and pre-selects the named
    // runner so the user doesn't have to pick "codex" every time on
    // the box that's signed into Codex but not Claude. Stored as an
    // array of {deviceId, runnerId} pairs (rather than a record/map)
    // so the schema works on every Convex version we currently
    // support. deviceId matches devices.deviceId (uuid), runnerId
    // matches the agent's runner.id ("claude" / "codex" / "aider" /
    // "ollama" / "aider-ollama" / "opencode" / "goose").
    //
    // Cleared (undefined) for the device → fall back to the previous
    // selection logic (agent's own default, then first installed).
    primaryRunnerByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          runnerId: v.string(),
          // Optional model hint seeded into the runner at spawn time.
          // Examples:
          //   runnerId=claude → model="claude-opus-4-8" / "claude-sonnet-4-6" / "claude-haiku-4-5"
          //   runnerId=codex  → model="gpt-5-codex" / "gpt-5"
          //   runnerId=ollama → model="qwen2.5-coder:14b"
          // Empty/undefined = runner's own default (preserves legacy
          // rows without a model field).
          model: v.optional(v.string()),
          // Codex-only reasoning preference paired with the model. Kept in
          // the same per-device row so every client (phone, web, TV) starts
          // the next vibe with one coherent runner/model/effort selection.
          reasoningEffort: v.optional(v.string()),
          // Optional non-secret runner sub-selection. Today this is
          // primarily for OpenCode's `--agent <mode>` (build / plan /
          // custom agents). Other runners ignore it.
          mode: v.optional(v.string()),
          // Optional non-secret provider hint (e.g. "zai", "glm",
          // "ollama"). Secrets still stay on the machine in
          // opencode.json / env / vault; Convex only stores the
          // user's cross-surface preference.
          provider: v.optional(v.string()),
        }),
      ),
    ),
    // Latest non-secret OpenCode config observed per device. This is a cache
    // of ~/.config/opencode/opencode.json metadata so web/mobile can render
    // the right provider/model immediately, then refresh from the live agent.
    // Never store API keys here; only provider ids, model ids, mode/agent ids,
    // diagnostics, and timestamps.
    opencodeConfigByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          model: v.optional(v.string()),
          provider: v.optional(v.string()),
          defaultAgent: v.optional(v.string()),
          buildModel: v.optional(v.string()),
          planModel: v.optional(v.string()),
          models: v.optional(v.array(v.object({
            id: v.string(),
            name: v.optional(v.string()),
            provider: v.optional(v.string()),
            isDefault: v.optional(v.boolean()),
            source: v.optional(v.string()),
          }))),
          providers: v.optional(v.array(v.object({
            id: v.string(),
            name: v.optional(v.string()),
            baseUrl: v.optional(v.string()),
            hasApiKey: v.optional(v.boolean()),
            models: v.optional(v.array(v.string())),
          }))),
          agents: v.optional(v.array(v.object({
            name: v.string(),
            model: v.optional(v.string()),
            description: v.optional(v.string()),
            isBuiltin: v.optional(v.boolean()),
          }))),
          diagnostics: v.optional(v.array(v.string())),
          updatedAt: v.number(),
        }),
      ),
    ),
    // Privacy-limited runtime project memory. Convex stores only the project
    // display name and remote repository identity per machine so Settings can
    // pick a default across web/mobile/tablet/etc. Absolute local paths stay on
    // the machine and are resolved from the live agent inventory at runtime.
    defaultRuntimeProjectByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          projectName: v.string(),
          repoName: v.optional(v.string()),
          gitProvider: v.optional(v.string()),
          gitRemote: v.optional(v.string()),
          branch: v.optional(v.string()),
          framework: v.optional(v.string()),
          updatedAt: v.number(),
        }),
      ),
    ),
    // OPTIONAL machine-role slicing (docs/architecture/RUNNER_RENDER_SPLIT.md):
    // runner machine (AI tasks / vibing) vs render machine (source, builds,
    // previews). No row = single-box behavior; runner and render MAY be the
    // same device. Row without projectName = account-wide favorite. Identity
    // only — deviceIds + mode flags, never hostnames or paths.
    machineRolesByProject: v.optional(
      v.array(
        v.object({
          projectName: v.optional(v.string()),
          runnerDeviceId: v.string(),
          secondaryRunnerDeviceId: v.optional(v.string()),
          renderDeviceId: v.optional(v.string()),
          secondaryRenderDeviceId: v.optional(v.string()),
          workspace: v.optional(v.union(v.literal("runner-clone"), v.literal("render-ssh"))),
          autoPush: v.optional(v.union(v.literal("never"), v.literal("ask"), v.literal("always"))),
          updatedAt: v.number(),
        }),
      ),
    ),
    // Saved render target per (device, project) — with a default project this
    // lets the Vibing tab render without a click. Stable target identity only
    // (targetId like "browser-iframe" / "android-device"), never URLs, ports
    // or device serials. Row without projectName = machine-wide fallback.
    defaultRuntimeTargetByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          projectName: v.optional(v.string()),
          targetId: v.string(),
          targetKind: v.optional(v.string()),
          updatedAt: v.number(),
        }),
      ),
    ),
    runtimeProjectCatalogByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          projects: v.array(
            v.object({
              projectName: v.string(),
              repoName: v.optional(v.string()),
              gitProvider: v.optional(v.string()),
              gitRemote: v.optional(v.string()),
              branch: v.optional(v.string()),
              framework: v.optional(v.string()),
              updatedAt: v.number(),
            }),
          ),
          updatedAt: v.number(),
        }),
      ),
    ),
    // Per-device external-MCP catalog (2026-08-13). Which user-registered MCP
    // servers live on which machine — seeded by the Go agent's heartbeat
    // (agentSync:batchSync mcpCatalog → userSettings.set mcpCatalogForDevice)
    // so the web chat + mobile composers can offer another machine's MCPs.
    // Privacy-limited: names/URLs/cached tool counts only; auth tokens never
    // leave the agent.
    mcpCatalogByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          servers: v.array(
            v.object({
              name: v.string(),
              url: v.string(),
              enabled: v.boolean(),
              toolCount: v.optional(v.number()),
            }),
          ),
          updatedAt: v.number(),
        }),
      ),
    ),
    // Per-device MCP selection preference (2026-08-09). The canonical
    // cross-surface memory for which MCP servers a task should attach, plus
    // whether AwakePC's own `yaver mcp` doorway is included (default true).
    // Privacy-limited: MCP names only (server URLs/keys stay on the agent).
    // Row without mcpServers = default selection (no externals, yaver on).
    mcpServersByDevice: v.optional(
      v.array(
        v.object({
          deviceId: v.string(),
          mcpServers: v.optional(v.array(v.string())),
          includeYaverMcp: v.optional(v.boolean()),
          updatedAt: v.number(),
        }),
      ),
    ),
    // Per-subsystem managed: true|false toggle. true = use AwakePC's
    // hosted infrastructure for that subsystem (managed relay,
    // managed analytics, managed storage, …). false = user hosts
    // their own (their Cloudflare, their Plausible, their VPS). The
    // endgame: one checkbox per feature, every AwakePC surface honors
    // the same choice without the user juggling per-provider configs.
    //
    // Omitted fields mean "not yet chosen" — the feature keeps its
    // legacy behaviour until the user explicitly opts in/out. Any
    // new subsystem adopting the pattern adds an optional field
    // here; the dashboard/mobile/web Settings page enumerates the
    // schema and shows a toggle per subsystem automatically.
    managed: v.optional(v.object({
      relay:     v.optional(v.boolean()),  // today wired via relayUrl/platformConfig fallback; setting this to true forces the platform relay
      dns:       v.optional(v.boolean()),
      analytics: v.optional(v.boolean()),
      storage:   v.optional(v.boolean()),
      email:     v.optional(v.boolean()),
      ci:        v.optional(v.boolean()),
      voice:     v.optional(v.boolean()),
      llm:       v.optional(v.boolean()),
    })),
    deployPreferences: v.optional(v.object({
      web: v.optional(v.string()),
      convex: v.optional(v.string()),
      npm: v.optional(v.string()),
      testflight: v.optional(v.string()),
      play: v.optional(v.string()),
    })),
    // Per-capability à-la-carte opt-in for the metered AwakePC-managed
    // services (distinct from `managed` above, which only picks WHO
    // hosts a subsystem). This is the user's explicit "charge me to run
    // this capability for me" switch, keyed to the managedUsage meter
    // `kind` (see managedMeter.ts). Each is independent — a normie can
    // enable `reload` alone, or `reload`+`backend`+`web`, etc. (the
    // à-la-carte ladder, docs/yaver-normie-concierge-fair-metering.md).
    //
    // Effective REAL billing for a (user, kind) requires all three:
    //   global meter flag (YAVER_MANAGED_METER_LIVE)
    //   AND this per-user opt-in == true
    //   AND wallet balance > 0
    // Omitted/false → that capability stays dry-run (simulated) for this
    // user even when the global flag is live (fail-closed per-user; the
    // gate lives in managedMeter.recordManagedUsage). reload + agentBox
    // both route through the COMPUTE meter (cloudLifecycle.ts), not
    // managedMeter; they're tracked here for the cockpit ladder/UX, and
    // gated on the compute side. Counter/label-only; no secrets.
    managedServices: v.optional(v.object({
      reload:    v.optional(v.boolean()),  // Hermes build-native on the pooled farm → compute
      backend:   v.optional(v.boolean()),  // managed Convex proxy                   → backend
      web:       v.optional(v.boolean()),  // managed Cloudflare proxy               → web
      agentBox:  v.optional(v.boolean()),  // always-on Claude Code/Codex box        → compute
      inference: v.optional(v.boolean()),  // AwakePC gateway (only if no own AI key)  → inference
      publish:   v.optional(v.boolean()),  // Mac-farm App Store / Play              → publish
    })),
    // Reusable, non-credential publisher identity for guided store enrollment.
    // Passwords, payment details, tax IDs, signing keys and API credentials are
    // intentionally absent; those remain with the platform or in AwakePC vault.
    publisherProfile: v.optional(v.object({
      entityType: v.optional(v.union(v.literal("individual"), v.literal("organization"))),
      legalName: v.optional(v.string()),
      publisherName: v.optional(v.string()),
      dunsNumber: v.optional(v.string()),
      countryCode: v.optional(v.string()),
      addressLine1: v.optional(v.string()),
      addressLine2: v.optional(v.string()),
      city: v.optional(v.string()),
      region: v.optional(v.string()),
      postalCode: v.optional(v.string()),
      website: v.optional(v.string()),
      businessEmail: v.optional(v.string()),
      supportEmail: v.optional(v.string()),
      phone: v.optional(v.string()),
      programs: v.optional(v.array(v.object({
        platform: v.string(),
        status: v.string(),
        updatedAt: v.number(),
      }))),
      updatedAt: v.number(),
    })),
  }).index("by_userId", ["userId"])
    .index("by_relayPassword", ["relayPassword"]),

  // Per-minute CPU/RAM/disk metrics from desktop agents (last 1 hour kept)
  deviceMetrics: defineTable({
    deviceId: v.string(),       // matches devices.deviceId
    timestamp: v.number(),      // epoch ms
    cpuPercent: v.number(),     // 0-100
    memoryUsedMb: v.number(),
    memoryTotalMb: v.number(),
    // Optional: older agents don't send it, so it must not be required or
    // every pre-upgrade heartbeat fails validation.
    diskPercent: v.optional(v.number()), // 0-100, root/home volume
  })
    .index("by_deviceId", ["deviceId", "timestamp"]),

  // Device lifecycle events (crashes, restarts, OOM, etc.)
  deviceEvents: defineTable({
    deviceId: v.string(),
    event: v.union(
      v.literal("crash"),
      v.literal("restart"),
      v.literal("oom"),
      v.literal("started"),
      v.literal("stopped"),
    ),
    details: v.optional(v.string()),
    timestamp: v.number(),
  })
    .index("by_deviceId", ["deviceId", "timestamp"]),

  deviceCodes: defineTable({
    userCode: v.string(),
    deviceCode: v.string(),
    status: v.union(v.literal("pending"), v.literal("authorized"), v.literal("expired")),
    machineName: v.optional(v.string()),
    platform: v.optional(v.string()),
    arch: v.optional(v.string()),
    shell: v.optional(v.string()),
    environment: v.optional(v.string()),
    runtimeVersion: v.optional(v.string()),
    preferredProvider: v.optional(v.string()),
    isWsl: v.optional(v.boolean()),
    deviceId: v.optional(v.string()),
    approvedUserId: v.optional(v.id("users")),
    approvedAt: v.optional(v.number()),
    claimHandle: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    authorizeAttempts: v.optional(v.number()),
    lastAuthorizeAttemptAt: v.optional(v.number()),
    pendingToken: v.optional(v.string()),
    // Owner HINT for the proactive phone-approval event ("mobil onay"): a
    // re-authing TV/headset passes the userId it remembers from its last
    // session, so that user's signed-in phone can list this pending code
    // and offer one-tap approve (number-match against the TV screen). A
    // hint GRANTS NOTHING — authorization still requires the hinted user's
    // authenticated session; a wrong/forged hint only produces a prompt
    // the user declines.
    ownerHintUserId: v.optional(v.id("users")),
    // LAN approval (2026-08-13): same-network sign-in for surfaces that can
    // see a local beacon (phone app, Electron GUI). The waiting device
    // broadcasts {approveNonce, matchCode, expiresAtMs} — NEVER the userCode —
    // so a LAN eavesdropper cannot hijack the code into their own account.
    // approveNonce: random 32-hex; lookup key for POST /auth/device-code/lan-approve.
    // matchCode: 3-digit number the TV shows and the approver displays for
    //   visual confirmation (WhatsApp-style number matching).
    // lanApproverUserId/Email + lanPendingExpiresAt: set when an authenticated
    //   surface requests approval; the TV's poll sees the approver's identity
    //   and the user presses Allow/Deny on the TV itself (single-use window).
    approveNonce: v.optional(v.string()),
    matchCode: v.optional(v.string()),
    lanApproverUserId: v.optional(v.id("users")),
    lanApproverEmail: v.optional(v.string()),
    lanPendingExpiresAt: v.optional(v.number()),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_userCode", ["userCode"])
    .index("by_deviceCode", ["deviceCode"])
    .index("by_ownerHint", ["ownerHintUserId", "status"])
    .index("by_approveNonce", ["approveNonce"])
    // Lazy cleanup scanned this table with an unindexed .filter(), so a flood
    // of live (non-expired) rows made every subsequent insert O(table) — a
    // self-amplifying cost bomb. This index makes expiry pruning O(matches).
    .index("by_expiresAt", ["expiresAt"]),

  // Fixed-window rate-limit counters (rateLimiter.ts). One row per bucket
  // ("<limitName>:<subject>"), reset when its window rolls over. Keyed opaque
  // so per-IP, per-user, and global backstops all share the same table — the
  // global buckets are what cap total spend when an attacker rotates IPs/proxies.
  rateLimits: defineTable({
    key: v.string(),
    windowStart: v.number(),
    count: v.number(),
  }).index("by_key", ["key"]),

  // Teams (shared machines, centralized billing)
  teams: defineTable({
    teamId: v.string(),             // short unique ID (e.g. "team_abc123")
    name: v.string(),               // "Acme Engineering"
    ownerId: v.id("users"),         // admin/billing owner
    plan: v.string(),               // "cpu" | "gpu" | "custom"
    maxMembers: v.number(),         // seat limit
    subscriptionId: v.optional(v.id("subscriptions")),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_teamId", ["teamId"])
    .index("by_owner", ["ownerId"]),

  // Team membership (who has access to which team's machines)
  teamMembers: defineTable({
    teamId: v.string(),
    userId: v.id("users"),
    role: v.string(),               // "admin" | "member"
    invitedBy: v.optional(v.id("users")),
    joinedAt: v.number(),
  }).index("by_team", ["teamId"])
    .index("by_user", ["userId"])
    .index("by_team_user", ["teamId", "userId"]),

  // Removed infra-grant rows retained for migration only. Hosts used to share selected devices/machines with
  // another user without giving them blanket access to the whole account.
  // AwakePC Box sharing (boxes.ts). One row per person per box.
  boxShares: defineTable({
    deviceId: v.string(),
    ownerUserId: v.id("users"),
    email: v.string(),
    guestUserId: v.optional(v.id("users")),
    status: v.union(v.literal("invited"), v.literal("active")),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_device", ["deviceId"]).index("by_owner", ["ownerUserId"])
    .index("by_guest", ["guestUserId"]).index("by_email", ["email"]),
  // A guest's short-lived key to one box. Only its hash is stored.
  boxTickets: defineTable({
    hash: v.string(),
    shareId: v.id("boxShares"),
    deviceId: v.string(),
    expiresAt: v.number(),
    // The guest's sign-in that asked for the ticket. The ticket opens the box
    // only while that sign-in lives, so signing out ends it (boxPolicy.ts).
    sessionId: v.optional(v.id("sessions")),
  }).index("by_hash", ["hash"]).index("by_share", ["shareId"]),
  // Video carried by our relay, per box hardware.
  boxUse: defineTable({
    boxKey: v.string(),
    startedAt: v.number(),
    month: v.string(),
    usedBytes: v.number(),
    packBytes: v.number(),
  }).index("by_box", ["boxKey"]),
  boxPacks: defineTable({
    orderId: v.string(),
    boxKey: v.string(),
    gb: v.number(),
    boughtAt: v.number(),
  }).index("by_order", ["orderId"]),

  // Security events — new device IP alerts, token usage anomalies
  securityEvents: defineTable({
    userId: v.id("users"),
    eventType: v.string(),        // "new_ip", "token_rotated", "token_revoked"
    details: v.string(),          // JSON blob with event-specific data
    read: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_userId", ["userId", "createdAt"]),

  orgPolicy: defineTable({
    singletonKey: v.literal("org"),
    enforceRelay: v.optional(v.boolean()),
    allowedRunners: v.optional(v.array(v.string())),
    allowedProviders: v.optional(v.array(v.string())),
    /** Idle window in minutes. 0 or missing = disabled. Enforced in
     *  authenticateRequest: sessions whose lastRefreshAt is older are
     *  refused as 401. */
    idleTimeoutMin: v.optional(v.number()),
    /** Replaces the hard-coded 7-day default in cleanup.ts. Floors
     *  at 1 day; missing = 7. */
    auditRetentionDays: v.optional(v.number()),
    /** When true, requireAdminRequest refuses admins without TOTP
     *  enrollment. Bootstrap allowlist admins are exempt during the
     *  first 24h after promotion so they can set up MFA. */
    requireMfaForAdmins: v.optional(v.boolean()),
    updatedAt: v.number(),
    updatedBy: v.id("users"),
  }).index("by_singleton", ["singletonKey"]),

  oidcConfig: defineTable({
    singletonKey: v.literal("org"),
    enabled: v.boolean(),
    issuerUrl: v.string(),
    clientId: v.string(),
    /** AES-GCM ciphertext of the client secret. Stored as
     *  base64(iv || ciphertext). Decryption key comes from env
     *  OIDC_SECRET_ENCRYPTION_KEY (32 bytes, base64). */
    clientSecretEnc: v.string(),
    /** Optional email-domain or tenant id; refuses sign-in from
     *  any other tenant. Empty = no restriction. */
    tenant: v.optional(v.string()),
    /** Discovered from .well-known/openid-configuration. Refreshed
     *  on every save + on every Test connection click. */
    authorizationEndpoint: v.optional(v.string()),
    tokenEndpoint: v.optional(v.string()),
    userinfoEndpoint: v.optional(v.string()),
    jwksUri: v.optional(v.string()),
    discoveredAt: v.optional(v.number()),
    updatedAt: v.number(),
    updatedBy: v.id("users"),
  }).index("by_singleton", ["singletonKey"]),

  /** Ephemeral state for the OIDC authorize-code flow. PKCE verifier
   *  + nonce + return-to URL keyed by the random `state` query param.
   *  Pruned by cleanup.ts after the 10-min TTL. */
  oidcAuthAttempts: defineTable({
    state: v.string(),
    codeVerifier: v.string(),
    nonce: v.string(),
    returnTo: v.optional(v.string()),
    expiresAt: v.number(),
    createdAt: v.number(),
  }).index("by_state", ["state"])
    .index("by_expiresAt", ["expiresAt"]),

  // Push tokens for the device-auth approval channel (P2): lets a remote
  // box's re-auth ring the user's phone so they approve with Face ID instead
  // of opening a browser. Only a notification-routing id is stored (Expo push
  // token / native APNs/FCM token) — never an auth token or task data.
  pushTokens: defineTable({
    userId: v.id("users"),
    installId: v.string(), // stable per phone install
    pushToken: v.string(), // expo push token, or native device token
    transport: v.string(), // "expo" | "apns" | "fcm"
    platform: v.string(), // "ios" | "android"
    appVersion: v.optional(v.string()),
    buildNumber: v.optional(v.string()),
    runtimeMode: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_pushToken", ["pushToken"])
    .index("by_install", ["installId"]),
});

// pendingDeviceClaims.ts — the "I just installed yaver on a fresh box,
// claim it from my dashboard" path. Without this slice, a truly-fresh
// box (no prior `yaver auth`, so no Convex devices row, just a relay
// tunnel registered with `bootstrap-pending`) is invisible from afar:
// /devices/bootstrap returns "Device not found" because the (deviceId,
// hardwareId, publicKey) triple isn't in the devices table yet, and
// nothing else surfaces the box to the user's dashboard.
//
// The fix is a holding table keyed by relay-password hash. The agent
// posts to /devices/bootstrap-pending with its relay password; we hash
// it server-side and store the row. The user's dashboard queries this
// table, scoped to whatever relay password their managedRelay row
// carries — only a user whose password hashes to the same digest can
// see (and therefore claim) the pending box. Self-hosted shared-
// password setups don't get scoped scoping; the v1 contract is "you
// must be on a per-user managed relay to use pending-claim".
//
// Lifecycle: created on first /devices/bootstrap-pending; refreshed on
// subsequent retries; deleted on claim or by the cron sweep below.

import { v } from "convex/values";
import {
  mutation,
  query,
  internalMutation,
} from "./_generated/server";
import { sha256Hex, validateSessionInternal } from "./auth";

// 24h: an unclaimed pending box is either dead, claimed via a different
// path, or the user's relay password rotated. Either way the row is
// stale and worth nothing — sweep it.
const STALE_PENDING_MS = 24 * 60 * 60 * 1000;

// createOrUpdate is the agent-side write. Called from the
// /devices/bootstrap-pending HTTP route after we've hashed the relay
// password. We DO NOT trust caller-supplied identity for ownership
// purposes — relay password is the only signal. The user proves
// ownership later by hashing their own managedRelays.password and
// matching the hash here.
export const createOrUpdate = internalMutation({
  args: {
    deviceId: v.string(),
    hardwareId: v.string(),
    publicKey: v.string(),
    relayPasswordHash: v.string(),
    name: v.optional(v.string()),
    platform: v.optional(v.string()),
    quicHost: v.optional(v.string()),
    quicPort: v.optional(v.number()),
    relayLabel: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // If the device is already a fully-owned row, this endpoint must
    // not silently shadow it — that would let a hostile relay-password
    // holder hijack the surface. Reject early.
    const existingDevice = await ctx.db
      .query("devices")
      .withIndex("by_deviceId", (q) => q.eq("deviceId", args.deviceId))
      .unique();
    if (existingDevice) {
      // Hardware fingerprint and public key must match. If they don't,
      // someone is reusing a deviceId with a different hardware — that
      // is exactly the identity-hijack we're guarding against.
      if (
        existingDevice.hardwareId !== args.hardwareId ||
        existingDevice.publicKey !== args.publicKey
      ) {
        throw new Error("device id collides with an existing owned row");
      }
      // Owned row exists with matching identity — nothing to do here;
      // the agent should be calling /devices/bootstrap, not pending.
      return { ok: true, alreadyClaimed: true };
    }

    const now = Date.now();
    const existingPending = await ctx.db
      .query("pendingDeviceClaims")
      .withIndex("by_deviceId", (q) => q.eq("deviceId", args.deviceId))
      .unique();
    if (existingPending) {
      // Identity must match — same agent registering again, not a
      // different box claiming the slot.
      if (
        existingPending.hardwareId !== args.hardwareId ||
        existingPending.publicKey !== args.publicKey
      ) {
        throw new Error("identity mismatch for existing pending claim");
      }
      await ctx.db.patch(existingPending._id, {
        relayPasswordHash: args.relayPasswordHash,
        name: args.name ?? existingPending.name,
        platform: args.platform ?? existingPending.platform,
        quicHost: undefined,
        quicPort: args.quicPort ?? existingPending.quicPort,
        relayLabel: args.relayLabel ?? existingPending.relayLabel,
        lastSeenAt: now,
      });
      return { ok: true, refreshed: true };
    }

    await ctx.db.insert("pendingDeviceClaims", {
      deviceId: args.deviceId,
      hardwareId: args.hardwareId,
      publicKey: args.publicKey,
      relayPasswordHash: args.relayPasswordHash,
      name: args.name,
      platform: args.platform,
      quicHost: undefined,
      quicPort: args.quicPort,
      relayLabel: args.relayLabel,
      firstSeenAt: now,
      lastSeenAt: now,
    });
    return { ok: true, created: true };
  },
});

// Claims were matched by the password of a hosted relay. That product is gone, so nobody can own
// one: the list is empty. Kept because installed phone apps still ask for it.
export const listForUser = query({
  args: { tokenHash: v.string() },
  handler: async (ctx, args) => {
    await validateSessionInternal(ctx, args.tokenHash);
    return { items: [] };
  },
});

// claim is the dashboard write. Validates the caller's session, matches
// the relay password hash, and copies the holding-row data into a real
// devices row owned by the user. Then deletes the pending row so the
// dashboard list cleans up immediately.
export const claim = mutation({
  args: { tokenHash: v.string(), deviceId: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ ok: true; deviceId: string; alreadyOwned: boolean }> => {
    const session = await validateSessionInternal(ctx, args.tokenHash);
    if (!session) throw new Error("Unauthorized");
    throw new Error("no managed relay for this user — cannot validate ownership");
  },
});

// sweepStale is the cron-driven cleanup. Runs daily; deletes claims
// older than STALE_PENDING_MS that nobody picked up. Safe to call by
// hand if the table grows during incident response.
export const sweepStale = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - STALE_PENDING_MS;
    const stale = await ctx.db
      .query("pendingDeviceClaims")
      .withIndex("by_lastSeenAt", (q) => q.lt("lastSeenAt", cutoff))
      .collect();
    for (const row of stale) {
      await ctx.db.delete(row._id);
    }
    return { swept: stale.length };
  },
});

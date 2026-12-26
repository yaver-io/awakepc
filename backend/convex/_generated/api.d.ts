/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as agentRescue from "../agentRescue.js";
import type * as aliasShadowing from "../aliasShadowing.js";
import type * as auth from "../auth.js";
import type * as authLogs from "../authLogs.js";
import type * as authPasswordPolicy from "../authPasswordPolicy.js";
import type * as boxPolicy from "../boxPolicy.js";
import type * as boxes from "../boxes.js";
import type * as cleanup from "../cleanup.js";
import type * as credentialHandoffDevicePolicy from "../credentialHandoffDevicePolicy.js";
import type * as credentialHandoffDevices from "../credentialHandoffDevices.js";
import type * as cronSecret from "../cronSecret.js";
import type * as crons from "../crons.js";
import type * as deviceCode from "../deviceCode.js";
import type * as deviceEvents from "../deviceEvents.js";
import type * as deviceFootprintPurge from "../deviceFootprintPurge.js";
import type * as deviceIdentityMerge from "../deviceIdentityMerge.js";
import type * as deviceLabels from "../deviceLabels.js";
import type * as deviceMetrics from "../deviceMetrics.js";
import type * as devicePresence from "../devicePresence.js";
import type * as deviceRemoval from "../deviceRemoval.js";
import type * as devices from "../devices.js";
import type * as downloads from "../downloads.js";
import type * as email from "../email.js";
import type * as http from "../http.js";
import type * as ownerAllowlist from "../ownerAllowlist.js";
import type * as ownership from "../ownership.js";
import type * as passkeys from "../passkeys.js";
import type * as passkeysDb from "../passkeysDb.js";
import type * as pendingDeviceClaims from "../pendingDeviceClaims.js";
import type * as platformConfig from "../platformConfig.js";
import type * as provisioning from "../provisioning.js";
import type * as pushNotifications from "../pushNotifications.js";
import type * as rateLimiter from "../rateLimiter.js";
import type * as runtimeGitRemote from "../runtimeGitRemote.js";
import type * as settingsSecretPolicy from "../settingsSecretPolicy.js";
import type * as totp from "../totp.js";
import type * as userSettings from "../userSettings.js";
import type * as validators from "../validators.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  agentRescue: typeof agentRescue;
  aliasShadowing: typeof aliasShadowing;
  auth: typeof auth;
  authLogs: typeof authLogs;
  authPasswordPolicy: typeof authPasswordPolicy;
  boxPolicy: typeof boxPolicy;
  boxes: typeof boxes;
  cleanup: typeof cleanup;
  credentialHandoffDevicePolicy: typeof credentialHandoffDevicePolicy;
  credentialHandoffDevices: typeof credentialHandoffDevices;
  cronSecret: typeof cronSecret;
  crons: typeof crons;
  deviceCode: typeof deviceCode;
  deviceEvents: typeof deviceEvents;
  deviceFootprintPurge: typeof deviceFootprintPurge;
  deviceIdentityMerge: typeof deviceIdentityMerge;
  deviceLabels: typeof deviceLabels;
  deviceMetrics: typeof deviceMetrics;
  devicePresence: typeof devicePresence;
  deviceRemoval: typeof deviceRemoval;
  devices: typeof devices;
  downloads: typeof downloads;
  email: typeof email;
  http: typeof http;
  ownerAllowlist: typeof ownerAllowlist;
  ownership: typeof ownership;
  passkeys: typeof passkeys;
  passkeysDb: typeof passkeysDb;
  pendingDeviceClaims: typeof pendingDeviceClaims;
  platformConfig: typeof platformConfig;
  provisioning: typeof provisioning;
  pushNotifications: typeof pushNotifications;
  rateLimiter: typeof rateLimiter;
  runtimeGitRemote: typeof runtimeGitRemote;
  settingsSecretPolicy: typeof settingsSecretPolicy;
  totp: typeof totp;
  userSettings: typeof userSettings;
  validators: typeof validators;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};

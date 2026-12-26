import { cronJobs } from "convex/server";

// No Convex crons: an outside timer POSTs to /crons/run with a bearer token
// (CRON_TRIGGER_SECRET). See convex/http.ts for the trigger endpoint and
// convex/cronSecret.ts for the shared auth helper.
//
// Jobs it can run (POST /crons/run {name}):
//   - pruneAuthLogs          internal.cleanup.pruneAuthLogs
//   - pruneDeviceEvents      internal.cleanup.pruneDeviceEvents
//   - pruneExpiredSessions   internal.cleanup.pruneExpiredSessions (session rows
//                            past the 1-year refresh grace)
//   - sweepStalePendingClaims internal.pendingDeviceClaims.sweepStale
const crons = cronJobs();

export default crons;

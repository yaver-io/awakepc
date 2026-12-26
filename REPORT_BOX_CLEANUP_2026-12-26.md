# Yaver Box clean-up and the work after it: report (26.12.2026)

Written as the work goes, by the session on the Mac mini that owns all remaining Yaver work since
26.12. Code is the source of truth; every claim here names the commit or the check behind it.

## Still needed from the owner

a. **Yaver's own Cloudflare account for boxes**, plus an API token limited to tunnels and DNS for
   the box domain. Nothing can be reached from outside the home until it exists.
b. **Android:** Yaver's upload keystore and the Play service-account file, or a Play upload-key
   reset. The keystore is on neither Mac; the only known copy is in GitHub's secrets.
c. **Size and cost approval** for the one always-on coordination server (Hetzner).

## Settings and servers to switch off (not in the repository; not touched by this session)

- Backend deployment settings: cloud provider tokens (Hetzner, AWS, Azure, GCP), the payment
  webhook secret, `TEST_MODE_ENABLED`.
- Outside timers that call `/crons/run` (cloud lifecycle jobs): find and stop.
- The old relay server that still answers at its old address: find and stop.
- Cloudflare Workers of the old product (`access-channel`, `gateway`): their code is deleted
  here (B2); whether they are still deployed was not checked.
- Published packages of the old product (npm `yaver-cli`, feedback SDKs, `yaver-sdk`, pub.dev,
  PyPI, MCP registry entries): their source is deleted; the published copies are untouched.

## State at a glance

| Step | What | State |
|---|---|---|
| A | Box starts none of the old product (`runServe` guard + test) | written, test run queued |
| B | Build output, strays, old folders, `sdk/`, old docs and notes | done, 9 commits below |
| C | Old GitHub workflows, store listing scripts | done |
| D | Website | committed locally (27414777), check queued |
| E | Go agent, group by group | not started |
| F | Backend (routes, files, tables) | committed locally (bb1d4ab9), check queued |
| G | Phone app and native surfaces; relay | waiting: the release session is still running (rule 2) |
| H | CLAUDE.md rewrite | not started |
| Hand-over 3 | Guard-break of `box_grant.go` and the box local-caller rules | script written, queued |
| Hand-over 7 | `yaver auth` takes the website's POST | written with tests, queued |
| Hand-over 4 | Box tells the cloud what its PC is doing | written: signin, agent, backend, website; checks queued |
| Hand-over 6 | Data allowance (10 GB a month for 10 years) | written in signin with tests; check queued |
| Scripts | Old product's scripts (102 files), 4 unused agent sub-folders | committed locally (eaa60d6f, 121 files, 21,746 lines) |
| Hand-over 5 | Remote path: pairing proof, browser pre-check, close message | pre-check done (e33bb598); pairing proof and close message written, checks queued; grant clients left (see below) |

## How the checks run

This Mac is shared with Talos (Talos first) and with the release session. Every build and test
goes through `~/talos-jobs/job run`, one at a time, Go cache and temp files on the external disk
(`GOCACHE`, `GOTMPDIR` on `/Volumes/Mini-Samsung/yaver-cleanup-1226/`, `GOGC=50`, `-p=2`). The
worktree is sparse; `signin`, `cloudflare`, `electron`, `.github` and the whole of `backend` were
added to it (per-worktree setting).

Agent check after every agent step: `go build ./...`, `go vet .`, the box tests
(`TestBox|TestOpenBoxSealed|TestAutoTunnel|TestOutsideABox|TestKvm|TestKVM|TestCapture|TestAuth|TestRecover|TestPower|TestKeepUp|TestAI`),
and a `GOOS=linux GOARCH=arm64` build.

## Step A: a box starts none of the old product

`runServe` (`desktop/agent/main.go`) now wraps every old start-up in `if !isYaverBox() { … }`:
model ledger, screen-log install and resume, dev-child reaper, editor MCP setup, git CLI probe,
runner auto-detect (it could even prompt on stdin), project discovery and mobile prewarm, task
retention, tmux install and adoption, Chrome download, cloud-workspace defaults, model-defaults
refresh, git credential hydration, CI runner resume, provision post-claim, package registry warm-up,
relay password smoke, relay bus, LAN bus (UDP), access channel (WebSocket), MQTT, access request
consumer, peer heartbeat, scheduler, Convex state sync, feedback and design-reference managers,
containers, todo list and autopilot, companion reconcile, mesh (WireGuard, default-on before),
morning summary, chat bot, SSH control channel, peer heartbeat watcher, job queue, relay source
worker, feedback work worker, and the relay manager's relay list and loops.

Still started on a box, on purpose: device registration and heartbeat, metrics sampler (rides the
heartbeat), auto-update, resource watchdog, custodian (disk hygiene), TLS cert, HTTP server, LAN
beacon (the phone finds a box at home through it), Cloudflare auto-tunnel (already off on a box),
the box's own tunnel, disk health, the flight recorder, and the box watchers (`watchBox`,
`boxScreen.follow`, `boxKeep.watch`). The relay manager object is still created (other code holds
it) but connects to nothing on a box. Guests who used the relay ticket path therefore cannot reach
a box any more; that path was already refused by the new backend (hand-off of 26.12) and moves to
grants in step 8.

Test: `desktop/agent/box_serve_guard_test.go`, `TestBoxServeStartsNoOldProduct`. It parses
`runServe` and fails when any of 50 old start-up calls sits outside an `if !isYaverBox()` block.
Guard broken once on purpose (the `chatBot.Start` guard removed): result pending.

## Step B: things nothing compiles against

| Commit | What | Files | Lines |
|---|---|---|---|
| 208f7ef8 | B1 build output and strays: Swift SDK build cache, relay binary, terminal smoke binary, old CLI tarball, voice recordings, `.codex-tmp/`, `demo-videos/`, old store screenshots | 1,468 | 14,953 |
| 1c32e102 | B2 31 top-level folders: `demo`, `embedded`, `testing`, `tasks`, `mobile-headless`, `web-headless`, `mcp`, `access-channel`, `gateway`, `mentra-miniapp`, `yaver-tests`, `apple`, `cloud`, `infra`, `cloud-image`, `pi-image`, `firmware`, `plugins`, `tests`, `examples`, `ci`, `e2e`, `desktop/app`, `desktop/installer`, `desktop/vsr-runtime`, `opencode-plugins`, `android-shared`, `.agents`, `.autorun`, `.opencode`, `.yaver` | 886 | 145,974 |
| 028f4f55 | B3 `sdk/` except `sdk/feedback/react-native` | 195 | 46,729 |
| 6155d39d | B4a old root notes, plans and root config (MCP registry entries, GitHub Action, Vercel, Nix, workspace file) | 42 | 9,530 |
| 599537fe | B4b old `docs/` | 548 | 173,544 |

Checked before each deletion: `git grep` of the kept code (agent, web, phone app, backend,
`signin`, box gate, electron, box scripts, deploy) for imports, build paths and file reads of each
folder. The only hits were words in old code and comments, except:

- `sdk/feedback/react-native` is imported by the phone app (`DogfoodOverlayContext.tsx`, loaded
  by `_layout.tsx`) and watched by `metro.config.js`. Kept until the phone-app step.
- `web/lib/totpSecurityParity.test.ts` reads `desktop/app/src/renderer/index.html` (deleted);
  fixed in the web step. `mobile/src/lib/clientSessionSurfaceContract.test.mjs` names
  `desktop/app` and `desktop/installer`; it goes with the phone-app step.
- `docs/architecture/FAILURE_SIGNALS.json` is read by `web/lib/failureSignalParity.test.ts`; kept
  until the web step.
- Kept docs: `BOX_FIRST_TEST`, `BOX_REMOTE_PATH`, `BOX_UNUSED_STACK_AUDIT`, `CAR_BOX_PLAN`,
  `architecture/HARDWARE_KVM_REMOTE_PC_TODO.md` (the stick), `planning/LICENSING.md` (README links
  it), and four harness docs that `hardware/yaver-harness-jig` links to.
- `download/` (a Worker for Android install files) kept: Android is the owner's.
- `hardware/` kept whole (rule); its folders other than the box and the stick are the owner's
  call (audit F2).

## Step C: what fires by itself

| Commit | What | Files |
|---|---|---|
| 32f25af8 | C1 workflows on a timer (6) | 6 |
| 9cf4e3b4 | C2 workflows on every push to main (18), including the cloud and sandbox image builds | 18 |
| eff9a288 | C3 old tag releases (`cli/v*`, `relay/v*`, `pi-image/v*`, SDKs, installer) and old manual workflows | 58 |
| e8156268 | C4 `scripts/set-appstore-info.py`, `set-playstore-info.py`, `scripts/screenshots/`, `upload-playstore-screenshots.py` | 13 |

Kept workflows (11), all manual or on the box tag `hardware-kvm/v*` only, none on push or timer:
`release-physical-kvm`, `release-apple-surfaces`, `release-mobile`, `release-android-all`,
`release-android-tv`, `verify-android-keystore`, `release-gui`, `microsoft-store-release`,
`xbox-store-package`, `release-web`, `release-backend`. The Android ones stay because Yaver's
upload key exists only in GitHub's secrets.

## Step D: website (commit 27414777, not pushed until its check passes)

Deleted 427 files, 118,289 lines: the dashboard, docs, manuals, blog, studio, workspace, sandbox,
spatial, vibing, launch, coding, pricing, games, apps, integrations, survey, shortcut, ssh, render,
badge pages; 101 library files only those pages used (found with an import graph from `app/`,
`middleware.ts` and the configs); 73 tests of deleted code; the public install scripts and MCP
discovery files in `public/`; `vercel.json`; the unauthenticated `/api/auth/debug` route (it told
anyone which sign-in secrets were set); `/api/mcp`, `/api/mobile-config`,
`/api/devices/request-update`; `scripts/designchat-test.mjs` and the three MCP registry scripts;
`docs/architecture/FAILURE_SIGNALS.json` (its only reader went).

Kept: sign-in for all providers, 2FA, device codes, desktop hand-off; My PCs and the box view;
pairing; account merge and deletion; admin; download, about, FAQ, legal; the `/d/` proxy until
guest access moves to grants; `web/lib/_core` (a mirror `scripts/sync-client-core.sh` writes as a
set, together with the phone app's copy).

Changed: links to deleted pages go to `/pcs`; the "set up 2FA after sign-up" box on the sign-up
form is gone (it led to the deleted web settings page; enrolment stays in the phone app);
`next.config.ts` keeps only the Apple association rewrite; nine unused packages left
`web/package.json` (three.js and its React bindings, xterm, qrcode, react-markdown).
`web/lib/totpSecurityParity.test.ts` no longer reads the deleted desktop and web settings screens;
`web/lib/deviceIdentityMerge.test.ts` lost its two tests of the deleted dashboard's reclaim button.

Check (queued): lockfile refresh, `npm ci`, `npx tsc --noEmit`, every remaining node test, the
discovery check, one `next build`; then `./deploy/deploy.sh cloudflare`.

## Step F: backend (commit bb1d4ab9, not pushed until its check passes)

`http.ts` 11,247 → about 5,000 lines: 149 routes deleted (billing, cloud machines and BYO, tasks
and placement, runners, models, mesh, access channel, gateway, connections, project artifacts,
feedback work items, SDK tokens, publish jobs, WhatsApp, dogfood, survey, usage, dev and phone
logs, the payment webhook, `/settings/repair-relay`, `/config/model-defaults`, `/admin/mesh`, six
old `/devices/*` routes), their CORS entries, 59 helpers only they used, and the cloud and trial
jobs of `/crons/run`. 120 routes stay: `/auth/*`, `/devices/*` (register, heartbeat, list,
remove, alias, claims, presence, metrics, events, update requests, provisioning), `/box`,
`/config` (runners and models now answer as empty lists, for old clients), `/settings`,
`/push/register`, `/downloads/list`, `/security/*`, `/crons/run`, `/admin/*`, `/agent-rescue/*`,
`/credential-handoff/devices`, `/relay/validate` and `/relay/resolve-sig` (until the relay goes).

81 function files (25,539 lines) that nothing reaches any more are deleted, with 46 of their
tests. `schema.ts` keeps 37 of 111 tables. Before that, the old writes were cut out of the kept
files: `auth.ts` (dogfood and SDK-token functions; old tables in account merge and account delete),
`devices.ts` (cloud-machine label and spec sync, flight events, publish-job flag, cloud and BYO
hosting tiers in the device list, project/service/deployment cascades, mesh, task placement),
`userSettings.ts` (subscriptions, phone mesh nodes), `admin.ts` (activity log reads, mesh fleet
view, old tables in the delete lists), `cleanup.ts` (two log prunes), `crons.ts` (comments).
`_generated/api.d.ts` drops the 81 modules. `scripts/deploy-convex.sh` no longer seeds the model
catalogue after a deploy. `ownershipWiring.test.ts` (a required check) no longer reads the deleted
cloud and mesh files; its other assertions are unchanged.

Kept for now, for the owner or a later step: `admin.ts`, `agentRescue.ts`, `provisioning.ts`,
`pushNotifications.ts`, `credentialHandoffDevices.ts`, teams and company sign-in tables (audit
"DECIDE"); `userSettings.ts` still carries many runner and relay fields; `runtimeGitRemote.ts`.

Production still holds rows (no user data) in four removed tables: `aiModels`, `aiRunners`,
`relayPoolHosts`, `packageRegistry`. If Convex refuses the schema because of them, the deploy
stops with nothing changed.

Check (queued): `npm ci`, `npx tsc --noEmit -p convex`, the three named tests, every remaining
backend test, `scripts/check-convex-public-auth.mjs`; then `./deploy/deploy.sh backend`.

## Hand-over 7: `yaver auth` takes the website's POST

The live website hands the desktop sign-in back as one form POST (`token`, `state`) to
`127.0.0.1:19836/callback`; the agent still waited for a GET with the token in the address, so
desktop sign-in through the browser did not work. New `desktop/agent/auth_desktop_listener.go`:
the agent makes a one-time code (32 random bytes), opens `/auth?client=desktop&dstate=<code>`, and
the listener takes POST only, reads both fields from the body only, refuses anything in the
address, compares the code in constant time, requires `Origin: https://yaver.io`, takes exactly
one answer. Tests with a real HTTP server: `auth_desktop_listener_test.go` (valid POST, second
answer, wrong code, no code, other site, no Origin, token or code in the address, GET, empty
token, other path). Guard breaks queued: the code compare, the Origin check, the address check.

## Hand-over 3: guard breaks on the box path

`~/yaver-boxtest-1226` held only the three deliberately broken lines of the cut-off run
(`box_grant.go` signature check, two `httpserver.go` local-caller rules), nothing else unique; it
was removed with `git worktree remove --force`, and its stale waiting test job was taken out of
the queue. The run is redone by `guard-breaks.sh` in a throwaway checkout of origin/main: five
breaks (grant signature, local caller without sign-in on a box, sign-in through the tunnel,
route check for a tunnel caller, local trust on a box), each must make
`go test -run 'TestBox|TestOpenBoxSealed' .` fail. Result pending.

## Hand-over 4: the box says what its PC is doing

States: `off`, `no_picture`, `bios`, `loading`, `running`, `stuck`, `updating`, `unknown`.

- **Box** (`desktop/agent/box_status.go`): `classifyBoxPC` turns what the box sees (stick power
  reading, picture, BIOS flag from the stick, idle time, time since the PC came up, Caps Lock
  answer) into one state. `stuck` needs both: no input for 10 minutes and a Caps Lock press the
  PC did not answer. Missing Caps Lock reading = unknown, never "off" (stick firmware 0.1.3 and later
  reports `capsLock`; new `CapsLock *bool` in `physicalKVMStatus`). A new state must be seen
  twice in a row before it is sent. Then one signed message (`POST /box/self/status`, box key,
  same signing as the other box calls), and a slow heartbeat (the service's `nextIn`, 10 min,
  clamped 1 min–1 h). After a failure the box tries again a minute later. "closed" stops it. Each message
  carries `bootId` + `seq`, so a late message never overwrites a newer one. The backend
  heartbeat now sends `deviceClass: "box"` and `pcState`/`pcStateSince` on a box. A box without a
  coordination service still looks, for the heartbeat.
- **Coordination service** (`signin/boxstatus.go`): keeps the latest state in memory per box, marks
  "not heard from" on its own clock (`boxSilentAfter` = 2 × 10 min + 2 min), shows
  `state / since / lastHeardAt / heard` to the owner (box list) and to guests (`GET /shares`).
  Removing the box drops it. Tests with real HTTP servers (`boxstatus_test.go`).
- **Backend**: `devices.deviceClass` gains `box`; `pcState`, `pcStateSince` stored only for a
  box and only one of the eight words (`boxPolicy.isBoxPcState`, test in `boxPolicy.test.ts`);
  `/devices/heartbeat` forwards them; shared-box list carries `pcState`.
- **Website** (`web/lib/boxPcState.ts` + test, `/pcs`): own box: "PC is running · heard 2 min ago";
  box silent: "Box not heard from since 3 h ago. Last said: …". Shared boxes show the same line.
- Not done: box id = fingerprint of the box key (changes pairing and its tests; left for a later step).
  Phone app shows nothing yet (rule 2).

## Hand-over 6: data allowance

`signin/allowance.go` + store `Use` rows (never deleted, so remove + re-pair does not reset them).
The box reports its tunnel byte counter with each status message (`countingListener` in the
agent counts every byte through the tunnel listener). The service counts only growth within
one boot, counts the whole counter after a box restart, caps one report at 9 GB, and does not
count twice after its own restart. 10 GB a month, for 10 years from pairing, then only
bought packs. At zero a new grant is refused (`403 allowance_used`, with the numbers) for owner
and guests; the box list shows `allowance` (included, used, packs, left, included until).
Tests: `allowance_test.go` (counting, repeats, restarts, cap, stop at zero, re-pair keeps it, new
month, pack use, after ten years). Not done: buying packs (no payment path; owner decision).

## Hand-over 5: the remote path (the parts without the owner's Cloudflare account)

- **Browser pre-check** (commit e33bb598, `cloudflare/box-gate`): the gate answers `OPTIONS` itself:
  204 with CORS for the website's origin only, box-shaped names and box paths only, the box
  request's methods and headers only; the same answer for every box-shaped name. Nothing reaches
  the box. Granted answers are readable by the website's page only. Seven node tests pass; three guards broken
  once each (origin, the OPTIONS short-cut, header list), test failed, restored.
- **Pairing proof** (`desktop/agent/box_pair_proof.go`, owner-only `POST /box/pair-proof`): the box
  signs `yaver-box-pair-v1 | boxId | sealing key | signing key | time | nonce` with its own key and
  answers exactly the body `POST /boxes` of the coordination service takes. A shared test vector
  (`signin/testdata/pair_proof_vector.json`, fixed test seed) is checked by both sides, so the texts cannot
  drift. Not on the direct or guest way (test). Known limit: the proof is not bound to an account; an
  owner who leaks a fresh proof within 5 minutes lets someone else pair first. Binding it needs the
  account id on the box (later step with box id = key fingerprint).
- **Close message** (`signin/boxwait.go`, `desktop/agent/box_wait.go`): the box keeps one signed
  `POST /box/self/wait` open; removing a share or the box answers it at once and the box ends that
  share's sessions and live picture (`closeShare` / `closeBox`). Events have a sequence per box, so a
  close between two waits is not lost. After a service restart the box is told "reset" and forgets its
  cached share answers. Pairing a box id again forgets old events. The 30-second check stays as the
  floor. Tests with real HTTP servers on both sides.
- **Left, with the reason:** grant clients. The phone has the same scheme for its direct way
  (`mobile/src/lib/boxDirect.ts`, label `yaver-box-direct-v1`); a grant version differs in the label
  (`yaver-box-remote-v1`), the `X-Yaver-Box-Grant` header and `POST /box/direct/grant-open`. It waits for the release
  session (rule 2). The website needs NaCl secretbox (not in WebCrypto: a new dependency) and a
  coordination-service address, which exists only after the owner's Cloudflare account and server.
  Moving guest access off the relay (and deleting `relay/`) depends on both. The "yes in the app"
  step needs the phone screen as well.

## Scripts and unused agent folders

Removed (nothing kept imports them; each was grepped first): `desktop/agent/{cmd,deploy,e2ee,screenread}`,
the relay/mesh/machine end-to-end scripts, and 102 old-product scripts under `scripts/` (relay
set-up and watchdogs, QEMU phone tests, remote vibing, sandbox images, demo videos, cloud images,
model publishing, CI wrappers `run-ci-local.sh`/`test-suite.sh`). `deploy/deploy.sh` lost its
`access-channel`, `feedback-sdk` and `mcp` targets. Kept for the release session (rule 2): the
Apple/Android lane scripts, `vendor-xterm.mjs`, the Android sandbox builders (the phone app
still names them), `build-pi-image.sh` (docs point to it until the box image replaces it).

## For the next session, if this one stops

- Worktree `~/yaver-cleanup-1226` (sparse; see "How the checks run"). Scripts on the external
  disk `/Volumes/Mini-Samsung/yaver-cleanup-1226/`: `agent-check.sh`, `break-a.sh` (step A),
  `break-auth.sh` (hand-over 7), `guard-breaks.sh` (hand-over 3), `backend-check.sh`,
  `web-check.sh`, `part1.sh` (the agent ones in a row). Logs next to them.
- The release session (`yaver-box-release-1225`) holds the build slot with its iPhone signing
  proof; do not touch `mobile/`, `tvos/`, `watch/`, `visionos/` or mobile scripts until its report
  says it is done.

## Paused 26.12, 16:10: owner's order "focus is Talos, stop Yaver"

All Yaver work on the shared Mac stopped. Queue jobs cancelled: the round 2 checks, the first step-E
compile, and the iOS TestFlight upload (it was stuck in `pod install`).

**Nothing below is pushed.** Everything is in local commits in this worktree (detached HEAD, on top
of origin/main), because none of it has passed its checks yet:

| Local commit group | State |
|---|---|
| Website deletions (27414777), backend deletions (bb1d4ab9), scripts (eaa60d6f) | written; web lockfile not regenerated; checks not run |
| box-gate pre-check (e33bb598) | its 7 node tests pass, guards broken once; Worker not deployed |
| Step A: runServe guard (main.go + box_serve_guard_test.go) | guard broken once, test failed; final run not done |
| Hand-over 7: desktop sign-in listener | written with a real-server test; not run |
| Hand-overs 4 and 6: status, heartbeat, allowance (agent, signin, backend, web) | written with tests; not run |
| `parked-1226/` | box halves of the pairing proof and the close message (`*.go.txt`, still to be moved into `desktop/agent` and the route registered), the signin close-message patch, the step-E cut of the agent (1 MB patch: Start() cut to the box routes, main() to the box commands; not compiled), the CLAUDE.md draft for step H, the check scripts (set `SCRATCH` to a big scratch disk) |

To resume: rebase on origin/main, apply the parked patches, run the round 2 checks through the queue
(agent build/vet/box tests/linux-arm64, guard breaks, signin), then the backend and web checks, then
push. Deploys (backend, website) still wait for those checks. Nothing was deployed.

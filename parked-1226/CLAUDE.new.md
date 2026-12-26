# Yaver — Claude Code project guide

## The product: the Yaver Box

Yaver is one product, the **Yaver Box**: a Raspberry Pi, a USB stick that acts
as keyboard and mouse, and an HDMI capture card next to a PC. It keeps that PC
on, starts the owner's own AI tools again after a restart, and shows and
controls the PC's real screen from the phone, the web, a TV and a watch, also
in the BIOS and boot menu.

**Yaver has no AI of its own** (owner, 26.12.2026). The owner already uses AI
tools on the PC; Yaver only keeps that PC alive and reachable. It does not run,
wrap, describe the screen with, or bill any model. The old "code from your
phone" product (runners, tasks, relay coding, cloud machines, feedback SDKs,
Studio, voice coding, store tooling) was deleted, code and tables. Do not bring
any of it back.

**Code is the source of truth.** Markdown drifts. Before acting on a claim in
any `.md`, grep the code; when they disagree, the doc is the bug.

## Where things are

| Part | Path |
|---|---|
| Box agent (Go, runs on the Pi) | `desktop/agent/`: `box_*.go`, `kvm*.go`, `capture.go`, `auth*.go`, `box_mcp.go` (the `pc_*` tools for the owner's AI client) |
| Stick firmware, Pi image, hardware | `hardware/`, `scripts/build-box-image.sh` |
| Coordination service (pairing, shares, grants, box status) | `signin/` (not deployed yet) |
| Tunnel gate Worker | `cloudflare/box-gate/` (not deployed yet) |
| Backend (sign-in, devices, sessions, device codes, boxes, shares, box policy) | `backend/convex/` |
| Website (sign-in, My PCs, pairing, account, legal) | `web/` |
| Phone app and native surfaces | `mobile/`, `tvos/`, `watch/`, `visionos/`, Android TV / Wear OS |
| Remote path design | `docs/BOX_REMOTE_PATH.md` |
| First test on real hardware | `docs/BOX_FIRST_TEST.md` |

State and what is left: the newest `HANDOFF_BOX_*.md` and `REPORT_BOX_*.md` at
the repository root.

## Hard rules

- **One user never reaches another user's box or data.** "Not yours",
  "expired", "removed" and "does not exist" give the same answer. On a box,
  nobody is trusted for being local: the box's tunnel connects from
  127.0.0.1. Every request from outside carries a grant the box checks
  itself (`box_grant.go`).
- **Prove every guard by breaking it.** Disable the check, watch the test fail,
  restore it, and say so in the commit. A guard you have not seen fail is a
  guess. Tests use real HTTP servers (`httptest`), not mocks of the handler.
- **Fix the product, not the machine.** When something is stuck, unblock the
  user first, then land the change that makes the stuck state impossible or
  self-explaining next time, and prove it as above.
- **Never commit secrets, IP addresses, hostnames, e-mail addresses or personal
  names.** The repository is public. Private keys, tokens, passwords, provider
  credentials live in GitHub Actions secrets, the backend's environment, or a
  local gitignored file (`.env.test`, `keys/*`, `mobile/android/keystore.properties`).
  Public keys and fingerprints to pin may live in code. Run
  `scripts/check-no-infra-addresses.sh` before pushing. If a secret was ever
  committed, rotate it.
- **Public docs use machine aliases**: `primary`, `your-box`, `example-host`.
- **Many sessions share this machine and this repository.**
  - `git commit -- <paths>` always. Never `-a`, never `git add -A`: the index
    is shared and a bare commit sweeps someone else's staged files.
  - Work in your own worktree; never `git stash` in a shared checkout.
  - Committed and pushed work is immutable: never force-push, never revert or
    drop someone's commit without the owner asking. Propose a new commit.
- **Hetzner is metered, never monthly.** Only deleting a server stops the
  meter; never leave one running or stopped. **One exception (owner,
  25.12.2026):** the one small always-on coordination server for `signin/`. Its
  size and cost need the owner's yes before it is created.
- **Touch only Yaver's resources.** The Cloudflare account is shared with
  other projects: touch only the `yaver-io` Worker and, once it exists, Yaver's
  own box account. Deploy only Yaver's Convex deployment. List and verify
  before any destructive provider or database clean-up.
- **Do no harm to third parties.** No scanning or probing hosts we do not own;
  respect rate limits and blocks (403/429/451 means stop).
- **Destructive paths:** `ls -la` before `rm -rf`, `git clean`, `find -delete`;
  absolute paths with exact case (macOS is case-insensitive); never delete
  under `$HOME` or a repository root from a computed path without checking.
- **Deploys cost money: one deploy per finished change**, never one per
  iteration and never to "check" something.
- **One deploy path:** `./deploy/deploy.sh <target>` (`backend`, `cloudflare`,
  `ios`, …). Deploy is owner-only; never weaken its checks. Local first; GitHub
  Actions only when a deploy cannot run locally, and never started by an agent
  without the owner.
- **No store review submission and no Android release by an agent.** TestFlight
  uploads only, under the release rules in the newest release report.
- **No stick flashing from a script.** Flashing is done by a person following
  `docs/BOX_FIRST_TEST.md`.

## Checks

- Agent: `cd desktop/agent && go build ./... && go vet .`, the box tests
  (`go test -run 'TestBox|TestOpenBoxSealed|TestAutoTunnel|TestOutsideABox|TestKvm|TestKVM|TestCapture|TestAuth|TestRecover|TestPower|TestKeepUp' .`),
  and `GOOS=linux GOARCH=arm64 go build .` (the Pi).
- Coordination service: `cd signin && go test ./...`.
- Backend: `cd backend && npx tsc --noEmit -p convex` and the node tests in
  `convex/*.test.ts` (`node --experimental-strip-types --test …`), at least
  `ownership`, `ownershipWiring`, `boxPolicy`.
- Website: `cd web && npx tsc --noEmit`, the node tests of `web/lib`, one
  `next build` before a deploy.
- On a shared, small build machine, run heavy builds one at a time through
  that machine's job queue, and delete build output afterwards.

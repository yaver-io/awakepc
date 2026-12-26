package main

import (
	"net/http"
	"testing"
	"time"

	"github.com/yaver-io/signin/internal/store"
)

func listedAllowance(t *testing.T, h *harness, token, boxID string) map[string]any {
	t.Helper()
	out := h.want(h.do("GET", "/boxes", token, nil, nil), http.StatusOK).json(t)
	for _, b := range out["boxes"].([]any) {
		m := b.(map[string]any)
		if m["boxId"] == boxID {
			return m["allowance"].(map[string]any)
		}
	}
	t.Fatalf("box %s not listed", boxID)
	return nil
}

func TestAllowanceCountsTunnelBytesAndStopsGrantsAtZero(t *testing.T) {
	h := newHarness(t)
	box := h.pair("token-alice", "box-alice-0001")
	h.share("token-alice", box.id, "user-carol", 0)
	report := func(boot string, seq, bytes int64) map[string]any {
		t.Helper()
		return h.want(h.boxDo(box, "POST", "/box/self/status", map[string]any{
			"state": "running", "since": 0, "bootId": boot, "seq": seq, "tunnelBytes": bytes,
		}), http.StatusOK).json(t)
	}
	a := listedAllowance(t, h, "token-alice", box.id)
	if a["leftBytes"] != float64(includedPerMonth) || a["usedBytes"] != float64(0) {
		t.Fatalf("a new box: %v", a)
	}

	// The counter is the box's own total since it started: only growth counts.
	report("boot-aaaa-1", 1, 3*gigabyte)
	report("boot-aaaa-1", 2, 5*gigabyte)
	if a := listedAllowance(t, h, "token-alice", box.id); a["usedBytes"] != float64(5*gigabyte) {
		t.Fatalf("after two reports: %v", a)
	}
	// A late or repeated report counts nothing.
	report("boot-aaaa-1", 2, 5*gigabyte)
	report("boot-aaaa-1", 1, 3*gigabyte)
	if a := listedAllowance(t, h, "token-alice", box.id); a["usedBytes"] != float64(5*gigabyte) {
		t.Fatalf("a repeated report was counted: %v", a)
	}
	// A restart of this service does not count the same bytes again.
	again := newHarnessAt(t, h.dataFile)
	again.clock.t = h.clock.now()
	again.srv.startedAt = again.clock.now()
	again.want(again.boxDo(box, "POST", "/box/self/status", map[string]any{"state": "running", "since": 0, "bootId": "boot-aaaa-1", "seq": 3, "tunnelBytes": 5 * gigabyte}), http.StatusOK)
	if a := listedAllowance(t, again, "token-alice", box.id); a["usedBytes"] != float64(5*gigabyte) {
		t.Fatalf("a restart of the service counted the bytes again: %v", a)
	}

	// The box restarts: its counter starts from zero again and all of it is new.
	report("boot-bbbb-2", 0, 4*gigabyte)
	if a := listedAllowance(t, h, "token-alice", box.id); a["usedBytes"] != float64(9*gigabyte) || a["leftBytes"] != float64(gigabyte) {
		t.Fatalf("after a box restart: %v", a)
	}
	// Grants still work with something left, for the owner and the guest.
	h.want(h.grant("token-alice", box.id), http.StatusOK)
	h.want(h.grant("token-carol", box.id), http.StatusOK)

	// One impossible report (a broken counter) cannot use more than one cap.
	left := report("boot-bbbb-2", 1, 4*gigabyte+100*gigabyte)
	if left["leftBytes"] != float64(0) {
		t.Fatalf("answer: %v", left)
	}
	for _, token := range []string{"token-alice", "token-carol"} {
		r := h.want(h.grant(token, box.id), http.StatusForbidden).json(t)
		if r["error"] != "allowance_used" {
			t.Fatalf("%s: %v", token, r)
		}
	}
	// Someone who holds no share still gets the plain 404, not the allowance.
	h.want(h.grant("token-bob", box.id), http.StatusNotFound)

	// Removing and pairing again gives no new month.
	h.want(h.do("DELETE", "/boxes/"+box.id, "token-alice", nil, nil), http.StatusOK)
	h.clock.add(pairQuiet + time.Second)
	h.pair("token-alice", box.id)
	if a := listedAllowance(t, h, "token-alice", box.id); a["leftBytes"] != float64(0) {
		t.Fatalf("pairing again reset the allowance: %v", a)
	}
}

func TestAllowanceNewMonthAndTenYears(t *testing.T) {
	paired := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	// Two reports each time: one report never counts more than maxBytesPerReport.
	u := countTunnelBytes(store.Use{}, paired.Unix(), "boot-aaaa-1", 5*gigabyte, paired.Add(time.Hour))
	u = countTunnelBytes(u, paired.Unix(), "boot-aaaa-1", 10*gigabyte, paired.Add(time.Hour))
	if a := allowanceOf(u, paired.Unix(), paired.Add(2*time.Hour)); a.LeftBytes != 0 {
		t.Fatalf("all of December used: %+v", a)
	}
	jan := time.Date(2027, 1, 1, 0, 0, 1, 0, time.UTC)
	if a := allowanceOf(u, paired.Unix(), jan); a.LeftBytes != includedPerMonth || a.UsedBytes != 0 {
		t.Fatalf("a new month starts fresh: %+v", a)
	}
	// Packs are used only once the month's share is gone.
	u.PackBytes = 5 * gigabyte
	u = countTunnelBytes(u, paired.Unix(), "boot-aaaa-1", 10*gigabyte+6*gigabyte, jan)
	u = countTunnelBytes(u, paired.Unix(), "boot-aaaa-1", 10*gigabyte+12*gigabyte, jan)
	if a := allowanceOf(u, paired.Unix(), jan); a.UsedBytes != 12*gigabyte || a.PackBytes != 3*gigabyte || a.LeftBytes != 3*gigabyte {
		t.Fatalf("pack use: %+v", a)
	}
	after := time.Date(2036, 12, 20, 10, 0, 1, 0, time.UTC)
	if a := allowanceOf(u, paired.Unix(), after); a.IncludedBytes != 0 || a.LeftBytes != 3*gigabyte {
		t.Fatalf("after ten years only packs are left: %+v", a)
	}
}

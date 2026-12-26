package main

import (
	"net/http"
	"testing"
	"time"
)

func listedStatus(t *testing.T, h *harness, token, boxID string) map[string]any {
	t.Helper()
	out := h.want(h.do("GET", "/boxes", token, nil, nil), http.StatusOK).json(t)
	for _, b := range out["boxes"].([]any) {
		m := b.(map[string]any)
		if m["boxId"] == boxID {
			return m["status"].(map[string]any)
		}
	}
	t.Fatalf("box %s not in the owner's list: %v", boxID, out)
	return nil
}

func TestBoxStatusIsSignedShownAndGoesSilent(t *testing.T) {
	h := newHarness(t)
	box := h.pair("token-alice", "box-alice-0001")
	other := h.pair("token-bob", "box-bob-00001")

	if st := listedStatus(t, h, "token-alice", box.id); st["heard"] != "never" || st["state"] != "unknown" {
		t.Fatalf("a box that never reported: %v", st)
	}

	since := h.clock.now().Add(-time.Minute).Unix()
	ok := h.want(h.boxDo(box, "POST", "/box/self/status", map[string]any{"state": "bios", "since": since, "bootId": "boot-aaaa-1", "seq": 1}), http.StatusOK).json(t)
	if ok["kept"] != true || ok["nextIn"] != float64(boxStatusEvery/time.Second) {
		t.Fatalf("answer: %v", ok)
	}
	st := listedStatus(t, h, "token-alice", box.id)
	if st["state"] != "bios" || st["heard"] != "fresh" || st["since"] != float64(since) || st["lastHeardAt"] != float64(h.clock.now().Unix()) {
		t.Fatalf("owner sees %v", st)
	}
	// The other owner's box is untouched, and he does not see this one.
	if st := listedStatus(t, h, "token-bob", other.id); st["heard"] != "never" {
		t.Fatalf("another box's status changed: %v", st)
	}
	bobList := h.want(h.do("GET", "/boxes", "token-bob", nil, nil), http.StatusOK).json(t)["boxes"].([]any)
	if len(bobList) != 1 {
		t.Fatalf("bob sees %d boxes", len(bobList))
	}

	// A late, older message of the same run does not overwrite the state but
	// still counts as heard.
	h.clock.add(time.Minute)
	late := h.want(h.boxDo(box, "POST", "/box/self/status", map[string]any{"state": "loading", "since": since, "bootId": "boot-aaaa-1", "seq": 1}), http.StatusOK).json(t)
	if late["kept"] != false {
		t.Fatalf("a repeated sequence number was kept: %v", late)
	}
	if st := listedStatus(t, h, "token-alice", box.id); st["state"] != "bios" || st["lastHeardAt"] != float64(h.clock.now().Unix()) {
		t.Fatalf("after a late message: %v", st)
	}
	// After a restart of the box (new boot id) a low number is new again.
	h.want(h.boxDo(box, "POST", "/box/self/status", map[string]any{"state": "running", "since": since, "bootId": "boot-bbbb-2", "seq": 0}), http.StatusOK)
	if st := listedStatus(t, h, "token-alice", box.id); st["state"] != "running" {
		t.Fatalf("after a box restart: %v", st)
	}

	// A guest of the box sees it on their own list.
	h.share("token-alice", box.id, "user-carol", 0)
	shares := h.want(h.do("GET", "/shares", "token-carol", nil, nil), http.StatusOK).json(t)["shares"].([]any)
	if len(shares) != 1 || shares[0].(map[string]any)["status"].(map[string]any)["state"] != "running" {
		t.Fatalf("guest sees %v", shares)
	}

	// Silence: the cloud's own clock decides.
	h.clock.add(boxSilentAfter + time.Second)
	if st := listedStatus(t, h, "token-alice", box.id); st["heard"] != "silent" || st["state"] != "running" {
		t.Fatalf("a silent box: %v", st)
	}

	// Not signed by the box, or a state it may not send: nothing changes.
	h.want(h.do("POST", "/box/self/status", "token-alice", map[string]any{"state": "off", "since": 0, "bootId": "boot-cccc-3", "seq": 9}, nil), http.StatusNotFound)
	wrong := &testBox{id: box.id, sign: other.sign, key: other.key}
	h.want(h.boxDo(wrong, "POST", "/box/self/status", map[string]any{"state": "off", "since": 0, "bootId": "boot-cccc-3", "seq": 9}), http.StatusNotFound)
	for _, bad := range []map[string]any{
		{"state": "hacked", "since": 0, "bootId": "boot-cccc-3", "seq": 9},
		{"state": "off", "since": 0, "bootId": "x", "seq": 9},
		{"state": "off", "since": 0, "bootId": "boot-cccc-3", "seq": -1},
		{"state": "off", "since": 0, "bootId": "boot-cccc-3", "seq": 9, "picture": "base64..."},
	} {
		h.want(h.boxDo(box, "POST", "/box/self/status", bad), http.StatusBadRequest)
	}
	if st := listedStatus(t, h, "token-alice", box.id); st["state"] != "running" || st["heard"] != "silent" {
		t.Fatalf("a refused message changed the status: %v", st)
	}

	// A removed box: its status is gone and the box is told it is closed.
	h.want(h.do("DELETE", "/boxes/"+box.id, "token-alice", nil, nil), http.StatusOK)
	gone := h.want(h.boxDo(box, "POST", "/box/self/status", map[string]any{"state": "off", "since": 0, "bootId": "boot-dddd-4", "seq": 1}), http.StatusOK).json(t)
	if gone["closed"] != true {
		t.Fatalf("a removed box was not told: %v", gone)
	}
	if _, ok := h.srv.status.get(box.id); ok {
		t.Fatalf("a removed box still has a status")
	}
}

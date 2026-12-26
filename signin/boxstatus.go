package main

// What the PC next to a box is doing, as the box reports it.
//
// Cheap: the box sends one small signed message when the state changes, and
// the same message again as a slow heartbeat. No picture, and the cloud never
// polls the box.
//
// Reliable: the cloud decides "not heard from" on its own clock. A box that
// stops sending cannot keep looking alive; its last state is shown with the
// time it was last heard, and `heard` turns to "silent".
//
// Signed: POST /box/self/status goes through boxCaller like every other box
// route (Ed25519 box key, time window, nonce). The box id is the one the box
// was paired with.
//
// Kept in memory only, on purpose: a heartbeat must not rewrite the store's
// file. After a restart every box reads "never" until its next message, which
// is the truth for that process.

import (
	"net/http"
	"sync"
	"time"

	"github.com/yaver-io/signin/internal/store"
)

const (
	// boxStatusEvery is how often the box repeats its state when nothing
	// changes. The answer tells the box, so it can be changed here alone.
	boxStatusEvery = 10 * time.Minute
	// boxSilentAfter: two missed heartbeats and some slack.
	boxSilentAfter = 2*boxStatusEvery + 2*time.Minute
)

// boxStates are the only states a box may report.
var boxStates = map[string]bool{
	"off":        true, // PC off (no power light, no picture)
	"no_picture": true, // powered, no signal on the capture card
	"bios":       true, // BIOS / UEFI setup or boot menu
	"loading":    true, // operating system starting
	"running":    true, // desktop up and the picture changes
	"stuck":      true, // picture frozen and Caps Lock does not answer
	"updating":   true, // the OS is installing updates
	"unknown":    true, // the box cannot tell (no capture card yet)
}

type boxStatus struct {
	State   string
	Since   int64 // unix seconds, box clock: when the PC entered State
	BootID  string
	Seq     int64
	HeardAt int64 // unix seconds, server clock
}

type statusBook struct {
	mu sync.Mutex
	by map[string]boxStatus
}

func (b *statusBook) put(boxID string, st boxStatus) (kept bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.by == nil {
		b.by = map[string]boxStatus{}
	}
	if old, ok := b.by[boxID]; ok && old.BootID == st.BootID && st.Seq <= old.Seq {
		// Same run of the box, older or repeated number: a late delivery.
		// It still proves the box is alive.
		old.HeardAt = st.HeardAt
		b.by[boxID] = old
		return false
	}
	b.by[boxID] = st
	return true
}

func (b *statusBook) get(boxID string) (boxStatus, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	st, ok := b.by[boxID]
	return st, ok
}

func (b *statusBook) drop(boxID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.by, boxID)
}

// statusView is what the owner and the box's guests see.
type statusView struct {
	State       string `json:"state"`
	Since       int64  `json:"since,omitempty"`
	LastHeardAt int64  `json:"lastHeardAt,omitempty"`
	// Heard: "fresh", "silent" (not heard for boxSilentAfter) or "never".
	Heard string `json:"heard"`
}

func (s *server) statusFor(boxID string) statusView {
	st, ok := s.status.get(boxID)
	if !ok {
		return statusView{State: "unknown", Heard: "never"}
	}
	v := statusView{State: st.State, Since: st.Since, LastHeardAt: st.HeardAt, Heard: "fresh"}
	if s.now().Sub(time.Unix(st.HeardAt, 0)) > boxSilentAfter {
		v.Heard = "silent"
	}
	return v
}

func (s *server) handleBoxStatus(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	box, ok := s.boxCaller(w, r, body)
	if !ok {
		return
	}
	if box.Closed {
		s.status.drop(box.BoxID)
		writeJSON(w, http.StatusOK, map[string]any{"closed": true})
		return
	}
	var in struct {
		State  string `json:"state"`
		Since  int64  `json:"since"`
		BootID string `json:"bootId"`
		Seq    int64  `json:"seq"`
		// TunnelBytes: bytes the box's tunnel carried since this boot
		// (allowance.go). Missing on a box that has no tunnel yet.
		TunnelBytes *int64 `json:"tunnelBytes"`
	}
	if !decode(w, body, &in) {
		return
	}
	if !boxStates[in.State] || in.Seq < 0 || (in.TunnelBytes != nil && *in.TunnelBytes < 0) || len(in.BootID) < 8 || len(in.BootID) > 64 || !validID(in.BootID) {
		fail(w, http.StatusBadRequest, "bad_request")
		return
	}
	now := s.now().Unix()
	kept := s.status.put(box.BoxID, boxStatus{State: in.State, Since: in.Since, BootID: in.BootID, Seq: in.Seq, HeardAt: now})
	var use store.Use
	if kept && in.TunnelBytes != nil {
		// Only a message that moved the state forward counts bytes: a late
		// or repeated one would count them twice.
		err := s.store.Update(func(tx *store.Tx) error {
			old, _ := tx.UseOf(box.BoxID)
			use = countTunnelBytes(old, box.CreatedAt, in.BootID, *in.TunnelBytes, s.now())
			tx.PutUse(box.BoxID, use)
			return nil
		})
		if err != nil {
			s.storeFailed(w, err)
			return
		}
	} else {
		s.store.View(func(tx *store.Tx) { use, _ = tx.UseOf(box.BoxID) })
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"closed": false, "kept": kept, "nextIn": int64(boxStatusEvery / time.Second),
		"leftBytes": allowanceOf(use, box.CreatedAt, s.now()).LeftBytes,
	})
}

// statusForList is used by the listing handlers inside a store view.
func (s *server) statusForList(b store.Box) *statusView {
	v := s.statusFor(b.BoxID)
	return &v
}

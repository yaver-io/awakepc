package main

// box_status.go: the box tells the coordination service what its PC is doing.
//
// One small signed message when the state changes, and the same message again
// every few minutes as a heartbeat (signin/boxstatus.go says how often, in
// its answer). No picture leaves the box this way, and the cloud never polls
// the box. The cloud decides on its own clock when a box went silent.
//
// The message also carries how many bytes the box's tunnel carried since this
// box started (signin/allowance.go adds them up for the data allowance).
//
// What the box can tell, and how:
//
//	off        the stick says the PC no longer talks to its USB port, and there is no picture
//	no_picture the PC is on but the capture card shows nothing or black for longer than a start
//	bios       the stick says the PC is before its operating system, or the picture is a BIOS page
//	loading    the PC came on in the last few minutes and the picture is black or changing
//	stuck      the picture has not moved for long AND the PC did not answer a Caps Lock press
//	running    everything else with a picture
//	unknown    neither the stick nor the capture card answers
//
// "updating" is in the cloud's list but the box does not report it yet: it
// would need to read the screen, and a wrong "updating" is worse than none.
//
// The box never presses Caps Lock by itself to find out. "stuck" is reported
// only after something else (the owner, or the keep-up check) asked the stick
// and the PC did not answer.

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"log"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

const (
	boxStatusLookEvery   = 15 * time.Second
	boxStatusEveryFirst  = 10 * time.Minute // until the service says otherwise
	boxStatusLoadingFor  = 4 * time.Minute
	boxStatusStuckIdle   = 10 * time.Minute
	boxStatusEveryMin    = time.Minute
	boxStatusEveryMax    = time.Hour
	boxStatusRetryFailed = time.Minute
)

// boxPCLook is one look at the PC, from what the box already watches.
type boxPCLook struct {
	Power     string // on, off, unknown (box_power.go look)
	Picture   string // none, black, bios, picture (box_recipes.go report)
	StickBIOS bool   // the stick says the PC is before its OS
	IdleSec   int    // the picture has not moved for this long
	UpSec     int    // the PC has been on this long (0 = not known)
	// CapsAnswered: whether the PC answered the last Caps Lock press someone
	// made. nil = nobody asked, so the box cannot call the PC stuck.
	CapsAnswered *bool
}

func classifyBoxPC(l boxPCLook) string {
	picture := l.Picture == "picture" || l.Picture == "bios"
	switch {
	case l.Power == "unknown" && (l.Picture == "" || l.Picture == "none"):
		return "unknown"
	case l.Power == "off" && !picture:
		return "off"
	case l.StickBIOS || l.Picture == "bios":
		return "bios"
	case l.UpSec > 0 && l.UpSec < int(boxStatusLoadingFor/time.Second) && (l.Picture == "black" || l.Picture == "none" || l.IdleSec < 30):
		return "loading"
	case !picture:
		return "no_picture"
	case l.IdleSec >= int(boxStatusStuckIdle/time.Second) && l.CapsAnswered != nil && !*l.CapsAnswered:
		return "stuck"
	}
	return "running"
}

// boxCapsProbe keeps the answer of the last Caps Lock press made on this box.
var boxCapsProbe struct {
	mu       sync.Mutex
	answered *bool
	at       time.Time
}

// noteBoxCapsAnswer records whether the PC answered a Caps Lock press.
func noteBoxCapsAnswer(answered bool, at time.Time) {
	boxCapsProbe.mu.Lock()
	defer boxCapsProbe.mu.Unlock()
	boxCapsProbe.answered, boxCapsProbe.at = &answered, at
}

// boxCapsAnswer is the last answer, if it is newer than the picture's stillness.
func boxCapsAnswer(stillSince time.Time) *bool {
	boxCapsProbe.mu.Lock()
	defer boxCapsProbe.mu.Unlock()
	if boxCapsProbe.answered == nil || boxCapsProbe.at.Before(stillSince) {
		return nil
	}
	v := *boxCapsProbe.answered
	return &v
}

// ── bytes through the tunnel ─────────────────────────────────────────

var boxTunnelBytes atomic.Int64

// countingListener counts every byte read from and written to the tunnel's
// listener. The tunnel is the only thing that connects to it.
type countingListener struct{ net.Listener }

func (l countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &countingConn{Conn: c}, nil
}

type countingConn struct{ net.Conn }

func (c *countingConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	boxTunnelBytes.Add(int64(n))
	return n, err
}

func (c *countingConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	boxTunnelBytes.Add(int64(n))
	return n, err
}

// ── the sender ───────────────────────────────────────────────────────

type boxStatusSender struct {
	coord  *boxCoord
	look   func(ctx context.Context) boxPCLook
	bytes  func() int64
	now    func() time.Time
	sleep  func(context.Context, time.Duration) bool
	bootID string

	seq      int64
	sent     string // the state the service last kept
	sentAt   time.Time
	every    time.Duration
	pending  string // a new state seen once; sent when seen twice
	lastFail time.Time
	left     *int64 // what the service said is left of the allowance
	closed   bool
}

func newBoxBootID() string {
	raw := make([]byte, 12)
	_, _ = rand.Read(raw)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// boxPCNow is the latest state, for the backend heartbeat (auth.go), which
// carries it at its own slow pace whether or not a coordination service is set.
var boxPCNow struct {
	mu    sync.Mutex
	state string
	since time.Time
}

func setBoxPCNow(state string, now time.Time) {
	boxPCNow.mu.Lock()
	defer boxPCNow.mu.Unlock()
	if state != boxPCNow.state {
		boxPCNow.state, boxPCNow.since = state, now
	}
}

// boxPCStateForHeartbeat: "" until the box has looked once.
func boxPCStateForHeartbeat() (string, int64) {
	boxPCNow.mu.Lock()
	defer boxPCNow.mu.Unlock()
	if boxPCNow.state == "" {
		return "", 0
	}
	return boxPCNow.state, boxPCNow.since.Unix()
}

// step is one look. It returns whether a message went out, for the tests.
func (s *boxStatusSender) step(ctx context.Context) bool {
	state := classifyBoxPC(s.look(ctx))
	now := s.now()
	setBoxPCNow(state, now)
	if s.closed || s.coord == nil {
		return false
	}
	due := s.sentAt.IsZero() || now.Sub(s.sentAt) >= s.every
	if state != s.sent {
		// A new state must be seen twice in a row, so one odd frame does not
		// make two messages.
		if s.pending != state && !s.sentAt.IsZero() {
			s.pending = state
			if !due {
				return false
			}
		}
		due = true
	} else {
		s.pending = ""
	}
	if !due || (!s.lastFail.IsZero() && now.Sub(s.lastFail) < boxStatusRetryFailed) {
		return false
	}
	s.seq++
	var reply struct {
		Closed    bool  `json:"closed"`
		NextIn    int64 `json:"nextIn"`
		LeftBytes int64 `json:"leftBytes"`
	}
	err := s.coord.call(ctx, http.MethodPost, "/box/self/status", map[string]any{
		"state": state, "since": now.Unix(), "bootId": s.bootID, "seq": s.seq, "tunnelBytes": s.bytes(),
	}, &reply)
	if err != nil {
		s.lastFail = now
		log.Printf("[box-status] telling the service the PC is %s failed: %v", state, err)
		return false
	}
	s.lastFail = time.Time{}
	if reply.Closed {
		s.closed = true
		log.Printf("[box-status] the service says this box was removed; no more status messages")
		return true
	}
	if every := time.Duration(reply.NextIn) * time.Second; every >= boxStatusEveryMin && every <= boxStatusEveryMax {
		s.every = every
	}
	left := reply.LeftBytes
	s.left = &left
	s.sent, s.sentAt, s.pending = state, now, ""
	return true
}

func (s *boxStatusSender) run(ctx context.Context) {
	for {
		s.step(ctx)
		if !s.sleep(ctx, boxStatusLookEvery) {
			return
		}
	}
}

// lookAtThePC is the real look, from the stick and the capture card.
func lookAtThePC(ctx context.Context) boxPCLook {
	pc, st, _ := boxPower.look(ctx)
	rep := boxScreen.report(st.BIOS)
	l := boxPCLook{Power: pc, Picture: rep.Kind, StickBIOS: st.BIOS, IdleSec: rep.IdleSec}
	if pc == "on" && !boxKeep.upSince.IsZero() {
		l.UpSec = int(boxKeep.now().Sub(boxKeep.upSince).Seconds())
	}
	if rep.IdleSec > 0 {
		l.CapsAnswered = boxCapsAnswer(time.Now().Add(-time.Duration(rep.IdleSec) * time.Second))
	}
	return l
}

// runBoxStatus runs on every box. Without a coordination service it only
// keeps the state for the backend heartbeat.
func runBoxStatus(ctx context.Context, deviceID func() string) {
	var coord *boxCoord
	if cfg := loadBoxRemoteConfig(); cfg.CoordinationURL != "" {
		c, err := newBoxCoord(cfg.CoordinationURL, deviceID)
		if err != nil {
			log.Printf("[box-status] not telling the coordination service: %v", err)
		} else {
			coord = c
		}
	}
	s := &boxStatusSender{
		coord: coord, look: lookAtThePC, bytes: boxTunnelBytes.Load, now: time.Now, sleep: sleepCtx,
		bootID: newBoxBootID(), every: boxStatusEveryFirst,
	}
	s.run(ctx)
}

// stickCapsLock is the PC's Caps Lock light as the stick last saw it. nil:
// the stick does not answer, or its firmware is older than 0.1.3 and does not
// report it. Unknown is never taken for "off".
func stickCapsLock(ctx context.Context) *bool {
	_, st, err := boxPower.look(ctx)
	if err != nil {
		return nil
	}
	return st.CapsLock
}

// pressCapsLockAndWatch presses Caps Lock and records whether the PC answered
// by changing its light. A PC that answers is not frozen.
func pressCapsLockAndWatch(ctx context.Context, press func() error) error {
	before := stickCapsLock(ctx)
	if err := press(); err != nil {
		return err
	}
	if before == nil {
		return nil
	}
	if !sleepCtx(ctx, 600*time.Millisecond) {
		return ctx.Err()
	}
	after := stickCapsLock(ctx)
	if after == nil {
		return nil
	}
	noteBoxCapsAnswer(*after != *before, time.Now())
	return nil
}

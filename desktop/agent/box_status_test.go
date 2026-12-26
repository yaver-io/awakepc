package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestBoxStatusClassifiesThePC(t *testing.T) {
	yes, no := true, false
	cases := []struct {
		name string
		l    boxPCLook
		want string
	}{
		{"nothing answers", boxPCLook{Power: "unknown", Picture: "none"}, "unknown"},
		{"off", boxPCLook{Power: "off", Picture: "none"}, "off"},
		{"off, black card", boxPCLook{Power: "off", Picture: "black"}, "off"},
		{"bios from the stick", boxPCLook{Power: "on", Picture: "picture", StickBIOS: true}, "bios"},
		{"bios from the picture", boxPCLook{Power: "on", Picture: "bios", UpSec: 20}, "bios"},
		{"just came on, black", boxPCLook{Power: "on", Picture: "black", UpSec: 30}, "loading"},
		{"just came on, moving", boxPCLook{Power: "on", Picture: "picture", UpSec: 60, IdleSec: 2}, "loading"},
		{"on long, no signal", boxPCLook{Power: "on", Picture: "none", UpSec: 3600}, "no_picture"},
		{"on long, black", boxPCLook{Power: "on", Picture: "black", UpSec: 3600}, "no_picture"},
		{"running", boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 5}, "running"},
		{"still, nobody asked", boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 3600}, "running"},
		{"still, answered", boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 3600, CapsAnswered: &yes}, "running"},
		{"still, no answer", boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 3600, CapsAnswered: &no}, "stuck"},
		{"no answer, but moving", boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 10, CapsAnswered: &no}, "running"},
	}
	for _, c := range cases {
		if got := classifyBoxPC(c.l); got != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
}

// statusCoord is a coordination service that takes /box/self/status, signed
// the way signin/boxauth.go checks it.
type statusCoord struct {
	*fakeCoord
	mu       sync.Mutex
	got      []map[string]any
	nextIn   int64
	closed   bool
	srv      *httptest.Server
	failNext bool
}

func newStatusCoord(t *testing.T, boxID string, key ed25519.PublicKey, now func() time.Time) *statusCoord {
	c := &statusCoord{fakeCoord: &fakeCoord{signKey: key, boxID: boxID, now: now, nonces: map[string]bool{}}, nextIn: 600}
	c.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.failNext {
			c.failNext = false
			panic(http.ErrAbortHandler)
		}
		if r.Method+" "+r.URL.Path != "POST /box/self/status" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if !c.boxCaller(w, r, body) {
			return
		}
		var in map[string]any
		json.Unmarshal(body, &in)
		c.got = append(c.got, in)
		json.NewEncoder(w).Encode(map[string]any{"closed": c.closed, "kept": true, "nextIn": c.nextIn, "leftBytes": 123})
	}))
	t.Cleanup(c.srv.Close)
	return c
}

func (c *statusCoord) messages() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.got...)
}

func TestBoxStatusSendsOnChangeAndAsAHeartbeat(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(nil)
	clock := time.Unix(1_800_000_000, 0)
	now := func() time.Time { return clock }
	coordSrv := newStatusCoord(t, "box-status-0001", priv.Public().(ed25519.PublicKey), now)
	coord, err := newBoxCoord(coordSrv.srv.URL, func() string { return "box-status-0001" })
	if err != nil {
		t.Fatal(err)
	}
	coord.now = now
	coord.signer = func() (*DeviceSigningKey, error) { return &DeviceSigningKey{Private: priv}, nil }

	look := boxPCLook{Power: "on", Picture: "picture", UpSec: 3600, IdleSec: 5}
	var bytes int64 = 1000
	s := &boxStatusSender{
		coord: coord, look: func(context.Context) boxPCLook { return look }, bytes: func() int64 { return bytes },
		now: now, sleep: sleepCtx, bootID: "boot-test-0001", every: boxStatusEveryFirst,
	}
	ctx := context.Background()
	step := func(d time.Duration) bool { clock = clock.Add(d); return s.step(ctx) }

	if !step(0) {
		t.Fatal("the first look did not report")
	}
	// Nothing changed: quiet until the heartbeat is due.
	for i := 0; i < 10; i++ {
		if step(boxStatusLookEvery) {
			t.Fatalf("look %d sent without a change", i)
		}
	}
	// One odd look is not a change; two are.
	look.Picture = "bios"
	if step(boxStatusLookEvery) {
		t.Fatal("one look in the BIOS was sent")
	}
	if !step(boxStatusLookEvery) {
		t.Fatal("two looks in the BIOS were not sent")
	}
	// The heartbeat repeats the state after the time the service asked for.
	coordSrv.mu.Lock()
	coordSrv.nextIn = 120
	coordSrv.mu.Unlock()
	clock = clock.Add(boxStatusEveryFirst)
	bytes = 5000
	if !s.step(ctx) || s.every != 2*time.Minute {
		t.Fatalf("heartbeat: every=%s", s.every)
	}
	if step(time.Minute) || !step(time.Minute) {
		t.Fatal("the heartbeat did not follow the service's nextIn")
	}

	got := coordSrv.messages()
	if len(got) != 4 {
		t.Fatalf("%d messages: %v", len(got), got)
	}
	want := []string{"running", "bios", "bios", "bios"}
	for i, m := range got {
		if m["state"] != want[i] || m["bootId"] != "boot-test-0001" || m["seq"] != float64(i+1) {
			t.Fatalf("message %d: %v", i, m)
		}
		if _, picture := m["picture"]; picture {
			t.Fatalf("a picture left the box: %v", m)
		}
	}
	if got[2]["tunnelBytes"] != float64(5000) {
		t.Fatalf("bytes: %v", got[2])
	}

	// A failed send is tried again, but not at every look.
	look.Picture = "none"
	look.Power = "off"
	coordSrv.mu.Lock()
	coordSrv.failNext = true
	coordSrv.mu.Unlock()
	step(boxStatusLookEvery) // seen once
	if step(boxStatusLookEvery) {
		t.Fatal("a send that failed reported success")
	}
	if step(boxStatusLookEvery) {
		t.Fatal("retried at once after a failure")
	}
	if !step(boxStatusRetryFailed) {
		t.Fatal("not retried after the wait")
	}
	if last := coordSrv.messages(); last[len(last)-1]["state"] != "off" {
		t.Fatalf("last: %v", last[len(last)-1])
	}

	// A removed box stops sending.
	coordSrv.mu.Lock()
	coordSrv.closed = true
	coordSrv.mu.Unlock()
	look.Power, look.Picture = "on", "picture"
	step(boxStatusLookEvery)
	step(boxStatusLookEvery)
	n := len(coordSrv.messages())
	for i := 0; i < 5; i++ {
		step(time.Hour)
	}
	if len(coordSrv.messages()) != n {
		t.Fatal("a removed box kept sending")
	}
}

func TestBoxStatusCountsTunnelBytes(t *testing.T) {
	before := boxTunnelBytes.Load()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "hello from the box")
	})}
	go srv.Serve(countingListener{ln})
	defer srv.Close()
	resp, err := http.Get("http://" + ln.Addr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	io.ReadAll(resp.Body)
	resp.Body.Close()
	if moved := boxTunnelBytes.Load() - before; moved < int64(len("hello from the box")) {
		t.Fatalf("counted %d bytes", moved)
	}
}

func TestBoxStatusWithoutCoordinationServiceStillFeedsTheHeartbeat(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	look := boxPCLook{Power: "off", Picture: "none"}
	s := &boxStatusSender{look: func(context.Context) boxPCLook { return look }, bytes: func() int64 { return 0 },
		now: func() time.Time { return clock }, sleep: sleepCtx, bootID: "boot-test-0002", every: boxStatusEveryFirst}
	if s.step(context.Background()) {
		t.Fatal("sent without a coordination service")
	}
	if st, since := boxPCStateForHeartbeat(); st != "off" || since != clock.Unix() {
		t.Fatalf("heartbeat state %q since %d", st, since)
	}
	clock = clock.Add(time.Minute)
	s.step(context.Background())
	if _, since := boxPCStateForHeartbeat(); since != clock.Add(-time.Minute).Unix() {
		t.Fatal("since moved without a change")
	}
}

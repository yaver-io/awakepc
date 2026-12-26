package main

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"
)

// testdata/pair_vector.json is what a box sends to be paired. The box makes the
// same bytes from the same input (desktop/agent/box_pair_test.go). Its signing
// seed is 32 times the byte 7: a test key that no box has.
func TestPairVectorIsAccepted(t *testing.T) {
	raw, err := os.ReadFile("testdata/pair_vector.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Request map[string]any `json:"request"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t)
	at := time.Unix(int64(v.Request["proof"].(map[string]any)["time"].(float64)), 0)
	h.clock.add(at.Sub(h.clock.now()))
	h.want(h.do("POST", "/boxes", "token-alice", v.Request, nil), http.StatusCreated)
}

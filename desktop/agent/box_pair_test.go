package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The same file is checked by signin/pair_vector_test.go, where the service
// that takes the proof verifies it.
func TestBoxPairProofMatchesSignin(t *testing.T) {
	raw, err := os.ReadFile("../../signin/testdata/pair_vector.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Seed    string         `json:"signSeed"`
		Request boxPairRequest `json:"request"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	seed, err := base64.RawURLEncoding.DecodeString(v.Seed)
	if err != nil || len(seed) != ed25519.SeedSize {
		t.Fatalf("seed: %v", err)
	}
	private := ed25519.NewKeyFromSeed(seed)
	key := &DeviceSigningKey{Private: private, Public: private.Public().(ed25519.PublicKey)}
	want := v.Request
	if got := makeBoxPairRequest(want.BoxID, want.PublicKey, key, time.Unix(want.Proof.Time, 0), want.Proof.Nonce); got != want {
		t.Fatalf("the box makes\n%+v\nthe service expects\n%+v", got, want)
	}
}

func TestBoxPairProofIsForTheOwnerOnly(t *testing.T) {
	t.Setenv("YAVER_BOX", "1")
	t.Setenv("YAVER_CONFIG_DIR", t.TempDir())
	t.Setenv("YAVER_BOX_COORDINATION_URL", "https://coordination.example.invalid")
	base, cancel := startTestServer(t, "owner-token", NewTaskManager(t.TempDir(), nil, defaultRunner))
	defer cancel()
	currentTestHTTPServer.deviceID = "box-example-0001"

	ask := func(method string, headers map[string]string) (int, []byte) {
		t.Helper()
		req, _ := http.NewRequest(method, base+boxPairProofPath, nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, body
	}
	owner := map[string]string{"Authorization": "Bearer owner-token"}

	status, body := ask(http.MethodPost, owner)
	var got boxPairRequest
	if status != http.StatusOK || json.Unmarshal(body, &got) != nil {
		t.Fatalf("owner: %d %s", status, body)
	}
	signKey, _ := base64.StdEncoding.DecodeString(got.SignKey)
	sig, _ := base64.RawURLEncoding.DecodeString(got.Proof.Signature)
	text := strings.Join([]string{"yaver-box-pair-v1", "box-example-0001", got.PublicKey, got.SignKey, strconv.FormatInt(got.Proof.Time, 10), got.Proof.Nonce}, "\n")
	if got.BoxID != "box-example-0001" || len(signKey) != ed25519.PublicKeySize || !ed25519.Verify(signKey, []byte(text), sig) {
		t.Fatalf("the proof does not verify: %+v", got)
	}
	if _, again := ask(http.MethodPost, owner); string(again) == string(body) {
		t.Error("two proofs are the same; the service takes each once")
	}

	for name, h := range map[string]map[string]string{
		"nobody":                  {},
		"a wrong sign-in":         {"Authorization": "Bearer yv_supp_x"},
		"owner, through a tunnel": {"Authorization": "Bearer owner-token", "Cf-Ray": "1"},
	} {
		if status, body := ask(http.MethodPost, h); status < 400 || strings.Contains(string(body), "signature") {
			t.Errorf("%s: %d %s", name, status, body)
		}
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		if boxGuestMay(method, boxPairProofPath) || boxDirectMay(method, boxPairProofPath) || boxRemoteMay("owner", method, boxPairProofPath) {
			t.Errorf("%s %s is on a list it must not be on", method, boxPairProofPath)
		}
	}
	if status, _ := ask(http.MethodGet, owner); status != http.StatusNotFound {
		t.Errorf("GET = %d", status)
	}
	t.Setenv("YAVER_BOX_COORDINATION_URL", "")
	if status, body := ask(http.MethodPost, owner); status != http.StatusServiceUnavailable || !strings.Contains(string(body), "BOX_REMOTE_OFF") {
		t.Errorf("with no coordination service: %d %s", status, body)
	}
}

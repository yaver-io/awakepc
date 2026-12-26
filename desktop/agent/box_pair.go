package main

// The box's own word that it may be paired.
//
// The coordination service (signin/server.go, POST /boxes) registers a box to a
// user only when the box itself says so: otherwise a signed-in user could
// register a box id they do not hold. The app of the owner asks the box for
// this proof on the owner's network, then sends it on unchanged with the
// owner's sign-in:
//
//	POST /box/pair-proof -> {boxId, publicKey, signKey, proof{time, nonce, signature}}
//
// The answer is exactly the body of POST /boxes. It is good for five minutes
// and once. It is not a secret of the box, but it decides whose box this is, so
// only the owner's sign-in gets it: not a guest, not a phone on the direct way,
// and nobody through the tunnel (none of their route lists has this path).

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	boxPairProofPath   = "/box/pair-proof"
	boxPairProofDomain = "yaver-box-pair-v1"
)

// boxCoordID is what the coordination service takes as a box id (signin/server.go::idPattern).
var boxCoordID = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

type boxPairProof struct {
	Time      int64  `json:"time"`
	Nonce     string `json:"nonce"`
	Signature string `json:"signature"`
}

type boxPairRequest struct {
	BoxID     string       `json:"boxId"`
	PublicKey string       `json:"publicKey"`
	SignKey   string       `json:"signKey"`
	Proof     boxPairProof `json:"proof"`
}

// makeBoxPairRequest signs the text that signin/server.go::pairProofText
// builds, byte for byte. signin/testdata/pair_vector.json pins it on both sides.
func makeBoxPairRequest(boxID, publicKey string, key *DeviceSigningKey, now time.Time, nonce string) boxPairRequest {
	signKey := key.SignPublicKeyBase64()
	text := strings.Join([]string{boxPairProofDomain, boxID, publicKey, signKey, strconv.FormatInt(now.Unix(), 10), nonce}, "\n")
	return boxPairRequest{BoxID: boxID, PublicKey: publicKey, SignKey: signKey, Proof: boxPairProof{
		Time: now.Unix(), Nonce: nonce,
		Signature: base64.RawURLEncoding.EncodeToString(ed25519.Sign(key.Private, []byte(text))),
	}}
}

func (s *HTTPServer) handleBoxPairProof(w http.ResponseWriter, r *http.Request) {
	if !isYaverBox() || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if loadBoxRemoteConfig().CoordinationURL == "" {
		boxDirectRefuse(w, boxDirectNo(http.StatusServiceUnavailable, "BOX_REMOTE_OFF", "this box is not set up to be reached from outside"))
		return
	}
	if !boxCoordID.MatchString(s.deviceID) {
		boxDirectRefuse(w, boxDirectNo(http.StatusServiceUnavailable, "BOX_NOT_READY", "the box does not know its own id yet"))
		return
	}
	raw := make([]byte, 18)
	keys, err := LoadOrGenerateKeys()
	var sign *DeviceSigningKey
	if err == nil {
		sign, err = LoadOrGenerateSigningKey()
	}
	if err == nil {
		_, err = rand.Read(raw)
	}
	if err != nil {
		log.Printf("[box-pair] no proof: %v", err)
		boxDirectRefuse(w, boxDirectNo(http.StatusInternalServerError, "BOX_KEYS", "the box could not read its own keys"))
		return
	}
	jsonReply(w, http.StatusOK, makeBoxPairRequest(s.deviceID, keys.PublicKeyBase64(), sign, time.Now(), base64.RawURLEncoding.EncodeToString(raw)))
}

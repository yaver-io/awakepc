package main

// The listener `yaver auth` opens on this computer for the website's answer
// (web/lib/desktopHandoff.ts is the other half).
//
// The sign-in arrives in the BODY of one POST, with the one-time code this
// program made up and put on the sign-in page's address. Nothing is read from
// the address: an address ends up in browser history. Rules:
//   - POST only, to /callback.
//   - token and state come from the form body, never from the query string.
//   - state must equal our own code (constant-time compare).
//   - Origin must be the site we opened.
//   - exactly one answer is taken; every later request is refused.

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"net/http"
	"net/url"
	"strings"
	"sync"
)

// desktopAuthListenAddr is fixed: the website only ever posts here.
const desktopAuthListenAddr = "127.0.0.1:19836"

// desktopAuthSite is the website that signs people in and posts the answer.
const desktopAuthSite = "https://awakepc.com"

// newDesktopAuthState makes the one-time code: 32 random bytes, URL-safe
// (43 characters, inside the 32..128 range the website accepts).
func newDesktopAuthState() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// desktopAuthPageURL is the sign-in page address carrying the one-time code.
func desktopAuthPageURL(site, state string) string {
	return strings.TrimRight(site, "/") + "/auth?client=desktop&dstate=" + url.QueryEscape(state)
}

// desktopAuthHandler answers the website's POST. The first valid answer is
// sent on out; out must have room for one value.
func desktopAuthHandler(state, siteOrigin string, out chan<- string) http.Handler {
	var mu sync.Mutex
	taken := false
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/callback" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.RawQuery != "" {
			// The sign-in never travels in an address, not even alongside a body.
			http.Error(w, "nothing may be sent in the address", http.StatusBadRequest)
			return
		}
		if origin := r.Header.Get("Origin"); origin != siteOrigin {
			http.Error(w, "wrong site", http.StatusForbidden)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		got := r.PostForm.Get("state")
		if subtle.ConstantTimeCompare([]byte(got), []byte(state)) != 1 {
			http.Error(w, "this answer is not for this sign-in", http.StatusForbidden)
			return
		}
		token := strings.TrimSpace(r.PostForm.Get("token"))
		if token == "" || strings.ContainsAny(token, " \t\r\n") {
			http.Error(w, "missing sign-in", http.StatusBadRequest)
			return
		}
		mu.Lock()
		if taken {
			mu.Unlock()
			http.Error(w, "this sign-in was already answered", http.StatusConflict)
			return
		}
		taken = true
		mu.Unlock()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`<html><body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column">
<h2 style="margin-bottom:8px">Signed in</h2>
<p>You can close this tab and go back to AwakePC.</p>
</body></html>`))
		out <- token
	})
}

package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

const testSite = desktopAuthSite

func desktopAuthServer(t *testing.T, state string) (*httptest.Server, chan string) {
	t.Helper()
	out := make(chan string, 1)
	srv := httptest.NewServer(desktopAuthHandler(state, testSite, out))
	t.Cleanup(srv.Close)
	return srv, out
}

func postDesktopAuth(t *testing.T, target, origin string, form url.Values) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, target, strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func noToken(t *testing.T, out chan string) {
	t.Helper()
	select {
	case tok := <-out:
		t.Fatalf("a refused request handed over a sign-in: %q", tok)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestAuthDesktopListenerTakesTheWebsitePost(t *testing.T) {
	state, err := newDesktopAuthState()
	if err != nil {
		t.Fatal(err)
	}
	if len(state) < 32 || len(state) > 128 || strings.ContainsAny(state, "+/=") {
		t.Fatalf("one-time code %q is not what the website accepts", state)
	}
	srv, out := desktopAuthServer(t, state)
	code := postDesktopAuth(t, srv.URL+"/callback", testSite, url.Values{"token": {"tok-123"}, "state": {state}})
	if code != http.StatusOK {
		t.Fatalf("valid POST answered %d", code)
	}
	select {
	case tok := <-out:
		if tok != "tok-123" {
			t.Fatalf("got %q", tok)
		}
	case <-time.After(time.Second):
		t.Fatal("no sign-in handed over")
	}
	// Exactly one answer.
	if code := postDesktopAuth(t, srv.URL+"/callback", testSite, url.Values{"token": {"tok-456"}, "state": {state}}); code != http.StatusConflict {
		t.Fatalf("second answer got %d, want 409", code)
	}
	noToken(t, out)
}

func TestAuthDesktopListenerRefusesEverythingElse(t *testing.T) {
	state, _ := newDesktopAuthState()
	other, _ := newDesktopAuthState()
	srv, out := desktopAuthServer(t, state)
	good := url.Values{"token": {"tok-123"}, "state": {state}}

	cases := []struct {
		name   string
		target string
		origin string
		form   url.Values
		want   int
	}{
		{"wrong one-time code", srv.URL + "/callback", testSite, url.Values{"token": {"tok"}, "state": {other}}, http.StatusForbidden},
		{"no one-time code", srv.URL + "/callback", testSite, url.Values{"token": {"tok"}}, http.StatusForbidden},
		{"another site", srv.URL + "/callback", "https://evil.example", good, http.StatusForbidden},
		{"no Origin", srv.URL + "/callback", "", good, http.StatusForbidden},
		{"sign-in in the address", srv.URL + "/callback?token=tok-123", testSite, url.Values{"state": {state}}, http.StatusBadRequest},
		{"state in the address", srv.URL + "/callback?state=" + state, testSite, url.Values{"token": {"tok"}}, http.StatusBadRequest},
		{"empty sign-in", srv.URL + "/callback", testSite, url.Values{"token": {" "}, "state": {state}}, http.StatusBadRequest},
		{"other path", srv.URL + "/", testSite, good, http.StatusNotFound},
	}
	for _, c := range cases {
		if got := postDesktopAuth(t, c.target, c.origin, c.form); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
	// The old way: GET with the sign-in in the address.
	resp, err := http.Get(srv.URL + "/callback?token=tok-123&state=" + state)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET got %d, want 405", resp.StatusCode)
	}
	noToken(t, out)
}

func TestAuthDesktopPageURLCarriesOnlyTheCode(t *testing.T) {
	u := desktopAuthPageURL("https://yaver.io/", "abc_DEF-123")
	if u != "https://yaver.io/auth?client=desktop&dstate=abc_DEF-123" {
		t.Fatalf("got %q", u)
	}
}

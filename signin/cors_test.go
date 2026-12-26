package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestOnlyOurOwnPagesMayAskFromABrowser(t *testing.T) {
	s := &server{webOrigins: []string{"https://yaver.io"}}
	served := false
	h := s.crossOrigin(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { served = true; notFound(w) }))
	ask := func(method, path, origin string, question bool) (int, http.Header) {
		served = false
		r := httptest.NewRequest(method, path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if question {
			r.Header.Set("Access-Control-Request-Method", "POST")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code, w.Header()
	}
	if code, hd := ask("OPTIONS", "/boxes", "https://yaver.io", true); code != http.StatusNoContent || served || hd.Get("Access-Control-Allow-Origin") != "https://yaver.io" || hd.Get("Access-Control-Allow-Credentials") != "" {
		t.Errorf("our page's question: %d served=%v %v", code, served, hd)
	}
	if code, hd := ask("POST", "/boxes", "https://yaver.io", false); code != http.StatusNotFound || !served || hd.Get("Access-Control-Allow-Origin") != "https://yaver.io" {
		t.Errorf("our page's request: %d served=%v %v", code, served, hd)
	}
	for _, c := range [][2]string{
		{"/boxes", ""}, {"/boxes", "https://evil.example"}, {"/boxes", "https://yaver.io.evil.example"},
		{"/boxes", "http://yaver.io"}, {"/box/self/tunnel-token", "https://yaver.io"},
	} {
		if _, hd := ask("OPTIONS", c[0], c[1], true); !served || hd.Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s from %q was let in: %v", c[0], c[1], hd)
		}
	}
	for _, bad := range []string{"*", "http://yaver.io", "https://yaver.io/", "https://*.yaver.io"} {
		if _, err := parseWebOrigins(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	if got, err := parseWebOrigins(" https://yaver.io , https://www.yaver.io"); err != nil || len(got) != 2 {
		t.Errorf("%v %v", got, err)
	}
}

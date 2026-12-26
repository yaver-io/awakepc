package main

// Which web pages may talk to this service from a browser.
//
// SIGNIN_WEB_ORIGINS holds exact https origins, comma separated. It is the one
// optional setting: empty means no page may, and the apps, which send no
// Origin, work as before. It opens nothing by itself: every route still asks
// for a sign-in, which a page must send itself (no cookies are used).

import (
	"net/http"
	"regexp"
	"slices"
	"strings"
)

var webOriginPattern = regexp.MustCompile(`^https://[a-z0-9.-]+(:[0-9]+)?$`)

func parseWebOrigins(text string) ([]string, error) {
	var out []string
	for _, o := range strings.Split(text, ",") {
		if o = strings.TrimSpace(o); o == "" {
			continue
		}
		if !webOriginPattern.MatchString(o) {
			return nil, &configError{"SIGNIN_WEB_ORIGINS must hold exact https origins, like https://yaver.io"}
		}
		out = append(out, o)
	}
	return out, nil
}

func (s *server) crossOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		// A box is not a browser: its routes never answer a page.
		if origin == "" || !slices.Contains(s.webOrigins, origin) || strings.HasPrefix(r.URL.Path, "/box/self/") {
			next.ServeHTTP(w, r)
			return
		}
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Expose-Headers", "Retry-After")
		h.Add("Vary", "Origin")
		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			h.Set("Access-Control-Allow-Methods", "GET, POST, DELETE")
			h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			h.Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

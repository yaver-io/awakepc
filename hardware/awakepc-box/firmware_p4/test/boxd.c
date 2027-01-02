// The firmware's own logic (../core) as a program on a computer. The chip is
// replaced by this file: a clock that only moves when told to, a store in
// memory, and a PC that writes down what it was sent. Commands and answers are
// JSON lines on stdin and stdout.
#include "box.h"
#include <cJSON.h>
#include <sodium.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint64_t clock_ms = 1000;
static int64_t unix_at_start;
static bool usb = true, asleep, pic = true, line_up = true;
static int leds_now = 0, token_answer = 0, share_answer = 1;
static struct { char key[16]; char *text; } store[8];
static cJSON *events;
static box *b;
static box_relay relay;
static bool button;

static void note(const char *fmt, ...) {
    char t[200];
    va_list a;
    va_start(a, fmt);
    vsnprintf(t, sizeof t, fmt, a);
    va_end(a);
    cJSON_AddItemToArray(events, cJSON_CreateString(t));
}
static uint64_t ms(void *c) { (void)c; return clock_ms; }
static int64_t unix_time(void *c) { (void)c; return unix_at_start ? unix_at_start + (int64_t)clock_ms / 1000 : 0; }
static void rnd(void *c, uint8_t *o, size_t n) { (void)c; randombytes_buf(o, n); }
static void slp(void *c, int n) { (void)c; clock_ms += n; }
static int held[2];
static void lock(void *c, int w, bool t) { // one thread here, so taking a lock twice would stop the real box for ever
    (void)c;
    if (held[w] == t || (t && w == 1 && held[0])) { fprintf(stderr, "lock %d %s wrongly\n", w, t ? "taken" : "given"); abort(); }
    held[w] = t;
}
static char *load(void *c, const char *k) { (void)c; for (int i = 0; i < 8; i++) if (store[i].text && !strcmp(store[i].key, k)) return strdup(store[i].text); return NULL; }
static bool save(void *c, const char *k, const char *t) {
    (void)c;
    int at = -1;
    for (int i = 0; i < 8; i++) { if (!strcmp(store[i].key, k)) at = i; else if (at < 0 && !store[i].key[0]) at = i; }
    snprintf(store[at].key, 16, "%s", k);
    free(store[at].text);
    store[at].text = t ? strdup(t) : NULL;
    return true;
}
static bool usb_ready(void *c) { (void)c; return usb; }
static bool usb_asleep(void *c) { (void)c; return asleep; }
static int leds(void *c) { (void)c; return leds_now; }
static bool keys(void *c, uint8_t m, const uint8_t k[6]) {
    (void)c;
    if (k[0] == 0x39) leds_now ^= 2;
    note("keys %02x %02x%02x%02x%02x%02x%02x", m, k[0], k[1], k[2], k[3], k[4], k[5]);
    return true;
}
static bool rel(void *c, uint8_t bt, int x, int y, int w) { (void)c; note("rel %d %d %d %d", bt, x, y, w); return true; }
static bool abs_(void *c, uint8_t bt, int x, int y) { (void)c; note("abs %d %d %d", bt, x, y); return true; }
static bool pkey(void *c, bool s) { (void)c; note("powerkey %s", s ? "sleep" : "off"); return true; }
static bool wake(void *c) { (void)c; note("usbwake"); return true; }
static bool pbtn(void *c, int n) { (void)c; note("button %d", n); return true; }
static bool wol(void *c, const char *m) { (void)c; note("wol %s", m); return true; }
static bool picture(void *c, int *w, int *h) { (void)c; *w = 1920; *h = 1080; return pic; }
static bool jpeg(void *c, uint8_t **o, size_t *n) { (void)c; if (!pic) return false; *n = 250000; *o = malloc(*n); memset(*o, 0xA5, *n); (*o)[0] = 0xFF; (*o)[1] = 0xD8; return true; }
static char *live(void *c, const char *offer, const char *share, char *e, size_t n) { (void)c; (void)e; (void)n; note("live %s share=%s", offer, share); return strdup("answer-sdp"); }
static void end_live(void *c, const char *s) { (void)c; note("endlive %s", s); }
static int token_ok(void *c, const char *t) { (void)c; (void)t; return token_answer; }
static int share_ok(void *c, const char *s) { (void)c; note("askshare %s", s); return share_answer; }
static char *network(void *c) { (void)c; return strdup("{\"ok\":true,\"addresses\":[\"192.168.1.9:18080\"]}"); }
static bool update(void *c) { (void)c; note("update"); return true; }
static bool rconnect(void *c) { (void)c; note("relay connect"); return line_up; }
static bool rsend(void *c, const char *t, size_t n) { (void)c; cJSON *e = cJSON_CreateObject(); char *z = malloc(n + 1); memcpy(z, t, n); z[n] = 0; cJSON_AddStringToObject(e, "send", z); free(z); cJSON_AddItemToArray(events, e); return line_up; }
static void rhang(void *c) { (void)c; note("relay hangup"); }

static const box_hal hal = {.ms = ms, .unix_time = unix_time, .random = rnd, .sleep = slp, .lock = lock, .load = load, .save = save, .usb_ready = usb_ready,
    .usb_asleep = usb_asleep, .leds = leds, .keys = keys, .mouse_rel = rel, .mouse_abs = abs_, .power_key = pkey, .wake = wake, .power_button = pbtn,
    .wake_lan = wol, .picture = picture, .jpeg = jpeg, .live = live, .end_live = end_live, .token_ok = token_ok, .share_ok = share_ok, .network = network, .update = update};

static const char *S(const cJSON *j, const char *k) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, k); return cJSON_IsString(v) ? v->valuestring : NULL; }
static int N(const cJSON *j, const char *k, int d) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, k); return cJSON_IsNumber(v) ? v->valueint : cJSON_IsBool(v) ? cJSON_IsTrue(v) : d; }
static void hex32(const char *t, uint8_t *o, size_t n) { size_t got; if (!t || sodium_hex2bin(o, n, t, strlen(t), NULL, &got, NULL) || got != n) { fprintf(stderr, "bad hex\n"); exit(2); } }

int main(void) {
    static char line[24 << 20];
    static char device[65], token[200], password[65];
    if (sodium_init() < 0) return 2;
    while (fgets(line, sizeof line, stdin)) {
        cJSON *in = cJSON_Parse(line), *out = cJSON_CreateObject();
        const char *do_ = S(in, "do");
        events = cJSON_CreateArray();
        if (!do_) return 2;
        if (!strcmp(do_, "start")) { // also a restart: the store stays
            box_config c = {0};
            uint8_t seed[32], pub[32];
            box_free(b);
            snprintf(c.id, sizeof c.id, "%s", S(in, "id"));
            snprintf(c.name, sizeof c.name, "Box");
            snprintf(c.version, sizeof c.version, "0.1.0");
            snprintf(c.pair_code, sizeof c.pair_code, "%s", S(in, "code") ? S(in, "code") : "");
            hex32(S(in, "secret"), c.secret, 32);
            hex32(S(in, "seed"), seed, 32);
            crypto_sign_seed_keypair(pub, c.sign_secret, seed);
            const cJSON *k;
            cJSON_ArrayForEach(k, cJSON_GetObjectItem(in, "signin")) hex32(k->valuestring, c.signin_keys[c.signin_count++], 32);
            unix_at_start = (int64_t)(cJSON_GetNumberValue(cJSON_GetObjectItem(in, "unix"))) - (int64_t)clock_ms / 1000;
            if (N(in, "unix", 0) == 0) unix_at_start = 0;
            b = box_new(&hal, &c);
        } else if (!strcmp(do_, "unix")) unix_at_start = (int64_t)cJSON_GetNumberValue(cJSON_GetObjectItem(in, "t")) - (int64_t)clock_ms / 1000;
        else if (!strcmp(do_, "set")) {
            usb = N(in, "usb", usb); asleep = N(in, "asleep", asleep); pic = N(in, "pic", pic); leds_now = N(in, "leds", leds_now);
            token_answer = N(in, "token", token_answer); share_answer = N(in, "share", share_answer); button = N(in, "button", button); line_up = N(in, "line", line_up);
        } else if (!strcmp(do_, "run")) {
            for (int left = N(in, "ms", 0); left > 0; left -= 50) { clock_ms += 50; box_tick(b, button); if (relay.box) relay_tick(&relay); }
        } else if (!strcmp(do_, "ask")) {
            const char *body = S(in, "body");
            box_request q = {S(in, "method"), S(in, "target"), S(in, "auth"), S(in, "grant"), N(in, "sealed", 0), N(in, "outside", 0), (const uint8_t *)body, body ? strlen(body) : 0};
            box_reply r;
            box_handle(b, &q, &r);
            char *t = box_b64(r.body ? r.body : (uint8_t *)"", r.len, false, true);
            cJSON_AddNumberToObject(out, "status", r.status);
            cJSON_AddStringToObject(out, "type", r.type);
            cJSON_AddStringToObject(out, "body", t);
            free(t);
            box_reply_free(&r);
        } else if (!strcmp(do_, "relay")) {
            snprintf(device, sizeof device, "%s", S(in, "device")); snprintf(token, sizeof token, "%s", S(in, "token"));
            snprintf(password, sizeof password, "%s", S(in, "password") ? S(in, "password") : "");
            relay = (box_relay){.box = b, .hal = &hal, .device = device, .token = token, .password = password, .connect = rconnect, .send = rsend, .hangup = rhang};
            relay_start(&relay);
        } else if (!strcmp(do_, "relay_up")) relay_connected(&relay);
        else if (!strcmp(do_, "relay_down")) relay_closed(&relay);
        else if (!strcmp(do_, "relay_text")) relay_text(&relay, S(in, "text"), strlen(S(in, "text")));
        else if (!strcmp(do_, "relay_net")) relay_network_changed(&relay);
        else return 2;
        cJSON_AddNumberToObject(out, "ms", (double)clock_ms);
        cJSON_AddNumberToObject(out, "relay", relay.state);
        cJSON_AddStringToObject(out, "refused", relay.refused);
        if (b) cJSON_AddBoolToObject(out, "locked", box_locked(b));
        cJSON_AddItemToObject(out, "events", events);
        char *text = cJSON_PrintUnformatted(out);
        puts(text);
        fflush(stdout);
        free(text);
        cJSON_Delete(in);
        cJSON_Delete(out);
    }
    box_free(b);
    return 0;
}

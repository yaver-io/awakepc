// Who may ask. Second reader of desktop/agent/box_direct.go and box_grant.go.
#include "box_private.h"
#include <inttypes.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define DIRECT_LABEL "yaver-box-direct-v1"
#define REMOTE_LABEL "yaver-box-remote-v1"

#define NO(name, s, c, t) const refusal name = {s, c, t}
NO(NO_UNKNOWN, 403, "BOX_PHONE_UNKNOWN", "this box does not know this phone; open the PC once while both are online");
NO(NO_SESSION, 401, "BOX_DIRECT_SESSION", "connect to the box again");
NO(NO_PROOF, 401, "BOX_DIRECT_REFUSED", "the box did not accept this request");
NO(NO_NOT_ALLOWED, 403, "BOX_DIRECT_NOT_ALLOWED", "this needs the internet");
NO(NO_TOO_BIG, 413, "BOX_DIRECT_TOO_BIG", "too much at once");
NO(NO_STARTING, 503, "BOX_STARTING", "the box is still starting");
NO(NO_GRANT_MISSING, 401, "BOX_GRANT_MISSING", "open the box in the AwakePC app again");
NO(NO_GRANT_ROUTE, 403, "BOX_GRANT_NOT_ALLOWED", "this is not possible from outside the box's own network");
NO(NO_GRANT_GUEST, 403, "KVM_GUEST_NOT_ALLOWED", "only the owner of this box can do that");
NO(NO_GRANT_ENDED, 403, "KVM_ACCESS_ENDED", "you no longer have access to this box");
NO(NO_GRANT_PROOF, 401, "BOX_GRANT_PROOF", "the box did not accept this request");
NO(NO_GRANT_TOO_BIG, 413, "BOX_GRANT_TOO_BIG", "too much at once");
NO(NO_SIGN_IN, 401, "BOX_REMOTE_SIGN_IN_REFUSED", "the box does not take a sign-in from outside its own network");
static NO(REPLAY, 401, "BOX_DIRECT_REPLAY", "this request was already used");
static NO(UNSEALED, 400, "BOX_DIRECT_UNSEALED", "update the AwakePC app");
static NO(REMOTE_OFF, 503, "BOX_REMOTE_OFF", "this box cannot be used from outside its own network yet");
static NO(GRANT_REFUSED, 401, "BOX_GRANT_REFUSED", "the box did not accept this request");
static NO(GRANT_EXPIRED, 401, "BOX_GRANT_EXPIRED", "open the box in the AwakePC app again");
static NO(GRANT_OPEN, 401, "BOX_GRANT_OPEN_AGAIN", "connect to the box again");
static NO(GRANT_REPLAY, 401, "BOX_GRANT_REPLAY", "this request was already used");
static NO(GRANT_UNSEALED, 400, "BOX_GRANT_UNSEALED", "update the AwakePC app");

static bool starts(const char *s, const char *with) { return strncmp(s, with, strlen(with)) == 0; }

bool may_direct(const char *method, const char *path) {
    if (!strcmp(path, "/kvm/firmware")) return false;
    if (!strcmp(path, "/capture/frame.jpg") || !strcmp(path, "/box/network") || !strcmp(path, "/box/direct/ping") || !strcmp(path, "/box/direct/close")) return true;
    if (!strcmp(path, "/box/direct/phones")) return !strcmp(method, "GET") || !strcmp(method, "DELETE");
    return starts(path, "/kvm/");
}

bool may_guest(const char *method, const char *path) {
    static const char *const list[] = {
        "GET /capture/frame.jpg", "GET /kvm/status", "GET /kvm/ice", "GET /kvm/power", "POST /kvm/view", "POST /kvm/live",
        "POST /kvm/action", "POST /kvm/power", "POST /kvm/release-all", "POST /kvm/session/open", "POST /kvm/session/heartbeat",
        "POST /kvm/session/close", "GET /kvm/pc", "GET /kvm/keepup", "GET /kvm/screen", "GET /kvm/ai", "POST /kvm/ai/start",
        "GET /kvm/recipes", "GET /kvm/run", "POST /kvm/run", "DELETE /kvm/run", "POST /kvm/processes", "POST /kvm/processes/stop"};
    char asked[160];
    if (snprintf(asked, sizeof asked, "%s %s", method, path) >= (int)sizeof asked) return false;
    for (size_t i = 0; i < sizeof list / sizeof *list; i++)
        if (!strcmp(asked, list[i])) return true;
    return false;
}

static void random_text(box *b, char *out, size_t cap, size_t raw_len) {
    uint8_t raw[32];
    b->h.random(b->h.ctx, raw, raw_len);
    sodium_bin2base64(out, cap, raw, raw_len, sodium_base64_VARIANT_URLSAFE_NO_PADDING);
}

static bool fresh(session *s, uint64_t n) {
    if (n == 0) return false;
    if (n > s->top) {
        s->seen = n - s->top >= 64 ? 0 : s->seen << (n - s->top);
        s->seen |= 1;
        s->top = n;
        return true;
    }
    uint64_t back = s->top - n;
    if (back >= 64 || (s->seen & (1ull << back))) return false;
    s->seen |= 1ull << back;
    return true;
}

static void drop(session *s) { sodium_memzero(s, sizeof *s); }

static void sweep(session *list, int n, uint64_t now) {
    for (int i = 0; i < n; i++)
        if (list[i].used_slot && (now - list[i].used > IDLE_MS || now - list[i].opened > LIFE_MS)) drop(&list[i]);
}

static session *room(session *list, int n, const char *who, int per) {
    for (;;) {
        int mine = 0;
        session *mine_old = NULL, *old = NULL, *empty = NULL;
        for (int i = 0; i < n; i++) {
            session *s = &list[i];
            if (!s->used_slot) { if (!empty) empty = s; continue; }
            if (!old || s->opened < old->opened) old = s;
            if (!strcmp(s->who, who)) { mine++; if (!mine_old || s->opened < mine_old->opened) mine_old = s; }
        }
        if (mine >= per) drop(mine_old);
        else if (empty) return empty;
        else drop(old);
    }
}

cJSON *auth_phones(box *b) {
    char *text = b->h.load(b->h.ctx, "phones");
    cJSON *list = text ? cJSON_Parse(text) : NULL;
    free(text);
    if (!cJSON_IsArray(list)) { cJSON_Delete(list); list = cJSON_CreateArray(); }
    return list;
}

static const char *str(const cJSON *o, const char *k) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsString(v) ? v->valuestring : NULL;
}

static bool shared_key(box *b, const uint8_t theirs[32], uint8_t out[32]) {
    return crypto_scalarmult_curve25519(out, b->c.secret, theirs) == 0; // refuses the all-zero secret
}

static void derive(const uint8_t shared[32], const char *label, const char *which, const char *about, uint8_t out[32]) {
    char text[400];
    snprintf(text, sizeof text, "%s|%s%s", label, which, about);
    box_mac(shared, 32, text, out);
}

static void opened(box *b, session *s, const char *nonce, cJSON *out) {
    char text[40];
    uint8_t proof[32];
    snprintf(text, sizeof text, "box|%s", s->sid);
    box_mac(s->mac, 32, text, proof);
    char *p = box_b64(proof, 32, true, false);
    cJSON_AddBoolToObject(out, "ok", true);
    cJSON_AddStringToObject(out, "sid", s->sid);
    cJSON_AddStringToObject(out, "nonce", nonce);
    cJSON_AddStringToObject(out, "deviceId", b->c.id);
    cJSON_AddStringToObject(out, "proof", p ? p : "");
    cJSON_AddNumberToObject(out, "idleSeconds", IDLE_MS / 1000);
    free(p);
}

const refusal *auth_direct_open(box *b, const char *phone, const char *nonce, cJSON *out) {
    uint8_t theirs[32];
    bool known = false;
    if (!box_id_ok(phone) || !box_id_ok(nonce)) return &NO_PROOF;
    cJSON *list = auth_phones(b), *p;
    cJSON_ArrayForEach(p, list) {
        const char *id = str(p, "id"), *key = str(p, "publicKey");
        size_t n = 0;
        uint8_t *raw = id && key && !strcmp(id, phone) ? box_unb64(key, strlen(key), &n, false) : NULL;
        if (raw && n == 32) { memcpy(theirs, raw, 32); known = true; }
        free(raw);
    }
    cJSON_Delete(list);
    if (!known) return &NO_UNKNOWN;
    uint8_t shared[32];
    if (!shared_key(b, theirs, shared)) return &NO_UNKNOWN;
    char box_nonce[24], about[300];
    random_text(b, box_nonce, sizeof box_nonce, 16);
    snprintf(about, sizeof about, "|%s|%s|%s|%s", b->c.id, phone, nonce, box_nonce);
    take(b, 0);
    uint64_t now = now_ms(b);
    sweep(b->direct, DIRECT_MAX, now);
    session *s = room(b->direct, DIRECT_MAX, phone, DIRECT_PER_PHONE);
    drop(s);
    s->used_slot = true;
    s->opened = s->used = now;
    snprintf(s->who, sizeof s->who, "%s", phone);
    random_text(b, s->sid, sizeof s->sid, 12);
    derive(shared, DIRECT_LABEL, "mac", about, s->mac);
    derive(shared, DIRECT_LABEL, "seal", about, s->seal);
    opened(b, s, box_nonce, out);
    give(b, 0);
    sodium_memzero(shared, sizeof shared);
    return NULL;
}

// ---- grants ----

static bool whole(const cJSON *o, const char *k, int64_t *out) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    if (!cJSON_IsNumber(v) || v->valuedouble != (double)(int64_t)v->valuedouble) return false;
    *out = (int64_t)v->valuedouble;
    return true;
}

static bool copy(char *out, size_t cap, const char *in) {
    return in && snprintf(out, cap, "%s", in) < (int)cap;
}

const refusal *auth_grant(box *b, const char *token, grant_t *g) {
    if (b->c.signin_count < 1) return &REMOTE_OFF;
    if (!token || !*token) return &NO_GRANT_MISSING;
    size_t len = strlen(token);
    if (len > 2048 || !starts(token, "v1.")) return &GRANT_REFUSED;
    const char *payload = token + 3, *dot = strchr(payload, '.');
    if (!dot || strchr(dot + 1, '.')) return &GRANT_REFUSED;
    size_t sig_len = 0, plain_len = 0;
    uint8_t *sig = box_unb64(dot + 1, strlen(dot + 1), &sig_len, true);
    char *text = malloc(len + 24);
    bool good = false;
    if (sig && text && sig_len == 64) {
        int n = snprintf(text, len + 24, "yaver-box-grant-v1.%.*s", (int)(dot - payload), payload);
        for (int i = 0; i < b->c.signin_count; i++)
            good = good || crypto_sign_verify_detached(sig, (const uint8_t *)text, n, b->c.signin_keys[i]) == 0;
    }
    free(sig);
    free(text);
    if (!good) return &GRANT_REFUSED;
    uint8_t *plain = box_unb64(payload, dot - payload, &plain_len, true);
    cJSON *j = plain ? cJSON_ParseWithLength((const char *)plain, plain_len) : NULL;
    free(plain);
    memset(g, 0, sizeof *g);
    const char *role = str(j, "role"), *share = str(j, "shareId");
    size_t key_len = 0;
    uint8_t *key = NULL;
    good = cJSON_IsObject(j) && copy(g->box_id, sizeof g->box_id, str(j, "boxId")) && copy(g->user, sizeof g->user, str(j, "userId")) &&
           copy(g->client, sizeof g->client, str(j, "clientKey")) && copy(g->share, sizeof g->share, share ? share : "") &&
           g->box_id[0] && g->user[0] && whole(j, "issuedAt", &g->issued) && whole(j, "expiresAt", &g->expires) && role;
    if (good) {
        g->guest = !strcmp(role, "guest");
        key = box_unb64(g->client, strlen(g->client), &key_len, true);
        good = (g->guest ? g->share[0] != 0 : !strcmp(role, "owner") && !g->share[0]) && key && key_len == 32 &&
               g->expires > g->issued && g->expires - g->issued <= 300;
    }
    free(key);
    cJSON_Delete(j);
    if (!good) return &GRANT_REFUSED;
    int64_t now = b->h.unix_time(b->h.ctx);
    if (now <= 0) return &NO_STARTING; // without the time a grant cannot be judged
    if (now < g->issued - 30 || now >= g->expires) return &GRANT_EXPIRED;
    if (strcmp(g->box_id, b->c.id)) return &GRANT_REFUSED;
    if (g->guest) {
        bool closed = false;
        take(b, 0);
        for (int i = 0; i < MAX_SHARES; i++)
            closed = closed || (!strcmp(b->shares[i].id, g->share) && now_ms(b) < b->shares[i].closed_until);
        give(b, 0);
        if (closed) return &NO_GRANT_ENDED;
    }
    return NULL;
}

const refusal *auth_grant_open(box *b, const grant_t *g, const char *nonce, cJSON *out) {
    if (!box_id_ok(nonce)) return &NO_GRANT_PROOF;
    size_t n = 0;
    uint8_t shared[32], *theirs = box_unb64(g->client, strlen(g->client), &n, true);
    bool good = theirs && n == 32 && shared_key(b, theirs, shared);
    free(theirs);
    if (!good) return &GRANT_REFUSED;
    char box_nonce[24], about[300];
    random_text(b, box_nonce, sizeof box_nonce, 16);
    snprintf(about, sizeof about, "|%s|%s|%s|%s", b->c.id, g->client, nonce, box_nonce);
    take(b, 0);
    uint64_t now = now_ms(b);
    sweep(b->remote, REMOTE_MAX, now);
    session *s = room(b->remote, REMOTE_MAX, g->client, REMOTE_PER_CLIENT);
    drop(s);
    s->used_slot = s->remote = true;
    s->guest = g->guest;
    s->opened = s->used = now;
    snprintf(s->who, sizeof s->who, "%s", g->client);
    snprintf(s->user, sizeof s->user, "%s", g->user);
    snprintf(s->share, sizeof s->share, "%s", g->share);
    random_text(b, s->sid, sizeof s->sid, 12);
    derive(shared, REMOTE_LABEL, "mac", about, s->mac);
    derive(shared, REMOTE_LABEL, "seal", about, s->seal);
    derive(shared, REMOTE_LABEL, "answer", about, s->answer);
    opened(b, s, box_nonce, out);
    give(b, 0);
    sodium_memzero(shared, sizeof shared);
    return NULL;
}

// One request: the caller holds the session's key, and this request is new.
const refusal *auth_check(box *b, bool remote, const grant_t *g, const char *cred, const box_request *q,
                          session *out, char num[24], uint8_t **plain, size_t *plain_len) {
    const refusal *bad = remote ? &NO_GRANT_PROOF : &NO_PROOF;
    const char *d1 = strchr(cred, '.'), *d2 = d1 ? strchr(d1 + 1, '.') : NULL;
    *plain = NULL;
    *plain_len = 0;
    if (!d2 || strchr(d2 + 1, '.') || d2 == d1 + 1 || d2 - d1 - 1 > 20) return bad;
    for (const char *p = d1 + 1; p < d2; p++) if (*p < '0' || *p > '9') return bad;
    snprintf(num, 24, "%.*s", (int)(d2 - d1 - 1), d1 + 1);
    uint64_t n = strtoull(num, NULL, 10);
    size_t got_len = 0;
    uint8_t *got = box_unb64(d2 + 1, strlen(d2 + 1), &got_len, true);
    if (!got || got_len != 32) { free(got); return bad; }

    session *list = remote ? b->remote : b->direct, *s = NULL;
    const refusal *no = NULL;
    take(b, 0);
    uint64_t now = now_ms(b);
    sweep(list, remote ? REMOTE_MAX : DIRECT_MAX, now);
    for (int i = 0; i < (remote ? REMOTE_MAX : DIRECT_MAX); i++)
        if (list[i].used_slot && strlen(list[i].sid) == (size_t)(d1 - cred) && !memcmp(list[i].sid, cred, d1 - cred)) s = &list[i];
    if (!s || (remote && (strcmp(s->who, g->client) || strcmp(s->user, g->user) || strcmp(s->share, g->share) || s->guest != g->guest))) {
        no = remote ? &GRANT_OPEN : &NO_SESSION;
        goto done;
    }
    uint8_t sum[64], want[32];
    char hex[129];
    crypto_hash_sha512(sum, q->body, q->len);
    sodium_bin2hex(hex, sizeof hex, sum, 64);
    size_t cap = strlen(q->method) + strlen(q->target) + sizeof hex + 40;
    char *text = malloc(cap);
    if (!text) { no = bad; goto done; }
    snprintf(text, cap, "req|%s|%s|%s|%s", q->method, q->target, num, hex);
    box_mac(s->mac, 32, text, want);
    free(text);
    if (sodium_memcmp(got, want, 32)) { no = bad; goto done; }
    if (!fresh(s, n)) { no = remote ? &GRANT_REPLAY : &REPLAY; goto done; }
    if (q->len) {
        if (!q->sealed) { no = remote ? &GRANT_UNSEALED : &UNSEALED; goto done; }
        size_t raw_len = 0;
        uint8_t *raw = box_unb64((const char *)q->body, q->len, &raw_len, false);
        if (!raw || raw_len < 24 + crypto_secretbox_MACBYTES) { free(raw); no = bad; goto done; }
        *plain_len = raw_len - 24 - crypto_secretbox_MACBYTES;
        *plain = malloc(*plain_len + 1);
        if (!*plain || crypto_secretbox_open_easy(*plain, raw + 24, raw_len - 24, raw, s->seal)) {
            free(*plain); *plain = NULL; *plain_len = 0;
            no = bad;
        } else (*plain)[*plain_len] = 0;
        free(raw);
        if (no) goto done;
    }
    s->used = now;
    *out = *s;
done:
    give(b, 0);
    free(got);
    return no;
}

// "<sid>.frame.<pass>": one picture, nothing else.
const refusal *auth_frame_pass(box *b, const char *cred) {
    const char *dot = strchr(cred, '.');
    if (!dot || strncmp(dot, ".frame.", 7)) return &NO_PROOF;
    size_t n = 0;
    uint8_t *got = box_unb64(dot + 7, strlen(dot + 7), &n, true), want[32];
    const refusal *no = &NO_SESSION;
    take(b, 0);
    sweep(b->direct, DIRECT_MAX, now_ms(b));
    for (int i = 0; i < DIRECT_MAX; i++) {
        session *s = &b->direct[i];
        char text[40];
        if (!s->used_slot || strlen(s->sid) != (size_t)(dot - cred) || memcmp(s->sid, cred, dot - cred)) continue;
        snprintf(text, sizeof text, "frame|%s", s->sid);
        box_mac(s->mac, 32, text, want);
        no = got && n == 18 && !sodium_memcmp(got, want, 18) ? NULL : &NO_PROOF;
    }
    give(b, 0);
    free(got);
    return no;
}

void auth_close_phone(box *b, const char *phone) {
    take(b, 0);
    for (int i = 0; i < DIRECT_MAX; i++)
        if (b->direct[i].used_slot && !strcmp(b->direct[i].who, phone)) drop(&b->direct[i]);
    give(b, 0);
}

static share_seen *share_of(box *b, const char *id) {
    share_seen *old = &b->shares[0];
    for (int i = 0; i < MAX_SHARES; i++) {
        if (!strcmp(b->shares[i].id, id)) return &b->shares[i];
        if (!b->shares[i].id[0]) { old = &b->shares[i]; }
        else if (old->id[0] && b->shares[i].asked < old->asked) old = &b->shares[i];
    }
    memset(old, 0, sizeof *old);
    snprintf(old->id, sizeof old->id, "%s", id);
    return old;
}

// A guest may go on: the last yes counts 30 s, 60 s when nobody can be asked.
bool auth_share_ok(box *b, const char *id) {
    if (!id || !*id) return false;
    take(b, 0);
    uint64_t now = now_ms(b);
    share_seen *s = share_of(b, id);
    bool closed = now < s->closed_until, recent = s->has_yes && now - s->yes < 30000, grace = s->has_yes && now - s->yes < 60000;
    bool wait = s->has_asked && now - s->asked < 5000;
    if (!closed && !recent && !wait) { s->asked = now; s->has_asked = true; }
    give(b, 0);
    if (closed) return false;
    if (recent) return true;
    int yes = wait ? -1 : b->h.share_ok ? b->h.share_ok(b->h.ctx, id) : 0;
    if (yes < 0) {
        if (!grace && b->h.end_live) b->h.end_live(b->h.ctx, id);
        return grace;
    }
    if (!yes) { auth_close_share(b, id); return false; }
    take(b, 0);
    s = share_of(b, id);
    s->yes = now_ms(b);
    s->has_yes = true;
    give(b, 0);
    return true;
}

void auth_close_share(box *b, const char *id) {
    take(b, 0);
    share_seen *s = share_of(b, id);
    s->has_yes = false;
    s->closed_until = now_ms(b) + 10 * 60 * 1000; // longer than any grant lives
    for (int i = 0; i < REMOTE_MAX; i++)
        if (b->remote[i].used_slot && !strcmp(b->remote[i].share, id)) drop(&b->remote[i]);
    give(b, 0);
    if (b->h.end_live) b->h.end_live(b->h.ctx, id);
}

// One request in, one answer out. The gate for requests from outside is here.
#include "box_private.h"
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void say(box_reply *r, int status, cJSON *j) {
    r->status = status;
    strcpy(r->type, "application/json");
    r->body = (uint8_t *)cJSON_PrintUnformatted(j);
    r->len = r->body ? strlen((char *)r->body) : 0;
    cJSON_Delete(j);
}
void say_error(box_reply *r, int status, const char *code, const char *error) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "ok", false);
    cJSON_AddStringToObject(j, "code", code);
    cJSON_AddStringToObject(j, "error", error);
    say(r, status, j);
}
static void refuse(box_reply *r, const refusal *no) {
    char text[200];
    snprintf(text, sizeof text, "%s: %s", no->code, no->text);
    say_error(r, no->status, no->code, text);
}
static const char *str(const cJSON *o, const char *k) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsString(v) ? v->valuestring : NULL;
}

static void load_claim(box *b) {
    char *text = b->h.load(b->h.ctx, "claim");
    cJSON *j = text ? cJSON_Parse(text) : NULL;
    snprintf(b->token, sizeof b->token, "%s", str(j, "token") ? str(j, "token") : "");
    snprintf(b->user, sizeof b->user, "%s", str(j, "userId") ? str(j, "userId") : "");
    snprintf(b->server, sizeof b->server, "%s", str(j, "server") ? str(j, "server") : "");
    cJSON_Delete(j);
    free(text);
}

void box_claim_changed(box *b) { take(b, 0); load_claim(b); give(b, 0); }

box *box_new(const box_hal *hal, const box_config *cfg) {
    if (sodium_init() < 0) return NULL;
    box *b = calloc(1, sizeof *b);
    if (!b) return NULL;
    b->h = *hal;
    b->c = *cfg;
    crypto_scalarmult_curve25519_base(b->public_key, b->c.secret);
    load_claim(b);
    char *l = b->h.load(b->h.ctx, "locked");
    b->locked = l && *l == '1';
    free(l);
    return b;
}
void box_free(box *b) { if (b) { sodium_memzero(b, sizeof *b); free(b); } }
bool box_locked(box *b) { return b->locked; }
bool box_claimed(box *b) { return b->token[0] != 0; }
int box_people(box *b) { return (b->lease[0] && now_ms(b) < b->lease_until) || (b->frame_asked && now_ms(b) - b->frame_asked < 10000); }

// The button: held 2 seconds it locks or unlocks. Only the button unlocks.
void box_tick(box *b, bool down) {
    uint64_t now = now_ms(b);
    bool closing = false;
    if (down && !b->button_was) { b->button_since = now; b->button_done = false; }
    if (down && b->button_was && !b->button_done && now - b->button_since >= 2000) {
        b->button_done = true;
        bool want = !b->locked;
        // Locking counts even when it could not be kept; unlocking only when it was.
        if (b->h.save(b->h.ctx, "locked", want ? "1" : "0") || want) b->locked = want; // also stops text that is being typed
        closing = b->locked;
    }
    b->button_was = down;
    take(b, 1);
    if (closing) {
        b->lease[0] = 0;
        kvm_let_go(b);
        if (b->h.end_live) b->h.end_live(b->h.ctx, "");
    }
    kvm_tick(b);
    give(b, 1);
}

static void health(box *b, box_reply *r) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "ok", true);
    cJSON_AddStringToObject(j, "hostname", b->c.name);
    cJSON_AddStringToObject(j, "version", b->c.version);
    cJSON_AddStringToObject(j, "lifecycleState", box_claimed(b) ? "ready" : "bootstrap");
    say(r, 200, j);
}

static bool same_text(const char *a, const char *c) {
    size_t n = strlen(a);
    return n == strlen(c) && sodium_memcmp(a, c, n) == 0;
}

// The code is the secret: 10 wrong tries stop it for 5 minutes.
static bool code_ok(box *b, const char *code, box_reply *r) {
    if (!b->c.pair_code[0] || box_claimed(b)) { say_error(r, 404, "PAIR_NOT_OPEN", "no active pairing session"); return false; }
    if (now_ms(b) < b->code_wait) { say_error(r, 429, "PAIR_WAIT", "too many wrong codes; wait five minutes"); return false; }
    if (code && same_text(code, b->c.pair_code)) return true;
    if (++b->bad_codes >= 10) { b->bad_codes = 0; b->code_wait = now_ms(b) + 5 * 60 * 1000; }
    say_error(r, 403, "PAIR_CODE", "invalid or inactive pairing code");
    return false;
}

static char *query(const char *target, const char *key, char *out, size_t cap) {
    const char *p = strchr(target, '?');
    size_t k = strlen(key);
    *out = 0;
    for (p = p ? p + 1 : NULL; p && *p;) {
        const char *end = strchr(p, '&');
        size_t n = end ? (size_t)(end - p) : strlen(p);
        if (n > k && !strncmp(p, key, k) && p[k] == '=' && n - k - 1 < cap) {
            memcpy(out, p + k + 1, n - k - 1);
            out[n - k - 1] = 0;
            return out;
        }
        p = end ? end + 1 : NULL;
    }
    return out;
}

static void pair(box *b, const char *method, const char *path, const char *target, const uint8_t *body, size_t len, box_reply *r) {
    char code[24];
    query(target, "code", code, sizeof code);
    if (!strcmp(path, "/auth/pair/info") && !strcmp(method, "GET")) {
        if (!b->c.pair_code[0] || box_claimed(b)) { say_error(r, 404, "PAIR_NOT_OPEN", "no active pairing session"); return; }
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", true);
        cJSON_AddStringToObject(j, "host", b->c.name);
        say(r, 200, j);
    } else if (!strcmp(path, "/auth/pair/submit") && !strcmp(method, "POST")) {
        if (!code_ok(b, code, r)) return;
        cJSON *in = cJSON_ParseWithLength((const char *)body, len), *keep = cJSON_CreateObject();
        const char *token = str(in, "token"), *server = str(in, "convexSiteUrl"), *user = str(in, "userId");
        if (!token || !*token || strlen(token) >= sizeof b->token) say_error(r, 400, "PAIR_TOKEN", "token required");
        else {
            cJSON_AddStringToObject(keep, "token", token);
            cJSON_AddStringToObject(keep, "userId", user ? user : "");
            cJSON_AddStringToObject(keep, "server", server ? server : "");
            char *text = cJSON_PrintUnformatted(keep);
            if (text && b->h.save(b->h.ctx, "claim", text)) {
                load_claim(b);
                cJSON *j = cJSON_CreateObject();
                cJSON_AddBoolToObject(j, "ok", true);
                cJSON_AddStringToObject(j, "host", b->c.name);
                say(r, 200, j);
            } else say_error(r, 500, "PAIR_NOT_SAVED", "the box could not keep the sign-in");
            free(text);
        }
        cJSON_Delete(keep);
        cJSON_Delete(in);
    } else say_error(r, 404, "BOX_NOT_ON_THIS_BOARD", "this box does not have this yet");
}

// Proof of both keys for the coordination service; signin/testdata/pair_vector.json.
static void pair_proof(box *b, box_reply *r) {
    int64_t now = b->h.unix_time(b->h.ctx);
    if (now <= 0) { refuse(r, &NO_STARTING); return; }
    uint8_t raw[18], sig[64];
    b->h.random(b->h.ctx, raw, sizeof raw);
    char *nonce = box_b64(raw, 18, true, false), *pub = box_b64(b->public_key, 32, false, true),
         *sign = box_b64(b->c.sign_secret + 32, 32, false, true), text[400], *s;
    snprintf(text, sizeof text, "yaver-box-pair-v1\n%s\n%s\n%s\n%lld\n%s", b->c.id, pub, sign, (long long)now, nonce);
    crypto_sign_detached(sig, NULL, (uint8_t *)text, strlen(text), b->c.sign_secret);
    s = box_b64(sig, 64, true, false);
    cJSON *j = cJSON_CreateObject(), *p;
    cJSON_AddStringToObject(j, "boxId", b->c.id);
    cJSON_AddStringToObject(j, "publicKey", pub);
    cJSON_AddStringToObject(j, "signKey", sign);
    p = cJSON_AddObjectToObject(j, "proof");
    cJSON_AddNumberToObject(p, "time", (double)now);
    cJSON_AddStringToObject(p, "nonce", nonce);
    cJSON_AddStringToObject(p, "signature", s);
    say(r, 200, j);
    free(nonce); free(pub); free(sign); free(s);
}

static bool save_phones(box *b, cJSON *list) {
    char *text = cJSON_PrintUnformatted(list);
    bool kept = text && b->h.save(b->h.ctx, "phones", text);
    free(text);
    return kept;
}

static void phones(box *b, const caller *who, const char *method, const char *target, const uint8_t *body, size_t len, box_reply *r) {
    cJSON *list = auth_phones(b), *p, *gone = NULL;
    if (!strcmp(method, "POST")) {
        cJSON *in = cJSON_ParseWithLength((const char *)body, len);
        const char *id = str(in, "id"), *key = str(in, "publicKey"), *name = str(in, "name");
        size_t n = 0;
        uint8_t *raw = key ? box_unb64(key, strlen(key), &n, false) : NULL;
        bool good = box_id_ok(id) && raw && n == 32, kept = false;
        free(raw);
        if (good) {
            for (int i = cJSON_GetArraySize(list) - 1; i >= 0; i--) {
                const char *old = str(cJSON_GetArrayItem(list, i), "id");
                if (!old || !strcmp(old, id)) cJSON_DeleteItemFromArray(list, i);
            }
            if (cJSON_GetArraySize(list) >= MAX_PHONES) {
                say_error(r, 409, "BOX_PHONES_FULL", "BOX_PHONES_FULL: this box already knows 8 phones; remove one first");
                cJSON_Delete(in); cJSON_Delete(list);
                return;
            }
            char shown[121];
            snprintf(shown, sizeof shown, "%s", name ? name : "");
            for (size_t e = strlen(shown); name && strlen(name) > e && e && (name[e] & 0xc0) == 0x80;) shown[--e] = 0; // never half a letter
            cJSON *add = cJSON_CreateObject();
            cJSON_AddStringToObject(add, "id", id);
            cJSON_AddStringToObject(add, "name", shown);
            cJSON_AddStringToObject(add, "publicKey", key);
            cJSON_AddNumberToObject(add, "addedAt", (double)b->h.unix_time(b->h.ctx));
            cJSON_AddItemToArray(list, add);
            auth_close_phone(b, id); // a new key ends what the old key opened
            kept = save_phones(b, list);
        }
        cJSON_Delete(in);
        if (!good || !kept) {
            say_error(r, good ? 500 : 400, good ? "BOX_PHONE_NOT_SAVED" : "BOX_PHONE_INVALID", good ? "the box could not keep this phone" : "update the AwakePC app");
            cJSON_Delete(list);
            return;
        }
    } else if (!strcmp(method, "DELETE")) {
        char id[70], last[8];
        int at = -1;
        query(target, "id", id, sizeof id);
        query(target, "last", last, sizeof last);
        for (int i = 0; i < cJSON_GetArraySize(list); i++) {
            const char *have = str(cJSON_GetArrayItem(list, i), "id");
            if (have && !strcmp(have, id)) at = i;
        }
        if (at < 0) { say_error(r, 404, "BOX_PHONE_UNKNOWN", "BOX_PHONE_UNKNOWN: the box does not know this phone; nothing was removed"); cJSON_Delete(list); return; }
        if (cJSON_GetArraySize(list) == 1 && strcmp(last, "true") && strcmp(last, "1")) {
            cJSON *j = cJSON_CreateObject();
            cJSON_AddBoolToObject(j, "ok", false);
            cJSON_AddStringToObject(j, "code", "BOX_LAST_PHONE");
            cJSON_AddBoolToObject(j, "last", true);
            cJSON_AddStringToObject(j, "error", "BOX_LAST_PHONE: this is the last phone that can use the box without internet. Ask again with last=true to remove it.");
            say(r, 409, j);
            cJSON_Delete(list);
            return;
        }
        cJSON_DeleteItemFromArray(list, at);
        if (!save_phones(b, list)) { say_error(r, 500, "BOX_PHONE_NOT_SAVED", "the box could not remove this phone"); cJSON_Delete(list); return; }
        auth_close_phone(b, id);
        gone = cJSON_CreateObject();
        cJSON_AddStringToObject(gone, "id", id);
        cJSON_AddStringToObject(gone, "what", "This phone can no longer use the box without internet.");
    } else if (strcmp(method, "GET")) { say_error(r, 405, "METHOD", "use GET, POST or DELETE"); cJSON_Delete(list); return; }
    cJSON *j = cJSON_CreateObject(), *out = cJSON_AddArrayToObject(j, "phones");
    cJSON_AddBoolToObject(j, "ok", true);
    cJSON_AddStringToObject(j, "deviceId", b->c.id);
    cJSON_ArrayForEach(p, list) {
        cJSON *o = cJSON_CreateObject();
        const char *id = str(p, "id");
        cJSON_AddStringToObject(o, "id", id ? id : "");
        cJSON_AddStringToObject(o, "name", str(p, "name") ? str(p, "name") : "");
        cJSON_AddNumberToObject(o, "addedAt", cJSON_GetNumberValue(cJSON_GetObjectItem(p, "addedAt")));
        if (who->direct && id && !strcmp(id, who->phone)) cJSON_AddBoolToObject(o, "thisPhone", true);
        cJSON_AddItemToArray(out, o);
    }
    char *net = b->h.network ? b->h.network(b->h.ctx) : NULL;
    cJSON *n = net ? cJSON_Parse(net) : NULL, *addresses = cJSON_DetachItemFromObject(n, "addresses");
    cJSON_AddItemToObject(j, "addresses", addresses ? addresses : cJSON_CreateArray());
    cJSON_Delete(n);
    free(net);
    char *pub = box_b64(b->public_key, 32, false, true);
    cJSON_AddStringToObject(j, "boxPublicKey", pub);
    free(pub);
    if (gone) cJSON_AddItemToObject(j, "removed", gone);
    say(r, 200, j);
    cJSON_Delete(list);
}

// What an allowed caller gets.
static void serve(box *b, const caller *who, const box_request *q, const char *path, const uint8_t *body, size_t len, box_reply *r) {
    const char *m = q->method;
    if (!strcmp(path, "/capture/frame.jpg") && !strcmp(m, "GET")) {
        if (b->locked) { say_error(r, 503, "KVM_LOCKED", "KVM_LOCKED: the box is locked"); return; }
        b->frame_asked = now_ms(b);
        if (b->h.jpeg(b->h.ctx, &r->body, &r->len) && r->body) { r->status = 200; strcpy(r->type, "image/jpeg"); }
        else say_error(r, 503, "KVM_CAPTURE_NO_FRAME", "KVM_CAPTURE_NO_FRAME: no picture comes from the PC");
    } else if (!strncmp(path, "/kvm/", 5)) kvm_route(b, who, m, path, body, len, r);
    else if (!strcmp(path, "/box/direct/phones")) phones(b, who, m, q->target, body, len, r);
    else if (!strcmp(path, "/box/network") && !strcmp(m, "GET")) {
        char *net = b->h.network ? b->h.network(b->h.ctx) : NULL;
        cJSON *j = net ? cJSON_Parse(net) : NULL;
        free(net);
        say(r, 200, j ? j : cJSON_CreateObject());
    } else if (!strcmp(path, "/box/pair-proof") && !strcmp(m, "POST")) pair_proof(b, r);
    else if (!strcmp(path, "/info") || !strcmp(path, "/agent/status")) {
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", true);
        cJSON_AddStringToObject(j, "deviceId", b->c.id);
        cJSON_AddStringToObject(j, "hostname", b->c.name);
        cJSON_AddStringToObject(j, "version", b->c.version);
        cJSON_AddStringToObject(j, "platform", "esp32p4");
        cJSON_AddStringToObject(j, "deviceClass", "yaver-box");
        say(r, 200, j);
    } else if (!strcmp(path, "/agent/update") && !strcmp(m, "POST")) {
        bool started = b->h.update && b->h.update(b->h.ctx);
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", started);
        cJSON_AddStringToObject(j, "version", b->c.version);
        if (!started) cJSON_AddStringToObject(j, "error", "the box could not look for an update");
        say(r, started ? 200 : 503, j);
    } else if (!strcmp(path, "/auth/factory-reset") && !strcmp(m, "POST")) {
        bool ok = b->h.save(b->h.ctx, "phones", NULL);
        ok = b->h.save(b->h.ctx, "claim", NULL) && ok;
        ok = b->h.save(b->h.ctx, "power", NULL) && ok;
        take(b, 0);
        sodium_memzero(b->direct, sizeof b->direct);
        sodium_memzero(b->remote, sizeof b->remote);
        give(b, 0);
        load_claim(b);
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", ok);
        say(r, ok ? 200 : 500, j);
    } else say_error(r, 404, "BOX_NOT_ON_THIS_BOARD", "this box does not have this yet");
}

static bool served(const char *p) {
    static const char *const exact[] = {"/health", "/info", "/auth/status", "/auth/factory-reset", "/agent/status", "/agent/update", "/capture/frame.jpg"};
    for (size_t i = 0; i < sizeof exact / sizeof *exact; i++) if (!strcmp(p, exact[i])) return true;
    return !strncmp(p, "/auth/pair/", 11) || !strncmp(p, "/kvm/", 5) || !strncmp(p, "/box/", 5);
}

// Every answer to a proven caller from outside is sealed.
static void seal(box *b, const session *s, const char *n, box_reply *r) {
    char head[96];
    int h = snprintf(head, sizeof head, "%s|%d|%s\n", n, r->status, r->type);
    size_t plain_len = h + r->len, raw_len = 24 + crypto_secretbox_MACBYTES + plain_len;
    if (r->len > BOX_MAX_ANSWER) { box_reply_free(r); say_error(r, 500, "BOX_GRANT_ANSWER_TOO_BIG", "the box's answer was too large to send"); return; }
    uint8_t *raw = malloc(raw_len);
    char *text = NULL;
    if (raw) {
        uint8_t *plain = raw + 24 + crypto_secretbox_MACBYTES;
        memcpy(plain, head, h);
        if (r->len) memcpy(plain + h, r->body, r->len);
        b->h.random(b->h.ctx, raw, 24);
        crypto_secretbox_easy(raw + 24, plain, plain_len, raw, s->answer);
        text = box_b64(raw, raw_len, false, true);
        free(raw);
    }
    box_reply_free(r);
    if (!text) { say_error(r, 503, "BOX_STARTING", "the box has no room for this answer now"); return; }
    strcpy(r->type, "text/plain; charset=utf-8");
    r->body = (uint8_t *)text;
    r->len = strlen(text);
    r->sealed = true;
}

static void outside(box *b, const box_request *q, const char *path, box_reply *r) {
    grant_t g;
    const refusal *no;
    bool opening = !strcmp(path, "/box/direct/grant-open"), ping = !strcmp(path, "/box/direct/ping"), closing = !strcmp(path, "/box/direct/close");
    if (q->auth && !strncasecmp(q->auth, "bearer", 6)) { refuse(r, &NO_SIGN_IN); return; }
    if ((no = auth_grant(b, q->grant, &g))) { refuse(r, no); return; }
    if ((opening || ping || closing) && strcmp(q->method, "POST")) { refuse(r, &NO_GRANT_ROUTE); return; }
    if (!opening && !ping && !closing && !(g.guest ? may_guest(q->method, path) : may_direct(q->method, path))) { refuse(r, g.guest ? &NO_GRANT_GUEST : &NO_GRANT_ROUTE); return; }
    if (q->len > BOX_MAX_BODY) { refuse(r, &NO_GRANT_TOO_BIG); return; }
    if (opening) {
        if (g.guest && !auth_share_ok(b, g.share)) { refuse(r, &NO_GRANT_ENDED); return; }
        cJSON *in = cJSON_ParseWithLength((const char *)q->body, q->len), *out = cJSON_CreateObject();
        no = auth_grant_open(b, &g, str(in, "nonce"), out);
        cJSON_Delete(in);
        if (no) { cJSON_Delete(out); refuse(r, no); } else say(r, 200, out);
        return;
    }
    if (!q->auth || strncmp(q->auth, "YaverGrant ", 11)) { refuse(r, &NO_GRANT_PROOF); return; }
    session s;
    char n[24];
    uint8_t *plain;
    size_t len;
    if ((no = auth_check(b, true, &g, q->auth + 11, q, &s, n, &plain, &len))) { refuse(r, no); return; }
    if (g.guest && !auth_share_ok(b, g.share)) { free(plain); refuse(r, &NO_GRANT_ENDED); return; }
    if (ping || closing) {
        if (closing) {
            take(b, 0);
            for (int i = 0; i < REMOTE_MAX; i++) if (!strcmp(b->remote[i].sid, s.sid)) sodium_memzero(&b->remote[i], sizeof(session));
            give(b, 0);
        }
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", true);
        say(r, 200, j);
    } else {
        caller who = {.outside = true, .guest = g.guest};
        strcpy(who.share, g.share);
        serve(b, &who, q, path, plain, len, r);
    }
    free(plain);
    seal(b, &s, n, r);
}

void box_handle(box *b, const box_request *q, box_reply *r) {
    char path[200], pass[90];
    memset(r, 0, sizeof *r);
    size_t n = strcspn(q->target, "?");
    if (n >= sizeof path) { say_error(r, 404, "BOX_NOT_SERVED", "a AwakePC box does not have this"); return; }
    memcpy(path, q->target, n);
    path[n] = 0;
    // A path another program would read differently is no path here.
    if (path[0] != '/' || strstr(path, "//") || strstr(path, "/.") || strchr(path, '%') || !served(path)) { say_error(r, 404, "BOX_NOT_SERVED", "a AwakePC box does not have this"); return; }
    if (q->outside || q->grant) { outside(b, q, path, r); return; }
    if (q->len > BOX_MAX_BODY) { refuse(r, &NO_TOO_BIG); return; }

    // The box's own network.
    if (!strcmp(path, "/health")) { health(b, r); return; }
    if (!strcmp(path, "/auth/status")) {
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "ok", true);
        cJSON_AddBoolToObject(j, "authenticated", box_claimed(b));
        say(r, 200, j);
        return;
    }
    if (!strncmp(path, "/auth/pair/", 11)) { pair(b, q->method, path, q->target, q->body, q->len, r); return; }
    const refusal *no;
    if (!strcmp(path, "/box/direct/open")) {
        cJSON *in = cJSON_ParseWithLength((const char *)q->body, q->len), *out = cJSON_CreateObject();
        no = strcmp(q->method, "POST") ? &NO_NOT_ALLOWED : auth_direct_open(b, str(in, "phone"), str(in, "nonce"), out);
        cJSON_Delete(in);
        if (no) { cJSON_Delete(out); refuse(r, no); } else say(r, 200, out);
        return;
    }
    caller who = {0};
    if (*query(q->target, "ybd", pass, sizeof pass)) {
        if (strcmp(path, "/capture/frame.jpg") || strcmp(q->method, "GET")) { refuse(r, &NO_NOT_ALLOWED); return; }
        if ((no = auth_frame_pass(b, pass))) { refuse(r, no); return; }
        who.direct = true;
        serve(b, &who, q, path, NULL, 0, r);
        return;
    }
    if (q->auth && !strncmp(q->auth, "YaverBox ", 9)) {
        session s;
        char num[24];
        uint8_t *plain;
        size_t len;
        if (!may_direct(q->method, path)) { refuse(r, &NO_NOT_ALLOWED); return; }
        if ((no = auth_check(b, false, NULL, q->auth + 9, q, &s, num, &plain, &len))) { refuse(r, no); return; }
        who.direct = true;
        strcpy(who.phone, s.who);
        if (!strcmp(path, "/box/direct/ping") || !strcmp(path, "/box/direct/close")) {
            if (path[12] == 'c') {
                take(b, 0);
                for (int i = 0; i < DIRECT_MAX; i++) if (!strcmp(b->direct[i].sid, s.sid)) sodium_memzero(&b->direct[i], sizeof(session));
                give(b, 0);
            }
            cJSON *j = cJSON_CreateObject();
            cJSON_AddBoolToObject(j, "ok", true);
            say(r, 200, j);
        } else serve(b, &who, q, path, plain, len, r);
        free(plain);
        return;
    }
    if (!q->auth || strncmp(q->auth, "Bearer ", 7)) { say_error(r, 401, "SIGN_IN", "missing or invalid Authorization header"); return; }
    const char *token = q->auth + 7;
    bool mine = box_claimed(b) && *token && (same_text(token, b->token) || (b->h.token_ok && b->h.token_ok(b->h.ctx, token) == 1));
    if (!mine) { say_error(r, 403, "SIGN_IN", "invalid token"); return; }
    serve(b, &who, q, path, q->body, q->len, r);
}

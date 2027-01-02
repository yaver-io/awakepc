// The box's side of relay/protocol.go: one WebSocket, JSON frames, the box calls out.
#include "box.h"
#include <cJSON.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { CONNECT_LIMIT = 20000, PING_EVERY = 25000, SILENT = 60000, CALM = 30000 };

static uint64_t now(box_relay *r) { return r->hal->ms(r->hal->ctx); }
static void state(box_relay *r, relay_state s) { r->state = s; r->since = now(r); }

static void rest(box_relay *r) {
    uint8_t x;
    r->hal->random(r->hal->ctx, &x, 1);
    int shift = r->tries < 6 ? r->tries : 6;              // 1, 2, 4 … 60 s
    uint64_t ms = 1000ull << shift;
    if (ms > 60000) ms = 60000;
    r->tries++;
    r->retry_at = now(r) + ms * 3 / 4 + ms * x / 510;     // 75–125 %, so boxes do not all come back at once
    state(r, RELAY_WAIT);
}

void relay_start(box_relay *r) { r->tries = 0; r->retry_at = now(r); state(r, RELAY_WAIT); }

static void lost(box_relay *r) {
    if (r->state == RELAY_WAIT) return;
    if (r->state == RELAY_READY && now(r) - r->since > CALM) r->tries = 0;
    rest(r);
}
void relay_closed(box_relay *r) { lost(r); }
static void drop(box_relay *r) { r->hangup(r->hal->ctx); lost(r); }

void relay_network_changed(box_relay *r) {
    if (r->state != RELAY_WAIT) r->hangup(r->hal->ctx);
    relay_start(r);                                       // the old line belongs to the old network
}

static bool send_json(box_relay *r, cJSON *j) {
    char *text = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    bool ok = text && r->send(r->hal->ctx, text, strlen(text));
    free(text);
    return ok;
}

void relay_connected(box_relay *r) {
    cJSON *j = cJSON_CreateObject(), *reg = cJSON_AddObjectToObject(j, "register");
    cJSON_AddStringToObject(j, "type", "register");
    cJSON_AddStringToObject(reg, "type", "register");
    cJSON_AddStringToObject(reg, "deviceId", r->device);
    cJSON_AddStringToObject(reg, "token", r->token);
    if (r->password && *r->password) cJSON_AddStringToObject(reg, "password", r->password);
    state(r, RELAY_REGISTERING);
    r->heard = now(r);
    if (!send_json(r, j)) drop(r);
}

static const char *str(const cJSON *o, const char *k) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsString(v) ? v->valuestring : NULL;
}
static const char *header(const cJSON *h, const char *name) {
    const cJSON *v = cJSON_GetObjectItem(h, name);        // without regard to case
    return cJSON_IsString(v) ? v->valuestring : NULL;
}

static void request(box_relay *r, const cJSON *frame) {
    const cJSON *q = cJSON_GetObjectItemCaseSensitive(frame, "request"), *h = cJSON_GetObjectItemCaseSensitive(q, "headers");
    const char *id = str(q, "id"), *method = str(q, "method"), *path = str(q, "path"), *qs = str(q, "query"), *body = str(q, "body"), *sealed = header(h, "X-Yaver-Box-Sealed");
    if (!id || !method || !path) return;
    box_reply out = {0};
    size_t n = 0, cap = strlen(path) + (qs ? strlen(qs) : 0) + 2;
    uint8_t *raw = body && *body ? box_unb64(body, strlen(body), &n, false) : NULL;
    char *target = malloc(cap);
    if (!target) { free(raw); return; }
    snprintf(target, cap, "%s%s%s", path, qs && *qs ? "?" : "", qs ? qs : "");
    box_request in = {.method = method, .target = target, .auth = header(h, "Authorization"), .grant = header(h, "X-Yaver-Box-Grant"),
                      .sealed = sealed && !strcmp(sealed, "1"), .outside = true, .body = raw, .len = n};
    box_handle(r->box, &in, &out);
    char *b64 = box_b64(out.body ? out.body : (const uint8_t *)"", out.len, false, true);
    cJSON *safe = cJSON_CreateString(id);
    char *id_text = cJSON_PrintUnformatted(safe), *text = NULL;
    cJSON_Delete(safe);
    // By hand: a picture would otherwise be copied three times.
    if (b64 && id_text) {
        size_t size = strlen(b64) + 2 * strlen(id_text) + 320;
        text = malloc(size);
        if (text) {
            int len = snprintf(text, size, "{\"type\":\"response\",\"id\":%s,\"response\":{\"id\":%s,\"statusCode\":%d,\"headers\":{\"Content-Type\":\"%s\",\"Cache-Control\":\"no-store\"%s},\"body\":\"%s\"}}",
                               id_text, id_text, out.status, out.type, out.sealed ? ",\"X-Yaver-Box-Sealed\":\"1\"" : "", b64);
            if (!r->send(r->hal->ctx, text, len)) drop(r);
        }
    }
    free(text); free(id_text); free(b64); free(target); free(raw);
    box_reply_free(&out);
}

void relay_text(box_relay *r, const char *text, size_t len) {
    if (r->state != RELAY_REGISTERING && r->state != RELAY_READY) return;
    r->heard = now(r);
    cJSON *j = cJSON_ParseWithLength(text, len);
    const char *type = str(j, "type");
    if (!type) { cJSON_Delete(j); return; }
    if (!strcmp(type, "registered") && r->state == RELAY_REGISTERING) {
        if (cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(j, "ok"))) drop(r);
        else { r->refused[0] = 0; state(r, RELAY_READY); r->pinged = now(r); }
    } else if (!strcmp(type, "error") && r->state == RELAY_REGISTERING) {
        const char *m = str(j, "message");
        snprintf(r->refused, sizeof r->refused, "%s", m ? m : "refused");
        if (r->tries < 4) r->tries = 4;                   // a refusal is not a bad line: ask seldom
        drop(r);
    } else if (!strcmp(type, "ping")) {
        cJSON *p = cJSON_CreateObject();
        cJSON_AddStringToObject(p, "type", "pong");
        if (str(j, "id")) cJSON_AddStringToObject(p, "id", str(j, "id"));
        if (!send_json(r, p)) drop(r);
    } else if (!strcmp(type, "request") && r->state == RELAY_READY) request(r, j);
    cJSON_Delete(j);
}

void relay_tick(box_relay *r) {
    uint64_t t = now(r);
    if (r->state == RELAY_WAIT) {
        if (t < r->retry_at) return;
        state(r, RELAY_CONNECTING);
        if (!r->connect(r->hal->ctx)) rest(r);
    } else if (r->state != RELAY_READY) {
        if (t - r->since > CONNECT_LIMIT) drop(r);
    } else if (t - r->heard > SILENT) drop(r);            // a dead line looks exactly like a quiet one
    else if (t - r->pinged > PING_EVERY) {
        r->pinged = t;
        cJSON *p = cJSON_CreateObject();
        cJSON_AddStringToObject(p, "type", "ping");
        if (!send_json(r, p)) drop(r);
    }
}

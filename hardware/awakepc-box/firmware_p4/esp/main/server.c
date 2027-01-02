// The ways in and out: port 18080 on the home network, the relay line, and the
// questions the box itself asks its server. Who may do what is core's business.
#include "app.h"
#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "net/if.h"
#include <cJSON.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *TAG = "server";

char *server_base(void) {
    char *s = store_string("claim", "server");
    size_t n = strlen(s);
    while (n && s[n - 1] == '/') s[--n] = 0;
    if (strncmp(s, "https://", 8)) *s = 0; // a sign-in never goes over an open line
    return s;
}

// ---- one small HTTPS call; the answer is malloc'd text, status 0 = no answer ----
typedef struct { const char *name, *value; } header;
static int call(const char *method, const char *url, const header *h, const char *body, const char *ifkey, char **answer) {
    struct ifreq ifr = {0};
    esp_http_client_config_t cfg = {.url = url, .crt_bundle_attach = esp_crt_bundle_attach, .timeout_ms = 8000, .disable_auto_redirect = true};
    if (ifkey) {
        esp_netif_t *f = esp_netif_get_handle_from_ifkey(ifkey);
        if (!f || esp_netif_get_netif_impl_name(f, ifr.ifr_name) != ESP_OK) return 0;
        cfg.if_name = &ifr;
    }
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) return 0;
    esp_http_client_set_method(c, !strcmp(method, "POST") ? HTTP_METHOD_POST : HTTP_METHOD_GET);
    for (; h && h->name; h++) esp_http_client_set_header(c, h->name, h->value);
    if (body) esp_http_client_set_header(c, "Content-Type", "application/json");
    int status = 0, n = body ? strlen(body) : 0;
    if (esp_http_client_open(c, n) == ESP_OK && (!n || esp_http_client_write(c, body, n) == n) && esp_http_client_fetch_headers(c) >= 0) {
        status = esp_http_client_get_status_code(c);
        if (answer) {
            size_t cap = 65536, at = 0;
            char *t = malloc(cap);
            for (int got; t && at < cap - 1 && (got = esp_http_client_read(c, t + at, cap - 1 - at)) > 0;) at += got;
            if (t) t[at] = 0;
            *answer = t;
        }
    }
    esp_http_client_cleanup(c);
    return status;
}
static int ask(const char *method, const char *path, const char *token, const char *body, cJSON **out) {
    char *base = server_base(), *url = NULL, *auth = NULL, *text = NULL;
    int status = 0;
    if (*base && asprintf(&url, "%s%s", base, path) > 0 && asprintf(&auth, "Bearer %s", token ? token : "") > 0) {
        header h[] = {{"Authorization", auth}, {0}};
        status = call(method, url, token ? h : NULL, body, NULL, out ? &text : NULL);
    }
    if (out) *out = text ? cJSON_Parse(text) : NULL;
    free(base); free(url); free(auth); free(text);
    return status;
}
static const char *text_of(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k); return cJSON_IsString(v) ? v->valuestring : ""; }

int server_reach(const char *ifkey) {
    char *base = server_base(), *url = NULL;
    int ok = 1; // no owner yet: an address is all there is to ask for
    if (*base && asprintf(&url, "%s/config", base) > 0) ok = call("GET", url, NULL, NULL, ifkey, NULL) == 200;
    free(base); free(url);
    return ok;
}

// A sign-in counts only when the server says it is this box's owner.
static int token_ok(void *c, const char *token) {
    (void)c;
    cJSON *j = NULL;
    int status = ask("GET", "/auth/validate", token, NULL, &j);
    char *user = store_string("claim", "userId");
    const char *is = text_of(cJSON_GetObjectItem(j, "user"), "userId");
    int ok = status == 200 ? (*user && !strcmp(user, is)) : status == 401 || status == 403 ? 0 : -1;
    free(user);
    cJSON_Delete(j);
    return ok;
}

// desktop/agent/box_tunnel.go boxCoord.call: one request signed with the box's own key.
static int share_ok(void *c, const char *share) {
    (void)c;
    int64_t now = the_hal.unix_time(NULL);
    char *base = store_string("remote", "coordinationUrl"), *url = NULL, *text = NULL, *answer = NULL;
    int ok = -1;
    static const char path[] = "/box/self/share-active";
    cJSON *b = cJSON_CreateObject();
    cJSON_AddStringToObject(b, "shareId", share);
    char *body = cJSON_PrintUnformatted(b);
    if (!strncmp(base, "https://", 8) && now && body) {
        uint8_t raw[18], sum[32], sig[64];
        char hex[65], unix_text[24];
        randombytes_buf(raw, sizeof raw);
        char *nonce = box_b64(raw, sizeof raw, true, false);
        crypto_hash_sha256(sum, (const uint8_t *)body, strlen(body));
        sodium_bin2hex(hex, sizeof hex, sum, 32);
        snprintf(unix_text, sizeof unix_text, "%lld", (long long)now);
        if (asprintf(&text, "yaver-box-request-v1\nPOST\n%s\n%s\n%s\n%s\n%s", path, the_config.id, unix_text, nonce, hex) > 0 &&
            asprintf(&url, "%s%s", base, path) > 0) {
            crypto_sign_detached(sig, NULL, (const uint8_t *)text, strlen(text), the_config.sign_secret);
            char *s = box_b64(sig, 64, true, false);
            header h[] = {{"X-Yaver-Box-Id", the_config.id}, {"X-Yaver-Box-Time", unix_text}, {"X-Yaver-Box-Nonce", nonce}, {"X-Yaver-Box-Signature", s}, {0}};
            if (call("POST", url, h, body, NULL, &answer) == 200) {
                cJSON *j = cJSON_Parse(answer);
                if (j) ok = cJSON_IsTrue(cJSON_GetObjectItem(j, "active")) && !cJSON_IsTrue(cJSON_GetObjectItem(j, "closed"));
                cJSON_Delete(j);
            }
            free(s);
        }
        free(nonce);
    }
    free(base); free(url); free(text); free(answer); free(body);
    cJSON_Delete(b);
    return ok;
}

// ---- the home network ----
static char *head(httpd_req_t *r, const char *name) {
    size_t n = httpd_req_get_hdr_value_len(r, name);
    char *t = n ? malloc(n + 1) : NULL;
    if (t && httpd_req_get_hdr_value_str(r, name, t, n + 1) != ESP_OK) { free(t); t = NULL; }
    return t;
}
static esp_err_t lan(httpd_req_t *r) {
    if (r->content_len > BOX_MAX_BODY) return httpd_resp_send_err(r, HTTPD_413_CONTENT_TOO_LARGE, NULL);
    uint8_t *body = r->content_len ? malloc(r->content_len) : NULL;
    for (size_t at = 0; at < r->content_len;) {
        int got = body ? httpd_req_recv(r, (char *)body + at, r->content_len - at) : -1;
        if (got <= 0) { free(body); return ESP_FAIL; }
        at += got;
    }
    char *auth = head(r, "Authorization"), *grant = head(r, "X-Yaver-Box-Grant"), *sealed = head(r, "X-Yaver-Box-Sealed");
    box_request q = {r->method == HTTP_POST ? "POST" : r->method == HTTP_DELETE ? "DELETE" : "GET", r->uri, auth, grant,
                     sealed && !strcmp(sealed, "1"), false, body, r->content_len};
    box_reply a = {0};
    box_handle(the_box, &q, &a);
    char status[8];
    snprintf(status, sizeof status, "%d", a.status);
    httpd_resp_set_status(r, status);
    httpd_resp_set_type(r, a.type);
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    if (a.sealed) httpd_resp_set_hdr(r, "X-Yaver-Box-Sealed", "1");
    esp_err_t e = httpd_resp_send(r, (const char *)a.body, a.len);
    box_reply_free(&a);
    free(auth); free(grant); free(sealed); free(body);
    return e;
}
static void lan_start(void) {
    httpd_handle_t s = NULL;
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = BOX_PORT;
    cfg.stack_size = 16384;
    cfg.max_open_sockets = 7;
    cfg.lru_purge_enable = true;
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    if (httpd_start(&s, &cfg) != ESP_OK) { ESP_LOGE(TAG, "port %d did not open", BOX_PORT); return; }
    for (int m = 0; m < 3; m++) {
        httpd_uri_t u = {.uri = "/*", .method = (httpd_method_t[]){HTTP_GET, HTTP_POST, HTTP_DELETE}[m], .handler = lan};
        httpd_register_uri_handler(s, &u);
    }
}

// ---- the relay line: everything about it happens in one task, in order ----
typedef struct { int what; char *text; size_t len; uint32_t line; } event;
enum { UP, DOWN, TEXT, NETWORK };
static QueueHandle_t events;
static box_relay relay;
static esp_websocket_client_handle_t ws;
static uint32_t line;
static char *relay_url;
static volatile bool heard;

bool server_heard(void) { return heard; }
void server_network_changed(void) { event e = {.what = NETWORK}; if (events) xQueueSend(events, &e, 0); }

static void on_ws(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)base;
    static char *all;
    static size_t have;
    esp_websocket_event_data_t *d = data;
    event e = {.line = (uint32_t)(uintptr_t)arg};
    if (id == WEBSOCKET_EVENT_CONNECTED) { free(all); all = NULL; have = 0; e.what = UP; xQueueSend(events, &e, portMAX_DELAY); }
    else if (id == WEBSOCKET_EVENT_DISCONNECTED || id == WEBSOCKET_EVENT_CLOSED) { e.what = DOWN; xQueueSend(events, &e, portMAX_DELAY); }
    else if (id == WEBSOCKET_EVENT_DATA && (d->op_code == 1 || d->op_code == 0) && d->data_len > 0) {
        if (have + d->data_len > 2 * BOX_MAX_BODY) return;
        char *more = realloc(all, have + d->data_len + 1);
        if (!more) return;
        all = more;
        memcpy(all + have, d->data_ptr, d->data_len);
        have += d->data_len;
        if (!d->fin || d->payload_offset + d->data_len < d->payload_len) return;
        all[have] = 0;
        e.what = TEXT; e.text = all; e.len = have;
        all = NULL; have = 0;
        if (xQueueSend(events, &e, pdMS_TO_TICKS(1000)) != pdTRUE) free(e.text);
    }
}
static void hangup(void *c) {
    (void)c;
    if (!ws) return;
    line++; // what this line still says does not count any more
    esp_websocket_client_stop(ws);
    esp_websocket_client_destroy(ws);
    ws = NULL;
}
static bool connect_(void *c) {
    hangup(c);
    esp_websocket_client_config_t cfg = {.uri = relay_url, .crt_bundle_attach = esp_crt_bundle_attach, .disable_auto_reconnect = true,
        .buffer_size = 16384, .task_stack = 8192, .network_timeout_ms = 10000, .disable_pingpong_discon = true};
    ws = esp_websocket_client_init(&cfg);
    if (!ws) return false;
    esp_websocket_register_events(ws, WEBSOCKET_EVENT_ANY, on_ws, (void *)(uintptr_t)line);
    return esp_websocket_client_start(ws) == ESP_OK;
}
static bool send_(void *c, const char *t, size_t n) { (void)c; return ws && esp_websocket_client_send_text(ws, t, n, pdMS_TO_TICKS(20000)) == (int)n; }

// The relay's address and password come from the server, like on the present box.
static bool learn(char *token, size_t tokencap, char *pass, size_t passcap) {
    char *t = store_string("claim", "token");
    strlcpy(token, t, tokencap);
    free(t);
    if (!*token) return false;
    cJSON *j = NULL, *s = NULL;
    char *mine = store_load(NULL, "registered");
    if (!mine) { // once per owner: the box gets its own sign-in in place of the phone's
        cJSON *r = cJSON_CreateObject();
        char *pub, *body;
        uint8_t raw[32];
        crypto_scalarmult_curve25519_base(raw, the_config.secret);
        pub = box_b64(raw, 32, false, true);
        cJSON_AddStringToObject(r, "deviceId", the_config.id);
        cJSON_AddStringToObject(r, "name", the_config.name);
        cJSON_AddStringToObject(r, "platform", "linux"); // the server's list has no better word
        cJSON_AddStringToObject(r, "deviceClass", "box");
        cJSON_AddStringToObject(r, "publicKey", pub);
        cJSON_AddStringToObject(r, "agentVersion", the_config.version);
        cJSON_AddStringToObject(r, "quicHost", "");
        cJSON_AddNumberToObject(r, "quicPort", 0);
        body = cJSON_PrintUnformatted(r);
        cJSON *v = NULL; // whose box it is comes from the server, not from who typed the code
        int status = ask("GET", "/auth/validate", token, NULL, &v);
        const char *user = text_of(cJSON_GetObjectItem(v, "user"), "userId"), *own = "";
        if (status == 200 && *user) { status = ask("POST", "/devices/register", token, body, &j); own = text_of(j, "token"); }
        if (status == 200 && *own && *user) {
            char *claim = store_load(NULL, "claim");
            cJSON *k = claim ? cJSON_Parse(claim) : NULL;
            cJSON_ReplaceItemInObject(k, "token", cJSON_CreateString(own));
            cJSON_DeleteItemFromObject(k, "userId");
            cJSON_AddStringToObject(k, "userId", user);
            char *text = k ? cJSON_PrintUnformatted(k) : NULL;
            if (text && store_save(NULL, "claim", text) && store_save(NULL, "registered", "1")) {
                strlcpy(token, own, tokencap);
                box_claim_changed(the_box);
            }
            free(text); free(claim);
            cJSON_Delete(k);
        }
        cJSON_Delete(j); cJSON_Delete(r); cJSON_Delete(v);
        free(pub); free(body);
        j = NULL;
        if (status != 200) return false;
    }
    free(mine);
    if (ask("GET", "/settings", token, NULL, &s) != 200) { cJSON_Delete(s); return false; }
    const cJSON *set = cJSON_GetObjectItem(s, "settings");
    strlcpy(pass, text_of(set, "relayPassword"), passcap);
    char url[200];
    strlcpy(url, text_of(set, "relayUrl"), sizeof url);
    if (!*url && ask("GET", "/config", NULL, NULL, &j) == 200)
        strlcpy(url, text_of(cJSON_GetArrayItem(cJSON_GetObjectItem(j, "relayServers"), 0), "httpUrl"), sizeof url);
    cJSON_Delete(s);
    for (size_t n = strlen(url); n && url[n - 1] == '/';) url[--n] = 0;
    if (strncmp(url, "https://", 8)) return false;
    free(relay_url);
    return asprintf(&relay_url, "wss://%s/agent/tunnel/ws", url + 8) > 0;
}
static void relay_task(void *arg) {
    (void)arg;
    static char token[1024], pass[128];
    uint64_t next = 0, beat = 0;
    relay = (box_relay){.box = the_box, .hal = &the_hal, .device = the_config.id, .token = token, .password = pass, .connect = connect_, .send = send_, .hangup = hangup};
    for (;;) {
        event e;
        uint64_t now = esp_timer_get_time() / 1000;
        if (!relay_url) {
            if (now >= next && net_any()) { next = now + 30000; if (box_claimed(the_box) && learn(token, sizeof token, pass, sizeof pass)) relay_start(&relay); }
            vTaskDelay(pdMS_TO_TICKS(500));
            while (xQueueReceive(events, &e, 0)) free(e.text);
            continue;
        }
        if (!box_claimed(the_box)) { hangup(NULL); free(relay_url); relay_url = NULL; store_save(NULL, "registered", NULL); continue; }
        if (xQueueReceive(events, &e, pdMS_TO_TICKS(200))) {
            if (e.what == NETWORK) relay_network_changed(&relay);
            else if (e.line == line) {
                if (e.what == UP) relay_connected(&relay);
                else if (e.what == DOWN) relay_closed(&relay);
                else relay_text(&relay, e.text, e.len);
            }
            free(e.text);
        }
        relay_tick(&relay);
        if (relay.state == RELAY_READY && !heard) { heard = true; store_save(NULL, "hadserver", "1"); }
        if (relay.state == RELAY_READY && now - beat > 60000) { // the app's list shows the box as there
            beat = now;
            cJSON *j = cJSON_CreateObject();
            cJSON_AddStringToObject(j, "deviceId", the_config.id);
            cJSON_AddItemToObject(j, "runners", cJSON_CreateArray());
            cJSON_AddItemToObject(j, "installedRunnerIds", cJSON_CreateArray());
            cJSON_AddStringToObject(j, "agentVersion", the_config.version);
            cJSON_AddStringToObject(j, "deviceClass", "box");
            char *body = cJSON_PrintUnformatted(j);
            ask("POST", "/devices/heartbeat", token, body, NULL);
            free(body);
            cJSON_Delete(j);
        }
    }
}

void server_start(box_hal *h) {
    h->token_ok = token_ok;
    h->share_ok = share_ok;
    events = xQueueCreate(8, sizeof(event));
}
void server_run(void) {
    lan_start();
    xTaskCreate(relay_task, "relay", 16384, NULL, 5, NULL);
}

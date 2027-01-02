#pragma once
#include "box.h"
#include <cJSON.h>

#define MAX_PHONES 8
#define DIRECT_PER_PHONE 4
#define DIRECT_MAX 24
#define REMOTE_PER_CLIENT 4
#define REMOTE_MAX 48
#define IDLE_MS (3 * 60 * 1000ull)
#define LIFE_MS (12 * 3600 * 1000ull)
#define MAX_SHARES 16

typedef struct { int status; const char *code, *text; } refusal;

typedef struct {
    bool used_slot, remote;
    char sid[20];
    uint8_t mac[32], seal[32], answer[32];
    uint64_t opened, used, top, seen;
    char who[65];                 // phone id, or the grant's client key
    char user[65], share[65];
    bool guest;
} session;

typedef struct { char id[65]; uint64_t yes, asked, closed_until; bool has_yes, has_asked; } share_seen;

typedef struct {
    char box_id[65], user[65], share[65], client[65];
    bool guest;
    int64_t issued, expires;
} grant_t;

struct box {
    box_hal h;
    box_config c;
    uint8_t public_key[32];
    session direct[DIRECT_MAX], remote[REMOTE_MAX];
    share_seen shares[MAX_SHARES];
    // claim
    char token[513], user[65], server[160];
    int bad_codes; uint64_t code_wait;
    // who controls the PC now
    char lease[40]; uint64_t lease_until; uint32_t sequence;
    uint8_t buttons;
    uint8_t repeat_mod, repeat_key; uint64_t repeat_until, repeat_next;
    volatile bool locked; bool button_done; uint64_t button_since; bool button_was;
    uint64_t frame_asked;
    char power_doing[12], power_problem[120]; uint64_t power_step_at; int power_step;
};

typedef struct { bool outside, guest, direct; char phone[65], share[65]; } caller;

// box_auth.c
const refusal *auth_grant(box *b, const char *token, grant_t *g);
const refusal *auth_grant_open(box *b, const grant_t *g, const char *nonce, cJSON *out);
const refusal *auth_direct_open(box *b, const char *phone, const char *nonce, cJSON *out);
const refusal *auth_check(box *b, bool remote, const grant_t *g, const char *cred, const box_request *q,
                          session *s, char n[24], uint8_t **plain, size_t *plain_len);
const refusal *auth_frame_pass(box *b, const char *cred);
bool auth_share_ok(box *b, const char *share);
void auth_close_share(box *b, const char *share);
void auth_close_phone(box *b, const char *phone);
cJSON *auth_phones(box *b);
bool may_direct(const char *method, const char *path);
bool may_guest(const char *method, const char *path);
extern const refusal NO_UNKNOWN, NO_SESSION, NO_PROOF, NO_NOT_ALLOWED, NO_GRANT_MISSING, NO_GRANT_ROUTE, NO_GRANT_GUEST,
    NO_GRANT_ENDED, NO_GRANT_PROOF, NO_SIGN_IN, NO_STARTING, NO_TOO_BIG, NO_GRANT_TOO_BIG;

// box_kvm.c
void kvm_route(box *b, const caller *who, const char *method, const char *path, const uint8_t *body, size_t len, box_reply *r);
void kvm_tick(box *b);
void kvm_let_go(box *b);

// box_http.c
void say(box_reply *r, int status, cJSON *json);          // takes json
void say_error(box_reply *r, int status, const char *code, const char *error);

static inline uint64_t now_ms(box *b) { return b->h.ms(b->h.ctx); }
static inline void take(box *b, int which) { if (b->h.lock) b->h.lock(b->h.ctx, which, true); }
static inline void give(box *b, int which) { if (b->h.lock) b->h.lock(b->h.ctx, which, false); }

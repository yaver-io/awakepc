// The box's own logic, with no chip code in it: who may ask, what the PC gets
// typed, the way through the relay, which network is used and how an update is
// taken over. The same files run on the P4 and in the tests on a computer.
//
// Wire protocol: desktop/agent/box_direct.go, box_grant.go, physical_kvm.go and
// relay/protocol.go. Those files are the reference; this is a second reader.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define BOX_PORT 18080
#define BOX_MAX_BODY (1u << 20)
#define BOX_MAX_ANSWER (8u << 20)
#define BOX_LEASE_MS 10000

typedef struct {
    const char *method;   // "GET"
    const char *target;   // as sent, with the query
    const char *auth;     // Authorization, or NULL
    const char *grant;    // X-Yaver-Box-Grant, or NULL
    bool sealed;          // X-Yaver-Box-Sealed: 1
    bool outside;         // came through the relay; set by the carrier code only
    const uint8_t *body;
    size_t len;
} box_request;

typedef struct {
    int status;
    char type[48];
    uint8_t *body;        // malloc
    size_t len;
    bool sealed;
} box_reply;
void box_reply_free(box_reply *r);

// What the chip (or the test) gives to the logic.
typedef struct {
    void *ctx;
    uint64_t (*ms)(void *ctx);                        // since start
    int64_t (*unix_time)(void *ctx);                  // 0 = not known yet
    void (*random)(void *ctx, uint8_t *out, size_t n);
    void (*sleep)(void *ctx, int ms);
    void (*lock)(void *ctx, int which, bool take);    // 0 state, 1 actions; may be NULL
    char *(*load)(void *ctx, const char *key);        // malloc or NULL
    bool (*save)(void *ctx, const char *key, const char *text); // text NULL = remove
    // The PC.
    bool (*usb_ready)(void *ctx);
    bool (*usb_asleep)(void *ctx);
    int (*leds)(void *ctx);                           // bit 1 = Caps Lock, -1 unknown
    bool (*keys)(void *ctx, uint8_t mod, const uint8_t keys[6]);
    bool (*mouse_rel)(void *ctx, uint8_t buttons, int dx, int dy, int wheel);
    bool (*mouse_abs)(void *ctx, uint8_t buttons, int x, int y);
    bool (*power_key)(void *ctx, bool sleep);
    bool (*wake)(void *ctx);                          // USB remote wake-up
    bool (*power_button)(void *ctx, int ms);          // the PC's own button, by the cable
    bool (*wake_lan)(void *ctx, const char *mac);
    // The picture.
    bool (*picture)(void *ctx, int *w, int *h);       // is there one now
    bool (*jpeg)(void *ctx, uint8_t **out, size_t *len);
    char *(*live)(void *ctx, const char *offer, const char *share, char *err, size_t errlen); // malloc answer
    void (*end_live)(void *ctx, const char *share);   // "" = everyone
    // Questions to the server: 1 yes, 0 no, -1 could not ask.
    int (*token_ok)(void *ctx, const char *token);
    int (*share_ok)(void *ctx, const char *share);
    char *(*network)(void *ctx);                      // malloc JSON object
    bool (*update)(void *ctx);                        // start looking for an update
} box_hal;

typedef struct {
    char id[65];
    char name[64];
    char version[32];
    uint8_t secret[32];          // X25519
    uint8_t sign_secret[64];     // Ed25519 (seed + public)
    uint8_t signin_keys[2][32];  // who may sign grants
    int signin_count;
    char pair_code[12];          // shown on the screen; "" = not being added
} box_config;

typedef struct box box;
box *box_new(const box_hal *hal, const box_config *cfg);
void box_free(box *b);
// Every request of every carrier comes through here.
void box_handle(box *b, const box_request *q, box_reply *r);
// Call at least every 100 ms: ends leases, repeats the start-up key, reads the button.
void box_tick(box *b, bool lock_button_down);
bool box_locked(box *b);
bool box_claimed(box *b);
void box_claim_changed(box *b); // the stored sign-in was replaced
int box_people(box *b);

// ---- through the relay (box_relay.c) ----
typedef enum { RELAY_WAIT, RELAY_CONNECTING, RELAY_REGISTERING, RELAY_READY } relay_state;
typedef struct {
    box *box;
    const box_hal *hal;
    const char *device, *token, *password;
    bool (*connect)(void *ctx);                       // start connecting
    bool (*send)(void *ctx, const char *text, size_t len);
    void (*hangup)(void *ctx);
    relay_state state;
    uint64_t since, heard, pinged, retry_at;
    int tries;
    char refused[96];
} box_relay;
void relay_start(box_relay *r);
void relay_connected(box_relay *r);
void relay_closed(box_relay *r);
void relay_text(box_relay *r, const char *text, size_t len);
void relay_tick(box_relay *r);
void relay_network_changed(box_relay *r);

// ---- which network (box_net.c) ----
typedef enum { NET_ETH, NET_WIFI, NET_LTE, NET_COUNT, NET_NONE = NET_COUNT } net_kind;
typedef struct {
    bool address[NET_COUNT];     // has an address
    bool works[NET_COUNT];       // the last look reached our server
    uint64_t works_since[NET_COUNT];
    net_kind used;
    bool lte_on;                 // is the modem powered
    uint64_t better_since, worse_since;
} box_net;
void net_init(box_net *n);
void net_set(box_net *n, net_kind k, bool address, bool works, uint64_t now);
bool net_tick(box_net *n, uint64_t now);              // true: the used network changed

// ---- updates (box_update.c) ----
#define UPDATE_HEAD 256
typedef struct {
    void *ctx;
    int (*running)(void *ctx);                        // slot 0 or 1
    bool (*erase)(void *ctx, int slot);
    bool (*write)(void *ctx, int slot, size_t at, const uint8_t *data, size_t n);
    bool (*read)(void *ctx, int slot, size_t at, uint8_t *data, size_t n);
    bool (*start_next)(void *ctx, int slot);          // the next start tries this slot once
    size_t slot_size;
} update_flash;
typedef struct {
    const update_flash *flash;
    const char *product; int rev; uint32_t version;
    uint8_t key[32];
    int slot; size_t at, total; bool open;
    void *hash;
    uint8_t want[64];
    const char *problem;
} box_update;
// The head in front of an image: text lines, signature in the last 64 bytes.
bool update_begin(box_update *u, const uint8_t head[UPDATE_HEAD]);
bool update_write(box_update *u, const uint8_t *data, size_t n);
bool update_finish(box_update *u);
void update_stop(box_update *u);
// After a start with a new image: 0 wait, 1 keep it, -1 go back.
int update_trial(bool network, bool server_heard, bool picture_chip, bool usb_started, uint32_t ms_since_start, bool has_network_before);

// ---- shared helpers (box_util.c) ----
void box_mac(const uint8_t *key, size_t keylen, const char *text, uint8_t out[32]);
char *box_b64(const uint8_t *raw, size_t n, bool url, bool pad);
uint8_t *box_unb64(const char *text, size_t len, size_t *n, bool url);
bool box_id_ok(const char *s);

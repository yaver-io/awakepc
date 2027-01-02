// Updates with the power cut at every single step, and the choice of network.
// The flash here behaves like ESP-IDF's: writing only clears bits, erasing is by
// sector, and the "which slot starts" note has two copies with a checksum, of
// which only one is ever being rewritten.
#include "box.h"
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SLOT 20000
static int failed;
#define OK(c, ...) do { if (!(c)) { failed++; printf("FAIL %s:%d ", __FILE__, __LINE__); printf(__VA_ARGS__); puts(""); } } while (0)

typedef struct { uint32_t seq, state, sum; } note;       // state 1 = trial, 2 = kept, 3 = bad
typedef struct { uint8_t slot[2][SLOT]; note data[2]; int running; long steps, cut; } flash;

static uint32_t sum(const note *n) { return n->seq * 2654435761u ^ n->state ^ 0x5a5a5a5a; }
static bool valid(const note *n) { return n->seq != 0xffffffff && n->seq && n->sum == sum(n) && n->state != 3; }
static bool power(flash *f) { return f->cut < 0 || f->steps++ < f->cut; }

static int running(void *c) { return ((flash *)c)->running; }
static bool erase(void *c, int s) {
    flash *f = c;
    for (int at = 0; at < SLOT; at += 4096) {
        if (!power(f)) return false;
        memset(f->slot[s] + at, 0xff, SLOT - at < 4096 ? SLOT - at : 4096);
    }
    return true;
}
static bool write_(void *c, int s, size_t at, const uint8_t *d, size_t n) {
    flash *f = c;
    for (size_t i = 0; i < n; i++) {
        if (i % 256 == 0 && !power(f)) return false;      // a cut in the middle leaves a part
        f->slot[s][at + i] &= d[i];
    }
    return true;
}
static bool read_(void *c, int s, size_t at, uint8_t *d, size_t n) { memcpy(d, ((flash *)c)->slot[s] + at, n); return true; }
static int newest(flash *f) {
    int best = -1;
    for (int i = 0; i < 2; i++) if (valid(&f->data[i]) && (best < 0 || f->data[i].seq > f->data[best].seq)) best = i;
    return best;
}
static bool put(flash *f, int at, note n) {
    n.sum = sum(&n);
    if (!power(f)) return false;
    memset(&f->data[at], 0xff, sizeof n);
    if (!power(f)) { f->data[at].seq &= n.seq; return false; } // half written
    f->data[at] = n;
    return true;
}
static bool start_next(void *c, int s) {
    flash *f = c;
    int cur = newest(f);
    uint32_t seq = cur < 0 ? 1 : f->data[cur].seq + 1;
    while ((int)((seq - 1) % 2) != s) seq++;
    return put(f, cur < 0 ? 0 : 1 - cur, (note){seq, 1, 0});
}
// A start of the chip: picks the newest good note; a trial that was not kept is bad.
static void boot(flash *f, bool *tried) {
    f->cut = -1;
    int n = newest(f);
    while (n >= 0 && f->data[n].state == 1 && *tried) { note bad = f->data[n]; bad.state = 3; put(f, n, bad); n = newest(f); }
    f->running = n < 0 ? 0 : (f->data[n].seq - 1) % 2;
    *tried = n >= 0 && f->data[n].state == 1;
}

static uint8_t pub[32], sec[64], other[64], image[2][15000], head[256];
static void make_head(const uint8_t *img, size_t n, unsigned version, const char *product, int rev, const uint8_t *key) {
    memset(head, 0, sizeof head);
    snprintf((char *)head, 128, "AWAKEPC-UPDATE-1\nproduct=%s\nrev=%d\nversion=%u\nsize=%zu\n", product, rev, version, n);
    crypto_hash_sha512(head + 128, img, n);
    crypto_sign_detached(head + 192, NULL, head, 192, key);
}
static bool install(flash *f, const uint8_t *img, size_t n, unsigned have, const char **why) {
    update_flash uf = {f, running, erase, write_, read_, start_next, SLOT};
    box_update u = {.flash = &uf, .product = "awakepc", .rev = 1, .version = have};
    memcpy(u.key, pub, 32);
    bool ok = update_begin(&u, head);
    for (size_t at = 0; ok && at < n; at += 1000) ok = update_write(&u, img + at, n - at < 1000 ? n - at : 1000);
    ok = ok && update_finish(&u);
    *why = u.problem;
    update_stop(&u);
    return ok;
}

static void updates(void) {
    const char *why;
    uint8_t p2[32];
    crypto_sign_keypair(pub, sec);
    crypto_sign_keypair(p2, other);
    randombytes_buf(image, sizeof image);
    flash clean;
    memset(&clean, 0xff, sizeof clean);
    memcpy(clean.slot[0], image[0], sizeof image[0]);
    clean.data[0] = (note){1, 2, 0};
    clean.data[0].sum = sum(&clean.data[0]);
    clean.running = 0; clean.steps = 0; clean.cut = -1;
    make_head(image[1], sizeof image[1], 2, "awakepc", 1, sec);
    flash f = clean;
    OK(install(&f, image[1], sizeof image[1], 1, &why), "good update refused: %s", why ? why : "");
    long all = f.steps = 0;
    f = clean; f.cut = 1 << 30; f.steps = 0;
    OK(install(&f, image[1], sizeof image[1], 1, &why), "count run");
    all = f.steps;
    int kept_old = 0, took_new = 0;
    for (long cut = 0; cut <= all; cut++) {
        f = clean; f.steps = 0; f.cut = cut;
        install(&f, image[1], sizeof image[1], 1, &why);
        bool tried = false;
        boot(&f, &tried);
        bool old = f.running == 0 && !memcmp(f.slot[0], image[0], sizeof image[0]);
        bool new_ = f.running == 1 && !memcmp(f.slot[1], image[1], sizeof image[1]);
        OK(old || new_, "power cut at step %ld starts a broken program", cut);
        kept_old += old; took_new += new_;
        if (old) { // and the same update works afterwards
            f.cut = -1;
            OK(install(&f, image[1], sizeof image[1], 1, &why), "second try after a cut at %ld: %s", cut, why ? why : "");
        } else {   // never said "I am well", or lost power during the trial: back to the old one
            boot(&f, &tried);
            OK(f.running == 0, "a new program that was not kept stays after a restart (cut %ld)", cut);
        }
    }
    OK(kept_old == all && took_new == 1, "old %d new %d of %ld", kept_old, took_new, all + 1);
    printf("  update: power cut at each of %ld flash steps, always a whole program starts\n", all);

    struct { const char *name; } bad[] = {{"UPDATE_SIGNATURE"}, {"UPDATE_OTHER_BOARD"}, {"UPDATE_OTHER_BOARD"}, {"UPDATE_NOT_NEWER"}, {"UPDATE_HASH"}, {"UPDATE_SIZE"}};
    for (int i = 0; i < 6; i++) {
        f = clean;
        uint8_t img[15000];
        memcpy(img, image[1], sizeof img);
        make_head(img, i == 5 ? SLOT + 1 : sizeof img, i == 3 ? 1 : 2, i == 1 ? "octopus" : "awakepc", i == 2 ? 2 : 1, i == 0 ? other : sec);
        if (i == 5) { memset(head, 0, 128); snprintf((char *)head, 128, "AWAKEPC-UPDATE-1\nproduct=awakepc\nrev=1\nversion=2\nsize=%d\n", SLOT + 1); crypto_sign_detached(head + 192, NULL, head, 192, sec); }
        if (i == 4) img[7777] ^= 1;
        bool ok = install(&f, img, sizeof img, 1, &why);
        OK(!ok && why && !strcmp(why, bad[i].name), "case %d: %s, wanted %s", i, why ? why : "taken", bad[i].name);
        bool tried = false;
        boot(&f, &tried);
        OK(f.running == 0, "case %d started", i);
    }
    OK(update_trial(true, true, true, true, 31000, true) == 1, "good trial");
    OK(update_trial(true, false, true, true, 31000, true) == 0, "must wait for the server");
    OK(update_trial(true, false, true, true, 300000, true) == -1, "no server for 5 minutes goes back");
    OK(update_trial(false, false, true, true, 31000, false) == 1, "a box with no network before is not sent back for that");
    OK(update_trial(true, true, false, true, 300000, true) == -1, "no picture chip goes back");
}

static box_net n;
static uint64_t t;
static int changes;
static void go(int seconds) { for (int i = 0; i < seconds * 10; i++) { t += 100; changes += net_tick(&n, t); } }
static void networks(void) {
    net_init(&n);
    go(14);
    OK(!n.lte_on, "modem on too early");
    go(2);
    OK(n.lte_on, "nothing else works: modem must be on");
    net_set(&n, NET_LTE, true, true, t); go(1);
    OK(n.used == NET_LTE, "use LTE");
    net_set(&n, NET_WIFI, true, false, t); go(30);
    OK(n.used == NET_LTE, "Wi-Fi with an address but without internet must not win");
    net_set(&n, NET_WIFI, true, true, t); go(5);
    OK(n.used == NET_LTE, "not before 10 s");
    go(6);
    OK(n.used == NET_WIFI && n.lte_on, "Wi-Fi after 10 s, modem still warm");
    go(60);
    OK(!n.lte_on, "modem off after a minute");
    net_set(&n, NET_ETH, true, true, t); go(11);
    OK(n.used == NET_ETH, "cable first");
    changes = 0;
    for (int i = 0; i < 40; i++) { net_set(&n, NET_ETH, true, i & 1, t); go(3); } // loose plug, every 3 s
    OK(changes <= 1, "a loose plug changed the network %d times", changes);
    OK(n.used == NET_WIFI, "stays on Wi-Fi with a loose plug");
    net_set(&n, NET_ETH, false, false, t); net_set(&n, NET_WIFI, false, false, t); go(1);
    OK(n.used == NET_NONE, "says it has none");
    go(15);
    OK(n.lte_on, "modem comes back");
    puts("  network: cable, Wi-Fi, mobile internet; loose plug; modem power");
}

int main(void) {
    if (sodium_init() < 0) return 2;
    updates();
    networks();
    return failed ? 1 : 0;
}

// A new program for the box. It is written to the slot that is not running, and
// started once on trial only when every byte is there and our signature fits.
//
// Head, 256 bytes in front of the image:
//     0  text "AWAKEPC-UPDATE-1\nproduct=…\nrev=…\nversion=<number>\nsize=<bytes>\n", zeros after it
//   128  SHA-512 of the image, 64 raw bytes
//   192  Ed25519 signature over bytes 0-191
#include "box.h"
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static bool no(box_update *u, const char *why) { u->problem = why; update_stop(u); return false; }

void update_stop(box_update *u) { u->open = false; free(u->hash); u->hash = NULL; }

bool update_begin(box_update *u, const uint8_t head[UPDATE_HEAD]) {
    char text[129], product[32];
    int rev;
    unsigned long version, size;
    update_stop(u);
    u->problem = NULL;
    if (crypto_sign_verify_detached(head + 192, head, 192, u->key)) return no(u, "UPDATE_SIGNATURE");
    memcpy(text, head, 128);
    text[128] = 0;
    if (sscanf(text, "AWAKEPC-UPDATE-1\nproduct=%31[^\n]\nrev=%d\nversion=%lu\nsize=%lu\n", product, &rev, &version, &size) != 4) return no(u, "UPDATE_HEAD");
    if (strcmp(product, u->product) || rev != u->rev) return no(u, "UPDATE_OTHER_BOARD");
    if (version <= u->version) return no(u, "UPDATE_NOT_NEWER");
    if (!size || size > u->flash->slot_size) return no(u, "UPDATE_SIZE");
    memcpy(u->want, head + 128, 64);
    u->slot = 1 - u->flash->running(u->flash->ctx);
    u->at = 0;
    u->total = size;
    u->hash = malloc(sizeof(crypto_hash_sha512_state));
    if (!u->hash || !u->flash->erase(u->flash->ctx, u->slot)) return no(u, "UPDATE_ERASE");
    crypto_hash_sha512_init(u->hash);
    u->open = true;
    return true;
}

bool update_write(box_update *u, const uint8_t *data, size_t n) {
    if (!u->open) return false;
    if (n > u->total - u->at) return no(u, "UPDATE_SIZE");
    if (!u->flash->write(u->flash->ctx, u->slot, u->at, data, n)) return no(u, "UPDATE_WRITE");
    u->at += n;
    return true;
}

// The hash is made from what is in the flash, not from what was received.
bool update_finish(box_update *u) {
    uint8_t part[1024], sum[64];
    if (!u->open) return false;
    if (u->at != u->total) return no(u, "UPDATE_SHORT");
    for (size_t at = 0; at < u->total;) {
        size_t n = u->total - at < sizeof part ? u->total - at : sizeof part;
        if (!u->flash->read(u->flash->ctx, u->slot, at, part, n)) return no(u, "UPDATE_READ");
        crypto_hash_sha512_update(u->hash, part, n);
        at += n;
    }
    crypto_hash_sha512_final(u->hash, sum);
    if (sodium_memcmp(sum, u->want, 64)) return no(u, "UPDATE_HASH");
    if (!u->flash->start_next(u->flash->ctx, u->slot)) return no(u, "UPDATE_START");
    update_stop(u);
    return true;
}

// The new program keeps its place only after it did its work: reached our server
// (when there was a network before), found the picture chip and started USB.
int update_trial(bool network, bool server_heard, bool picture_chip, bool usb_started, uint32_t ms, bool had_network) {
    bool reach = had_network ? network && server_heard : true;
    if (ms >= 30000 && reach && picture_chip && usb_started) return 1;
    return ms >= 300000 ? -1 : 0;
}

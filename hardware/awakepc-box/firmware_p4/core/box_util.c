#include "box.h"
#include <sodium.h>
#include <stdlib.h>
#include <string.h>

void box_reply_free(box_reply *r) { free(r->body); r->body = NULL; r->len = 0; }

void box_mac(const uint8_t *key, size_t keylen, const char *text, uint8_t out[32]) {
    crypto_auth_hmacsha512_state st;
    uint8_t full[64];
    crypto_auth_hmacsha512_init(&st, key, keylen);
    crypto_auth_hmacsha512_update(&st, (const uint8_t *)text, strlen(text));
    crypto_auth_hmacsha512_final(&st, full);
    memcpy(out, full, 32);
    sodium_memzero(full, sizeof full);
}

static int variant(bool url, bool pad) {
    return url ? (pad ? sodium_base64_VARIANT_URLSAFE : sodium_base64_VARIANT_URLSAFE_NO_PADDING)
               : (pad ? sodium_base64_VARIANT_ORIGINAL : sodium_base64_VARIANT_ORIGINAL_NO_PADDING);
}

char *box_b64(const uint8_t *raw, size_t n, bool url, bool pad) {
    size_t cap = sodium_base64_encoded_len(n, variant(url, pad));
    char *out = malloc(cap);
    if (out) sodium_bin2base64(out, cap, raw, n, variant(url, pad));
    return out;
}

// Text that is not exact base64 gives NULL.
uint8_t *box_unb64(const char *text, size_t len, size_t *n, bool url) {
    uint8_t *out = malloc(len / 4 * 3 + 4);
    const char *end = NULL;
    if (!out) return NULL;
    if (sodium_base642bin(out, len / 4 * 3 + 4, text, len, NULL, n, &end, variant(url, !url)) != 0 || end != text + len) {
        free(out);
        return NULL;
    }
    return out;
}

// ^[A-Za-z0-9_-]{8,64}$
bool box_id_ok(const char *s) {
    size_t n = s ? strlen(s) : 0;
    if (n < 8 || n > 64) return false;
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= 'A' && *s <= 'Z') || (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) return false;
    return true;
}

// The PC: keys, mouse, power, picture. Same actions, limits and error codes as
// the present box (desktop/agent/physical_kvm.go and its USB stick).
#include "box_private.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { KEY_HOLD = 30, TYPE_HOLD = 10, TYPE_GAP = 6, REPEAT_EVERY = 120 };

static int num(const cJSON *o, const char *k, int fallback) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsNumber(v) ? v->valueint : fallback;
}
static const char *str(const cJSON *o, const char *k, const char *fallback) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsString(v) ? v->valuestring : fallback;
}
static int clamp(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

// US keyboard: usage in the low byte, Shift in bit 8. 0 = this key does not exist.
static int ascii(int c) {
    static const char plain[] = "1234567890\n\033\b\t -=[]\\\0;'`,./", shifted[] = "!@#$%^&*()\0\0\0\0\0_+{}|\0:\"~<>?";
    if (c >= 'a' && c <= 'z') return 0x04 + c - 'a';
    if (c >= 'A' && c <= 'Z') return 0x100 | (0x04 + c - 'A');
    if (c <= 0 || c > 0x7e) return 0;
    for (int i = 0; i < (int)sizeof plain - 1; i++) {
        if (plain[i] == c) return 0x1e + i;
        if (shifted[i] == c) return 0x100 | (0x1e + i);
    }
    return 0;
}

// Named key: a usage, or 0x200 | modifier bits. 0 = unknown.
static int named(const char *s) {
    static const struct { const char *name; int key; } list[] = {
        {"ctrl", 0x201}, {"control", 0x201}, {"shift", 0x202}, {"alt", 0x204}, {"option", 0x204}, {"gui", 0x208}, {"meta", 0x208},
        {"cmd", 0x208}, {"command", 0x208}, {"win", 0x208}, {"windows", 0x208}, {"altgr", 0x240}, {"enter", 0x28}, {"return", 0x28},
        {"escape", 0x29}, {"esc", 0x29}, {"backspace", 0x2a}, {"tab", 0x2b}, {"space", 0x2c}, {"capslock", 0x39}, {"printscreen", 0x46},
        {"pause", 0x48}, {"insert", 0x49}, {"home", 0x4a}, {"pageup", 0x4b}, {"delete", 0x4c}, {"del", 0x4c}, {"end", 0x4d},
        {"pagedown", 0x4e}, {"right", 0x4f}, {"left", 0x50}, {"down", 0x51}, {"up", 0x52}, {"menu", 0x65}};
    for (size_t i = 0; i < sizeof list / sizeof *list; i++)
        if (!strcmp(s, list[i].name)) return list[i].key;
    if (s[0] == 'f' && s[1] >= '1' && s[1] <= '9' && (!s[2] || (isdigit((unsigned char)s[2]) && !s[3]))) {
        int n = atoi(s + 1);
        return n <= 12 ? 0x3a + n - 1 : 0;
    }
    return s[0] && !s[1] ? ascii((unsigned char)s[0]) : 0;
}

static bool keys(box *b, int mod, int key) {
    uint8_t k[6] = {(uint8_t)key};
    return b->h.keys(b->h.ctx, (uint8_t)mod, k);
}
static void wait_ms(box *b, int ms) { b->h.sleep(b->h.ctx, ms); }

static void press(box *b, int mod, int key, int hold) {
    if (mod && key) { keys(b, mod, 0); wait_ms(b, 2); } // the modifier first, as a hand does it
    keys(b, mod, key);
    wait_ms(b, hold);
    keys(b, 0, 0);
}

static bool chord(box *b, const char *text, bool only_look, int *mod_out, int *key_out) {
    char low[65], *save = NULL;
    int mod = 0, count = 0;
    uint8_t held[6] = {0};
    int plain = 0;
    while (*text == ' ') text++;
    size_t n = strlen(text);
    while (n && text[n - 1] == ' ') n--;
    if (!n || n > 64) return false;
    for (size_t i = 0; i < n; i++) low[i] = (char)tolower((unsigned char)text[i]);
    low[n] = 0;
    if (!strcmp(low, "+")) { plain = 1; mod = 2; held[0] = 0x2e; }
    else for (char *t = strtok_r(low, "+", &save); t; t = strtok_r(NULL, "+", &save)) {
        while (*t == ' ') t++;
        for (size_t e = strlen(t); e && t[e - 1] == ' ';) t[--e] = 0;
        int k = named(t);
        if (!k || ++count > 6) return false;
        if (k & 0x200) mod |= k & 0xff;
        else { if (k & 0x100) mod |= 2; held[plain++] = (uint8_t)k; }
    }
    if (strlen(text) > 1 && text[n - 1] == '+') return false;
    if (mod_out) { *mod_out = mod; *key_out = held[0]; }
    if (only_look) return true;
    if (mod && plain) { keys(b, mod, 0); wait_ms(b, 2); }
    b->h.keys(b->h.ctx, (uint8_t)mod, held);
    wait_ms(b, KEY_HOLD);
    keys(b, 0, 0);
    return true;
}

static bool caps_off(box *b) {
    int l = b->h.leds ? b->h.leds(b->h.ctx) : -1;
    if (l < 0 || !(l & 2)) return false;
    press(b, 0, 0x39, 120);
    wait_ms(b, 40);
    return true;
}
static void caps_back(box *b, bool was) {
    if (was) { press(b, 0, 0x39, 120); wait_ms(b, 40); }
}

void kvm_let_go(box *b) {
    b->repeat_key = 0;
    b->buttons = 0;
    keys(b, 0, 0);
    b->h.mouse_rel(b->h.ctx, 0, 0, 0, 0);
}

static void end_lease(box *b) {
    b->lease[0] = 0;
    b->sequence = 0;
    kvm_let_go(b);
}

// NULL = this session controls the PC. The lease is never silently renewed.
static const char *lease_bad(box *b, const char *id) {
    if (b->lease[0] && now_ms(b) >= b->lease_until) end_lease(b);
    if (!b->lease[0] || !id || !*id) return "KVM_LEASE_REQUIRED: acquire a fresh control lease";
    if (strcmp(b->lease, id)) return "KVM_TAKEN_OVER: another device controls this PC";
    return NULL;
}

#define LOCKED "KVM_LOCKED: the box is locked; hold the button on its side for 2 seconds to unlock it"
#define NO_USB "KVM_USB_NOT_READY: the PC does not see the box's keyboard; check the USB cable to the PC"

static uint8_t button_of(const cJSON *a) {
    const char *n = str(a, "button", "left");
    return !strcmp(n, "right") ? 2 : !strcmp(n, "middle") ? 4 : 1;
}

static bool point(const cJSON *a, const char *kx, const char *ky, int *x, int *y) {
    int w = num(a, "width", 0), h = num(a, "height", 0), px = num(a, kx, -1), py = num(a, ky, -1);
    if (w <= 0 || h <= 0 || px < 0 || py < 0 || px >= w || py >= h) return false;
    *x = (int)((int64_t)px * 32767 / (w > 1 ? w - 1 : 1));
    *y = (int)((int64_t)py * 32767 / (h > 1 ? h - 1 : 1));
    return true;
}

// Does one action. NULL = done, else the error.
static const char *act(box *b, const cJSON *a) {
    const char *kind = str(a, "kind", "");
    int x, y, x2, y2;
    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(a, "keepRepeat"))) b->repeat_key = 0;
    if (!strcmp(kind, "text")) {
        const char *t = str(a, "text", "");
        size_t n = strlen(t);
        if (n < 1 || n > 256) return "KVM_TEXT_BOUNDS: Text input must be 1-256 bytes.";
        for (size_t i = 0; i < n; i++)
            if (t[i] != '\n' && t[i] != '\t' && ((unsigned char)t[i] < 0x20 || (unsigned char)t[i] > 0x7e))
                return "KVM_TEXT_LAYOUT_UNSUPPORTED: USB text supports US-layout printable ASCII, tab, and newline.";
        bool caps = caps_off(b);
        for (size_t i = 0; i < n; i++) {
            int k = ascii((unsigned char)t[i]);
            if (b->locked) return LOCKED;
            press(b, k & 0x100 ? 2 : 0, k & 0xff, TYPE_HOLD);
            wait_ms(b, TYPE_GAP);
        }
        caps_back(b, caps);
    } else if (!strcmp(kind, "strokes")) {
        const cJSON *list = cJSON_GetObjectItemCaseSensitive(a, "strokes"), *s;
        int n = cJSON_IsArray(list) ? cJSON_GetArraySize(list) : 0;
        bool good = n >= 1 && n <= 64;
        cJSON_ArrayForEach(s, list) { // all of it is looked at first: half a line typed is worse than none
            const cJSON *u = cJSON_GetArrayItem(s, 0), *m = cJSON_GetArrayItem(s, 1);
            good = good && cJSON_IsNumber(u) && cJSON_IsNumber(m) && u->valueint >= 0 && u->valueint <= 0xa4 && m->valueint >= 0 &&
                   m->valueint <= 0xff && (u->valueint || m->valueint);
        }
        if (!good) return "KVM_TEXT_BOUNDS: Send 1-64 keys at a time.";
        bool caps = caps_off(b);
        cJSON_ArrayForEach(s, list) {
            if (b->locked) return LOCKED;
            press(b, cJSON_GetArrayItem(s, 1)->valueint, cJSON_GetArrayItem(s, 0)->valueint, TYPE_HOLD);
            wait_ms(b, TYPE_GAP);
        }
        caps_back(b, caps);
    } else if (!strcmp(kind, "key")) {
        if (!chord(b, str(a, "key", ""), false, NULL, NULL)) return "KVM_KEY_UNSUPPORTED: That key name is not supported.";
    } else if (!strcmp(kind, "key_repeat")) {
        int mod, key;
        const char *name = str(a, "key", "");
        if ((strchr(name, '+') && strcmp(name, "+")) || !chord(b, name, true, &mod, &key) || !key) return "KVM_KEY_UNSUPPORTED: That key name is not supported.";
        b->repeat_mod = (uint8_t)mod;
        b->repeat_key = (uint8_t)key;
        b->repeat_next = now_ms(b);
        b->repeat_until = now_ms(b) + clamp(num(a, "durationMs", 15000), 1000, 120000);
    } else if (!strcmp(kind, "power")) {
        const char *what = str(a, "do", "");
        bool sleep = !strcmp(what, "sleep");
        if ((!sleep && strcmp(what, "off")) || !b->h.power_key || !b->h.power_key(b->h.ctx, sleep))
            return "KVM_ACTION_UNSUPPORTED: That power key is not supported.";
    } else if (!strcmp(kind, "move")) {
        b->h.mouse_rel(b->h.ctx, b->buttons, clamp(num(a, "dx", 0), -127, 127), clamp(num(a, "dy", 0), -127, 127), 0);
    } else if (!strcmp(kind, "wheel")) {
        b->h.mouse_rel(b->h.ctx, b->buttons, 0, 0, clamp(num(a, "delta", 0), -127, 127));
    } else if (!strcmp(kind, "click")) {
        b->h.mouse_rel(b->h.ctx, button_of(a), 0, 0, 0);
        wait_ms(b, KEY_HOLD);
        b->h.mouse_rel(b->h.ctx, b->buttons = 0, 0, 0, 0);
    } else if (!strcmp(kind, "button")) {
        if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(a, "down"))) b->buttons |= button_of(a);
        else b->buttons &= (uint8_t)~button_of(a);
        b->h.mouse_rel(b->h.ctx, b->buttons, 0, 0, 0);
    } else if (!strcmp(kind, "tap")) {
        if (!point(a, "x", "y", &x, &y)) return "KVM_COORDINATES_INVALID: Tap coordinates are outside the captured frame.";
        b->h.mouse_abs(b->h.ctx, 0, x, y);
        wait_ms(b, 10);
        b->h.mouse_abs(b->h.ctx, button_of(a), x, y);
        wait_ms(b, KEY_HOLD);
        b->h.mouse_abs(b->h.ctx, 0, x, y);
    } else if (!strcmp(kind, "drag")) {
        if (!point(a, "x1", "y1", &x, &y) || !point(a, "x2", "y2", &x2, &y2)) return "KVM_COORDINATES_INVALID: Drag coordinates are outside the captured frame.";
        int steps = clamp(num(a, "durationMs", 250), 32, 2000) / 16;
        b->h.mouse_abs(b->h.ctx, 0, x, y);
        wait_ms(b, 10);
        b->h.mouse_abs(b->h.ctx, 1, x, y);
        for (int i = 1; i <= steps; i++) {
            wait_ms(b, 16);
            b->h.mouse_abs(b->h.ctx, 1, x + (x2 - x) * i / steps, y + (y2 - y) * i / steps);
        }
        b->h.mouse_abs(b->h.ctx, 0, x2, y2);
    } else return "KVM_ACTION_UNSUPPORTED: That input action is not supported.";
    return NULL;
}

// ---- power ----

typedef struct { bool cable; char mac[20]; } power_setup;

static power_setup power_load(box *b) {
    power_setup p = {0};
    char *text = b->h.load(b->h.ctx, "power");
    cJSON *j = text ? cJSON_Parse(text) : NULL;
    p.cable = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(j, "cable"));
    snprintf(p.mac, sizeof p.mac, "%s", str(j, "mac", ""));
    cJSON_Delete(j);
    free(text);
    return p;
}

static bool pc_on(box *b) { return b->h.usb_ready(b->h.ctx) && !b->h.usb_asleep(b->h.ctx); }

static const char *power_on(box *b, const power_setup *p) {
    if (b->h.usb_asleep(b->h.ctx) && b->h.wake && b->h.wake(b->h.ctx)) return NULL;
    if (p->cable) return b->h.power_button(b->h.ctx, 500) ? NULL : "KVM_POWER_CABLE_FAILED: the power cable did not work";
    if (p->mac[0] && b->h.wake_lan) return b->h.wake_lan(b->h.ctx, p->mac) ? NULL : "KVM_POWER_WAKE_FAILED: the wake-up message could not be sent";
    return "KVM_POWER_NO_WAY_ON: the box has no way to turn this PC on";
}
static const char *power_off(box *b, const power_setup *p) {
    if (p->cable) return b->h.power_button(b->h.ctx, 500) ? NULL : "KVM_POWER_CABLE_FAILED: the power cable did not work";
    return b->h.power_key && b->h.power_key(b->h.ctx, false) ? NULL : "KVM_POWER_NO_CABLE: this needs the power cable";
}

static const char *power_do(box *b, const char *what, bool sure) {
    bool on = pc_on(b), is_on = !strcmp(what, "on"), off = !strcmp(what, "off"), again = !strcmp(what, "restart"), force = !strcmp(what, "force_off");
    power_setup p = power_load(b);
    (void)sure; // this board always knows whether the PC's USB is alive
    if (!is_on && !off && !again && !force) return "KVM_POWER_UNKNOWN: use on, off, restart or force_off";
    if (b->power_doing[0]) return "KVM_POWER_BUSY: the box is still busy with the last power action";
    if (b->locked) return LOCKED;
    if (is_on && on) return "KVM_POWER_ALREADY_ON: the PC is already on";
    if ((off || again) && !on) return "KVM_POWER_ALREADY_OFF: the PC is already off or asleep";
    if (force && !p.cable) return "KVM_POWER_NO_CABLE: this needs the power cable";
    if (again && !p.cable && !p.mac[0]) return "KVM_POWER_NO_WAY_ON: the box could turn the PC off but not on again";
    b->power_problem[0] = 0;
    if (is_on) return power_on(b, &p);
    if (force) return b->h.power_button(b->h.ctx, 6000) ? NULL : "KVM_POWER_CABLE_FAILED: the power cable did not work";
    const char *bad = power_off(b, &p);
    if (!bad && again) {
        strcpy(b->power_doing, "restart");
        b->power_step = 0;
        b->power_step_at = now_ms(b) + 90000;
    }
    return bad;
}

// A restart: wait until the PC is off, 5 s rest, then on.
static void power_tick(box *b) {
    if (!b->power_doing[0]) return;
    uint64_t now = now_ms(b);
    if (b->power_step == 0) {
        if (!pc_on(b)) { b->power_step = 1; b->power_step_at = now + 5000; }
        else if (now >= b->power_step_at) {
            snprintf(b->power_problem, sizeof b->power_problem, "KVM_POWER_STILL_ON: the PC did not turn off; it may be asking about open programs");
            b->power_doing[0] = 0;
        }
    } else if (now >= b->power_step_at) {
        power_setup p = power_load(b);
        const char *bad = b->locked ? LOCKED : pc_on(b) ? NULL : power_on(b, &p);
        if (bad) snprintf(b->power_problem, sizeof b->power_problem, "%s", bad);
        b->power_doing[0] = 0;
    }
}

void kvm_tick(box *b) {
    if (b->lease[0] && now_ms(b) >= b->lease_until) end_lease(b); // a lost link lets every key go
    if (b->repeat_key) {
        uint64_t now = now_ms(b);
        if (now >= b->repeat_until || b->locked) b->repeat_key = 0;
        else if (now >= b->repeat_next && b->h.usb_ready(b->h.ctx)) {
            b->repeat_next = now + REPEAT_EVERY;
            press(b, b->repeat_mod, b->repeat_key, KEY_HOLD);
        }
    }
    power_tick(b);
}

// ---- answers ----

static cJSON *status_json(box *b) {
    int w = 0, h = 0;
    bool usb = b->h.usb_ready(b->h.ctx), pic = b->h.picture(b->h.ctx, &w, &h);
    int leds = b->h.leds ? b->h.leds(b->h.ctx) : -1;
    uint64_t now = now_ms(b);
    cJSON *j = cJSON_CreateObject(), *in = cJSON_AddObjectToObject(j, "input"), *cap = cJSON_AddObjectToObject(j, "capture");
    cJSON_AddBoolToObject(j, "ok", true);
    cJSON_AddStringToObject(j, "target", "physical-pc");
    cJSON_AddStringToObject(j, "protocol", "yaver-kvm/1");
    cJSON_AddBoolToObject(j, "ready", pic && usb);
    cJSON_AddBoolToObject(j, "controlReady", pic && usb && !b->locked);
    cJSON_AddBoolToObject(j, "locked", b->locked);
    cJSON_AddBoolToObject(in, "ok", true);
    cJSON_AddStringToObject(in, "protocol", "yaver-kvm/1");
    cJSON_AddStringToObject(in, "version", b->c.version);
    cJSON_AddStringToObject(in, "pairingState", "paired"); // the keyboard is part of the board
    cJSON_AddBoolToObject(in, "usbReady", usb);
    cJSON_AddBoolToObject(in, "armed", !b->locked);
    if (b->h.usb_asleep(b->h.ctx)) cJSON_AddBoolToObject(in, "asleep", true);
    if (leds >= 0) cJSON_AddBoolToObject(in, "capsLock", (leds & 2) != 0);
    bool lease = b->lease[0] && now < b->lease_until;
    cJSON_AddBoolToObject(in, "leaseActive", lease);
    if (lease) cJSON_AddNumberToObject(in, "leaseRemainingMs", (double)(b->lease_until - now));
    cJSON_AddStringToObject(cap, "state", pic ? "ready" : "not_found");
    cJSON_AddBoolToObject(cap, "running", pic);
    cJSON_AddBoolToObject(cap, "freshFrame", pic);
    cJSON_AddItemToObject(cap, "devices", cJSON_CreateArray());
    return j;
}

static cJSON *fine(void) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "ok", true);
    return j;
}

static void fail(box_reply *r, int status, const char *error, const char *fixed) {
    char code[48];
    snprintf(code, sizeof code, "%.*s", (int)strcspn(error, ":"), error);
    say_error(r, status, fixed ? fixed : code, error);
}

static void route(box *b, const caller *who, const char *method, const char *path, const cJSON *in, box_reply *r) {
    bool post = !strcmp(method, "POST"), get = !strcmp(method, "GET");
    const char *session = str(in, "sessionId", ""), *bad = NULL;
    if (!strcmp(path, "/kvm/status") && get) { say(r, 200, status_json(b)); return; }
    if (!strcmp(path, "/kvm/session/open") && post) {
        if (b->locked) bad = LOCKED;
        else if (!b->h.usb_ready(b->h.ctx)) bad = NO_USB;
        if (bad) { fail(r, 409, bad, "KVM_SESSION_REFUSED"); return; }
        end_lease(b); // what the last one held is let go
        uint8_t raw[16];
        b->h.random(b->h.ctx, raw, sizeof raw);
        strcpy(b->lease, "kvm-");
        for (int i = 0; i < 16; i++) snprintf(b->lease + 4 + 2 * i, 3, "%02x", raw[i]);
        b->lease_until = now_ms(b) + BOX_LEASE_MS;
        cJSON *j = fine();
        cJSON_AddStringToObject(j, "sessionId", b->lease);
        cJSON_AddNumberToObject(j, "expiresInMs", BOX_LEASE_MS);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/session/heartbeat") && post) {
        if ((bad = lease_bad(b, session))) { fail(r, 409, bad, NULL); return; }
        b->lease_until = now_ms(b) + BOX_LEASE_MS;
        say(r, 200, fine());
    } else if ((!strcmp(path, "/kvm/session/close") || !strcmp(path, "/kvm/release-all")) && post) {
        end_lease(b);
        say(r, 200, fine());
    } else if (!strcmp(path, "/kvm/action") && post) {
        bad = b->locked ? LOCKED : lease_bad(b, session);
        if (!bad && !b->h.usb_ready(b->h.ctx)) bad = NO_USB;
        if (!bad) { b->sequence++; bad = act(b, in); b->lease_until = now_ms(b) + BOX_LEASE_MS; }
        if (bad) { fail(r, 409, bad, "KVM_ACTION_REFUSED"); return; }
        cJSON *j = fine();
        cJSON_AddNumberToObject(j, "sequence", b->sequence);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/view") && post) {
        int w = 0, h = 0;
        if (b->locked) { fail(r, 503, LOCKED, NULL); return; }
        if (!b->h.picture(b->h.ctx, &w, &h)) { fail(r, 503, "KVM_CAPTURE_NO_FRAME: no picture comes from the PC; is it on, and is its HDMI cable in the box?", NULL); return; }
        cJSON *j = fine();
        cJSON_AddNumberToObject(j, "width", w);
        cJSON_AddNumberToObject(j, "height", h);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/live") && post) {
        char err[120] = "";
        const char *offer = str(in, "offer", "");
        if (b->locked) { fail(r, 503, LOCKED, NULL); return; }
        char *answer = b->h.live && *offer ? b->h.live(b->h.ctx, offer, who->share, err, sizeof err) : NULL;
        if (!answer) {
            char text[160];
            snprintf(text, sizeof text, "KVM_LIVE_FAILED: %s", err[0] ? err : "no live picture now");
            fail(r, 503, text, NULL);
            return;
        }
        cJSON *j = fine();
        cJSON_AddStringToObject(j, "answer", answer);
        free(answer);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/ice") && get) {
        cJSON *j = fine();
        cJSON_AddItemToObject(j, "iceServers", cJSON_CreateArray());
        cJSON_AddBoolToObject(j, "relay", false);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/power") && get) {
        power_setup p = power_load(b);
        bool asleep = b->h.usb_asleep(b->h.ctx), back = p.cable || p.mac[0];
        cJSON *j = cJSON_CreateObject();
        cJSON_AddStringToObject(j, "pc", pc_on(b) ? "on" : "off");
        cJSON_AddBoolToObject(j, "cable", p.cable);
        if (p.mac[0]) cJSON_AddStringToObject(j, "mac", p.mac);
        cJSON_AddBoolToObject(j, "canOn", back || asleep);
        cJSON_AddBoolToObject(j, "canForce", p.cable);
        cJSON_AddBoolToObject(j, "canRestart", back);
        if (b->power_doing[0]) cJSON_AddStringToObject(j, "doing", b->power_doing);
        if (b->power_problem[0]) cJSON_AddStringToObject(j, "problem", b->power_problem);
        say(r, 200, j);
    } else if (!strcmp(path, "/kvm/power") && post) {
        bad = power_do(b, str(in, "do", ""), cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(in, "sure")));
        if (bad) fail(r, 409, bad, NULL);
        else say(r, 200, fine());
    } else if (!strcmp(path, "/kvm/power/setup") && post) {
        const char *mac = str(in, "mac", "");
        unsigned m[6];
        char tail, clean[20] = "";
        if (*mac) {
            if (sscanf(mac, "%2x:%2x:%2x:%2x:%2x:%2x%c", m, m + 1, m + 2, m + 3, m + 4, m + 5, &tail) != 6) {
                fail(r, 400, "KVM_POWER_BAD_ADDRESS: a network address looks like 01:23:45:67:89:ab", NULL);
                return;
            }
            snprintf(clean, sizeof clean, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
        }
        cJSON *j = cJSON_CreateObject();
        cJSON_AddBoolToObject(j, "cable", cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(in, "cable")));
        cJSON_AddStringToObject(j, "mac", clean);
        char *text = cJSON_PrintUnformatted(j);
        cJSON_Delete(j);
        bool kept = text && b->h.save(b->h.ctx, "power", text);
        free(text);
        if (kept) say(r, 200, fine());
        else fail(r, 500, "KVM_POWER_NOT_SAVED: the box could not keep this setting", NULL);
    } else say_error(r, 404, "BOX_NOT_ON_THIS_BOARD", "this box does not have this yet");
}

void kvm_route(box *b, const caller *who, const char *method, const char *path, const uint8_t *body, size_t len, box_reply *r) {
    cJSON *in = len ? cJSON_ParseWithLength((const char *)body, len) : NULL;
    if (!strcmp(path, "/kvm/action") && !cJSON_IsObject(in)) { cJSON_Delete(in); say_error(r, 400, "KVM_BAD_JSON", "invalid json body"); return; }
    bool slow = strcmp(path, "/kvm/live") != 0;  // an offer may take seconds and touches no key
    if (slow) take(b, 1);
    route(b, who, method, path, in, r);
    if (slow) give(b, 1);
    cJSON_Delete(in);
}

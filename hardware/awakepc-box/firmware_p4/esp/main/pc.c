// The PC side: keyboard, mouse, power button, picture. ESP-KVM's parts do the work.
#include "app.h"
#include "capture.h"
#include "ethernet.h"
#include "kvm_display.h"
#include "kvm_settings.h"
#include "kvm_webrtc.h"
#include "usb_hid.h"
#include "esp_log.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <sodium.h>
#include <stdlib.h>
#include <string.h>

static const char *TAG = "pc";
static bool usb_started;
static int seen_leds = -1;

bool pc_usb_started(void) { return usb_started; }
bool pc_bridge_found(void) { return capture_bridge() != NULL; }

static bool usb_ready(void *c) { (void)c; return usb_started && usb_hid_ready(); }
static bool usb_asleep(void *c) { (void)c; return usb_started && usb_hid_target_suspended(); }
static void on_leds(uint8_t leds, void *u) { (void)u; seen_leds = leds; }
static int leds(void *c) { (void)c; return seen_leds; }
static bool keys(void *c, uint8_t mod, const uint8_t k[6]) {
    if (!usb_ready(c)) return false;
    usb_hid_keyboard(mod, k);
    return true;
}
static bool mouse_rel(void *c, uint8_t b, int dx, int dy, int wheel) {
    if (!usb_ready(c)) return false;
    usb_hid_mouse_rel(b, dx, dy, wheel, 0);
    return true;
}
static bool mouse_abs(void *c, uint8_t b, int x, int y) {
    if (!usb_ready(c)) return false;
    usb_hid_mouse_abs(b, x, y, 0, 0);
    return true;
}
// USB wakes a sleeping PC on the first report (remote wake-up).
static bool wake(void *c) {
    static const uint8_t none[6];
    if (!usb_asleep(c)) return false;
    usb_hid_keyboard(2, none); // Shift alone writes nothing
    vTaskDelay(pdMS_TO_TICKS(60));
    usb_hid_keyboard(0, none);
    return true;
}
static bool power_button(void *c, int ms) {
    (void)c;
    gpio_set_level(CONFIG_KVM_ATX_PWR_GPIO, 1);
    vTaskDelay(pdMS_TO_TICKS(ms));
    return gpio_set_level(CONFIG_KVM_ATX_PWR_GPIO, 0) == ESP_OK;
}
static bool wake_lan(void *c, const char *mac) { (void)c; return kvm_wol_send(mac) == ESP_OK; }

static bool picture(void *c, int *w, int *h) {
    (void)c;
    kvm_video_status_t s;
    capture_status_get(&s);
    *w = s.hres;
    *h = s.vres;
    return s.signal;
}
static bool jpeg(void *c, uint8_t **out, size_t *len) { (void)c; return capture_snapshot_jpeg(out, len, 3000) == ESP_OK; }

// Live video. Each viewer has a key made of the share it belongs to, so that
// ending a share, locking the box or a take-over ends exactly those viewers.
#define VIEWERS 4
static struct { bool used; uint32_t id; uint8_t owner[32]; char share[65]; } viewers[VIEWERS];
static portMUX_TYPE viewers_lock = portMUX_INITIALIZER_UNLOCKED;

static bool viewer_alive(const uint8_t owner[32]) {
    bool found = false;
    taskENTER_CRITICAL(&viewers_lock);
    for (int i = 0; i < VIEWERS; i++) found |= viewers[i].used && !memcmp(viewers[i].owner, owner, 32);
    taskEXIT_CRITICAL(&viewers_lock);
    return found;
}
static char *live(void *c, const char *offer, const char *share, char *err, size_t errlen) {
    (void)c;
    char *answer = NULL;
    int status = 500, at = -1;
    uint32_t id = 0;
    uint8_t owner[32];
    randombytes_buf(owner, 32);
    if (!kvm_webrtc_count()) { taskENTER_CRITICAL(&viewers_lock); memset(viewers, 0, sizeof viewers); taskEXIT_CRITICAL(&viewers_lock); }
    taskENTER_CRITICAL(&viewers_lock);
    for (int i = 0; i < VIEWERS && at < 0; i++) if (!viewers[i].used) at = i;
    if (at >= 0) {
        viewers[at].used = true;
        memcpy(viewers[at].owner, owner, 32);
        strlcpy(viewers[at].share, share ? share : "", sizeof viewers[at].share);
    }
    taskEXIT_CRITICAL(&viewers_lock);
    if (at < 0) { strlcpy(err, "too many people are watching", errlen); return NULL; }
    if (kvm_webrtc_offer(offer, owner, &answer, &id, &status, err, errlen) != ESP_OK) {
        viewers[at].used = false;
        return NULL;
    }
    viewers[at].id = id;
    return answer;
}
static void end_live(void *c, const char *share) {
    (void)c;
    for (int i = 0; i < VIEWERS; i++) {
        if (!viewers[i].used || (*share && strcmp(share, viewers[i].share))) continue;
        uint32_t id = viewers[i].id;
        uint8_t owner[32];
        memcpy(owner, viewers[i].owner, 32);
        viewers[i].used = false; // viewer_alive() says no from here on, also if the next line finds nothing
        kvm_webrtc_close(id, owner);
    }
}

static void screen_size(uint16_t *w, uint16_t *h) {
    int a = 0, b = 0;
    bool on = picture(NULL, &a, &b);
    *w = on ? a : 0;
    *h = on ? b : 0;
}

void pc_start(box_hal *h) {
    // The transistor that presses the PC's power button is off from the first moment.
    gpio_set_level(CONFIG_KVM_ATX_PWR_GPIO, 0);
    gpio_set_direction(CONFIG_KVM_ATX_PWR_GPIO, GPIO_MODE_OUTPUT);
    h->usb_ready = usb_ready; h->usb_asleep = usb_asleep; h->leds = leds; h->keys = keys;
    h->mouse_rel = mouse_rel; h->mouse_abs = mouse_abs; h->wake = wake; h->power_button = power_button;
    h->wake_lan = wake_lan; h->picture = picture; h->jpeg = jpeg; h->live = live; h->end_live = end_live;
    if (kvm_webrtc_init(viewer_alive) != ESP_OK) ESP_LOGW(TAG, "live video did not start; single pictures still work");
    usb_hid_set_screen_fn(screen_size);
    usb_hid_set_led_callback(on_leds, NULL);
    esp_err_t e = usb_hid_init();
    usb_started = e == ESP_OK;
    if (e != ESP_OK) ESP_LOGE(TAG, "USB keyboard: %s", esp_err_to_name(e));
    capture_start();
}

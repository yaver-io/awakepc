/*
 * SPDX-FileCopyrightText: 2026 Evgenij Spitsyn and ESP-KVM contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Changed for the AwakePC box: the start-up order follows ESP-KVM's main.c;
 * its web console, VNC, MQTT, VPN and update server are not started.
 */
#include "app.h"
#include "capture.h"
#include "kvm_caps.h"
#include "kvm_display.h"
#include "kvm_log.h"
#include "kvm_media.h"
#include "kvm_settings.h"
#include "kvm_thermal.h"
#include "video_frame.h"
#include "wifi.h"
#include "driver/gpio.h"
#include "esp_console.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include <cJSON.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

void server_run(void);

box *the_box;
box_config the_config;
box_hal the_hal;
static const char *TAG = "box";
static nvs_handle_t nvs;
static SemaphoreHandle_t locks[2];

char *store_load(void *c, const char *key) {
    (void)c;
    size_t n = 0;
    if (nvs_get_str(nvs, key, NULL, &n) != ESP_OK) return NULL;
    char *t = malloc(n);
    if (t && nvs_get_str(nvs, key, t, &n) != ESP_OK) { free(t); t = NULL; }
    return t;
}
bool store_save(void *c, const char *key, const char *text) {
    (void)c;
    esp_err_t e = text ? nvs_set_str(nvs, key, text) : nvs_erase_key(nvs, key);
    return (e == ESP_OK || (!text && e == ESP_ERR_NVS_NOT_FOUND)) && nvs_commit(nvs) == ESP_OK;
}
char *store_string(const char *key, const char *part) {
    char *t = store_load(NULL, key);
    cJSON *j = t ? cJSON_Parse(t) : NULL;
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(j, part);
    char *out = strdup(cJSON_IsString(v) ? v->valuestring : "");
    cJSON_Delete(j);
    free(t);
    return out;
}

static uint64_t ms(void *c) { (void)c; return esp_timer_get_time() / 1000; }
static int64_t unix_time(void *c) { (void)c; time_t t = time(NULL); return t > 1767225600 ? t : 0; } // 0 until the clock was set
static void rnd(void *c, uint8_t *o, size_t n) { (void)c; randombytes_buf(o, n); }
static void slp(void *c, int n) { (void)c; vTaskDelay(pdMS_TO_TICKS(n) ? pdMS_TO_TICKS(n) : 1); }
static void lock(void *c, int which, bool t) { (void)c; if (t) xSemaphoreTake(locks[which], portMAX_DELAY); else xSemaphoreGive(locks[which]); }

// The box's own keys are made once, on the box, and never leave it.
static void identity(void) {
    uint8_t keys[64]; // X25519 secret, Ed25519 seed
    uint8_t pub[32];
    size_t n = sizeof keys;
    if (nvs_get_blob(nvs, "keys", keys, &n) != ESP_OK || n != sizeof keys) {
        randombytes_buf(keys, sizeof keys);
        ESP_ERROR_CHECK(nvs_set_blob(nvs, "keys", keys, sizeof keys));
        ESP_ERROR_CHECK(nvs_commit(nvs));
    }
    memcpy(the_config.secret, keys, 32);
    crypto_sign_seed_keypair(pub, the_config.sign_secret, keys + 32);
    uint8_t h[32];
    crypto_hash_sha256(h, pub, 32);
    sodium_bin2hex(the_config.id, 33, h, 16); // also the first part of the box's address, so 32 letters a-f0-9
    snprintf(the_config.name, sizeof the_config.name, "AwakePC %.4s", the_config.id);
    snprintf(the_config.version, sizeof the_config.version, "0.%d.0", FW_VERSION);
    snprintf(the_config.pair_code, sizeof the_config.pair_code, "%06lu", (unsigned long)randombytes_uniform(1000000));
    for (int i = 0; i < 2; i++) { // who signs the tickets for the way from outside; none = that way stays shut
        char *t = store_string("remote", i ? "signInKey2" : "signInKey");
        size_t len = 0;
        uint8_t *k = box_unb64(t, strlen(t), &len, true);
        if (k && len == 32) memcpy(the_config.signin_keys[the_config.signin_count++], k, 32);
        free(k); free(t);
    }
    sodium_memzero(keys, sizeof keys);
}

// ---- service cable: settings that have no other way in yet ----
static int cmd_wifi(int n, char **a) {
    if (n < 2) { puts("wifi NAME [PASSWORD]   or: wifi off"); return 1; }
    bool off = n == 2 && !strcmp(a[1], "off");
    if (!off) { kvm_setting_set_str("wifi_ssid", a[1]); kvm_setting_set_str("wifi_pass", n > 2 ? a[2] : ""); }
    kvm_setting_set_int("net_mode", off ? KVM_NET_ETHERNET : KVM_NET_AUTO);
    puts("saved; starting again");
    esp_restart();
}
static int cmd_set(int n, char **a) {
    static const char *known[] = {"coordinationUrl", "signInKey", "signInKey2", "updateUrl", "updateKey"};
    for (size_t i = 0; n == 3 && i < sizeof known / sizeof *known; i++) {
        if (strcmp(known[i], a[1])) continue;
        char *t = store_load(NULL, "remote");
        cJSON *j = t ? cJSON_Parse(t) : NULL;
        if (!j) j = cJSON_CreateObject();
        cJSON_DeleteItemFromObject(j, a[1]);
        cJSON_AddStringToObject(j, a[1], a[2]);
        char *out = cJSON_PrintUnformatted(j);
        bool ok = out && store_save(NULL, "remote", out);
        free(t); free(out);
        cJSON_Delete(j);
        puts(ok ? "saved; it counts from the next start" : "NOT saved");
        return !ok;
    }
    puts("set coordinationUrl|signInKey|signInKey2|updateUrl|updateKey VALUE");
    return 1;
}
static int cmd_status(int n, char **a) {
    (void)n; (void)a;
    char ip[20];
    int w, h;
    net_lan_ip(ip, sizeof ip);
    bool pic = the_hal.picture(NULL, &w, &h);
    printf("id %s\nowner %s\nlocked %s\naddress %s\nserver line %s\nUSB to the PC %s\npicture %s %dx%d, picture chip %s\n", the_config.id,
           box_claimed(the_box) ? "yes" : "no", box_locked(the_box) ? "yes" : "no", *ip ? ip : "none", server_heard() ? "was up" : "never up",
           the_hal.usb_ready(NULL) ? "ready" : "not connected", pic ? "yes" : "no", w, h, pc_bridge_found() ? "found" : "NOT found");
    return 0;
}
static void console(void) {
    esp_console_repl_t *repl = NULL;
    esp_console_repl_config_t rc = ESP_CONSOLE_REPL_CONFIG_DEFAULT();
    esp_console_dev_uart_config_t uc = ESP_CONSOLE_DEV_UART_CONFIG_DEFAULT();
    rc.prompt = "awakepc>";
    if (esp_console_new_repl_uart(&uc, &rc, &repl) != ESP_OK) return;
    const esp_console_cmd_t cmds[] = {{.command = "status", .help = "what works", .func = cmd_status},
                                      {.command = "wifi", .help = "wifi NAME PASSWORD", .func = cmd_wifi},
                                      {.command = "set", .help = "server addresses and keys", .func = cmd_set}};
    for (int i = 0; i < 3; i++) esp_console_cmd_register(&cmds[i]);
    esp_console_start_repl(repl);
}

void app_main(void) {
    kvm_log_init();
    printf("\nPRODUCT=%s REV=%d FW=%d\n", PRODUCT, BOARD_REV, FW_VERSION);
    gpio_set_level(PIN_LED_GREEN, 0);
    gpio_set_level(PIN_LED_RED, 1);
    gpio_set_direction(PIN_LED_GREEN, GPIO_MODE_OUTPUT);
    gpio_set_direction(PIN_LED_RED, GPIO_MODE_OUTPUT);
    gpio_config_t in = {.pin_bit_mask = 1ULL << PIN_LOCK, .mode = GPIO_MODE_INPUT, .pull_up_en = true};
    gpio_config(&in);

    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { ESP_ERROR_CHECK(nvs_flash_erase()); e = nvs_flash_init(); }
    ESP_ERROR_CHECK(e);
    ESP_ERROR_CHECK(nvs_open("awakepc", NVS_READWRITE, &nvs));
    ESP_ERROR_CHECK(kvm_settings_init());
    kvm_caps_init();
    kvm_thermal_init();
    locks[0] = xSemaphoreCreateMutex();
    locks[1] = xSemaphoreCreateMutex();
    if (sodium_init() < 0) abort();
    identity();

    (void)capture_i2c_bus_init();
    capture_reserve_early(); // before the network: the H.264 encoder needs one large block
    kvm_display_init();
    ESP_ERROR_CHECK(kvm_media_init());
    video_frame_store_init();

    the_hal = (box_hal){.ms = ms, .unix_time = unix_time, .random = rnd, .sleep = slp, .lock = lock, .load = store_load, .save = store_save};
    server_start(&the_hal);
    update_start(&the_hal);
    net_start(&the_hal);
    pc_start(&the_hal);
    esp_sntp_config_t clock = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    esp_netif_sntp_init(&clock);
    the_box = box_new(&the_hal, &the_config);
    if (!the_box) abort();
    server_run();
    console();
    ESP_LOGI(TAG, "ready, id %s", the_config.id);

    bool shown = false;
    for (uint32_t i = 0;; i++) { // the lock button and the key lease: every 50 ms
        box_tick(the_box, !gpio_get_level(PIN_LOCK));
        bool locked = box_locked(the_box);
        gpio_set_level(PIN_LED_RED, locked);
        gpio_set_level(PIN_LED_GREEN, !locked && (server_heard() || i % 20 < 10));
        if (!box_claimed(the_box) != shown) {
            shown = !shown;
            if (shown) { kvm_display_notice("ADD BOX", the_config.pair_code, -1, 0); printf("pairing code %s\n", the_config.pair_code); }
            else kvm_display_notice_clear();
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

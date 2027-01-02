// Updates: our own signed image into the other slot, one trial start, back if
// the box does not get well. core/box_update.c and update_trial() decide.
#include "app.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <sodium.h>
#include <stdlib.h>
#include <string.h>

static const char *TAG = "update";
static volatile bool busy;

static const esp_partition_t *slot(int s) {
    return esp_partition_find_first(ESP_PARTITION_TYPE_APP, s ? ESP_PARTITION_SUBTYPE_APP_OTA_1 : ESP_PARTITION_SUBTYPE_APP_OTA_0, NULL);
}
static int running(void *c) { (void)c; return esp_ota_get_running_partition()->subtype == ESP_PARTITION_SUBTYPE_APP_OTA_1; }
static bool erase(void *c, int s) {
    (void)c;
    const esp_partition_t *p = slot(s);
    for (size_t at = 0; at < p->size; at += 0x40000) { // in parts, so that the picture and the keyboard keep going
        if (esp_partition_erase_range(p, at, p->size - at < 0x40000 ? p->size - at : 0x40000) != ESP_OK) return false;
        vTaskDelay(1);
    }
    return true;
}
static bool write_(void *c, int s, size_t at, const uint8_t *d, size_t n) { (void)c; return esp_partition_write(slot(s), at, d, n) == ESP_OK; }
static bool read_(void *c, int s, size_t at, uint8_t *d, size_t n) { (void)c; return esp_partition_read(slot(s), at, d, n) == ESP_OK; }
static bool start_next(void *c, int s) { (void)c; return esp_ota_set_boot_partition(slot(s)) == ESP_OK; }

static bool read_full(esp_http_client_handle_t h, uint8_t *out, size_t n) {
    for (size_t at = 0; at < n;) {
        int got = esp_http_client_read(h, (char *)out + at, n - at);
        if (got <= 0) return false;
        at += got;
    }
    return true;
}
static void task(void *arg) {
    (void)arg;
    char *url = store_string("remote", "updateUrl"), *key = store_string("remote", "updateKey");
    update_flash f = {NULL, running, erase, write_, read_, start_next, slot(0)->size};
    box_update u = {.flash = &f, .product = PRODUCT_ID, .rev = BOARD_REV, .version = FW_VERSION};
    size_t n = 0;
    uint8_t *k = box_unb64(key, strlen(key), &n, true), head[UPDATE_HEAD], *buf = malloc(4096);
    bool ok = false;
    if (!strncmp(url, "https://", 8) && k && n == 32 && buf) {
        memcpy(u.key, k, 32);
        esp_http_client_config_t cfg = {.url = url, .crt_bundle_attach = esp_crt_bundle_attach, .timeout_ms = 20000};
        esp_http_client_handle_t h = esp_http_client_init(&cfg);
        if (h && esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200 &&
            read_full(h, head, sizeof head) && update_begin(&u, head)) {
            ok = true;
            for (int got; ok && (got = esp_http_client_read(h, (char *)buf, 4096)) > 0;) ok = update_write(&u, buf, got);
            ok = ok && update_finish(&u);
        }
        if (h) esp_http_client_cleanup(h);
    } else ESP_LOGW(TAG, "no update address or key is set");
    if (!ok) ESP_LOGW(TAG, "not updated: %s", u.problem ? u.problem : "the download did not come");
    update_stop(&u);
    free(url); free(key); free(k); free(buf);
    busy = false;
    if (ok) { ESP_LOGI(TAG, "starting the new program"); vTaskDelay(pdMS_TO_TICKS(500)); esp_restart(); }
    vTaskDelete(NULL);
}
static bool look(void *c) {
    (void)c;
    if (busy) return true;
    busy = true;
    if (xTaskCreate(task, "update", 10240, NULL, 3, NULL) != pdPASS) busy = false;
    return busy;
}

static void trial(void *arg) {
    (void)arg;
    char *had = store_load(NULL, "hadserver");
    for (;;) {
        int r = update_trial(net_any(), server_heard(), pc_bridge_found(), pc_usb_started(), esp_timer_get_time() / 1000, had != NULL);
        if (r > 0) { ESP_LOGI(TAG, "the new program works; kept"); esp_ota_mark_app_valid_cancel_rollback(); break; }
        if (r < 0) { ESP_LOGE(TAG, "the new program did not get well; going back"); esp_ota_mark_app_invalid_rollback_and_reboot(); }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
    free(had);
    vTaskDelete(NULL);
}
void update_start(box_hal *h) {
    h->update = look;
    esp_ota_img_states_t st;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY)
        xTaskCreate(trial, "trial", 4096, NULL, 3, NULL);
}

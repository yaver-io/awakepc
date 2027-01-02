// Which way to the internet: cable, then Wi-Fi, then a mobile stick in J5.
// core/box_net.c decides; this file looks at the networks and sets the route.
#include "app.h"
#include "ethernet.h"
#include "wifi.h"
#include "kvm_settings.h"
#include "iot_eth.h"
#include "iot_eth_netif_glue.h"
#include "iot_usbh_ecm.h"
#include "usb/usb_host.h"
#include "esp_check.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <cJSON.h>
#include <stdio.h>
#include <string.h>

static const char *TAG = "net";
static box_net net;
static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static const char *KEY[NET_COUNT] = {"ETH_DEF", "WIFI_STA_DEF", "LTE"};
static const char *NAME[NET_COUNT + 1] = {"cable", "wifi", "mobile", "none"};

net_kind net_now(void) { return net.used; }

static bool address(net_kind k, char *out, size_t n) {
    esp_netif_t *f = esp_netif_get_handle_from_ifkey(KEY[k]);
    esp_netif_ip_info_t ip;
    if (!f || !esp_netif_is_netif_up(f) || esp_netif_get_ip_info(f, &ip) != ESP_OK || !ip.ip.addr) return false;
    if (out) snprintf(out, n, IPSTR, IP2STR(&ip.ip));
    return true;
}
bool net_any(void) { return address(NET_ETH, NULL, 0) || address(NET_WIFI, NULL, 0) || address(NET_LTE, NULL, 0); }
void net_lan_ip(char *out, size_t n) { if (!address(NET_ETH, out, n) && !address(NET_WIFI, out, n)) strlcpy(out, "", n); }

static char *network(void *c) {
    (void)c;
    cJSON *j = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(j, "addresses");
    cJSON_AddBoolToObject(j, "ok", true);
    cJSON_AddStringToObject(j, "using", NAME[net.used]);
    for (net_kind k = NET_ETH; k <= NET_WIFI; k++) { // the mobile network's address is of no use to a phone
        char ip[20], text[32];
        if (!address(k, ip, sizeof ip)) continue;
        snprintf(text, sizeof text, "%s:%d", ip, BOX_PORT);
        cJSON_AddItemToArray(a, cJSON_CreateString(text));
    }
    cJSON_AddBoolToObject(j, "mobileOn", net.lte_on);
    char *t = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    return t;
}

// ---- the mobile stick: a certified USB modem that shows itself as a network card (CDC-ECM) ----
static void usb_events(void *arg) {
    (void)arg;
    for (;;) {
        uint32_t flags;
        usb_host_lib_handle_events(portMAX_DELAY, &flags);
        if (flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) usb_host_device_free_all();
    }
}
static esp_err_t lte_start(void) {
    // BIT1 = the full-speed port (J5). The high-speed port is the PC's keyboard.
    usb_host_config_t host = {.intr_flags = ESP_INTR_FLAG_LEVEL1, .peripheral_map = BIT1};
    ESP_RETURN_ON_ERROR(usb_host_install(&host), TAG, "USB host");
    xTaskCreate(usb_events, "usb_host", 4096, NULL, 5, NULL);
    usbh_cdc_driver_config_t cdc = {.task_stack_size = 4096, .task_priority = 5, .task_coreid = 0, .skip_init_usb_host_driver = true};
    ESP_RETURN_ON_ERROR(usbh_cdc_driver_install(&cdc), TAG, "CDC");
    static const usb_device_match_id_t any[] = {{.match_flags = USB_DEVICE_ID_MATCH_VID_PID, .idVendor = USB_DEVICE_VENDOR_ANY, .idProduct = USB_DEVICE_PRODUCT_ANY}, {0}};
    iot_usbh_ecm_config_t ecm = {.match_id_list = any};
    iot_eth_driver_t *driver = NULL;
    ESP_RETURN_ON_ERROR(iot_eth_new_usb_ecm(&ecm, &driver), TAG, "ECM");
    iot_eth_config_t cfg = {.driver = driver};
    iot_eth_handle_t eth = NULL;
    ESP_RETURN_ON_ERROR(iot_eth_install(&cfg, &eth), TAG, "eth");
    esp_netif_inherent_config_t base = ESP_NETIF_INHERENT_DEFAULT_ETH();
    base.if_key = KEY[NET_LTE];
    base.if_desc = "mobile";
    base.route_prio = 5; // below the cable (50) and Wi-Fi (20)
    esp_netif_config_t nc = {.base = &base, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH};
    esp_netif_t *f = esp_netif_new(&nc);
    iot_eth_netif_glue_handle_t glue = iot_eth_new_netif_glue(eth);
    if (!f || !glue) return ESP_ERR_NO_MEM;
    ESP_RETURN_ON_ERROR(esp_netif_attach(f, glue), TAG, "netif");
    return iot_eth_start(eth);
}

static void task(void *arg) {
    (void)arg;
    uint64_t looked = 0;
    for (;;) {
        uint64_t now = esp_timer_get_time() / 1000;
        if (!looked || now - looked >= 15000) {
            looked = now;
            for (net_kind k = NET_ETH; k < NET_COUNT; k++) {
                bool has = address(k, NULL, 0);
                // Before there is an owner there is no server to ask; an address is enough then.
                int r = has ? server_reach(KEY[k]) : 0;
                taskENTER_CRITICAL(&lock);
                net_set(&net, k, has, r == 1, esp_timer_get_time() / 1000);
                taskEXIT_CRITICAL(&lock);
            }
        }
        taskENTER_CRITICAL(&lock);
        bool changed = net_tick(&net, esp_timer_get_time() / 1000);
        taskEXIT_CRITICAL(&lock);
        gpio_set_level(PIN_LTE_ON, net.lte_on);
        if (changed) {
            ESP_LOGI(TAG, "using %s", NAME[net.used]);
            esp_netif_t *f = net.used < NET_COUNT ? esp_netif_get_handle_from_ifkey(KEY[net.used]) : NULL;
            if (f) esp_netif_set_default_netif(f);
            extern void server_network_changed(void);
            server_network_changed();
        }
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}

void net_start(box_hal *h) {
    h->network = network;
    net_init(&net);
    gpio_set_level(PIN_LTE_ON, 0);
    gpio_set_direction(PIN_LTE_ON, GPIO_MODE_OUTPUT);
    if (ethernet_init() != ESP_OK) ESP_LOGE(TAG, "the network port did not start");
    if (kvm_setting_int("net_mode") == KVM_NET_AUTO && kvm_wifi_init() != ESP_OK) ESP_LOGE(TAG, "Wi-Fi did not start");
    esp_err_t e = lte_start();
    if (e != ESP_OK) ESP_LOGE(TAG, "mobile stick port: %s", esp_err_to_name(e));
    xTaskCreate(task, "net", 8192, NULL, 4, NULL);
}

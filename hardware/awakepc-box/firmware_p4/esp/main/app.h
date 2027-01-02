// The P4 side of the box: what ../../core asks of the chip.
#pragma once
#include "box.h"
#include "esp_err.h"

#define PRODUCT "AWAKEPC"
#define PRODUCT_ID "awakepc" // in an update's head
#define BOARD_REV 1

enum { PIN_LOCK = 1, PIN_LED_GREEN = 2, PIN_LED_RED = 3, PIN_LTE_ON = 30 };

extern box *the_box;
extern box_config the_config;
extern box_hal the_hal;

char *store_load(void *ctx, const char *key);              // malloc or NULL
bool store_save(void *ctx, const char *key, const char *text);
char *store_string(const char *key, const char *part);     // one text of a stored JSON object; malloc, never NULL

void pc_start(box_hal *h);                                 // pc.c: keyboard, mouse, power, picture
bool pc_usb_started(void);
bool pc_bridge_found(void);

void net_start(box_hal *h);                                // net.c: cable, Wi-Fi, mobile internet
bool net_any(void);
net_kind net_now(void);
void net_lan_ip(char *out, size_t n);

void server_start(box_hal *h);                             // server.c: LAN port, relay, questions to the server
bool server_heard(void);
int server_reach(const char *ifkey);                       // 1 if our server answers over this network
char *server_base(void);                                   // malloc; "" when the box has no owner yet

void update_start(box_hal *h);                             // update.c

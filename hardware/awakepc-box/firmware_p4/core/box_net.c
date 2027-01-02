// Cable before Wi-Fi before mobile internet. Mobile internet costs money, so the
// modem is powered only when the others do not reach our server.
#include "box.h"
#include <string.h>

enum { STAY = 10000, LTE_AFTER = 15000, LTE_OFF_AFTER = 60000 };

void net_init(box_net *n) { memset(n, 0, sizeof *n); n->used = NET_NONE; }

void net_set(box_net *n, net_kind k, bool address, bool works, uint64_t now) {
    works = works && address;
    if (works && !n->works[k]) n->works_since[k] = now;
    n->address[k] = address;
    n->works[k] = works;
}

bool net_tick(box_net *n, uint64_t now) {
    net_kind before = n->used;
    bool home = n->works[NET_ETH] || n->works[NET_WIFI];
    // The first that works. A better one that came back must work for 10 s first,
    // so a loose cable does not throw everybody out again and again.
    if (n->used != NET_NONE && !n->works[n->used]) n->used = NET_NONE;
    for (int k = 0; k < (int)n->used && k < NET_COUNT; k++)
        if (n->works[k] && (n->used == NET_NONE || now - n->works_since[k] >= STAY)) { n->used = (net_kind)k; break; }
    if (home) {
        n->worse_since = 0;
        if (!n->better_since) n->better_since = now + 1;
        if (n->lte_on && n->used != NET_LTE && now + 1 - n->better_since >= LTE_OFF_AFTER) { n->lte_on = false; net_set(n, NET_LTE, false, false, now); }
    } else {
        n->better_since = 0;
        if (!n->worse_since) n->worse_since = now + 1;
        if (!n->lte_on && now + 1 - n->worse_since >= LTE_AFTER) n->lte_on = true;
    }
    return n->used != before;
}

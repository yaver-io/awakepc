# AwakePC Box: our own board (plan, 26.12.2026)

One board with the video capture, the main chip, the modem and the battery charger on it. No Raspberry Pi, no USB
capture card, no separate USB stick. **Nothing is drawn, ordered or measured yet.**

## Main chip: Rockchip RV1126B

| | RV1106G3 (small KVM boxes use it) | RV1126B |
|---|---|---|
| Processor | one 32-bit core | four 64-bit cores |
| Memory | 256 MB inside the chip | separate, 1 to 4 GB |
| USB | "Host/Device" in the maker's table; whether both work together is not stated | one dual-role port **and** one host port |
| Network | 10/100 | gigabit with an outside chip, or 10/100 built in |
| Systems offered on modules | Buildroot (small Linux) | Debian 12, Ubuntu, Buildroot |

The box must be a keyboard for the PC and run a modem at the same time, so it needs two USB roles at once. The RV1126B
has two separate ports. It is also 64-bit with room for Debian, so our present arm64 program and NetworkManager set-up
should carry over. **Check on a bought board first:** both USB roles together, and the program itself.

## Blocks

| Block | Choice | Note |
|---|---|---|
| Main chip | RV1126B **module soldered flat on our board** | Memory and its power stay the module maker's job |
| Video capture | HDMI socket → Toshiba TC358743 → camera input of the module | 1080p, HDMI 1.4. Same capture chip as JetKVM |
| Keyboard, mouse, USB drive for the PC | the module's dual-role USB port, by cable | Replaces the M5 stick |
| Mobile internet | certified LTE module + nano-SIM holder | On the USB host port, through a small USB hub |
| Network port 1 (home) | gigabit chip on the module's own network port | |
| Network port 2 (to the PC) | USB network chip (RTL8153 type) on the same hub | Shares USB 2.0 speed with the modem |
| Wi-Fi and Bluetooth | certified module | |
| Power | USB-C in, two-cell charger that switches over without a restart, battery gauge | Runs the box only |
| Screen, lock button, PC power button | connectors; the PC power button through an opto-isolator | As in the prototype |

The 5 V of the PC's USB cable must never feed the box or the other way round.

## Order of work

1. **Buy and prove:** RV1126B board + TC358743 capture board + LTE module on USB. Pass = PC picture, keyboard and mobile
   internet at the same time for 24 hours, and a measured power figure.
2. **Board A:** two or a few pieces with the soldered module. Uses the 112 × 82 mm outline. Expect a second version.
3. **Board B:** fixes from A, then radio and electrical safety checks (CE).
4. **Chip directly on the board:** only when the numbers justify it. The memory wiring is the hard part, and a mistake costs a full round.

## New software work

- Video from the camera input through the chip's own H.264 encoder (today: a USB capture card).
- Keyboard and mouse straight from the chip (today: the M5 stick).
- Battery level, "wall power is gone" and clean shutdown.

## Open

- Module maker, price at 100 pieces and how long it will be sold.
- Stock and lifetime of the TC358743.
- LTE module for Europe and for the USA.
- Heat inside a closed plastic case.

Sources: groundplanestudio.com/silicon/rv1126b, t-firefly.com CORE-1126BJD4, wiki.luckfox.com, warpkvm.com/blog/jetkvm-teardown.

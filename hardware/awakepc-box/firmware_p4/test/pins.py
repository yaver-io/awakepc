#!/usr/bin/env python3
# The pins the program uses, against the nets the board gives to those pins.
import pathlib, re, sys
here = pathlib.Path(__file__).resolve().parent.parent
d = (here / "esp/awakepc.defaults").read_text()
cfg = dict(re.findall(r"^CONFIG_(\w+)=(-?\d+|y|n)$", d, re.M))
h = (here / "esp/main/app.h").read_text()
cfg.update(re.findall(r"(PIN_\w+) = (\d+)", h))
board = (here.parent / "board_p4/awakepc_p4.py").read_text()
nets = {int(a): b for a, b in re.findall(r"'GPIO(\d+)[^']*'\s*:\s*'([^']+)'", board)}
want = dict(KVM_I2C_SDA_GPIO="SDA", KVM_I2C_SCL_GPIO="SCL", KVM_TC358743_RST_GPIO="CAP_RST", KVM_BRIDGE_INT_GPIO="CAP_INT",
  KVM_ETH_RMII_CLK_GPIO="RMII_CLK", KVM_ETH_RMII_TX_EN_GPIO="TXEN", KVM_ETH_RMII_TXD0_GPIO="TXD0", KVM_ETH_RMII_TXD1_GPIO="TXD1",
  KVM_ETH_RMII_CRS_DV_GPIO="CRS", KVM_ETH_RMII_RXD0_GPIO="RXD0", KVM_ETH_RMII_RXD1_GPIO="RXD1", KVM_ETH_MDC_GPIO="MDC", KVM_ETH_MDIO_GPIO="MDIO",
  KVM_ETH_PHY_RST_GPIO="PHY_RST", KVM_ATX_PWR_GPIO="PWRBTN", KVM_DISP_SCLK_GPIO="LCD_CLK", KVM_DISP_MOSI_GPIO="LCD_DIN", KVM_DISP_CS_GPIO="LCD_CS",
  KVM_DISP_DC_GPIO="LCD_DC", KVM_DISP_RST_GPIO="LCD_RST", KVM_DISP_BL_GPIO="LCD_BL", PIN_LOCK="LOCK", PIN_LED_GREEN="LED_G", PIN_LED_RED="LED_R", PIN_LTE_ON="USBA_EN")
bad = 0
for k, part in want.items():
    net = nets.get(int(cfg.get(k, -2)), "nothing")
    ok = part in net
    bad += not ok
    print("ok  " if ok else "FAIL", k, cfg.get(k), net)
if cfg.get("ESP_BROWNOUT_DET") != "y": bad += 1; print("FAIL low-voltage reset is off")
if cfg.get("BOOTLOADER_APP_ROLLBACK_ENABLE") != "y": bad += 1; print("FAIL rollback is off")
used = [v for k, v in cfg.items() if k in want]
if len(used) != len(set(used)): bad += 1; print("FAIL one pin used twice")
sys.exit(bad > 0)

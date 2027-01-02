"""AwakePC box board: HDMI capture (TC358743XBG), ESP32-P4, ESP32-C6 radio, Ethernet, two USB-C, USB-A for a mobile-internet stick.

Run through ./make.sh. Pin numbers in comments are the P4's. Rails on planes: GND (In1, In4), 3V3 (In3), VCORE / 1V2 / 5V_SYS (In2).
"""
import math
from htlib import Board, C0402, R0402
import pairs
W, H = 100.0, 80.0
b = Board('AWAKEPC_P4', 'A', W, H, 'AwakePC box, ESP32-P4', ['Draft for review. Not built, not measured.'], layers=6, flags=('GND', 'VBUS_PC', 'VBUS_PWR', 'AVDD33', 'AVDD12', 'VMIPI', 'VDDA', '1V2', 'VCORE', 'HDMI_5V', '3V3', 'PHY_1V2'))
SOT5 = 'Package_TO_SOT_SMD:SOT-23-5'; ESDFP = 'Package_SON:USON-10_2.5x1.0mm_P0.5mm'
P4, TC, HD = (46.0, 41.0), (47.0, 59.0), (45.0, 75.5)
b.h_ = H

def pin(n):
    """Centre of P4 land n and the outward direction."""
    s, i = divmod(n - 1, 26); d = 4.375 - i * .35; x, y = P4
    return ((x - 4.975, y - d, -1, 0), (x - d, y + 4.975, 0, 1), (x + 4.975, y + d, 1, 0), (x + d, y - 4.975, 0, -1))[s]
def cap(v, net, n, t=0, r=1.85, gnd='GND'):
    """Capacitor beside P4 pin n: r outward from the land centre, t along the edge, its live pad towards the pin."""
    x, y, dx, dy = pin(n); ang = {(-1, 0): 180, (1, 0): 0, (0, 1): 270, (0, -1): 90}[(dx, dy)]
    b.c(v, net, (round(x + dx * r + abs(dy) * t, 3), round(y + dy * r + abs(dx) * t, 3)), ang, gnd)

# ------------------------------------------------------------------ ESP32-P4NRW32X (chip v3.x), data sheet v0.7 table 2-1
io = {'GPIO1': 'LOCK_IN', 'GPIO2': 'LED_G', 'GPIO3': 'LED_R', 'GPIO7': 'SDA', 'GPIO8': 'SCL', 'GPIO9': 'LCD_DIN', 'GPIO10': 'LCD_CLK', 'GPIO11': 'LCD_CS', 'GPIO12': 'LCD_DC', 'GPIO13': 'LCD_RST',
      'GPIO14': 'SD_D0', 'GPIO15': 'SD_D1', 'GPIO16': 'SD_D2', 'GPIO17': 'SD_D3', 'GPIO18': 'SD_CLK_P', 'GPIO19': 'SD_CMD', 'GPIO20': 'LCD_BL', 'GPIO21': 'C6_BOOT', 'GPIO22': 'C6_RX', 'GPIO23': 'C6_TX', 'GPIO54': 'C6_EN',
      'GPIO26': 'UH_DM_P', 'GPIO27': 'UH_DP_P', 'GPIO28': 'CAP_RST', 'GPIO29': 'CAP_INT', 'GPIO30': 'USBA_EN', 'GPIO31': 'USBA_FLT', 'GPIO32': 'SENSE_PC', 'GPIO33': 'SENSE_PWR',
      'GPIO35': 'BOOT', 'GPIO36': 'STRAP36', 'GPIO37': 'UART_TX', 'GPIO38': 'UART_RX', 'GPIO39': 'PHY_RST', 'GPIO40': 'RMII_TXEN', 'GPIO41': 'RMII_TXD0', 'GPIO42': 'RMII_TXD1', 'GPIO43': 'MDC',
      'GPIO44': 'RMII_CLK', 'GPIO45': 'RMII_CRS', 'GPIO46': 'RMII_RXD0', 'GPIO47': 'RMII_RXD1', 'GPIO48': 'MDIO', 'GPIO49': 'PWRBTN'}
p4 = {'GND': 'GND', 'VDD_LP': '3V3', 'VDD_IO_0': '3V3', 'VDD_IO_4': '3V3', 'VDD_IO_5': '3V3', 'VDD_IO_6': '3V3', 'VDD_LDO': '3V3', 'VDD_DCDCC': '3V3', 'VDD_ANA': '3V3', 'VDD_BAT': '3V3', 'VDD_USBPHY': '3V3',
      **{f'VDD_HP_{i}': 'VCORE' for i in range(4)}, 'VDD_FLASHIO': 'V_FLASH', 'VDDO_FLASH': 'V_FLASH', 'VDD_PSRAM_0': 'V_PSRAM', 'VDD_PSRAM_1': 'V_PSRAM', 'VDDO_PSRAM': 'V_PSRAM',
      'VDD_MIPI_DPHY': 'V_DPHY', 'VDDO_3': 'V_DPHY', 'VDDO_4': 'V_LDO4', 'FB_DCDC': 'CORE_FB', 'EN_DCDC': 'CORE_EN', 'CHIP_PU': 'EN', 'XTAL_N': 'X40_N', 'XTAL_P': 'X40_P',
      'FLASH_CS': 'F_CS', 'FLASH_Q': 'F_Q', 'FLASH_WP': 'F_WP', 'FLASH_HOLD': 'F_HOLD', 'FLASH_CK': 'F_CK', 'FLASH_D': 'F_D', 'CSI_REXT': 'CSI_REXT', 'DSI_REXT': 'DSI_REXT',
      'CSI_DATAN0': 'CSI_D0N', 'CSI_DATAP0': 'CSI_D0P', 'CSI_CLKP': 'CSI_CKP', 'CSI_CLKN': 'CSI_CKN', 'CSI_DATAN1': 'CSI_D1N', 'CSI_DATAP1': 'CSI_D1P', 'USB_DM': 'PC_DM', 'USB_DP': 'PC_DP', **io}
b.add('U1', 'ESP32-P4NRW32X', 'parts:ESP32-P4', 'ht:ESP32-P4_QFN-104_10x10mm_P0.35mm_EP7.5mm', p4, P4, 0, 'ESP32-P4NRW32X', 'C54540373')
cap('100n', '3V3', 9, -.3); cap('10u', '3V3', 9, -1.9, 2.4)                             # VDD_LP
cap('100n', '3V3', 21, 0); cap('100n', 'VCORE', 26, -.2)                                   # VDD_IO_0, VDD_HP_0
cap('1u', 'V_FLASH', 30, -.5); cap('100n', 'V_FLASH', 30, -1.5)                          # VDD_FLASHIO
cap('10n', 'V_DPHY', 41, -.2); cap('100n', 'V_DPHY', 41, -1.2); cap('1u', 'V_DPHY', 41, -2.2)
cap('100n', '3V3', 51, 1.3); cap('4.7u', '3V3', 51, 2.3); cap('10n', '3V3', 51, 3.3)     # VDD_USBPHY
cap('100n', 'VCORE', 54, 0); cap('100n', 'V_PSRAM', 59, .3); cap('1u', 'V_PSRAM', 59, .3, 3.9); cap('100n', '3V3', 62, 0)
cap('100n', 'V_PSRAM', 67, 0); cap('1u', 'V_PSRAM', 67, .1, 3.9)
cap('1u', 'V_FLASH', 71, .2); cap('1u', 'V_PSRAM', 72, -.45); cap('1u', 'V_DPHY', 73, -1.1); cap('1u', 'V_LDO4', 74, -1.75); cap('100n', '3V3', 75, -2.4); cap('10u', '3V3', 75, -2.4, 4.6)
cap('100n', 'VCORE', 76, -3.05); cap('10u', '3V3', 77, -5.3, 1.8)                          # VDD_HP_2, VDD_DCDCC
cap('100n', '3V3', 85, 0); cap('100n', 'VCORE', 91, 0); cap('100n', '3V3', 96, .2); cap('100n', '3V3', 101, .5); cap('1u', '3V3', 102, -.1)
b.r('4.02k', 'CSI_REXT', 'GND', (51.45, 49.4), 0); b.r('4.02k', 'DSI_REXT', 'GND', (43.25, 47.9), 270)
# core supply: the maker's verified converter and, for chip v3.x, 2 x 499k + 22 pF fitted (design guidelines 1.3.2, figure 5)
def buck(ref, x, y, vin, en, out, fb, rtop, rbot, lref, cff=True):
    """TLV62569DBVR, 2 A. Input capacitor at VIN, 2.2 uH, feedback beside the FB pin."""
    b.add(ref, 'TLV62569DBVR', 'Regulator_Switching:TLV62569DBV', SOT5, {'EN': en, 'GND': 'GND', 'SW': ref + '_SW', 'VIN': vin, 'FB': fb}, (x, y), 0, 'TLV62569DBVR', 'C141836')
    b.add(lref, '2.2uH', 'Device:L', 'Inductor_SMD:L_Sunlord_SWPA4030S', {'1': ref + '_SW', '2': out}, (x - 1.5, y - 4.4), 0, 'SWPA4030S2R2NT', '')
    b.c('10u', vin, (x + 2.9, y + 1.0), 270); b.c('100n', vin, (x + 4.3, y + 1.0), 270)
    b.c('22u', out, (x + 2.9, y - 4.4), 0); b.c('22u', out, (x + 2.9, y - 6.4), 0)
    b.r(rtop, out, fb, (x + 2.6, y - 2.2)); b.r(rbot, fb, 'GND', (x + 4.8, y - 2.2), 180)
    if cff: b.c('22p', out, (x + 3.05, y - 1.1), 0, fb)
buck('U2', 61.6, 37.5, '3V3', 'CORE_EN', 'VCORE', 'CORE_FB', '499k', '499k', 'L1')
# clock, reset, straps
b.add('Y1', '40 MHz 10 ppm', 'Device:Crystal_GND24', 'Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm', {'1': 'X40_P', '3': 'X40_N', '2': 'GND', '4': 'GND'}, (40.2, 29.3), 0, 'CX3225FB40000F0FZZH1', '')
b.c('15p', 'X40_P', (37.0, 30.1), 180); b.c('15p', 'X40_N', (43.3, 28.4), 0)
b.r('10k', '3V3', 'EN', (40.6, 33.0), 0); b.c('1u', 'EN', (40.6, 34.2), 180)
b.r('10k', '3V3', 'BOOT', (57.7, 43.1), 180); b.r('10k', '3V3', 'STRAP36', (57.7, 42.0), 180)
# flash, 16 MB: two program slots
b.add('U3', 'W25Q128JVSIQ', 'Memory_Flash:W25Q128JVS', 'Package_SO:SOIC-8_5.3x5.3mm_P1.27mm', {'~{CS}': 'F_CS', 'DO/IO_{1}': 'F_Q', '~{WP}/IO_{2}': 'F_WP', 'GND': 'GND', 'DI/IO_{0}': 'F_D', 'CLK': 'F_CKR', '~{HOLD}/~{RESET}/IO_{3}': 'F_HOLD', 'VCC': 'V_FLASH'},
      (36.0, 52.5), 0, 'W25Q128JVSIQ', 'C97521')
b.c('100n', 'V_FLASH', (41.6, 50.2), 90); b.r('10k', 'V_FLASH', 'F_CS', (30.2, 50.6), 180); b.r('22R', 'F_CK', 'F_CKR', (41.7, 52.3), 180)

# ------------------------------------------------------------------ capture: TC358743XBG, Toshiba rev. 2.20
b.add('U4', 'TC358743XBG', 'parts:TC358743XBG', 'ht:TC358743XBG_BGA-64_6x6mm_P0.65mm',
      {'REXT': 'CAP_REXT', 'VSS': 'GND', 'VPGM': 'GND', 'TEST': 'GND', 'IR': 'GND', 'BIASDA': 'CAP_BIAS', 'PFIL': 'CAP_PFIL', 'PCKIN': 'CAP_PCK', 'AVDD33': 'AVDD33', 'AVDD12': 'AVDD12', 'AVDD25': '2V5', 'VDD_MIPI': 'VMIPI',
       'VDDC1': '1V2', 'VDDC2': '1V2', 'VDDIO1': '3V3', 'VDDIO2': '3V3', 'INT': 'CAP_INT', 'RESETN': 'CAP_RST', 'I2C_SDA': 'SDA', 'I2C_SCL': 'SCL', 'REFCLK': 'CAP_CLK', 'DDC_SDA': 'DDC_SDA', 'DDC_SCL': 'DDC_SCL',
       'EDID_SDA': 'EDID_SDA', 'EDID_SCL': 'EDID_SCL', 'CEC': 'CAP_CEC', 'HPDI': 'HDMI_5V', 'HPDO': 'HPDO',
       'HDMICP': 'H_CKP', 'HDMICN': 'H_CKN', 'HDMID0P': 'H_D0P', 'HDMID0N': 'H_D0N', 'HDMID1P': 'H_D1P', 'HDMID1N': 'H_D1N', 'HDMID2P': 'H_D2P', 'HDMID2N': 'H_D2N',
       'CSICP': 'CSI_CKP', 'CSICN': 'CSI_CKN', 'CSID0P': 'CSI_D0P', 'CSID0N': 'CSI_D0N', 'CSID1P': 'CSI_D1P', 'CSID1N': 'CSI_D1N'}, TC, 90, 'TC358743XBG', 'C3008606')
b.r('2k', 'AVDD33', 'CAP_REXT', (41.9, 62.6), 0)
for i, n in enumerate(('CAP_BIAS', 'CAP_PFIL', 'CAP_PCK')): b.c('100n', n, (41.9, 59.3 - i * 1.15), 180)
def bead(ref, a, z, xy, ang=0): b.add(ref, '600R 100MHz', 'Device:FerriteBead', 'Inductor_SMD:L_0603_1608Metric', {'1': a, '2': z}, xy, ang, 'BLM18KG601SN1D', '')
bead('FB1', '3V3', 'AVDD33', (37.6, 63.6)); b.c('10u', 'AVDD33', (37.6, 65.3), 0); b.c('100n', 'AVDD33', (41.9, 63.8), 180); b.c('100n', 'AVDD33', (52.3, 62.6), 0)
bead('FB2', '1V2', 'AVDD12', (37.6, 61.8)); b.c('4.7u', 'AVDD12', (41.9, 61.5), 180); b.c('100n', 'AVDD12', (41.9, 60.4), 180)
bead('FB3', '1V2', 'VMIPI', (51.8, 53.9)); b.c('4.7u', 'VMIPI', (52.3, 55.9), 0); b.c('100n', 'VMIPI', (52.3, 57.0), 0)
b.c('100n', '1V2', (52.3, 58.1), 0); b.c('4.7u', '1V2', (52.3, 61.5), 0); b.c('100n', '3V3', (52.3, 59.2), 0); b.c('100n', '3V3', (52.3, 60.35), 0)
b.add('U5', 'TLV73325PDBVR', 'Regulator_Linear:TLV73325PDBV', SOT5, {'IN': '3V3', 'GND': 'GND', 'EN': '3V3', 'OUT': '2V5'}, (36.8, 58.6), 180, 'TLV73325PDBVR', '')
b.c('1u', '3V3', (36.8, 56.3), 0); b.c('1u', '2V5', (33.4, 58.6), 90); b.c('100n', '2V5', (41.9, 55.8), 180)
b.add('Y2', '27 MHz', 'Oscillator:ASE-xxxMHz', 'Oscillator:Oscillator_SMD_Abracon_ASE-4Pin_3.2x2.5mm', {'EN': '3V3', 'GND': 'GND', 'OUT': 'OSC27', 'Vdd': '3V3'}, (57.3, 61.2), 0, 'ASE-27.000MHZ-L-C-T', '')
b.c('100n', '3V3', (55.5, 57.0), 0); b.r('22R', 'OSC27', 'CAP_CLK', (57.8, 63.9), 180)
b.r('4.7k', '3V3', 'SDA', (54.3, 58.6), 90); b.r('4.7k', '3V3', 'SCL', (54.3, 61.0), 90); b.r('10k', 'CAP_RST', 'GND', (55.5, 65.2), 0); b.r('10k', '3V3', 'EDID_SDA', (52.3, 63.75), 180); b.r('10k', '3V3', 'EDID_SCL', (52.3, 64.85), 180); b.r('10k', '3V3', 'CAP_CEC', (52.3, 65.95), 180)
buck('U6', 64.0, 49.5, '5V_SYS', '3V3', '1V2', 'FB12', '100k', '100k', 'L2')
# HDMI socket, ESD beside it, control lines
b.add('J3', 'HDMI from the PC', 'Connector:HDMI_A', 'Connector_Video:HDMI_A_Amphenol_10029449-x01xLF_Horizontal', {'D2+': 'H_D2P', 'D2-': 'H_D2N', 'D1+': 'H_D1P', 'D1-': 'H_D1N', 'D0+': 'H_D0P', 'D0-': 'H_D0N', 'CK+': 'H_CKP', 'CK-': 'H_CKN',
      'D2S': 'GND', 'D1S': 'GND', 'D0S': 'GND', 'CKS': 'GND', 'GND': 'GND', 'SH': 'GND', 'SCL': 'DDC_SCL', 'SDA': 'DDC_SDA', '+5V': 'HDMI_5V', 'HPD': 'HPD'}, HD, 0, '10029449-111RLF', 'C427307')
def esd(ref, x, y, a, z=(None, None), lib='TPD4E02B04DQA'):
    """TPD4E02B04: 0.25 pF. Lines run straight through: 1 to 10, 2 to 9, 4 to 7, 5 to 6."""
    n = {'1': a[0], '10': a[0], '2': a[1], '9': a[1], '4': z[0], '7': z[0], '5': z[1], '6': z[1], '3': 'GND', '8': 'GND'}
    b.add(ref, lib + 'R', 'Power_Protection:' + lib, ESDFP, n, (x, y), 90, lib + 'R', '')
esd('D1', 45.5, 66.5, ('H_CKN', 'H_CKP'), ('H_D0N', 'H_D0P')); esd('D2', 48.5, 66.5, ('H_D1N', 'H_D1P'), ('H_D2N', 'H_D2P'))
esd('D3', 41.5, 66.9, ('HPD', 'HDMI_5V'), ('DDC_SDA', 'DDC_SCL'), 'TPD4E05U06DQA')
b.r('1k', 'HPDO', 'HPD', (33.2, 66.6), 90); b.r('100k', 'HDMI_5V', 'GND', (34.4, 66.6), 270); b.r('47k', 'HDMI_5V', 'DDC_SDA', (35.6, 66.6), 270); b.r('47k', 'HDMI_5V', 'DDC_SCL', (36.8, 67.2), 270); b.c('100n', 'HDMI_5V', (32.0, 66.6), 270)

# ------------------------------------------------------------------ ESP32-C6 radio over SDIO (Espressif's hosted firmware); antenna at the left edge
b.add('U7', 'ESP32-C6-MINI-1-N4', 'RF_Module:ESP32-C6-MINI-1', 'RF_Module:ESP32-C6-MINI-1', {'GND': 'GND', '3V3': '3V3', 'EN': 'C6_EN', 'IO18': 'SD_CMD', 'IO19': 'SD_CLK', 'IO20': 'SD_D0', 'IO21': 'SD_D1', 'IO22': 'SD_D2', 'IO23': 'SD_D3',
      'IO9': 'C6_BOOT', 'IO8': 'C6_IO8', 'RXD0': 'C6_RX', 'TXD0': 'C6_TX'}, (11.2, 42.0), 90, 'ESP32-C6-MINI-1-N4', 'C5736265')
for i, n in enumerate(('SD_CMD', 'SD_D0', 'SD_D1', 'SD_D2', 'SD_D3')): b.r('10k', '3V3', n, (24.0 + 1.2 * i, 34.0), 90)
b.r('10k', '3V3', 'C6_BOOT', (22.8, 34.0), 90); b.r('10k', '3V3', 'C6_IO8', (21.6, 34.0), 90); b.r('10k', '3V3', 'C6_EN', (21.6, 51.0), 90); b.c('1u', 'C6_EN', (22.8, 51.0), 270); b.r('22R', 'SD_CLK_P', 'SD_CLK', (35.6, 43.6), 180)
b.c('10u', '3V3', (24.6, 51.0), 270); b.c('100n', '3V3', (26.1, 51.0), 270)

# ------------------------------------------------------------------ Ethernet: LAN8720A gives the 50 MHz to the P4 (GPIO40 to 48 are RMII group 2, data sheet table 2-3)
b.add('U8', 'LAN8720A-CP-TR', 'Interface_Ethernet:LAN8720A', 'Package_DFN_QFN:VQFN-24-1EP_4x4mm_P0.5mm_EP2.5x2.5mm_ThermalVias', {'VDD1A': 'VDDA', 'VDD2A': 'VDDA', 'VDDIO': '3V3', 'VDDCR': 'PHY_1V2', 'VSS': 'GND', 'XTAL1/CLKIN': 'X25_A', 'XTAL2': 'X25_B',
      'LED2/~{INTSEL}': 'ETH_LED2', 'LED1/REGOFF': 'ETH_LED1', 'RXD0/MODE0': 'RMII_RXD0', 'RXD1/MODE1': 'RMII_RXD1', 'RXER/PHYAD0': 'PHY_AD0', 'CRS_DV/MODE2': 'RMII_CRS', 'MDIO': 'MDIO', 'MDC': 'MDC', '~{INT}/REFCLKO': 'RMII_CLK_S', '~{RST}': 'PHY_RST',
      'TXEN': 'RMII_TXEN', 'TXD0': 'RMII_TXD0', 'TXD1': 'RMII_TXD1', 'TXP': 'E_TXP', 'TXN': 'E_TXN', 'RXP': 'E_RXP', 'RXN': 'E_RXN', 'RBIAS': 'PHY_BIAS'}, (52.5, 28.0), 0, 'LAN8720A-CP-TR', 'C45223')
b.add('Y3', '25 MHz', 'Device:Crystal_GND24', 'Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm', {'1': 'X25_A', '3': 'X25_B', '2': 'GND', '4': 'GND'}, (46.4, 27.6), 0, 'E3X250124Y01', '')
b.c('18p', 'X25_A', (46.0, 30.3), 180); b.c('18p', 'X25_B', (46.4, 25.2), 0)
b.c('1u', 'PHY_1V2', (49.0, 31.3), 180); b.c('470p', 'PHY_1V2', (49.0, 32.4), 180); b.r('33R', 'RMII_CLK_S', 'RMII_CLK', (56.4, 29.6), 0); b.r('1.5k', '3V3', 'MDIO', (56.4, 30.8), 180); b.r('10k', 'PHY_RST', 'GND', (56.4, 28.4), 0)
b.r('12.1k', 'PHY_BIAS', 'GND', (49.4, 23.8), 180); b.r('10k', 'PHY_AD0', 'GND', (56.4, 33.0), 0)
bead('FB4', '3V3', 'VDDA', (66.3, 24.0)); b.c('10u', 'VDDA', (66.3, 25.8), 180); b.c('100n', 'VDDA', (56.4, 25.6), 0); b.c('100n', 'VDDA', (46.4, 23.9), 180); b.c('100n', '3V3', (56.4, 31.9), 0)
for i, n in enumerate(('E_RXN', 'E_RXP', 'E_TXN', 'E_TXP')): b.r('49.9R', 'VDDA', n, (57.6 + 1.2 * i, 23.6), 270)
b.add('J4', 'Ethernet', 'Connector:RJ45_Hanrun_HR911105A_Horizontal', 'Connector_RJ:RJ45_Hanrun_HR911105A_Horizontal', {'1': 'E_TXP', '2': 'E_TXN', '3': 'E_RXP', '6': 'E_RXN', '4': 'VDDA', '5': 'VDDA', '8': 'GND', 'SH': 'GND', '12': 'ETH_L1A', '11': 'GND', '9': 'ETH_L2A', '10': 'GND'}, (58.0, 17.3), 180, 'HR911105A', 'C12074', 'FACTORY_THT')
b.r('1k', 'ETH_LED1', 'ETH_L1A', (43.0, 22.9), 180); b.r('1k', 'ETH_LED2', 'ETH_L2A', (43.0, 24.1), 180)
b.r('10k', 'ETH_LED2', 'GND', (43.0, 25.3), 180)                                         # INTSEL low: the PHY sends the 50 MHz clock; REGOFF is pulled low inside
b.c('100n', 'VDDA', (62.8, 23.0), 270)

# ------------------------------------------------------------------ power: two USB-C sockets joined by a TPS2116 that never feeds one from the other
def usbc(ref, x, name, vbus, dp, dm, t): b.add(ref, name, 'Connector:USB_C_Receptacle_USB2.0_16P', 'Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12', {'GND': 'GND', 'SHIELD': 'GND', 'VBUS': vbus, 'CC1': t + '_CC1', 'CC2': t + '_CC2', 'D+': dp, 'D-': dm}, (x, H - 3.65), 0, 'TYPE-C-31-M-12', 'C165948')
usbc('J1', 62.0, 'PC: keyboard, mouse', 'VBUS_PC', 'PC_DP', 'PC_DM', 'PC'); usbc('J2', 77.0, 'POWER and SERVICE', 'VBUS_PWR', 'UC_DP', 'UC_DM', 'PW')
b.r('5.1k', 'PC_CC1', 'GND', (59.3, 69.6), 90); b.r('5.1k', 'PC_CC2', 'GND', (64.6, 69.6), 90); b.r('5.1k', 'PW_CC1', 'GND', (74.3, 69.6), 90); b.r('5.1k', 'PW_CC2', 'GND', (79.6, 69.6), 90)
esd('D4', 62.25, 67.6, ('PC_DM', 'PC_DP'))
b.add('D5', 'USBLC6-2SC6', 'Power_Protection:USBLC6-2SC6', 'Package_TO_SOT_SMD:SOT-23-6', {'1': 'UC_DP', '6': 'UC_DP', '3': 'UC_DM', '4': 'UC_DM', '2': 'GND', '5': 'VBUS_PWR'}, (77.0, 68.6), 0, 'USBLC6-2SC6', 'C7519')
b.add('U9', 'TPS2116DRLR', 'Power_Management:TPS2116DRL', 'Package_TO_SOT_SMD:SOT-583-8', {'VIN1': 'VBUS_PWR', 'VIN2': 'VBUS_PC', 'PR1': 'MUX_PR1', 'MODE': 'VBUS_PWR', 'VOUT': '5V_SYS', 'GND': 'GND'}, (69.8, 64.0), 0, 'TPS2116DRLR', '')
b.r('330k', 'VBUS_PWR', 'MUX_PR1', (66.6, 65.6), 180); b.r('100k', 'MUX_PR1', 'GND', (66.6, 66.8), 180)
b.c('100n', 'VBUS_PC', (72.9, 65.4), 0); b.c('100n', 'VBUS_PWR', (66.6, 64.3), 0)
# hot plug: a live cable rings to 10 V on plain ceramics; 10 uF behind 1.2 ohm keeps every cable below the switch's 6 V (sim/power.py)
for s, v, xc, yc, xr, yr in (('PW', 'VBUS_PWR', 85.5, 73.9, 85.5, 70.1), ('PC', 'VBUS_PC', 69.5, 76.6, 69.5, 72.8)):
    b.add('R20' + str(1 + (s == 'PC')), '1.2R', 'Device:R', 'Resistor_SMD:R_0805_2012Metric', {'1': v, '2': s + '_DAMP'}, (xr, yr), 0, '0805W8F120KT5E', '')
    b.add('C20' + str(1 + (s == 'PC')), '10u 25V X7R', 'Device:C', 'Capacitor_SMD:C_1206_3216Metric', {'1': s + '_DAMP', '2': 'GND'}, (xc, yc), 270, 'CL31B106KAHNNNE', '')
b.add('D6', 'SMF5.0A', 'Device:D_TVS', 'Diode_SMD:D_SOD-123F', {'1': 'VBUS_PWR', '2': 'GND'}, (81.2, 66.3), 90, 'SMF5.0A', ''); b.add('D7', 'SMF5.0A', 'Device:D_TVS', 'Diode_SMD:D_SOD-123F', {'1': 'VBUS_PC', '2': 'GND'}, (69.5, 69.2), 90, 'SMF5.0A', '')
b.c('22u', '5V_SYS', (69.8, 61.3), 0); b.c('22u', '5V_SYS', (73.2, 61.3), 0)
buck('U10', 74.0, 54.0, '5V_SYS', '5V_SYS', '3V3', 'FB33', '330k', '73.2k', 'L3'); b.c('22u', '3V3', (78.0, 44.5), 90)
b.r('100k', 'VBUS_PC', 'SENSE_PC', (60.4, 65.0), 180); b.r('100k', 'SENSE_PC', 'GND', (60.4, 66.1), 180); b.r('100k', 'VBUS_PWR', 'SENSE_PWR', (82.6, 62.6), 180); b.r('100k', 'SENSE_PWR', 'GND', (82.6, 61.5), 180)
# service port: log, flashing and automatic reset through UART0, no button
b.add('U11', 'CH340C', 'Interface_USB:CH340C', 'Package_SO:SOIC-16_3.9x9.9mm_P1.27mm', {'GND': 'GND', 'VCC': '3V3', 'V3': '3V3', 'UD+': 'UC_DP', 'UD-': 'UC_DM', 'TXD': 'UART_RX', 'RXD': 'UART_TX', '~{DTR}': 'DTR', '~{RTS}': 'RTS'}, (91.0, 61.5), 90, 'CH340C', 'C7464026')
b.c('100n', '3V3', (84.6, 58.6), 0)
for ref, e, c, y in (('Q1', 'RTS', 'EN', 54.2), ('Q2', 'DTR', 'BOOT', 50.5)):
    b.add(ref, 'SS8050', 'Transistor_BJT:SS8050', 'Package_TO_SOT_SMD:SOT-23', {'B': ref + '_B', 'E': e, 'C': c}, (85.0, y), 180, 'SS8050', 'C2150'); b.r('10k', 'DTR' if ref == 'Q1' else 'RTS', ref + '_B', (88.4, y), 180)

# ------------------------------------------------------------------ mobile internet: USB-A on the full-speed port, switched 5 V
b.add('J5', 'USB-A, LTE stick', 'Connector:USB_A', 'Connector_USB:USB_A_Molex_67643_Horizontal', {'VBUS': 'VBUS_A', 'D-': 'UH_DM', 'D+': 'UH_DP', 'GND': 'GND', 'Shield': 'GND'}, (86.9, 43.5), 90, '0676431910', '', 'FACTORY_THT')
b.add('D8', 'USBLC6-2SC6', 'Power_Protection:USBLC6-2SC6', 'Package_TO_SOT_SMD:SOT-23-6', {'1': 'UH_DP', '6': 'UH_DP', '3': 'UH_DM', '4': 'UH_DM', '2': 'GND', '5': 'VBUS_A'}, (81.6, 38.0), 0, 'USBLC6-2SC6', 'C7519')
b.r('22R', 'UH_DP_P', 'UH_DP', (68.4, 38.6), 0); b.r('22R', 'UH_DM_P', 'UH_DM', (68.4, 39.8), 0)
b.add('U12', 'TPS2065CDBVR', 'Power_Management:TPS2065CDBV', SOT5, {'IN': '5V_SYS', 'GND': 'GND', 'EN': 'USBA_EN', '~{FLT}': 'USBA_FLT', 'OUT': 'VBUS_A'}, (81.6, 33.6), 180, 'TPS2065CDBVR', '')
b.r('4.7k', 'USBA_EN', 'GND', (77.3, 32.6), 180); b.r('10k', '3V3', 'USBA_FLT', (77.3, 34.6), 180); b.c('10u', '5V_SYS', (77.4, 31.0), 180); b.c('22u', 'VBUS_A', (87.2, 30.0), 0); b.c('100n', 'VBUS_A', (82.0, 30.6), 0)

# ------------------------------------------------------------------ screen, lock button, PC power button, lights
XA = 'Connector_JST:JST_XA_B{0:02d}B-XASK-1_1x{0:02d}_P2.50mm_Vertical'
def xa(ref, name, x, y, nets, lcsc=''):
    n = len(nets); b.add(ref, name, f'Connector_Generic:Conn_01x{n:02d}', XA.format(n), {str(i): v for i, v in enumerate(nets, 1)}, (x, y), 0, f'B{n:02d}B-XASK-1', lcsc, 'FACTORY_THT')
xa('J6', 'SCREEN', 11.5, 7.0, ['3V3', 'GND', 'LCD_DIN', 'LCD_CLK', 'LCD_CS', 'LCD_DC', 'LCD_RST', 'LCD_BL']); xa('J7', 'LOCK BUTTON', 36.0, 7.0, ['LOCK_SW', 'GND']); xa('J8', 'PC POWER BUTTON', 74.0, 7.0, ['PB_C', 'PB_E'])
b.r('10k', '3V3', 'LOCK_IN', (36.9, 13.6), 180); b.r('1k', 'LOCK_IN', 'LOCK_SW', (33.5, 13.6), 180); b.c('100n', 'LOCK_IN', (36.9, 14.8), 0)
b.add('U13', 'LTV-356T', 'Isolator:LTV-356T', 'Package_SO:SO-4_4.4x3.6mm_P2.54mm', {'1': 'PB_A', '2': 'GND', '3': 'PB_E', '4': 'PB_C'}, (75.2, 15.5), 90, 'LTV-356T-B', ''); b.r('220R', 'PWRBTN', 'PB_A', (74.0, 21.4), 90); b.r('10k', 'PWRBTN', 'GND', (75.6, 21.4), 270)
for ref, net, x, mpn, lcsc, c in (('D9', 'LED_G', 24.0, '19-217/GHC-YR1S2/3T', 'C72043', 'GREEN'), ('D10', 'LED_R', 28.0, 'KT-0603R', 'C2286', 'RED')):
    b.add(ref, c, 'Device:LED', 'LED_SMD:LED_0603_1608Metric', {'A': net + 'A', 'K': 'GND'}, (x, 76.5), 90, mpn, lcsc); b.r('1k', net, net + 'A', (x, 73.6), 90)
for i, xy in enumerate(((4, 4), (96, 4), (4, 76), (96, 76)), 1): b.add(f'H{i}', 'M3', 'Mechanical:MountingHole', 'MountingHole:MountingHole_3.2mm_M3', {}, xy, method='NONE')

# printed names beside every connector
for t, x, y in (('HDMI from PC', 45, 67.9), ('USB to PC', 58.4, 66.6), ('POWER / SERVICE', 77, 64.9), ('LTE STICK', 88, 51.0), ('NETWORK', 53.6, 22.0), ('AwakePC box P4 rev A', 20, 62)): b.text(t, x, y, .8)
for x0, names in ((11.5, ('3V3', 'GND', 'DIN', 'CLK', 'CS', 'DC', 'RST', 'BL')), (36.0, ('LOCK', 'GND')), (74.0, ('PC+', 'PC-'))):
    for i, t in enumerate(names): b.text(str(i + 1), x0 + 2.5 * i, 11.6, .8); b.text(t, x0 + 2.5 * i, 12.8, .7)

# copper areas on the layers between (In1 and In4 are whole ground planes, In3 is whole 3V3)
edge = lambda m: [(m, m), (W - m, m), (W - m, H - m), (m, H - m)]
keep = lambda m: [(m, m), (W - m, m), (W - m, H - m), (m, H - m), (m, 52), (6.2, 52), (6.2, 32), (m, 32)]        # nothing under the radio's antenna
for l in ('F', 'In1', 'In4', 'B', 'In2'): b.pour('GND', keep(.5), l)
b.pour('3V3', keep(.5), 'In3')
b.planes.update({'GND': None, '3V3': None, 'VCORE': [(39.5, 29.5), (67.0, 29.5), (67.0, 41.5), (53.5, 41.5), (53.5, 49.0), (39.5, 49.0)], '1V2': [(36.0, 54.0), (55, 54.0), (55, 42.2), (69.5, 42.2), (69.5, 47), (61.5, 47.0), (61.5, 64.5), (36.0, 64.5)],
                 '5V_SYS': [(66.3, 48.0), (70.3, 48.0), (70.3, 30.5), (85.0, 30.5), (85.0, 64.8), (66.3, 64.8)]})
for n in ('VCORE', '1V2', '5V_SYS'): b.pour(n, b.planes[n], 'In2')
pairs.route(b, P4, TC, HD, H)
if __name__ == '__main__': b.build()

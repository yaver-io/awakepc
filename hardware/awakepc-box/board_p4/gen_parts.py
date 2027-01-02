"""Symbols and footprints KiCad does not have: ESP32-P4 (QFN-104) and TC358743XBG (BGA-64).

Pin names come from pins/*.csv, which check_pins.py compares with the makers' data sheets.
Writes parts.kicad_sym and parts.pretty/.   python3 gen_parts.py
"""
import csv
from pathlib import Path
HERE = Path(__file__).resolve().parent
Q = lambda s: '"' + s + '"'
F = '(effects (font (size 1 1)))'

def table(name): return [(r['pin'], r['name']) for r in csv.DictReader(open(HERE / 'pins' / f'{name}.csv'))]

def etype(name):
    if name.startswith(('VDDO_',)): return 'power_out'
    if name.startswith(('VDD', 'AVDD', 'GND', 'VSS')) or name == 'VPGM': return 'power_in'
    if name.startswith('GPIO'): return 'bidirectional'
    if name in ('CHIP_PU', 'RESETN', 'REFCLK', 'HPDI', 'IR'): return 'input'
    if name in ('EN_DCDC', 'INT', 'HPDO'): return 'output'
    return 'passive'

def symbol(name, fp, pins):
    half = (len(pins) + 1) // 2; h = half * 2.54 / 2 + 1.27; w = 20.32
    o = [f'(symbol {Q(name)} (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)',
         f'(property "Reference" "U" (at 0 {h + 2.54:.2f} 0) {F})', f'(property "Value" {Q(name)} (at 0 {-h - 2.54:.2f} 0) {F})',
         f'(property "Footprint" {Q("ht:" + fp)} (at 0 0 0) (effects (font (size 1 1)) (hide yes)))',
         f'(symbol {Q(name + "_0_1")} (rectangle (start {-w} {h:.2f}) (end {w} {-h:.2f}) (stroke (width 0.254) (type default)) (fill (type background))))',
         f'(symbol {Q(name + "_1_1")}']
    top = round((half // 2) * 2.54, 2)
    for i, (num, pn) in enumerate(pins):
        left = i < half; y = top - 2.54 * (i if left else i - half)
        o.append(f'(pin {etype(pn)} line (at {-w - 2.54 if left else w + 2.54:.2f} {y:.2f} {0 if left else 180}) (length 2.54) (name {Q(pn)} {F}) (number {Q(num)} {F}))')
    return '\n'.join(o) + '))'

def module(name, body, court, pin1):
    c = court
    lines = ''.join(f'(fp_line (start {a[0]} {a[1]}) (end {b[0]} {b[1]}) (stroke (width 0.05) (type default)) (layer "F.CrtYd"))\n' for a, b in
                    (((-c, -c), (c, -c)), ((c, -c), (c, c)), ((c, c), (-c, c)), ((-c, c), (-c, -c))))
    return (f'(footprint {Q(name)} (version 20241229) (generator "gen_parts") (layer "F.Cu") (attr smd)\n'
            f'(property "Reference" "REF**" (at 0 {-c - 1} 0) (layer "F.SilkS") (effects (font (size .8 .8) (thickness .12))))\n'
            f'(property "Value" {Q(name)} (at 0 {c + 1} 0) (layer "F.Fab") (effects (font (size .8 .8) (thickness .12))))\n'
            f'{lines}(fp_circle (center {pin1[0]} {pin1[1]}) (end {pin1[0] + .15} {pin1[1]}) (stroke (width .3) (type solid)) (fill yes) (layer "F.SilkS"))\n{body})\n')

def qfn104():
    """Data sheet figure 6-1: body 10, pitch 0.35, lead 0.18 x 0.4, exposed pad 7.5. Land 0.19 x 0.75: toe +0.30, heel +0.05."""
    o = []; n = 1; c, l, w, first = 4.975, .75, .19, 4.375
    for side in range(4):
        for i in range(26):
            d = round(first - i * .35, 3)
            x, y, sx, sy = ((-c, -d, l, w), (-d, c, w, l), (c, d, l, w), (d, -c, w, l))[side]
            o.append(f'(pad "{n}" smd roundrect (at {x} {y}) (size {sx} {sy}) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.2))'); n += 1
    o.append('(pad "105" smd rect (at 0 0) (size 7.5 7.5) (layers "F.Cu" "F.Mask") (zone_connect 2))')
    for a in range(5):                                   # paste in 25 windows of 1.05 mm = 49 % of the pad, so the chip does not float
        for b in range(5): o.append(f'(pad "" smd rect (at {(a - 2) * 1.45:.2f} {(b - 2) * 1.45:.2f}) (size 1.05 1.05) (layers "F.Paste"))')
    for a in range(6):                                   # ground and heat vias between the paste windows
        for b in range(6): o.append(f'(pad "105" thru_hole circle (at {(a - 2.5) * 1.2:.2f} {(b - 2.5) * 1.2:.2f}) (size .45 .45) (drill .2) (layers "*.Cu") (zone_connect 2))')
    for a, b in (((-5.1, -5.1), (-4.7, -5.1)), ((5.1, -5.1), (4.7, -5.1)), ((5.1, -5.1), (5.1, -4.7)), ((5.1, 5.1), (5.1, 4.7)), ((5.1, 5.1), (4.7, 5.1)), ((-5.1, 5.1), (-4.7, 5.1)), ((-5.1, 5.1), (-5.1, 4.7))):
        o.append(f'(fp_line (start {a[0]} {a[1]}) (end {b[0]} {b[1]}) (stroke (width .12) (type solid)) (layer "F.SilkS"))')
    return module('ESP32-P4_QFN-104_10x10mm_P0.35mm_EP7.5mm', '\n'.join(o), 5.6, (-5.5, -5.3))

def bga64():
    """Data sheet chapter 4: body 6 x 6, 8 x 8 balls, pitch 0.65, P-TFBGA64-0606-0.65-001. Land 0.3, mask opening 0.4."""
    o = []
    for r, row in enumerate('ABCDEFGH'):
        for c in range(8): o.append(f'(pad "{row}{c + 1}" smd circle (at {(c - 3.5) * .65:.3f} {(r - 3.5) * .65:.3f}) (size .3 .3) (layers "F.Cu" "F.Mask" "F.Paste") (solder_mask_margin .05))')
    for a, b in (((-3.1, -2.5), (-3.1, 3.1)), ((-3.1, 3.1), (3.1, 3.1)), ((3.1, 3.1), (3.1, -3.1)), ((3.1, -3.1), (-2.5, -3.1))):
        o.append(f'(fp_line (start {a[0]} {a[1]}) (end {b[0]} {b[1]}) (stroke (width .12) (type solid)) (layer "F.SilkS"))')
    return module('TC358743XBG_BGA-64_6x6mm_P0.65mm', '\n'.join(o), 3.4, (-3.3, -3.3))

if __name__ == '__main__':
    (HERE / 'parts.pretty').mkdir(exist_ok=True)
    (HERE / 'parts.pretty/ESP32-P4_QFN-104_10x10mm_P0.35mm_EP7.5mm.kicad_mod').write_text(qfn104())
    (HERE / 'parts.pretty/TC358743XBG_BGA-64_6x6mm_P0.65mm.kicad_mod').write_text(bga64())
    (HERE / 'parts.kicad_sym').write_text('(kicad_symbol_lib (version 20241209) (generator "gen_parts")\n' + '\n'.join([
        symbol('ESP32-P4', 'ESP32-P4_QFN-104_10x10mm_P0.35mm_EP7.5mm', table('esp32p4')),
        symbol('TC358743XBG', 'TC358743XBG_BGA-64_6x6mm_P0.65mm', table('tc358743xbg'))]) + ')\n')
    print('parts.kicad_sym and parts.pretty written')

"""Pin check: pins/*.csv, the symbols and the footprints against the makers' data sheets.

python3 check_pins.py ESP32P4.pdf TC358743.pdf     reads the tables out of the PDFs (pdftotext) and compares every pin
python3 check_pins.py                              only the internal check: table = symbol = footprint, pad positions
Data sheets: documentation.espressif.com/esp32-p4_datasheet_en.pdf (table 2-1), toshiba.semicon-storage.com TC358743XBG (figure 3.1).
"""
import csv, math, re, subprocess, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent; bad = []
def want(ok, text):
    if not ok: bad.append(text)
def table(n): return {r['pin']: r['name'] for r in csv.DictReader(open(HERE / 'pins' / f'{n}.csv'))}
def text(pdf): return subprocess.run(['pdftotext', '-layout', pdf, '-'], capture_output=True, text=True, check=True).stdout if pdf.endswith('.pdf') else Path(pdf).read_text()
def p4_sheet(t):
    t = t[t.index('Table 2-1. Pin Overview'):]; t = t[:t.index('Bold marks the pin function set')]
    return dict(re.findall(r'^\s*(\d{1,3})\s+([A-Z][A-Z0-9_]+)\s+(?:IO|Power|Analog|Dedicated)\b', t, re.M))
def tc_sheet(t):
    t = t[:t.rindex('64-Pin Layout (Top View)')].splitlines()[-40:]; out = {}
    for a, b in zip(t, t[1:]):
        balls = re.findall(r'\b([A-H][1-8])\b', a)
        if len(balls) == 8 and len(set(x[0] for x in balls)) == 1:
            names = b.split(); want(len(names) == 8, 'figure 3.1 row ' + balls[0][0]); out.update(zip(balls, names))
    return out
def symbol(n):
    t = (HERE / 'parts.kicad_sym').read_text(); t = t[t.index(f'(symbol "{n}"'):]; nxt = t.find('\n(symbol "', 10)
    while nxt > 0 and re.match(rf'\n\(symbol "{n}_', t[nxt:]): nxt = t.find('\n(symbol "', nxt + 5)
    return {b: a for a, b in re.findall(r'\(pin \w+ line .*?\(name "(.*?)" .*?\(number "(.*?)"', t[:nxt if nxt > 0 else None])}
def pads(f):
    return [(a, float(x), float(y), float(w), float(h)) for a, x, y, w, h in re.findall(r'\(pad "(\w*)" smd \w+ \(at (\S+) (\S+)\) \(size (\S+) (\S+)\) \(layers "F.Cu"', (HERE / 'parts.pretty' / f).read_text())]
def compare(what, a, b):
    for k in sorted(set(a) | set(b)): want(a.get(k) == b.get(k), f'{what}: pin {k} {a.get(k)} / {b.get(k)}')
def main(args):
    p4, tc = table('esp32p4'), table('tc358743xbg')
    want(len(p4) == 105, f'P4 has {len(p4)} pins'); want(len(tc) == 64, f'TC358743 has {len(tc)} balls')
    compare('P4 symbol', p4, symbol('ESP32-P4')); compare('TC358743 symbol', tc, symbol('TC358743XBG'))
    q = pads('ESP32-P4_QFN-104_10x10mm_P0.35mm_EP7.5mm.kicad_mod'); want({a for a, *_ in q} == set(p4), 'P4 footprint pads')
    pos = {a: (x, y) for a, x, y, _, _ in q}
    # anti-clockwise from pin 1 at the top left, 26 a side, 0.35 mm apart (figures 2-1 and 6-1)
    for n, (x, y) in {'1': (-1, -1), '26': (-1, 1), '27': (-1, 1), '52': (1, 1), '53': (1, 1), '78': (1, -1), '79': (1, -1), '104': (-1, -1)}.items():
        want(pos[n][0] * x > 4.3 and pos[n][1] * y > 4.3, f'P4 pad {n} in the wrong corner')
    for n in range(1, 104):
        if n % 26: want(abs(math.dist(pos[str(n)], pos[str(n + 1)]) - .35) < 1e-3, f'P4 pitch at {n}')
    b = pads('TC358743XBG_BGA-64_6x6mm_P0.65mm.kicad_mod'); want({a for a, *_ in b} == set(tc), 'TC358743 footprint pads')
    for a, x, y, *_ in b: want(abs(x - (int(a[1]) - 4.5) * .65) < 1e-3 and abs(y - ('ABCDEFGH'.index(a[0]) - 3.5) * .65) < 1e-3, f'ball {a} position')
    if len(args) == 2:
        s, t = p4_sheet(text(args[0])), tc_sheet(text(args[1]))
        want(len(s) == 105, f'read {len(s)} pins from the P4 data sheet'); want(len(t) == 64, f'read {len(t)} balls from the Toshiba data sheet')
        compare('P4 table / data sheet', p4, s); compare('TC358743 table / data sheet', tc, t)
    for b_ in bad[:20]: print('  ', b_)
    print('PIN CHECK', 'FAIL' if bad else 'PASS', '-', '105 + 64 pins,', 'table = symbol = footprint = data sheet' if len(args) == 2 else 'table = symbol = footprint (give the two PDFs to read the data sheets too)')
    return 1 if bad else 0
if __name__ == '__main__': sys.exit(main(sys.argv[1:]))

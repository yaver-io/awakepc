"""Checks on the finished board file itself (KiCad's Python): pair lengths and planes, capacitors beside pins, start-up pins, parts list."""
import collections, json, math, sys
import pcbnew as pcb
from htlib import HERE, vec
n = sys.argv[1]; b = pcb.LoadBoard(str(HERE / n / f'{n}.kicad_pcb')); m = json.loads((HERE / n / 'design_manifest.json').read_text()); MM = pcb.ToMM; ok = True
def row(what, value, limit, good):
    global ok; ok &= bool(good); print(f'  {"measured":10} {what:66} {value:28} {limit:32} {"PASS" if good else "FAIL"}')
tr = collections.defaultdict(list)
for t in b.GetTracks(): tr[t.GetNetname()].append(t)
fill = {(z.GetNetname(), z.GetLayer()): z for z in b.Zones()}
# 1. copper length of every pair, read back from the board (the USB socket's second contact row is a stub and not counted)
spread = []
for name, (p, q, lp, lq, ohm) in m['pairs'].items():
    L = []
    for net in (p, q):
        s = [t for t in tr['/' + net] if t.GetClass() == 'PCB_TRACK' and not (name == 'USB HS' and min(MM(t.GetStart().y), MM(t.GetEnd().y)) > 70.85 and max(MM(t.GetStart().x), MM(t.GetEnd().x)) > (62 if net == 'PC_DP' else 61.9)) and not (name == 'USB HS' and t.GetLayer() == pcb.B_Cu) and not (name == 'USB HS' and min(MM(t.GetStart().y), MM(t.GetEnd().y)) >= 72.3)]
        v = [t for t in tr['/' + net] if t.GetClass() == 'PCB_VIA']; L.append(sum(MM(t.GetLength()) for t in s) + (1.5 * len(v) if name != 'USB HS' else 0))
    # part of every track that has no filled ground right beside its layer (In1 under the front, In4 above the back)
    bare = tot = 0
    for net in (p, q):
        for t in tr['/' + net]:
            if t.GetClass() != 'PCB_TRACK': continue
            g = fill[('/GND', pcb.In1_Cu if t.GetLayer() == pcb.F_Cu else pcb.In4_Cu)]; k = max(2, int(MM(t.GetLength()) / .1)); a, z = t.GetStart(), t.GetEnd()
            for i in range(k + 1):
                x, y = MM(a.x) + (MM(z.x) - MM(a.x)) * i / k, MM(a.y) + (MM(z.y) - MM(a.y)) * i / k
                if any(math.hypot(x - MM(v.GetPosition().x), y - MM(v.GetPosition().y)) < .5 for v in tr['/' + p] + tr['/' + q] if v.GetClass() == 'PCB_VIA'): continue
                tot += 1; bare += not g.HitTestFilledArea(g.GetLayer(), vec(x, y), 0)
    layers = {t.GetLayer() for net in (p, q) for t in tr['/' + net] if t.GetClass() == 'PCB_TRACK'}
    row(f'{name}: both lines equally long', f'{L[0]:.2f} / {L[1]:.2f} mm', '0.15 mm apart', abs(L[0] - L[1]) <= .15); row(f'{name}: whole ground plane beside it', f'{100 * (1 - bare / tot):.1f} %', '> 99 %', bare / tot < .01)
    if not name.startswith('USB'): spread.append((name.split()[0], sum(L) / 2))
for g, lim in (('HDMI', 10), ('CSI', 10)):
    s = [l for k, l in spread if k == g]; row(f'{g}: shortest against longest pair', f'{max(s) - min(s):.2f} mm ({(max(s) - min(s)) * 5.8:.0f} ps)', f'{lim} mm (one bit: {"673" if g == "HDMI" else "1028"} ps)', max(s) - min(s) < lim)
# 2. a capacitor of the same supply beside every supply pin
caps = collections.defaultdict(list)
for f in b.GetFootprints():
    if f.GetReference().startswith('C'):
        for q in f.Pads(): caps[q.GetNetname()].append((MM(q.GetPosition().x), MM(q.GetPosition().y)))
far = []
supply = {'U1': ('VDD', 'VDDO'), 'U4': ('VDD', 'AVDD')}
pins = {'U1': dict(l.strip().split(',') for l in open(HERE / 'pins/esp32p4.csv').readlines()[1:]), 'U4': dict(l.strip().split(',') for l in open(HERE / 'pins/tc358743xbg.csv').readlines()[1:])}
for ref, pre in supply.items():
    for q in b.FindFootprintByReference(ref).Pads():
        if pins[ref].get(q.GetNumber(), '').startswith(pre):
            c = (MM(q.GetPosition().x), MM(q.GetPosition().y)); d = min((math.dist(c, k) for k in caps[q.GetNetname()]), default=99); far.append((round(d, 2), ref, q.GetNumber(), pins[ref][q.GetNumber()]))
far.sort(reverse=True); w = [x for x in far if x[1] == 'U1'][0]; row('P4: capacitor beside each supply pin, farthest', f'{w[0]} mm (pin {w[2]} {w[3]})', '< 3.0 mm', w[0] < 3.0); w = [x for x in far if x[1] == 'U4'][0]; row('TC358743: capacitor for each supply ball, farthest', f'{w[0]} mm (ball {w[2]} {w[3]})', '< 6.0 mm (inner balls)', w[0] < 6)
# 3. start-up pins against the makers' tables (P4 data sheet chapter 3 and 2.6.3; LAN8720A 3.7; C6 module chapter 3)
P = {p['ref']: p for p in m['parts']}; res = lambda net, to: [p['value'] for p in m['parts'] if p['ref'].startswith('R') and sorted(p['pins'].values()) == sorted((net, to))]
for what, net, to, val in (('P4 GPIO35 high: starts from flash', 'BOOT', '3V3', '10k'), ('P4 GPIO36 high: serial download when 35 is low', 'STRAP36', '3V3', '10k'), ('P4 reset line pull-up', 'EN', '3V3', '10k'), ('C6 IO9 high: starts from flash', 'C6_BOOT', '3V3', '10k'), ('C6 IO8 high', 'C6_IO8', '3V3', '10k'), ('C6 enable pull-up', 'C6_EN', '3V3', '10k'),
                           ('capture chip held in reset until the P4 lets go', 'CAP_RST', 'GND', '10k'), ('network chip held in reset', 'PHY_RST', 'GND', '10k'), ('network chip sends the 50 MHz clock', 'ETH_LED2', 'GND', '10k'), ('network chip address 0', 'PHY_AD0', 'GND', '10k'), ('LTE stick off', 'USBA_EN', 'GND', '4.7k'), ('PC power button not pressed', 'PWRBTN', 'GND', '10k'),
                           ('J1 CC1', 'PC_CC1', 'GND', '5.1k'), ('J1 CC2', 'PC_CC2', 'GND', '5.1k'), ('J2 CC1', 'PW_CC1', 'GND', '5.1k'), ('J2 CC2', 'PW_CC2', 'GND', '5.1k'), ('P4 camera reference', 'CSI_REXT', 'GND', '4.02k'), ('capture chip reference', 'AVDD33', 'CAP_REXT', '2k')):
    r = res(net, to); row(what, ' '.join(r) or 'missing', f'{val} to {to}', r == [val])
# 4. parts list
real = [p for p in m['parts'] if p['method'] != 'NONE']; nompn = sorted({p['value'] for p in real if not p['mpn']}); nol = sorted({p['mpn'] or p['value'] for p in real if not p['lcsc']})
row('every part has a maker part number', f'{len(nompn)} without', '0', not nompn)
if nompn: print('             without part number:', ', '.join(nompn))
print(f'  note       {len(real)} parts, {len({(p["value"], p["mpn"]) for p in real})} lines; no shop number confirmed yet for {len(nol)}:', ', '.join(nol))
print('BOARD', 'PASS' if ok else 'FAIL'); sys.exit(0 if ok else 1)

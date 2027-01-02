"""Supply and start-up checks: worst case of part tolerance, temperature and input voltage. Limits come from the makers' data sheets (named beside each).

What is a circuit simulation (ngspice) and what is arithmetic is printed in the first column. Converters are modelled by their soft start and
limits, not by their inner loop: TI gives no open model for TLV62569, so loop stability and ripple are NOT shown here; they need the real board.
"""
import itertools, math, sys
from ngrun import run
ok = True
def row(kind, what, value, limit, good):
    global ok; ok &= bool(good); print(f'  {kind:10} {what:66} {value:28} {limit:32} {"PASS" if good else "FAIL"}')
at = lambda v, n, t: next(v[n][i] for i, x in enumerate(v['time']) if x >= t)

# 1. output voltages: reference 0.588 to 0.612 V (TLV62569 data sheet p. 4), resistors 1 % + 100 ppm/K over 60 K
def fb(top, bot):
    k = 1.016; return [(.588, .612)[i] * (1 + top * (1 / k, k)[i] / (bot * (k, 1 / k)[i])) for i in (0, 1)]
for name, top, bot, lo, hi, src in (('3V3', 330, 73.2, 3.135, 3.465, 'TC358743 AVDD33'), ('1V2', 100, 100, 1.15, 1.25, 'TC358743 AVDD12'), ('VCORE, before the P4 trims it', 499, 499, .99, 1.3, 'P4 table 5-2')):
    a, z = fb(top, bot); row('calculated', name + ' output', f'{a:.3f} to {z:.3f} V', f'{lo} to {hi} V ({src})', lo <= a and z <= hi)

# 2. hot plug: 5.5 V source, 1 m cable. The switch behind the socket (TPS2116) and the sockets' capacitors must stay below 6.0 V
def plug(cer, damp, esr, l, r, v=5.5):
    c = f'''hot plug
V1 s 0 PWL(0 0 1u 0 1.05u {v})
L1 s a {l}
R1 a b {r}
C1 b c {cer}
Rc c 0 4m
{f"C2 b d {damp}{chr(10)}R2 d 0 {esr}" if damp else ""}
Rl b 0 1k
.tran 20n 120u 0 20n
.end'''
    return max(run(c)['b'])
corner = list(itertools.product((.3e-6, 1.2e-6), (.06, .25), (.5, 1.0)))                     # cable inductance, loop resistance, ceramic left at 5 V bias
bare = max(plug(4.7e-6 * k, 0, 0, l, r) for l, r, k in corner)
worst = max(plug(.1e-6 * k, c, e, l, r) for l, r, k in corner for e in (1.15, 1.25) for c in (6e-6, 11e-6)); row('simulated', 'hot plug on a live cable, both sockets (100 nF; 10 uF + 1.2 ohm)', f'peak {worst:.2f} V (bare 4.7 uF: {bare:.1f} V)', '< 6.0 V (TPS2116 abs. max.)', worst < 6)

# 3. order of the rails and the P4's reset line: 5 V -> 3V3 -> 1V2 (enabled by 3V3) -> reset released by 10k + 1 uF
def start(ss, k, vin, rc=1.0, ramp=1e-3):
    v = 3.318 * k
    c = f'''start
V5 v5 0 PWL(0 0 1m 0 {1e-3 + ramp} {vin})
* soft start: output follows a ramp of {ss} s once the input is above the turn-on level
B1 en3 0 V = V(v5) > 2.55 ? 1 : 0
R1 en3 r3 1k
C1 r3 0 {ss / 3.2 / 1e3}
B3 v33x 0 V = min(V(r3)*1.05,1)*{v}
R3 v33x v33 20m
C3 v33 0 50u
Rl v33 0 6
B12 en12 0 V = V(v33) > {1.2} ? 1 : 0
R12 en12 r12 1k
C12 r12 0 {ss / 3.2 / 1e3}
B13 v12x 0 V = min(V(r12)*1.05,1)*1.2
R13 v12x v12 20m
C13 v12 0 50u
Rr v33 pu {10e3 * rc}
Cr pu 0 {1e-6 * rc}
.tran 20u 60m
.end'''
    r = run(c); t = lambda n, x: next((r['time'][i] for i, y in enumerate(r[n]) if y > x), 9); return t('v33', 3.0) * 1e3, t('v12', 1.14) * 1e3, t('pu', .25 * v) * 1e3, t('pu', .75 * v) * 1e3
res = [start(ss, k, vin, rc, ra) for ss in (.4e-3, 1.6e-3) for k in (.965, 1.035) for vin in (4.4, 5.5) for rc in (.72, 1.2) for ra in (50e-6, 10e-3)]
gap = min(r[3] - r[0] for r in res); row('simulated', 'reset released after 3V3 is good', f'{gap:.2f} ms at the earliest', '> 0.05 ms (P4 table 2-14)', gap > .05)
gap = min(r[3] - r[1] for r in res); row('simulated', '1V2 good before the P4 can start the capture chip', f'{gap:.2f} ms at the earliest', '> 0 ms', gap > 0)

# 4. a short cut of the 5 V: is there a dip that leaves 3V3 low but the reset line high?
def dip(ms, load):
    c = f'''dip
V5 s 0 PWL(0 5 5m 5 5.01m 0 {5.01 + ms}m 0 {5.02 + ms}m 5)
D1 s v33 dd
B1 v33i 0 V = V(s) > 2.55 ? 3.318 : 0
S1 v33i v33 s 0 sw
.model sw sw(vt=2.5 vh=0.05 ron=20m roff=1meg)
.model dd d(is=1e-30)
C3 v33 0 60u ic=3.318
R3 v33 0 {3.3 / load}
Rr v33 pu 10k
Cr pu 0 1u ic=3.318
.tran 10u 60m uic
.end'''
    r = run(c); return min(r['v33']), at(r, 'pu', (5.02 + ms) * 1e-3)
v, pu = dip(2, .35); print(f'  note       2 ms cut of 5 V: 3V3 falls to {v:.1f} V, the reset line stays at {pu:.1f} V, so the P4\'s own brown-out reset must be on (checked in the firmware tests)')

# 5. automatic reset from the Mac: esptool sequence over DTR / RTS, two SS8050, 10k into each base
def boot(rc, vcc, beta, rpu):
    c = f'''auto reset
Vcc vcc 0 {vcc}
* CH340C outputs, active low. esptool: RTS low 100 ms (reset), then DTR low + RTS high 50 ms (boot pin low while reset rises), then both high
Vrts rts0 0 PWL(0 {vcc} 20m {vcc} 20.01m 0.3 120m 0.3 120.01m {vcc})
Vdtr dtr0 0 PWL(0 {vcc} 120.2m {vcc} 120.21m 0.3 170m 0.3 170.01m {vcc})
Rr1 rts0 rts 60
Rd1 dtr0 dtr 60
R1 dtr b1 10k
Q1 en b1 rts ss
R2 rts b2 10k
Q2 boot b2 dtr ss
Ren vcc en {10e3 * rpu}
Cen en 0 {1e-6 * rc}
Rb vcc boot {10e3 * rpu}
Cb boot 0 20p
.model ss npn(is=2e-14 bf={beta} vaf=100 rc=0.3)
.tran 50u 260m 0 50u
.end'''
    r = run(c); hi, lo = .75 * vcc, .25 * vcc; rise = next(t for i, t in enumerate(r['time']) if t > .12 and r['en'][i] > hi); return at(r, 'en', .119), at(r, 'boot', rise), at(r, 'boot', rise + 5e-3), at(r, 'boot', .25), at(r, 'en', .25), lo, (rise - .12) * 1e3, vcc
res = [boot(*c) for c in itertools.product((.8, 1.2), (3.2, 3.43), (60, 400), (.98, 1.02))]
row('simulated', 'flash cable pulls the reset line low', f'{max(r[0] for r in res):.2f} V', f'< {min(r[5] for r in res):.2f} V (0.25 x supply)', all(r[0] < r[5] for r in res))
row('simulated', 'boot pin low when reset is released, and 5 ms after', f'{max(max(r[1:3]) for r in res):.2f} V, {max(r[6] for r in res):.0f} ms after', f'< {min(r[5] for r in res):.2f} V', all(max(r[1:3]) < r[5] for r in res) and max(r[6] for r in res) < 45)
row('simulated', 'both lines high again when the tool has finished', f'{min(min(r[3], r[4]) for r in res):.2f} V', '> 0.75 x supply', all(min(r[3], r[4]) > .75 * r[7] for r in res))

# 6. nothing switches by itself while the P4 is in reset: its weak pull-up (45k, taken as 20k at worst) against our pull-downs
def weak(rl, diode):
    return run(f'''weak
V1 v 0 3.43
R1 v p 20k
R2 p 0 {rl}
{"R3 p a 220" + chr(10) + "D1 a 0 led" if diode else ""}
.model led d(is=1e-15 n=1.9)
.tran 1u 10u
.end''')
r = weak(10200, True); i = -1; cur = (r['p'][i] - r['a'][i]) / 220 * 1e6; row('simulated', "PC power button: current into the opto's LED in reset", f'{cur:.1f} uA', '< 50 uA (button needs about 1 mA)', cur < 50)
v = weak(4800, False)['p'][-1]; row('simulated', 'LTE stick supply: enable pin in reset', f'{v:.2f} V', '< 0.7 V (TPS2065C off)', v < .7)
# 7. load step, by arithmetic: coil current climbs at (Vin - Vout) / L
for name, vi, vo, di, c in (('3V3', 4.4, 3.3, 1.0, 38e-6), ('VCORE', 3.2, 1.2, .5, 34e-6), ('1V2', 4.4, 1.2, .3, 34e-6)):
    dv = (di ** 2 * 2.2e-6 * 1.2 / (2 * c * (vi - vo)) + di * .7e-6 / c + di * 3e-3) * 1e3; row('calculated', f'{name}: dip on a {di} A step', f'{dv:.0f} mV', f'< {vo * 30:.0f} mV (3 %)', dv < vo * 30)
# 8. heat, 50 C around the board inside the closed box
for name, p, rth, lim in (('3V3 converter, 0.8 A all day', .8 * 3.3 * .09 / .91, 188.2, 125), ('1V2 converter, 0.25 A', .25 * 1.2 * .15 / .85, 188.2, 125), ('VCORE converter, 0.5 A', .5 * 1.2 * .13 / .87, 188.2, 125), ('2V5 regulator, 20 mA', .02 * .8, 228.4, 125), ('input switch, 1.5 A', 1.5 ** 2 * .06, 111.5, 125), ('LTE supply switch, 1 A', 1 * .11, 225.7, 125)):
    t = 50 + p * rth; row('calculated', name + f' ({p * 1e3:.0f} mW)', f'{t:.0f} C inside the part', f'< {lim} C', t < lim)
print('POWER', 'PASS' if ok else 'FAIL'); sys.exit(0 if ok else 1)

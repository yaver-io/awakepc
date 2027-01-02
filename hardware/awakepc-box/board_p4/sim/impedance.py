"""Differential impedance of the HDMI, camera (CSI) and USB pairs, by a 2-D field solver (finite volumes, no libraries).

Stack-up: JLCPCB JLC06161H-3313, 6 layers, 1.6 mm. Pairs run on the outer layers, 0.0994 mm above a solid ground plane.
The solver itself is checked first against Cohn's exact formula for edge-coupled stripline, so a wrong solver fails too.
"""
import math, sys
C0, E0 = 299792458.0, 8.8541878128e-12
H, T, ER = .0994, .035, 4.1                       # prepreg 3313: thickness, finished outer copper, dielectric constant
MASK, EM = .020, 3.8                              # solder mask
GEOMETRY = {'HDMI and CSI, 100 ohm': (.100, .150, 100.0), 'USB high speed, 90 ohm': (.130, .130, 90.0)}      # width, gap (mm), target

def lines(marks, top, fine, grow=1.28):
    """Grid lines: fine near every mark, growing away from it."""
    marks = sorted(marks); out = [marks[0]]
    for a, b in zip(marks, marks[1:]):
        left, right = [a], [b]; sl = sr = min(fine, (b - a) / 4)
        while right[-1] - left[-1] > sl + sr:
            if sl <= sr: left.append(left[-1] + sl); sl *= grow
            else: right.append(right[-1] - sr); sr *= grow
        out += left[1:] + right[::-1]
    s = fine
    while out[-1] < top: out.append(out[-1] + s); s *= grow
    return out

def capacitance(w, s, h, t, er, lid=None, mask=0, em=1, fine=.003):
    """Odd mode, one half: x = 0 is an electric wall. Returns (C with dielectric, C in air) per metre."""
    X = lines([0, s / 2, s / 2 + w], s / 2 + w + (lid or h) * 8 + 1, fine)
    ym = [0, h] + ([h + t] if t else []) + ([h + t + mask] if mask else []) + ([lid] if lid else [])
    Y = lines(ym, lid if lid else h * 14 + 1, fine); nx, ny = len(X), len(Y); eps = 1e-9
    def e(x, y):
        if lid or y < h: return er
        over = s / 2 - mask < x < s / 2 + w + mask
        return em if mask and y < h + (t + mask if over else mask) else 1.0
    def solve(diel):
        mid = lambda v, i: (v[i] + v[i + 1]) / 2
        cell = [[e(mid(X, i), mid(Y, j)) if diel else 1.0 for i in range(nx - 1)] for j in range(ny - 1)]
        metal = [[s / 2 - eps <= X[i] <= s / 2 + w + eps and h - eps <= Y[j] <= h + t + eps for i in range(nx)] for j in range(ny)]
        V = [[1.0 if metal[j][i] else 0.0 for i in range(nx)] for j in range(ny)]; rows = []
        def gx(i, j): return (cell[j - 1][i] * (Y[j] - Y[j - 1]) + (cell[j][i] * (Y[j + 1] - Y[j]) if j < ny - 1 else 0)) / 2 / (X[i + 1] - X[i])
        def gy(i, j): return (cell[j][i - 1] * (X[i] - X[i - 1]) + (cell[j][i] * (X[i + 1] - X[i]) if i < nx - 1 else 0)) / 2 / (Y[j + 1] - Y[j])
        for j in range(1, ny - 1):
            for i in range(1, nx - 1):
                if metal[j][i]: continue
                a, b, c, d = gx(i - 1, j), gx(i, j), gy(i, j - 1), gy(i, j); k = a + b + c + d; rows.append((j, i, a / k, b / k, c / k, d / k))
        om = 1.93
        for it in range(4000):
            m = 0
            for j, i, a, b, c, d in rows:
                v = V[j]; o = v[i]; n = o + om * (a * v[i - 1] + b * v[i + 1] + c * V[j - 1][i] + d * V[j + 1][i] - o); v[i] = n
                if abs(n - o) > m: m = abs(n - o)
            if m < 2e-6: break
        q = 0                                     # charge on the metal = flux through every link that leaves it
        for j in range(ny):
            for i in range(nx):
                if not metal[j][i]: continue
                for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    if metal[j + dj][i + di]: continue
                    q += (gx(min(i, i + di), j) if di else gy(i, min(j, j + dj))) * (1 - V[j + dj][i + di])
        return q * E0
    return solve(True), solve(False)
def zdiff(*a, **k): c, c0 = capacitance(*a, **k); return 2 / (C0 * math.sqrt(c * c0)), math.sqrt(c / c0)

def agm(a, b):
    while abs(a - b) > 1e-14: a, b = (a + b) / 2, math.sqrt(a * b)
    return a
def cohn(w, s, b, er):
    k = math.tanh(math.pi * w / 2 / b) / math.tanh(math.pi * (w + s) / 2 / b); kk = math.sqrt(1 - k * k)
    return 2 * 30 * math.pi / math.sqrt(er) * agm(1, kk) / agm(1, k)           # K(k')/K(k) = AGM(1,k')/AGM(1,k)

def main():
    ok = True
    for w, s, b in ((.15, .15, .4), (.1, .2, .3)):
        z, _ = zdiff(w, s, b / 2, 0, 4.1, lid=b); e = cohn(w, s, b, 4.1); good = abs(z / e - 1) < .02; ok &= good
        print(f'solver check, stripline w {w} s {s} b {b}: solver {z:.1f} ohm, Cohn exact {e:.1f} ohm  {"PASS" if good else "FAIL"}')
    for name, (w, s, want) in GEOMETRY.items():
        z, n = zdiff(w, s, H, T, ER, mask=MASK, em=EM); worst = []
        for dw, hh, er in ((+.015, H * .9, ER + .2), (-.015, H * 1.1, ER - .2)): worst.append(zdiff(w + dw, s - dw, hh, T, er, mask=MASK, em=EM)[0])
        good = abs(z / want - 1) < .05; ok &= good
        print(f'{name}: width {w} gap {s} -> {z:.1f} ohm, {n / C0 * 1e9:.2f} ps/mm  {"PASS" if good else "FAIL"};  etch +-15 um, prepreg +-10 %, Dk +-0.2 together: {min(worst):.0f} to {max(worst):.0f} ohm')
    print('IMPEDANCE', 'PASS' if ok else 'FAIL'); return 0 if ok else 1
if __name__ == '__main__': sys.exit(main())

"""The fast pairs, drawn by hand: HDMI and camera 100 ohm (0.10 / 0.15 mm), USB high speed 90 ohm (0.13 / 0.13 mm), all over solid ground.

The autorouter never moves them (locked). Every pair is made equal in length with small bumps; check_pairs() prints the lengths.
"""
import math
W100, P100 = .10, .25                              # width and centre distance
W90, P90 = .13, .26
VIA = 1.5                                          # mm of height between the outer copper layers, counted for a layer change
length = lambda p: sum(math.dist(a, c) for a, c in zip(p, p[1:]))

def bumps(path, i, extra, side, a=.42, flat=.3):
    """Add `extra` mm to path in its vertical piece i -> i+1 with square bumps of height <= a on one side (+1 right, -1 left)."""
    if extra < .01: return path
    n = math.ceil(extra / 2 / a); h = extra / 2 / n; (x, y0), (x1, y1) = path[i], path[i + 1]; assert abs(x - x1) < 1e-6
    d = 1 if y1 > y0 else -1; need = n * 2 * flat + flat; room = abs(y1 - y0); assert need <= room, (need, room, extra)
    y = y0 + d * ((room - need) / 2 + flat); out = []
    for _ in range(n): out += [(x, y), (x + side * h, y), (x + side * h, y + d * flat), (x, y + d * flat)]; y += d * 2 * flat
    return path[:i + 1] + out + path[i + 1:]
def put(b, net, path, w, layer):
    path = [q for i, q in enumerate(path) if not i or math.dist(q, path[i - 1]) > 1e-6]; b.track(net, [(round(x, 4), round(y, 4)) for x, y in path], w, layer)

def side(c, d):
    """Parallel line to the centre line c at distance d (+ = to the right of travel on the screen, where y grows downward), mitred at the corners."""
    n = []
    for (x0, y0), (x1, y1) in zip(c, c[1:]): l = math.hypot(x1 - x0, y1 - y0); n.append((-(y1 - y0) / l, (x1 - x0) / l))
    o = [(c[0][0] + d * n[0][0], c[0][1] + d * n[0][1])]
    for p, a, z in zip(c[1:-1], n, n[1:]): k = d / (1 + a[0] * z[0] + a[1] * z[1]); o.append((p[0] + k * (a[0] + z[0]), p[1] + k * (a[1] + z[1])))
    return o + [(c[-1][0] + d * n[-1][0], c[-1][1] + d * n[-1][1])]
def even(a, z, da, dz):
    """Add bumps to the shorter of two lists of pieces, on its longest vertical piece, on the outer side (da, dz: +1 right, -1 left on the board)."""
    la, lz = sum(map(length, a)), sum(map(length, z)); s, out = (a, da) if la < lz else (z, dz); best = None
    for j, p in enumerate(s):
        if len(s) == 3 and j != 1: continue                                # a pair that changes layers: on the back, where there is room
        for i in range(len(p) - 1):
            if abs(p[i][0] - p[i + 1][0]) < 1e-6 and (best is None or abs(p[i][1] - p[i + 1][1]) > best[0]): best = (abs(p[i][1] - p[i + 1][1]), j, i)
    s[best[1]] = bumps(s[best[1]], best[2], abs(la - lz), out)

def route(b, P4, TC, HD, H):
    px, py = P4; tx, ty = TC; out = {}; r = .65; h = P100 / 2
    # ------------------------------------------------------------ HDMI: socket -> ESD -> TC358743 balls C..F, columns 1 (P, outer) and 2 (N)
    yc, ye = HD[1] - 5, 66.5; top = HD[1] - 5.95
    for k, (name, cx) in enumerate((('CK', 44.75), ('D0', 46.25), ('D1', 47.75), ('D2', 49.25))):
        ball = tx + (k - 1.5) * r; m = ball - r / 4; yP, yN = ty + 3.5 * r, ty + 2.5 * r; y1, y3 = 65.35, 62.7
        c = [(cx, y1), (cx, y3 + abs(m - cx)), (m, y3), (m, 62.3)]; c = [q for i, q in enumerate(c) if not i or q != c[i - 1]]
        sock = lambda s: [(cx + s * .5, yc), (cx + s * .5, top - .25), (cx + s * .25, top - .5), (cx + s * .25, ye + .39)]
        P = [sock(1), [(cx + .25, ye - .39), (cx + .25, y1 + .125)] + side(c, h) + [(ball, 62.3 - (ball - m - h)), (ball, yP)]]
        N = [sock(-1), [(cx - .25, ye - .39), (cx - .25, y1 + .125)] + side(c, -h) + [(ball - r / 2, 62.3 - (r / 4 - h)), (ball - r / 2, yN + r / 2), (ball, yN)]]
        even(P, N, 1, -1)
        for s, net, q in ((1, f'H_{name}P', P), (-1, f'H_{name}N', N)):
            for piece in q: put(b, net, piece, W100, 'F')
            put(b, net, [(cx + s * .25, ye + .39), (cx + s * .25, ye - .39)], W100, 'F')
        out['HDMI ' + name] = (f'H_{name}P', f'H_{name}N', round(sum(map(length, P)), 3), round(sum(map(length, N)), 3), 100)
    # ------------------------------------------------------------ camera: balls C (clock), D (lane 1), E (lane 0); P4 pins 42..47 = D0N D0P CKP CKN D1N D1P
    land = py + 4.975; pin = lambda n: px - 4.375 + (n - 27) * .35; yP, yN = ty - 3.5 * r, ty - 2.5 * r; yb = 56.0
    def leave(row):
        x = tx + ('ABCDEFGH'.index(row) - 3.5) * r; m = x - r / 4
        return m, [(x, yN), (x - r / 2, yN - r / 2), (x - r / 2, yb), (m - h, yb - (r / 4 - h))], [(x, yP), (x, yb), (m + h, yb - (r / 4 - h))]
    y0 = yb - (r / 4 - h)
    # lane 0 stays on the front; it is a few mm shorter than the other two: 6 ps per mm against a bit of about 1000 ps, so no meander
    m, N, P = leave('E'); mid = (pin(42) + pin(43)) / 2; c = [(m, y0), (m, 48.0), (mid, 48.0 - abs(m - mid)), (mid, 46.9)]
    N = [N + side(c, -h)[1:] + [(pin(42), 46.9 - (.175 - h)), (pin(42), land)]]; P = [P + side(c, h)[1:] + [(pin(43), 46.9 - (.175 - h)), (pin(43), land)]]; even(P, N, 1, -1)
    put(b, 'CSI_D0N', N[0], W100, 'F'); put(b, 'CSI_D0P', P[0], W100, 'F'); out['CSI D0'] = ('CSI_D0P', 'CSI_D0N', round(length(P[0]), 3), round(length(N[0]), 3), 100)
    # clock and lane 1 dive under lane 0 on the back; the clock's two upper vias stand one above the other, which swaps its P and N as the P4 wants them
    g, yv = .25, 54.6                                                  # half via distance, height of the lower vias
    for name, row, xv, c, twist in (('CK', 'C', 45.3, [(45.3, 54.1), (45.3, 51.05), (47.5, 48.85), (47.6, 48.85)], 1), ('D1', 'D', 46.3, [(46.3, 54.1), (46.3, 52.85), (48.7, 50.45), (48.7, 50.4)], 0)):
        m, N, P = leave(row)
        e = y0 - (0 if twist else .2); N = [N + [(m - h, e), (xv - g, e - abs(m - h - xv + g)), (xv - g, yv)]]; P = [P + [(m + h, e - .15), (xv + g, e - .15 - abs(m + h - xv - g)), (xv + g, yv)]]
        n, p = [(xv - g, yv), (xv - g, yv - .375)] + side(c, -h), [(xv + g, yv), (xv + g, yv - .375)] + side(c, h)
        if twist:
            uN, uP = (47.925, 48.6), (47.925, 49.1); N += [n + [(c[-1][0] + .125, 48.6), uN], [uN, (pin(45), land)]]; P += [p + [(c[-1][0] + .125, 49.1), uP], [uP, (pin(44), 48.75), (pin(44), land)]]
        else:
            uN, uP = (48.45, 49.9), (48.95, 49.9); N += [n + [(uN[0], 50.275), uN], [uN, (uN[0], 48.6), (pin(46), 48.6 - (uN[0] - pin(46))), (pin(46), land)]]; P += [p + [(uP[0], 50.275), uP], [uP, (uP[0], 48.6), (pin(47) - .02, 48.6 - (uP[0] - pin(47) + .02)), (pin(47) - .02, land)]]
        even(P, N, 1, -1)
        for net, q in ((f'CSI_{name}N', N), (f'CSI_{name}P', P)):
            for piece, l in zip(q, 'FBF'): put(b, net, piece, W100, l)
            for v in (q[1][0], q[1][-1]): b.via(net, round(v[0], 4), round(v[1], 4), .4, .2)
        out['CSI ' + name] = (f'CSI_{name}P', f'CSI_{name}N', round(sum(map(length, P)) + 2 * VIA, 3), round(sum(map(length, N)) + 2 * VIA, 3), 100)
    for x, y in ((44.5, 54.6), (48.0, 50.2)): b.via('GND', x, y, .4, .2)          # the return current changes planes here
    put(b, 'CSI_REXT', [(pin(48), land), (48.957, 46.9)], W100, 'F'); b.via('CSI_REXT', 48.957, 46.9, .4, .2)          # the only way out between lane 1 and USB
    # ------------------------------------------------------------ USB high speed: P4 pins 49 (D-) and 50 (D+) -> ESD -> USB-C
    u = P90 / 2; xm, xq = pin(49), pin(50); mid = (xm + xq) / 2; cx = 61.5; yt, yb = 67.6 - .39, 67.6 + .39
    c = [(mid, 47.3), (mid, 49.3), (cx, 49.3 + cx - mid), (cx, 66.6)]; f = lambda s, x0: [(x0, land), (x0, 47.3 - (.175 - u))] + side(c, -s * u) + [(cx + s * .25, 66.6 + .25 - u), (cx + s * .25, yt), (cx + s * .25, yb), (cx + s * .25, 72.3)]
    M, Q = [f(-1, xm)], [f(1, xq)]; even(Q, M, 1, -1); put(b, 'PC_DM', M[0], W90, 'F'); put(b, 'PC_DP', Q[0], W90, 'F')
    out['USB HS'] = ('PC_DP', 'PC_DM', round(length(Q[0]), 3), round(length(M[0]), 3), 90)
    # the second side of the USB-C contact row: D+ round below A7, D- over the back
    put(b, 'PC_DP', [(61.75, 72.3), (61.75, 73.45), (62.75, 73.45), (62.75, 72.3)], W90, 'F')
    put(b, 'PC_DM', [(62.25, 72.3), (62.25, 70.9)], W90, 'F'); put(b, 'PC_DM', [(61.25, 70.9), (62.25, 70.9)], W90, 'B'); b.via('PC_DM', 61.25, 70.9); b.via('PC_DM', 62.25, 70.9)
    b.pairs.update(out)

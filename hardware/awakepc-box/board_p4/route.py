"""Routing bridge (KiCad's Python): route.py fanout BOARD | export BOARD out.dsn | finish BOARD in.ses

fanout puts a via from every ground and supply pad straight into its plane, so the router only has signals left to do.
The router works on the two outer layers; the four inner ones stay whole planes.
"""
import json, math, sys
from pathlib import Path
import pcbnew as pcb
import sexpdata as sx
from cad_helpers import node, get
from htlib import HERE, vec
tag = lambda v: str(v[0]) if isinstance(v, list) and v else ''
MM = pcb.ToMM; LAYER = {'F': pcb.F_Cu, 'B': pcb.B_Cu, 'In1': pcb.In1_Cu, 'In2': pcb.In2_Cu, 'In3': pcb.In3_Cu, 'In4': pcb.In4_Cu}
WIDTH = {300: ('VBUS_PC', 'VBUS_PWR', 'VBUS_A', 'U2_SW', 'U6_SW', 'U10_SW', 'VDDA'), 200: ('V_FLASH', 'V_PSRAM', 'V_DPHY', 'V_LDO4', 'AVDD33', 'AVDD12', 'VMIPI', '2V5', 'PHY_1V2', 'HDMI_5V')}     # um
VIA_D, VIA_H, GAP = .45, .2, .1
def load(n): return pcb.LoadBoard(str(HERE / n / f'{n}.kicad_pcb')), json.loads((HERE / n / 'design_manifest.json').read_text())
def planes(m):
    p = {net: pts for net, pts, l in m['pours'] if l == 'In2' and net != 'GND'}; return {'GND': None, '3V3': None, **p}
def inside(x, y, poly, edge=.35):
    hit = False
    for (x0, y0), (x1, y1) in zip(poly, poly[1:] + poly[:1]):
        if (y0 > y) != (y1 > y) and x < (x1 - x0) * (y - y0) / (y1 - y0) + x0: hit = not hit
        if seg((x, y), (x0, y0), (x1, y1)) < edge: return False
    return hit
def seg(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]; l = dx * dx + dy * dy; t = max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) if l else 0
    return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)
def segseg(a, b, c, d):
    def o(p, q, r): return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    if o(a, b, c) * o(a, b, d) < 0 and o(c, d, a) * o(c, d, b) < 0: return 0
    return min(seg(a, c, d), seg(b, c, d), seg(c, a, b), seg(d, a, b))
class Space:
    """Everything already on the board, as circles, segments and rectangles with their net."""
    def __init__(s, b, w, h):
        s.w, s.h = w, h; s.pads, s.tracks, s.vias = [], [], []
        for f in b.GetFootprints():
            for q in f.Pads():
                c = q.GetPosition(); z = q.GetSize(); a = math.radians(q.GetOrientationDegrees()); sx_, sy_ = MM(z.x), MM(z.y)
                if abs(math.sin(a)) > .7: sx_, sy_ = sy_, sx_
                s.pads.append((MM(c.x), MM(c.y), sx_ / 2, sy_ / 2, q.GetNetname(), MM(q.GetDrillSize().x), q.GetNumber() == '105', q.GetShape() == pcb.PAD_SHAPE_CIRCLE))
        for t in b.GetTracks():
            if t.GetClass() == 'PCB_VIA': s.vias.append((MM(t.GetPosition().x), MM(t.GetPosition().y), MM(t.GetWidth(pcb.F_Cu)) / 2, t.GetNetname()))
            else: s.tracks.append(((MM(t.GetStart().x), MM(t.GetStart().y)), (MM(t.GetEnd().x), MM(t.GetEnd().y)), MM(t.GetWidth()) / 2, t.GetNetname(), t.GetLayer()))
    def rect(s, p, q): return max(math.hypot(p[0] - q[0], p[1] - q[1]) - q[2], 0) if q[7] else math.hypot(max(abs(p[0] - q[0]) - q[2], 0), max(abs(p[1] - q[1]) - q[3], 0))
    def via_ok(s, x, y, net, r=VIA_D / 2):
        if not (.9 < x < s.w - .9 and .9 < y < s.h - .9) or (x < 6.9 and 20 < y < 64): return False           # edge, and the radio's antenna field
        for q in s.pads:
            d = s.rect((x, y), q)
            if q[4] != net and d < r + GAP: return False
            if q[4] == net and not q[6] and d < r + .02: return False                            # no open via in a solder land
            if q[5] and math.hypot(x - q[0], y - q[1]) < q[5] / 2 + r + .22: return False
        for a, c, w, n, l in s.tracks:
            if n != net and seg((x, y), a, c) < r + w + GAP: return False
        return all(math.hypot(x - v[0], y - v[1]) > (r + v[2] + GAP if v[3] != net else VIA_H + .26) for v in s.vias)
    def track_ok(s, a, c, net, w, l=pcb.F_Cu):
        for q in s.pads:
            if q[4] == net: continue
            k = max(2, int(math.dist(a, c) / .05))
            if min(s.rect((a[0] + (c[0] - a[0]) * i / k, a[1] + (c[1] - a[1]) * i / k), q) for i in range(k + 1)) < w / 2 + GAP: return False
        return all(n == net or ly != l or segseg(a, c, p, q) > w / 2 + hw + GAP for p, q, hw, n, ly in s.tracks) and all(v[3] == net or seg((v[0], v[1]), a, c) > v[2] + w / 2 + GAP for v in s.vias)
def add_track(b, a, c, w, l, net):
    t = pcb.PCB_TRACK(b); t.SetStart(vec(*a)); t.SetEnd(vec(*c)); t.SetWidth(pcb.FromMM(w)); t.SetLayer(l); t.SetNet(net); t.SetLocked(True); b.Add(t)
def add_via(b, x, y, net, d=VIA_D, h=VIA_H):
    v = pcb.PCB_VIA(b); v.SetPosition(vec(x, y)); v.SetWidth(pcb.F_Cu, pcb.FromMM(d)); v.SetDrill(pcb.FromMM(h)); v.SetNet(net); v.SetLocked(True); b.Add(v)
def fanout(n):
    b, m = load(n); S = Space(b, m['w'], m['h']); P = {'/' + k: v for k, v in planes(m).items()}; todo, good, left = [], [], []; drilled = {(f.GetReference(), q.GetNumber()) for f in b.GetFootprints() for q in f.Pads() if q.GetDrillSize().x}
    for f in b.GetFootprints():
        for q in f.Pads():
            if q.GetNetname() in P and q.GetAttribute() == pcb.PAD_ATTRIB_SMD and q.GetNumber() not in ('105',):
                c = q.GetPosition(); z = q.GetSize(); area = MM(z.x) * MM(z.y); small = min(MM(z.x), MM(z.y))
                todo.append(((0 if q.GetNetname() != '/GND' else 1) if f.GetReference() in ('U1', 'U4') else 2, area, f.GetReference(), q, (MM(c.x), MM(c.y)), small, q.GetNetname()))
    todo.sort(key=lambda t: t[:2])
    for _, area, ref, q, c, small, net in todo:
        want = 3 if area > 2 else 2 if area > .7 else 1; got = 0; w = min(small, .3 if area > .3 else .2); w = .15 if ref in ('U1', 'U4') else w
        r = small / 2 + .1; vd = .4 if ref in ('U1', 'U4') else VIA_D
        while r < 2.6 and got < want:
            for k in range(32):
                x, y = c[0] + r * math.cos(k * math.pi / 16), c[1] + r * math.sin(k * math.pi / 16)
                if P[net] and not inside(x, y, P[net]): continue
                if S.via_ok(x, y, net, vd / 2) and S.track_ok(c, (x, y), net, w):
                    add_via(b, x, y, q.GetNet(), vd); add_track(b, c, (x, y), w, pcb.F_Cu, q.GetNet()); S.vias.append((x, y, vd / 2, net)); S.tracks.append((c, (x, y), w / 2, net, pcb.F_Cu)); got += 1
                    if got >= want: break
            r += .1
        if got: good.append((c, net))
        else: left.append((ref, q, c, net, w))
    for _ in range(4):                                                                                  # a ball with no room for its own via joins a neighbour of the same net
        for e in list(left):
            ref, q, c, net, w = e
            for o, m2 in sorted(good, key=lambda g: math.dist(g[0], c)):
                if m2 == net and math.dist(o, c) < 1.4 and S.track_ok(c, o, net, w): add_track(b, c, o, w, pcb.F_Cu, q.GetNet()); S.tracks.append((c, o, w / 2, net, pcb.F_Cu)); good.append((c, net)); left.remove(e); break
    lost = [f'{e[0]}.{e[1].GetNumber()} {e[3]}' for e in left if (e[0], e[1].GetNumber()) not in drilled]
    print('fan-out:', len(todo), 'plane pads,', len(lost), 'without a via', lost); pcb.SaveBoard(str(HERE / n / f'{n}.kicad_pcb'), b)
    (HERE / n / 'fanout_lost.json').write_text(json.dumps(lost))
def export(n, path):
    b, m = load(n); b.SetCopperLayerCount(2); assert pcb.ExportSpecctraDSN(b, path)
    p = Path(path); d = sx.loads(p.read_text().replace('[', 'ZZO').replace(']', 'ZZC').replace('(string_quote ")', '(string_quote QUOTE)'))
    net = get(d, 'network'); via = get(get(d, 'structure'), 'via')[1]; done = {'/' + x for x in planes(m)}
    for c in net:
        if tag(c) == 'net' and str(c[1]) in done: c[:] = c[:2]                                     # these pads already sit on their plane
    names = {str(c[1]) for c in net if tag(c) == 'net'}; special = {w: {'/' + x for x in v} & names for w, v in WIDTH.items()}; taken = set().union(*special.values())
    for c in net:
        if tag(c) == 'class': c[:] = c[:2] + [x for x in c[2:] if isinstance(x, list) or str(x) not in taken]
    net[:] = [c for c in net if not (tag(c) == 'class' and not any(not isinstance(x, list) for x in c[2:]))]
    for w, v in special.items():
        if v: net.append(node('class', f'W{w}', *sorted(v), node('circuit', node('use_via', via)), node('rule', node('width', w), node('clearance', 100))))
    p.write_text(sx.dumps(d).replace('ZZO', '[').replace('ZZC', ']').replace('(string_quote QUOTE)', '(string_quote ")'))
def finish(n, path):
    b, m = load(n); d = sx.loads(Path(path).read_text().replace('[', 'ZZO').replace(']', 'ZZC')); R = get(d, 'routes'); res = get(R, 'resolution'); k = {'um': 1e-3, 'mm': 1, 'mil': .0254}[str(res[1])] / res[2]
    have = {(t.GetStart().x, t.GetStart().y, t.GetEnd().x, t.GetEnd().y, t.GetLayer()) for t in b.GetTracks()}; hv = {(round(MM(t.GetPosition().x), 2), round(MM(t.GetPosition().y), 2)) for t in b.GetTracks() if t.GetClass() == 'PCB_VIA'}; new = [0, 0]
    for c in get(R, 'network_out')[1:]:
        if tag(c) != 'net': continue
        net = b.FindNet(str(c[1]))
        for e in c[2:]:
            if tag(e) == 'wire':
                q = get(e, 'path'); pts = [(q[i] * k, -q[i + 1] * k) for i in range(3, len(q), 2)]; l = pcb.F_Cu if str(q[1]) == 'F.Cu' else pcb.B_Cu
                for a, z in zip(pts, pts[1:]):
                    A, Z = vec(*a), vec(*z)
                    if (A.x, A.y, Z.x, Z.y, l) in have or (Z.x, Z.y, A.x, A.y, l) in have: continue
                    t = pcb.PCB_TRACK(b); t.SetStart(A); t.SetEnd(Z); t.SetWidth(pcb.FromMM(q[2] * k)); t.SetLayer(l); t.SetNet(net); b.Add(t); new[0] += 1
            elif tag(e) == 'via':
                x, y = e[2] * k, -e[3] * k
                if (round(x, 2), round(y, 2)) in hv: continue
                add_via(b, x, y, net); new[1] += 1
    print('router:', new[0], 'pieces of track,', new[1], 'vias')
    pour(b, m); pcb.SaveBoard(str(HERE / n / f'{n}.kicad_pcb'), b)
def pour(b, m):
    for i, (net, pts, l) in enumerate(m['pours']):
        z = pcb.ZONE(b); z.SetLayer(LAYER[l]); z.SetNetCode(b.FindNet('/' + net).GetNetCode()); z.SetLocalClearance(pcb.FromMM(.2 if l in 'FB' else .15)); z.SetThermalReliefGap(pcb.FromMM(.2)); z.SetThermalReliefSpokeWidth(pcb.FromMM(.25))
        z.SetMinThickness(pcb.FromMM(.15)); z.SetIslandRemovalMode(pcb.ISLAND_REMOVAL_MODE_ALWAYS); z.SetAssignedPriority(0 if net == 'GND' else 5)
        if l not in 'FB': z.SetPadConnection(pcb.ZONE_CONNECTION_FULL)
        o = z.Outline(); o.NewOutline()
        for x, y in pts: o.Append(pcb.FromMM(x), pcb.FromMM(y))
        b.Add(z)
    b.BuildConnectivity(); pcb.ZONE_FILLER(b).Fill(b.Zones()); stitch(b, m); b.BuildConnectivity(); pcb.ZONE_FILLER(b).Fill(b.Zones())
def stitch(b, m):
    """Extra ground vias on a grid wherever there is room in every layer."""
    S = Space(b, m['w'], m['h']); g = b.FindNet('/GND'); n = 0; y = 2.0; solid = [pts for net, pts, l in m['pours'] if l == 'In2' and net != 'GND']
    zs = [z for z in b.Zones() if z.GetNetname() == '/GND' and z.GetLayer() in (pcb.F_Cu, pcb.B_Cu)]
    while y < m['h'] - 2:
        x = 2.0
        while x < m['w'] - 2:
            if not (x < 6.6 and 31.5 < y < 52.5) and S.via_ok(x, y, '/GND') and all(z.HitTestFilledArea(z.GetLayer(), vec(x, y), 0) for z in zs): add_via(b, x, y, g); S.vias.append((x, y, VIA_D / 2, '/GND')); n += 1
            x += 2.5
        y += 2.5
    print('ground vias added', n)
if __name__ == '__main__': {'export': export, 'finish': finish, 'fanout': fanout}[sys.argv[1]](*sys.argv[2:])

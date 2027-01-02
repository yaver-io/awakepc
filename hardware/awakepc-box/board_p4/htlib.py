"""Board generator (run with KiCad's bundled Python).

A board file fills a Board(): add() parts with nets by pin name or number, track() copper that must be exact,
via(), pour() areas. build() writes schematic, netlist, unrouted board and project rules.
"""
from pathlib import Path
import json, math, os, re, subprocess, uuid
import xml.etree.ElementTree as ET
import pcbnew as pcb
import sexpdata as sx
import cad_helpers as h
from cad_helpers import node, get, children, prop, symbol, S

HERE = Path(__file__).resolve().parent
CLI = os.environ.get('KICAD_CLI', '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli')
R0402, C0402 = 'Resistor_SMD:R_0402_1005Metric', 'Capacitor_SMD:C_0402_1005Metric'
C0603, C0805 = 'Capacitor_SMD:C_0603_1608Metric', 'Capacitor_SMD:C_0805_2012Metric'
RES = {'0R': ('0402WGF0000TCE', 'C17168'), '22R': ('0402WGF220JTCE', 'C25092'), '33R': ('0402WGF330JTCE', 'C25105'), '49.9R': ('0402WGF499JTCE', 'C25120'), '220R': ('0402WGF2200TCE', ''),
       '1k': ('0402WGF1001TCE', 'C11702'), '1.5k': ('0402WGF1501TCE', 'C25867'), '2k': ('0402WGF2001TCE', 'C4109'), '4.02k': ('0402WGF4021TCE', ''), '4.7k': ('0402WGF4701TCE', 'C25900'),
       '5.1k': ('0402WGF5101TCE', 'C25905'), '10k': ('0402WGF1002TCE', 'C25744'), '12.1k': ('0402WGF1212TCE', ''), '47k': ('0402WGF4702TCE', ''), '100k': ('0402WGF1003TCE', 'C25741'),
       '330k': ('0402WGF3303TCE', ''), '73.2k': ('0402WGF7322TCE', ''), '499k': ('0402WGF4993TCE', '')}
CAP = {'15p': ('0402CG150J500NT', 'C1548', C0402), '18p': ('0402CG180J500NT', 'C1549', C0402), '22p': ('0402CG220J500NT', 'C1555', C0402), '470p': ('CL05B471KB5NNNC', '', C0402),
       '10n': ('CL05B103KB5NNNC', 'C15195', C0402), '100n': ('CL05B104KO5NNNC', 'C1525', C0402), '1u': ('CL05A105KA5NQNC', 'C52923', C0402), '4.7u': ('CL05A475MP5NRNC', 'C23733', C0402),
       '10u': ('CL10A106KP8NNNC', 'C19702', C0603), '22u': ('CL21A226MAQNNNE', 'C45783', C0805)}
def vec(x, y): return pcb.VECTOR2I(pcb.FromMM(x), pcb.FromMM(y))
def units(sym):
    """unit number -> pins; pins of unit 0 belong to every unit, here to the first."""
    out = {}
    for sub in children(sym, 'symbol'):
        u, style = map(int, sub[1].rsplit('_', 2)[-2:])
        if style > 1: continue
        for p in children(sub, 'pin'): out.setdefault(max(u, 1), []).append(p)
    return out or {1: []}

def tri(sym):
    """The SPI output of a MCP23S17 is released while it is not selected; KiCad's symbol calls it a plain output."""
    for ps in units(sym).values():
        for q in ps:
            if get(q, 'name')[1] in ('SO', 'MISO') and sym[1] != 'x' and q[1] == S('output'): q[1] = S('tri_state')
            if get(q, 'name')[1] == 'V3': q[1] = S('passive')      # CH340C on 3.3 V: pin V3 is tied to the supply
    return sym


class Board:
    def __init__(s, name, rev, w, hgt, title, notes, layers=2, flags=('GND',)):
        s.name, s.rev, s.w, s.h, s.title, s.notes, s.layers, s.flags = name, rev, w, hgt, title, notes, layers, flags
        s.dir = HERE / name; s.dir.mkdir(exist_ok=True)
        s.parts, s.tracks, s.vias, s.pours, s.texts, s.planes, s.pairs, s.n, s.lines = [], [], [], [], [], {}, {}, {'R': 0, 'C': 0}, []
    def uid(s, key): return str(uuid.uuid5(uuid.NAMESPACE_URL, f'awakepc:board:{s.name}:{key}'))
    def add(s, ref, value, lib, fp, nets, xy, angle=0, mpn='', lcsc='', method='SMT'):
        sym = [(get(p, 'number')[1], get(p, 'name')[1]) for ps in units(symbol(lib)).values() for p in ps]
        known = {a for a, _ in sym} | {b for _, b in sym}
        assert not set(nets) - known, (ref, set(nets) - known)
        s.parts.append(dict(ref=ref, value=value, libid=lib, footprint=fp, pins={a: nets.get(a, nets.get(b)) for a, b in sym},
                            xy=xy, angle=angle, mpn=mpn, lcsc=lcsc, method=method))
    def r(s, value, a, b, xy, angle=0):
        s.n['R'] += 1; s.add(f"R{s.n['R']}", value, 'Device:R', R0402, {'1': a, '2': b}, xy, angle, *RES[value])
    def c(s, value, a, xy, angle=0, b='GND'):
        s.n['C'] += 1; mpn, lcsc, fp = CAP[value]
        s.add(f"C{s.n['C']}", value, 'Device:C', fp, {'1': a, '2': b}, xy, angle, mpn, lcsc)
    def via(s, net, x, y, size=.45, drill=.2): s.vias.append((net, x, y, size, drill))
    def track(s, net, pts, width=1.0, layer='F'): s.tracks.append((net, pts, width, layer))
    def pour(s, net, pts, layer): s.pours.append((net, pts, layer))
    def text(s, t, x, y, size=1.0, layer='F.SilkS', angle=0): s.texts.append((t, x, y, size, layer, angle))
    def line(s, a, b, width=.3): s.lines.append((a, b, width))

    # ------------------------------------------------------------------------------------------------ schematic
    def schematic(s):
        libs = {p['libid']: tri(symbol(p['libid'])) for p in s.parts}; libs['power:PWR_FLAG'] = symbol('power:PWR_FLAG')
        sch = node('kicad_sch', node('version', 20250114), node('generator', S('eeschema')), node('uuid', s.uid('sheet')),
                   node('paper', 'A0'), node('lib_symbols', *libs.values()))
        sch.append(node('title_block', node('title', s.title), node('rev', s.rev), *[node('comment', i, t) for i, t in enumerate(s.notes, 1)]))
        flags = [dict(ref=f'#FLG{i}', value='PWR_FLAG', libid='power:PWR_FLAG', footprint='', pins={'1': n}, method='NONE') for i, n in enumerate(s.flags, 1)]
        x = y = 50.8; rowh = 0
        for p in s.parts + flags:
            us = units(libs[p['libid']])
            for u, pins in sorted(us.items()):
                xs = [get(q, 'at')[1] for q in pins] or [0]; ys = [get(q, 'at')[2] for q in pins] or [0]
                wid = math.ceil((max(xs) - min(xs) + 48) / 2.54) * 2.54; hei = math.ceil((max(ys) - min(ys) + 25) / 2.54) * 2.54
                if x + wid > 1150: x, y, rowh = 50.8, round(y + rowh, 2), 0
                rowh = max(rowh, hei)
                cx = round(x + math.ceil(-min(xs) / 2.54) * 2.54 + 20.32, 2); cy = round(y + math.ceil(max(ys) / 2.54) * 2.54 + 12.7, 2); x = round(x + wid, 2)
                inst = node('symbol', node('lib_id', p['libid']), node('at', cx, cy, 0), node('unit', u),
                            node('in_bom', S('yes') if p['method'] != 'NONE' else S('no')), node('on_board', S('no') if p['ref'][0] == '#' else S('yes')),
                            node('dnp', S('no')), node('uuid', s.uid(p['ref']) if u == 1 else s.uid(f"{p['ref']}u{u}")))
                top = max(ys)
                inst += [prop('Reference', p['ref'], cx, cy - top - 7.62), prop('Value', p['value'], cx, cy - top - 5.08), prop('Footprint', p['footprint'], cx, cy, True)]
                seen = set()
                for q in pins:
                    num, a = get(q, 'number')[1], get(q, 'at'); px, py = round(cx + a[1], 5), round(cy - a[2], 5)
                    inst.append(node('pin', num, node('uuid', s.uid(p['ref'] + '.' + num))))
                    if (px, py) in seen: continue
                    seen.add((px, py)); net = p['pins'][num]
                    if net is None: sch.append(node('no_connect', node('at', px, py), node('uuid', s.uid('nc' + p['ref'] + num)))); continue
                    tx = round(px - 2.54 * math.cos(math.radians(a[3])), 5); ty = round(py + 2.54 * math.sin(math.radians(a[3])), 5)
                    sch.append(node('wire', node('pts', node('xy', px, py), node('xy', tx, ty)), node('stroke', node('width', 0), node('type', S('default'))), node('uuid', s.uid('w' + p['ref'] + num))))
                    sch.append(node('label', net, node('at', tx, ty, 0 if a[3] in (0, 180) else 90),
                                    node('effects', node('font', node('size', .9, .9)), node('justify', S('right' if a[3] == 0 else 'left'), S('bottom'))), node('uuid', s.uid('l' + p['ref'] + num))))
                inst.append(node('instances', node('project', s.name, node('path', '/' + s.uid('sheet'), node('reference', p['ref']), node('unit', u)))))
                sch.append(inst)
        sch.append(node('embedded_fonts', S('no')))
        (s.dir / f'{s.name}.kicad_sch').write_text(sx.dumps(sch))

    # ------------------------------------------------------------------------------------------------ board
    def project(s):
        cls = lambda n, clr, w, via, drill, prio: dict(name=n, clearance=clr, track_width=w, via_diameter=via, via_drill=drill, diff_pair_width=.2, diff_pair_gap=.2,
            microvia_diameter=.3, microvia_drill=.1, bus_width=12, wire_width=6, line_style=0, pcb_color='rgba(0, 0, 0, 0.000)', schematic_color='rgba(0, 0, 0, 0.000)', priority=prio)
        data = {'board': {'design_settings': {'rules': dict(min_clearance=.09, min_track_width=.09, min_via_diameter=.4, min_hole_clearance=.2, min_hole_to_hole=.25, min_via_annular_width=.1, min_through_hole_diameter=.2, min_copper_edge_clearance=.3, min_resolved_spokes=1)}},
                'meta': {'filename': s.name + '.kicad_pro', 'version': 3},
                'net_settings': {'classes': [cls('Default', .09, .127, .45, .2, 2147483647), cls('Pair', .09, .1, .45, .2, 0)], 'meta': {'version': 4},
                                 'netclass_patterns': [dict(netclass='Pair', pattern='/' + n) for p in s.pairs.values() for n in p[:2]]}}
        (s.dir / f'{s.name}.kicad_pro').write_text(json.dumps(data, indent=2) + '\n')
        (s.dir / 'fp-lib-table').write_text('(fp_lib_table (version 7) (lib (name "ht")(type "KiCad")(uri "${KIPRJMOD}/../parts.pretty")(options "")(descr "")))\n')
        (s.dir / 'sym-lib-table').write_text('(sym_lib_table (version 7) (lib (name "parts")(type "KiCad")(uri "${KIPRJMOD}/../parts.kicad_sym")(options "")(descr "")))\n')
    def pcbfile(s):
        pathp = s.dir / f'{s.name}.kicad_pcb'
        subprocess.run([CLI, 'sch', 'export', 'netlist', '--format', 'kicadxml', '-o', str(s.dir / f'{s.name}.xml'), str(s.dir / f'{s.name}.kicad_sch')], check=True, capture_output=True)
        fix = lambda n: n.replace('/', '{slash}') if n.startswith('unconnected') else n
        conn = {(q.attrib['ref'], q.attrib['pin']): fix(n.attrib['name']) for n in ET.parse(s.dir / f'{s.name}.xml').getroot().find('nets') for q in n.findall('node')}
        b = pcb.BOARD(); b.SetFileName(str(pathp)); b.SetCopperLayerCount(s.layers)
        nets = {n: pcb.NETINFO_ITEM(b, n) for n in sorted(set(conn.values()))}
        for n in nets.values(): b.Add(n)
        for p in s.parts:
            lib, name = p['footprint'].split(':')
            f = pcb.FootprintLoad(str(HERE / 'parts.pretty' if lib == 'ht' else h.LIB / 'footprints' / f'{lib}.pretty'), name); assert f, p['footprint']
            have = {q.GetNumber() for q in f.Pads() if q.GetNumber()}; assert have == set(p['pins']), (p['ref'], have ^ set(p['pins']))
            f.SetFPID(pcb.LIB_ID(lib, name)); f.SetReference(p['ref']); f.SetValue(p['value'])
            kp = pcb.KIID_PATH(); kp.push_back(pcb.KIID(s.uid('sheet'))); kp.push_back(pcb.KIID(s.uid(p['ref']))); f.SetPath(kp)
            f.SetPosition(vec(*p['xy'])); f.SetOrientationDegrees(p['angle']); f.Value().SetVisible(False)
            f.Reference().SetVisible(p['ref'][0] in 'UKQ')
            for q in f.Pads():
                n = conn.get((p['ref'], q.GetNumber()))
                if n: q.SetNet(nets[n])
            f.SetExcludedFromBOM(p['method'] == 'NONE')
            b.Add(f)
        L = {'F': pcb.F_Cu, 'B': pcb.B_Cu, 'In2': pcb.In2_Cu}
        for a, z in [((0, 0), (s.w, 0)), ((s.w, 0), (s.w, s.h)), ((s.w, s.h), (0, s.h)), ((0, s.h), (0, 0))]:
            q = pcb.PCB_SHAPE(); q.SetShape(pcb.SHAPE_T_SEGMENT); q.SetStart(vec(*a)); q.SetEnd(vec(*z)); q.SetLayer(pcb.Edge_Cuts); q.SetWidth(pcb.FromMM(.05)); b.Add(q)
        for a, z, w in s.lines:
            q = pcb.PCB_SHAPE(); q.SetShape(pcb.SHAPE_T_SEGMENT); q.SetStart(vec(*a)); q.SetEnd(vec(*z)); q.SetLayer(pcb.F_SilkS); q.SetWidth(pcb.FromMM(w)); b.Add(q)
        for net, pts, w, layer in s.tracks:
            for a, z in zip(pts, pts[1:]):
                t = pcb.PCB_TRACK(b); t.SetStart(vec(*a)); t.SetEnd(vec(*z)); t.SetWidth(pcb.FromMM(w)); t.SetLayer(L[layer]); t.SetNet(nets['/' + net]); t.SetLocked(True); b.Add(t)
        for net, x, y, size, drill in s.vias:
            v = pcb.PCB_VIA(b); v.SetPosition(vec(x, y)); v.SetWidth(pcb.F_Cu, pcb.FromMM(size)); v.SetDrill(pcb.FromMM(drill)); v.SetNet(nets['/' + net]); v.SetLocked(True); b.Add(v)
        for t, x, y, size, layer, ang in s.texts:
            q = pcb.PCB_TEXT(b); q.SetText(t); q.SetPosition(vec(x, y)); q.SetTextSize(vec(size, size)); q.SetTextThickness(pcb.FromMM(.15 * max(1, size))); q.SetTextAngleDegrees(ang)
            q.SetLayer(getattr(pcb, layer.replace('.', '_').replace('SilkS', 'SilkS'))); b.Add(q)
        pcb.SaveBoard(str(pathp), b); s.project()
    def build(s):
        s.project(); s.schematic(); s.pcbfile()
        (s.dir / 'design_manifest.json').write_text(json.dumps(dict(name=s.name, rev=s.rev, w=s.w, h=s.h, layers=s.layers, title=s.title, pairs=s.pairs, pours=s.pours, parts=s.parts), indent=1) + '\n')
        print(s.name, len(s.parts), 'parts,', len({n for p in s.parts for n in p['pins'].values() if n}), 'nets')

#!/usr/bin/env python3
"""Factory files of one board: export.py AWAKEPC_P4. Refuses a board whose last check is not clean."""
import csv, json, os, subprocess, sys, zipfile
from pathlib import Path
CLI = os.environ.get('KICAD_CLI', '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli')
name = sys.argv[1]; d = Path(__file__).resolve().parent / name; m = json.loads((d / 'design_manifest.json').read_text())
e = json.loads((d / 'erc.json').read_text()); c = json.loads((d / 'drc.json').read_text())
bad = [v for s in e['sheets'] for v in s['violations']] + [v for v in c['violations'] if v['severity'] == 'error'] + c['unconnected_items'] + c['schematic_parity']
if bad: sys.exit(f'{name}: {len(bad)} open findings, not exported')
o = d / 'factory'; g = o / 'gerber'; g.mkdir(parents=True, exist_ok=True); b = str(d / f'{name}.kicad_pcb')
lay = ['F.Cu', 'B.Cu', 'F.Paste', 'F.SilkS', 'B.SilkS', 'F.Mask', 'B.Mask', 'Edge.Cuts'] + [f'In{i}.Cu' for i in range(1, m['layers'] - 1)]
subprocess.run([CLI, 'pcb', 'export', 'gerbers', '--layers', ','.join(lay), '--no-protel-ext', '-o', str(g) + '/', b], check=True, capture_output=True)
subprocess.run([CLI, 'pcb', 'export', 'drill', '-o', str(g) + '/', b], check=True, capture_output=True)
with zipfile.ZipFile(o / f'{name}_gerber.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    for f in sorted(g.iterdir()): z.write(f, f.name)
rows = {}
for p in m['parts']:
    if p['method'] != 'NONE': rows.setdefault((p['value'], p['footprint'].split(':')[1], p['mpn'], p['lcsc'], p['method']), []).append(p['ref'])
with open(o / 'BOM.csv', 'w', newline='') as f:
    w = csv.writer(f); w.writerow(['Comment', 'Designator', 'Footprint', 'MPN', 'LCSC', 'Method', 'Qty'])
    for (v, fp, mpn, l, me), r in rows.items(): w.writerow([v, ','.join(r), fp, mpn, l, me, len(r)])
with open(o / 'CPL.csv', 'w', newline='') as f:
    w = csv.writer(f); w.writerow(['Designator', 'Mid X', 'Mid Y', 'Layer', 'Rotation'])
    for p in m['parts']:                                                                    # turn of each part in the factory's own library is NOT checked: look at the factory's preview before paying
        if p['method'] == 'SMT': w.writerow([p['ref'], p['xy'][0], m['h'] - p['xy'][1], 'top', p['angle'] % 360])
print(name, 'factory files written,', sum(len(r) for r in rows.values()), 'parts,', len(rows), 'lines')

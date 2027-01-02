"""One line per board: electrical check, design rules, open connections, schematic against board. Exit 1 when anything is left."""
import collections as c, json, os, sys
n = sys.argv[1]; e = json.load(open(n + '/erc.json')); d = json.load(open(n + '/drc.json')); ev = [v for s in e['sheets'] for v in s['violations']]; er = [v for v in d['violations'] if v['severity'] == 'error']
print(n, 'ERC', dict(c.Counter(v['type'] for v in ev)) or 0, '| DRC errors', dict(c.Counter(v['type'] for v in er)) or 0, '| warnings', dict(c.Counter(v['type'] for v in d['violations'] if v['severity'] != 'error')) or 0,
      '| open', len(d['unconnected_items']), '| parity', len(d['schematic_parity']))
k = int(os.environ.get('ERRS', '12')); pos = lambda i: (i['description'][:52], i['pos']['x'], i['pos']['y'])
for v in ev[:k]: print('  erc', v['description'], [i['description'][:60] for i in v['items']])
for v in er[:k]: print('  ', v['type'], v['description'][-60:], [pos(i) for i in v['items']])
for v in d['schematic_parity'][:3]: print('  parity', v['description'], [i['description'][:50] for i in v['items']])
for v in d['unconnected_items'][:k]: print('  open', [pos(i) for i in v['items']])
sys.exit(1 if ev or er or d['unconnected_items'] or d['schematic_parity'] else 0)

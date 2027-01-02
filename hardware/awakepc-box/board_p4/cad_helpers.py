"""KiCad symbol helpers; library "parts" is ours (gen_parts.py)."""
from pathlib import Path
import copy
import os
import sexpdata as sx

LIB = Path(os.environ.get('KICAD_SHARE', '/Applications/KiCad/KiCad.app/Contents/SharedSupport'))
S = sx.Symbol
def node(key, *args): return [S(key), *args]
def tag(v): return str(v[0]) if isinstance(v, list) and v else ''
def get(v, key): return next((x for x in v if tag(x) == key), None)
def children(v, key): return [x for x in v if tag(x) == key]
def prop(key, val, x=0, y=0, hidden=False):
    eff = node('effects', node('font', node('size', 1, 1)))
    if hidden: eff.append(node('hide', S('yes')))
    return node('property', key, val, node('at', x, y, 0), eff)

cache = {}
def symbol(libid):
    lib, name = libid.split(':')
    if lib not in cache:
        path = Path(__file__).resolve().parent / 'parts.kicad_sym' if lib == 'parts' else LIB/'symbols'/f'{lib}.kicad_sym'
        cache[lib] = {x[1]: x for x in sx.loads(path.read_text()) if tag(x) == 'symbol'}
    out = copy.deepcopy(cache[lib][name])
    extends = get(out, 'extends')
    if extends:
        base = symbol(f'{lib}:{extends[1]}')
        own_props = {p[1] for p in children(out, 'property')}
        out = [*out[:2], *[x for x in base[2:] if tag(x) != 'property' or x[1] not in own_props],
               *[x for x in out[2:] if tag(x) == 'property']]
    for sub in children(out, 'symbol'):
        sub[1] = name + '_' + sub[1].rsplit('_', 2)[-2] + '_' + sub[1].rsplit('_', 1)[-1]
    out[1] = libid
    return out

"""Small ngspice runner on the library inside KiCad 10. No install.
    from ngrun import run
    v = run('''title
    V1 in 0 PULSE(0 5 0 1u 1u 1 2)
    R1 in out 1k
    C1 out 0 1u
    .tran 10u 10m
    .end''')            # {'time': [...], 'out': [...], 'in': [...], 'v1#branch': [...]}
Raises RuntimeError with ngspice's own words when the run fails."""
import ctypes as C, os
LIB = os.environ.get('NGSPICE_LIB', '/Applications/KiCad/KiCad.app/Contents/PlugIns/sim/libngspice.0.dylib')
class _Cx(C.Structure): _fields_ = [('re', C.c_double), ('im', C.c_double)]
class _Vec(C.Structure): _fields_ = [('name', C.c_char_p), ('type', C.c_int), ('flags', C.c_short), ('re', C.POINTER(C.c_double)), ('cx', C.POINTER(_Cx)), ('n', C.c_int)]
_out = []; _lib = None
_T = [C.CFUNCTYPE(C.c_int, C.c_char_p, C.c_int, C.c_void_p), C.CFUNCTYPE(C.c_int, C.c_char_p, C.c_int, C.c_void_p),
      C.CFUNCTYPE(C.c_int, C.c_int, C.c_bool, C.c_bool, C.c_int, C.c_void_p), C.CFUNCTYPE(C.c_int, C.c_void_p, C.c_int, C.c_int, C.c_void_p),
      C.CFUNCTYPE(C.c_int, C.c_void_p, C.c_int, C.c_void_p), C.CFUNCTYPE(C.c_int, C.c_bool, C.c_int, C.c_void_p)]
def _say(s, i, u): _out.append(s.decode('utf8', 'replace')); return 0
_cb = [_T[0](_say), _T[1](lambda s, i, u: 0), _T[2](lambda *a: 0), _T[3](lambda *a: 0), _T[4](lambda *a: 0), _T[5](lambda *a: 0)]
def _load():
    global _lib
    if _lib is None:
        _lib = C.CDLL(LIB); _lib.ngGet_Vec_Info.restype = C.POINTER(_Vec); _lib.ngSpice_CurPlot.restype = C.c_char_p; _lib.ngSpice_AllVecs.restype = C.POINTER(C.c_char_p)
        _lib.ngSpice_Init(*_cb, None)
    return _lib
def run(net):
    l = _load(); del _out[:]; lines = [x.strip() for x in net.strip().splitlines() if x.strip()]
    if lines[-1].lower() != '.end': lines.append('.end')
    l.ngSpice_Command(b'destroy all')
    arr = (C.c_char_p * (len(lines) + 1))(*[x.encode() for x in lines], None)
    if l.ngSpice_Circ(arr) or l.ngSpice_Command(b'run'): raise RuntimeError('\n'.join(_out[-15:]))
    bad = [x for x in _out if any(w in x.lower() for w in ('aborted', 'timestep too small', 'singular matrix', 'fatal', 'run simulation(s) aborted', 'unknown subckt', "can't find model"))]
    if bad: raise RuntimeError('\n'.join(bad))
    plot = l.ngSpice_CurPlot(); names = l.ngSpice_AllVecs(plot); r = {}; i = 0
    while names[i]:
        q = l.ngGet_Vec_Info(plot + b'.' + names[i]).contents
        r[names[i].decode()] = [q.re[k] for k in range(q.n)] if q.re else [complex(q.cx[k].re, q.cx[k].im) for k in range(q.n)]; i += 1
    l.ngSpice_Command(b'remcirc')
    if not r or plot == b'const': raise RuntimeError('no result: ' + '\n'.join(_out[-15:]))
    return r
def at(v, name, t):
    """value of a signal at time t, linear between points"""
    T, Y = v['time'], v[name]
    for i in range(1, len(T)):
        if T[i] >= t: return Y[i - 1] + (Y[i] - Y[i - 1]) * (t - T[i - 1]) / ((T[i] - T[i - 1]) or 1)
    return Y[-1]
def when_below(v, name, level, after=0.0):
    """first time after `after` from which the signal stays below the level"""
    T, Y = v['time'], v[name]; last = None
    for t, y in zip(T, Y):
        if t >= after and y > level: last = t
    return after if last is None else None if last == T[-1] else last
if __name__ == '__main__':
    v = run('rc\nV1 in 0 PULSE(0 5 0 1n 1n 1 2)\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m')
    import math; got = at(v, 'out', 1e-3); print('RC check', round(got, 4), 'expected', round(5 * (1 - math.exp(-1)), 4)); assert abs(got - 3.1606) < .01

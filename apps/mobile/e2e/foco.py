"""Diagnóstico de foco y teclado en Android (no se mergea). La app queda abierta en Mi día, con la sesión iniciada."""
import re, subprocess, sys, time, xml.etree.ElementTree as ET
PAQ = 'app.copiloto.emprendedor.e2e'
SAL = sys.argv[1]
n = 0
def sh(*a):
    return subprocess.run(['adb', 'shell', *a], capture_output=True, text=True, timeout=60).stdout.replace('\r', '')
def arbol():
    for _ in range(8):
        sh('rm', '-f', '/data/local/tmp/u.xml')
        sh('uiautomator', 'dump', '/data/local/tmp/u.xml')
        t = sh('cat', '/data/local/tmp/u.xml')
        if '<hierarchy' in t:
            return list(ET.fromstring(t[t.index('<hierarchy'):] if not t.startswith('<?xml') else t).iter('node'))
        time.sleep(1)
    return []
def centro(b):
    x1, y1, x2, y2 = map(int, re.findall(r'-?\d+', b)); return (x1 + x2) // 2, (y1 + y2) // 2
def ver(rotulo):
    global n; n += 1
    ns = arbol()
    print(f'\n### {n:02d} {rotulo}')
    print('  foco(accesibilidad):', [(x.get('resource-id'), x.get('text'), x.get('bounds')) for x in ns if x.get('focused') == 'true'])
    print('  campos visibles:', [(x.get('text'), x.get('bounds'), x.get('focused')) for x in ns if x.get('resource-id') == 'chat-composer'])
    im = sh('dumpsys', 'input_method')
    print('  teclado:', re.findall(r'mInputShown=\w+', im)[:1], re.findall(r'mServedView=[^\n]{0,110}', im)[:1])
    top = sh('dumpsys', 'activity', PAQ + '/.MainActivity')
    print('  EditText nativos:', [l.strip()[:120] for l in top.splitlines() if 'EditText' in l][:6])
    with open(f'{SAL}/foco-{n:02d}.png', 'wb') as f:
        subprocess.run(['adb', 'exec-out', 'screencap', '-p'], stdout=f, timeout=60)
    if not any(x.get('package') == PAQ for x in ns):
        print('  LA APP NO ESTÁ AL FRENTE. pid:', sh('pidof', PAQ).strip() or 'ninguno')
        print(subprocess.run(['adb', 'logcat', '-b', 'crash', '-d'], capture_output=True, text=True).stdout[-3000:])
        subprocess.run(['adb', 'logcat', '-b', 'crash', '-c'])
        sh('monkey', '-p', PAQ, '-c', 'android.intent.category.LAUNCHER', '1'); time.sleep(12)
    sys.stdout.flush()
    return ns
def tocar(rid, ultimo=False):
    xs = [x for x in arbol() if x.get('resource-id') == rid]
    if not xs:
        print('  NO ESTÁ', rid); return False
    x, y = centro(xs[-1 if ultimo else 0].get('bounds')); sh('input', 'tap', str(x), str(y)); time.sleep(1.5); return True
def escribir(t): sh('input', 'text', t); time.sleep(1)
def atras(): sh('input', 'keyevent', '4'); time.sleep(1.5)
def en_midia():
    for _ in range(4):
        if any(x.get('resource-id') == 'chat-composer-tocar' for x in arbol()): return
        atras()
def arrastrar(dy, ms=400):
    xs = [x for x in arbol() if x.get('resource-id') == 'panel-handle']
    if not xs: print('  NO ESTÁ panel-handle'); return
    x, y = centro(xs[0].get('bounds')); sh('input', 'swipe', str(x), str(y), str(x), str(max(y + dy, 60)), str(ms)); time.sleep(2)

def estado():
    ns = arbol(); ids = {x.get('resource-id') for x in ns}
    if not any(x.get('package') == PAQ for x in ns): return 'FUERA DE LA APP'
    return ('Mi día' if 'chat-composer-tocar' in ids else 'chat arriba') + (', teclado abierto' if 'mInputShown=true' in sh('dumpsys', 'input_method') else ', sin teclado')
def al_chat(teclado):
    en_midia(); tocar('chat-composer-tocar'); escribir('sube'); tocar('chat-enviar'); time.sleep(3)
    if teclado: tocar('chat-composer'); escribir('x')
subprocess.run(['adb', 'logcat', '-b', 'crash', '-c'])
def serie(nombre, n_veces, ms, prep, dy):
    for v in range(n_veces):
        prep(); antes = estado(); arrastrar(dy, ms); d = estado()
        print(f'  RESULTADO {nombre} {ms} ms #{v+1}: {antes} -> {d}', flush=True)
        if d.startswith('FUERA') or v == 0: ver(f'{nombre} {ms}')
        if d.startswith('FUERA'): return
def subida():
    en_midia(); tocar('chat-composer-tocar'); escribir('ocho')
print('\n===== bajar')
for ms in (400, 600, 900): serie('bajar CON teclado', 4, ms, lambda: al_chat(True), 1500)
for ms in (400, 900): serie('bajar SIN teclado', 3, ms, lambda: al_chat(False), 1500)
print('\n===== subir')
for ms in (400, 900): serie('subir CON teclado', 3, ms, subida, -1000)
print('\n===== con el registro de la tercera medición')
en_midia(); tocar('chat-composer-tocar'); escribir('DIAG'); time.sleep(1); atras()
serie('CON REGISTRO, bajar', 4, 900, lambda: al_chat(True), 1500)
print('\n### registro JS'); print('\n'.join(l for l in subprocess.run(['adb','logcat','-d','-v','time','-s','ReactNativeJS'],capture_output=True,text=True).stdout.splitlines() if 'onEnd' in l)[-6000:])

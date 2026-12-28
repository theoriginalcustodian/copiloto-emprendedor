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

for v in range(3):
    print(f'\n===== C1.{v+1} mandar desde Mi día y seguir escribiendo')
    en_midia(); tocar('chat-composer-tocar'); escribir('uno'); ver('Mi día, escrito')
    tocar('chat-enviar'); time.sleep(4); ver('mandado: chat arriba'); escribir('DOS'); ver('se escribió DOS sin tocar')
    en_midia(); ver('de vuelta en Mi día')
print('\n===== C4 control: mandar dentro del chat y seguir')
tocar('chat-composer-tocar'); escribir('cuatro'); tocar('chat-enviar'); time.sleep(3); tocar('chat-composer'); escribir('cinco'); tocar('chat-enviar'); time.sleep(4)
escribir('SEIS'); ver('dentro del chat, SEIS sin tocar')
print('\n===== C5 bajar el chat arrastrando, con el teclado abierto')
arrastrar(1500); ver('abajo'); escribir('SIETE'); ver('SIETE sin tocar')
for ms in (120, 900):
    print(f'\n===== C5 otra vez, bajar en {ms} ms')
    en_midia(); tocar('chat-composer-tocar'); escribir('sube'); tocar('chat-enviar'); time.sleep(4); tocar('chat-composer'); escribir('x'); arrastrar(1500, ms); ver('abajo'); escribir('SIETE'); ver('SIETE sin tocar')
for ms in (120, 400, 900):
    print(f'\n===== C3 subir el chat arrastrando en {ms} ms, con el teclado de Mi día abierto')
    en_midia(); tocar('chat-composer-tocar'); escribir('ocho'); ver('escrito en Mi día'); arrastrar(-1000, ms); ver('arriba'); escribir('NUEVE'); ver('NUEVE sin tocar')
    en_midia(); arrastrar(-1500, ms); ver('control: subir sin teclado')
print('\n===== C7 abrir Tus funciones con el teclado abierto')
en_midia(); tocar('chat-composer-tocar'); escribir('diez'); tocar('panel-funciones-pestana'); time.sleep(1); ver('funciones abiertas'); escribir('ONCE'); ver('ONCE sin tocar')
atras(); atras(); en_midia(); ver('de vuelta en Mi día')
print('\n===== C8 ir a la Agenda con el teclado abierto')
en_midia(); tocar('chat-composer-tocar'); escribir('doce'); sh('input', 'swipe', '540', '900', '540', '600', '600'); time.sleep(1); ver('desplazado')
tocar('midia-ver-agenda'); time.sleep(2); ver('en la Agenda'); escribir('TRECE'); ver('TRECE sin tocar'); atras(); en_midia(); ver('de vuelta en Mi día')
print('\n===== C6 Probar de nuevo')
sh('cmd', 'connectivity', 'airplane-mode', 'enable'); time.sleep(5); sh('am', 'force-stop', PAQ)
sh('monkey', '-p', PAQ, '-c', 'android.intent.category.LAUNCHER', '1'); time.sleep(20)
ids = lambda ns: sorted({x.get('resource-id') for x in ns if re.match(r'(midia|portada|calendario|agenda)', x.get('resource-id') or '')})
print('  sin red:', ids(ver('sin red')))
sh('cmd', 'connectivity', 'airplane-mode', 'disable'); time.sleep(25)
print('  con red, sin tocar:', ids(ver('con red, sin tocar')))
tocar('midia-no-disponible-reintentar'); time.sleep(6); print('  tras el botón:', ids(ver('tras Probar de nuevo')))
print('\n### registro JS'); print('\n'.join(l for l in subprocess.run(['adb','logcat','-d','-v','time','-s','ReactNativeJS'],capture_output=True,text=True).stdout.splitlines() if 'FOCO' in l)[-6000:])

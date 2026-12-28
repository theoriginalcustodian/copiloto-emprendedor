"""Prueba corta del APK nuevo por USB: teclado, «Probar de nuevo» y arrastres. La app ya está instalada y con la sesión iniciada.
   python -X utf8 corta.py <carpeta de salida>      Salida: 0 todo bien · 1 algo falló · 2 no se pudo seguir
No factura, no crea clientes ni toca ajustes, salvo el modo avión, que siempre deja apagado."""
import os, re, subprocess, sys, time, xml.etree.ElementTree as ET
PAQ = os.environ.get('PAQ', 'app.copiloto.emprendedor')
SAL = sys.argv[1]; os.makedirs(SAL, exist_ok=True)
fallas = []; fotos = 0
def sh(*a):
    return subprocess.run(['adb', 'shell', *a], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60).stdout.replace('\r', '')
def arbol():
    for _ in range(8):
        sh('rm', '-f', '/data/local/tmp/u.xml'); sh('uiautomator', 'dump', '/data/local/tmp/u.xml')
        t = sh('cat', '/data/local/tmp/u.xml')
        if '<hierarchy' in t:
            ns = list(ET.fromstring(t[t.index('<hierarchy'):]).iter('node'))
            if any(x.get('package') == PAQ for x in ns): return ns
            foto('fuera-de-la-app'); seguir(f'la app no está al frente (proceso: {sh("pidof", PAQ).strip() or "ninguno"})')
        time.sleep(1)
    seguir('Android no dejó leer la pantalla')
def foto(nombre):
    global fotos; fotos += 1
    # Sólo se guarda si la app está al frente: otra pantalla del teléfono no se captura.
    if not re.search(r'esumedActivity.* ' + re.escape(PAQ) + '/', sh('dumpsys', 'activity', 'activities')): return
    with open(f'{SAL}/{fotos:02d}-{nombre}.png', 'wb') as f: subprocess.run(['adb', 'exec-out', 'screencap', '-p'], stdout=f, timeout=60)
def seguir(por):
    print(f'NO SE PUDO SEGUIR: {por}', flush=True); sys.exit(2)
def anotar(nombre, bien, total, detalle=''):
    print(f'{"OK   " if bien == total else "FALLA"} {nombre}: {bien} de {total} {detalle}', flush=True)
    if bien != total: fallas.append(nombre)
def ids(ns=None): return {x.get('resource-id') for x in (ns or arbol())}
def tocar(rid):
    xs = [x for x in arbol() if x.get('resource-id') == rid]
    if not xs: foto('falta-' + rid); seguir('no está ' + rid)
    x1, y1, x2, y2 = map(int, re.findall(r'-?\d+', xs[0].get('bounds')))
    sh('input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2)); time.sleep(1.5)
def escribir(t): sh('input', 'text', t); time.sleep(1)
def atras(): sh('input', 'keyevent', '4'); time.sleep(1.5)
def teclado(): return 'mInputShown=true' in sh('dumpsys', 'input_method')
def campos(ns=None): return [x.get('text') or '' for x in (ns or arbol()) if x.get('resource-id') == 'chat-composer']
def en_midia():
    for _ in range(4):
        if 'chat-composer-tocar' in ids(): return
        atras()
    seguir('no se pudo volver a Mi día')
def arrastrar(dy, ms):
    xs = [x for x in arbol() if x.get('resource-id') == 'panel-handle']
    if not xs: seguir('no está la línea del panel')
    x1, y1, x2, y2 = map(int, re.findall(r'-?\d+', xs[0].get('bounds'))); x, y = (x1 + x2) // 2, (y1 + y2) // 2
    alto = int(re.findall(r'x(\d+)', sh('wm', 'size'))[-1])
    sh('input', 'swipe', str(x), str(y), str(x), str(min(max(y + int(dy * alto), 60), int(alto * .85))), str(ms)); time.sleep(2)
def al_chat():
    en_midia(); tocar('chat-composer-tocar'); escribir('hola'); tocar('chat-enviar'); time.sleep(4)

def mandar():
    bien = 0
    for v in range(3):
        al_chat(); cerrado = not teclado(); escribir('zzz'); foto(f'mandar-{v+1}')
        en_chat = any('zzz' in t for t in campos()); en_midia(); en_mi_dia = any('zzz' in t for t in campos())
        ok = cerrado and not en_chat and not en_mi_dia; bien += ok
        if not ok: print(f'  vuelta {v+1}: teclado cerrado {cerrado}, texto en el chat {en_chat}, texto en Mi día {en_mi_dia}')
    anotar('mandar desde Mi día: el teclado se cierra y nada cae en un campo escondido', bien, 3)
def bajar():
    bien = 0
    for v in range(5):
        al_chat(); tocar('chat-composer'); escribir('x')
        if not teclado(): seguir('el teclado no se abrió en el chat')
        arrastrar(.6, 700); ok = 'chat-composer-tocar' in ids() and not teclado(); bien += ok
        if v == 0 or not ok: foto(f'bajar-{v+1}')
        if not ok: print(f'  vuelta {v+1}: en Mi día {"chat-composer-tocar" in ids()}, teclado abierto {teclado()}')
    anotar('bajar el chat con el teclado abierto: baja, el teclado se cierra y la app sigue', bien, 5)
def otras():
    en_midia(); tocar('chat-composer-tocar'); escribir('q'); tocar('panel-funciones-pestana'); time.sleep(1); foto('funciones')
    ok = not teclado(); atras(); en_midia(); anotar('«Tus funciones» con el teclado abierto: se cierra', int(ok), 1)
def subir():
    veces = 0
    for _ in range(5):
        en_midia(); tocar('chat-composer-tocar'); escribir('q'); arrastrar(-.45, 400); veces += 'chat-composer-tocar' not in ids()
    print(f'DATO  subir el chat con un arrastre corto y el teclado abierto: {veces} de 5 (#66, fila 332; no es falla)', flush=True); en_midia()
def abrir(): sh('monkey', '-p', PAQ, '-c', 'android.intent.category.LAUNCHER', '1')
def reintentar():
    bien = 0
    for v in range(3):
        sh('cmd', 'connectivity', 'airplane-mode', 'enable'); time.sleep(4); sh('am', 'force-stop', PAQ); abrir(); time.sleep(20)
        aviso = 'midia-no-disponible-reintentar' in ids()
        if v == 0: foto('sin-red')
        sh('cmd', 'connectivity', 'airplane-mode', 'disable')
        for _ in range(30):
            if 'VALIDATED' in sh('dumpsys', 'connectivity', '--short') or 'VALIDATED' in sh('dumpsys', 'connectivity'): break
            time.sleep(2)
        time.sleep(8)
        if not aviso: seguir('en modo avión no apareció «Probar de nuevo»')
        if teclado(): atras()
        if 'midia-no-disponible-reintentar' in ids(): tocar('midia-no-disponible-reintentar')
        time.sleep(8); hay = ids(); foto(f'con-red-{v+1}')
        ok = 'midia-portada' in hay and 'midia-no-disponible' not in hay; bien += ok
        if not ok: print('  vuelta', v + 1, 'quedó:', sorted(i for i in hay if (i or '').startswith('midia')))
    anotar('«Probar de nuevo» trae la lista y también «En caja»', bien, 3)
try:
    if 'chat-composer-tocar' not in ids(): en_midia()
    for f in (mandar, bajar, otras, subir, reintentar): f()
finally:
    sh('cmd', 'connectivity', 'airplane-mode', 'disable')
print('RESULTADO:', 'todo bien' if not fallas else f'{len(fallas)} falla(s)', f'· {fotos} capturas para mirar en {SAL}')
sys.exit(1 if fallas else 0)

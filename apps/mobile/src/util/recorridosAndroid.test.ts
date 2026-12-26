import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const E2E = join(__dirname, '..', '..', 'e2e');
const GUION = join(E2E, 'correr-android.sh');
const WORKFLOWS = join(__dirname, '..', '..', '..', '..', '.github', 'workflows');
// Un guion por archivo sin `_` adelante, listados acá aparte del comando: se compara cuáles corren, no sólo cuántos.
const GUIONES = readdirSync(join(E2E, 'flujos'))
  .filter((f) => /^[^_].*\.yaml$/.test(f))
  .sort();

// Un Android sano con el APK de prueba puesto. Cada variable rompe una sola cosa.
const ADB_DE_MENTIRA = `#!/bin/sh
case "$*" in
  get-state) [ "\${SIN_APARATO:-}" ] && { echo "error: no devices/emulators found" >&2; exit 1; }; echo device;;
  "shell pm list packages")
    printf 'package:app.copiloto.emprendedor.e2e\\r\\n'
    [ -z "\${CON_PRODUCCION:-}" ] || printf 'package:app.copiloto.emprendedor\\r\\n';;
  "shell command -v nc") [ -z "\${SIN_NC:-}" ] || exit 1; echo /system/bin/nc;;
  "shell (printf"*)
    if [ -e "$ESTADO/avion" ] && [ -z "\${AVION_NO_CORTA:-}" ]; then exit 1; fi
    echo '{"id":"abc"}';;
  "shell cmd connectivity airplane-mode enable") : > "$ESTADO/avion";;
  "shell cmd connectivity airplane-mode disable") rm -f "$ESTADO/avion";;
  "shell screenrecord"*)
    for ultimo; do :; done
    archivo="$ESTADO/\${ultimo##*/}"
    rm -f "$ESTADO/pkill"
    printf %s "\${VIDEO-ftyp moov}" > "$archivo"
    while [ ! -e "$ESTADO/pkill" ]; do sleep 0.05; done;;
  "shell pkill -INT screenrecord") : > "$ESTADO/pkill";;
  "shell [ -e "*) f="\${2% ]}"; [ -e "$ESTADO/\${f##*/}" ];;
  pull*) cat "$ESTADO/\${2##*/}" > "$3";;
  "shell rm -f "*) rm -f "$ESTADO/\${4##*/}";;
  "shell settings put secure "*) echo "$5=$6" >> "$ESTADO/ajustes";;
  "logcat -d") echo registro;;
  "shell date"*) [ -z "\${SIN_HORA:-}" ] || exit 1; printf '12-26 12:22:10.000\\r\\n';;
  "logcat -d -b main,system,events,crash -T 12-26 12:22:10.000")
    echo '12-26 12:22:10.100 I ActivityTaskManager: START u0 {cmp=app.copiloto.emprendedor.e2e/.MainActivity} primera'
    i=0; while [ $i -lt 70 ]; do echo '12-26 12:22:10.500 I wm_resume_activity: [app.copiloto.emprendedor.e2e/.MainActivity]'; i=$((i+1)); done
    echo '12-26 12:22:11.000 I ActivityTaskManager: START u0 {cmp=app.copiloto.emprendedor.e2e/.MainActivity}'
    echo '12-26 12:22:11.500 I am_kill : [0,7894,app.copiloto.emprendedor.e2e,0,clear data]'
    echo '12-26 12:22:12.000 I ActivityTaskManager: START u0 {cat=[android.intent.category.HOME] cmp=com.android.launcher3/.Launcher}'
    echo '12-26 12:22:12.100 I Otra: com.android.launcher3 sin relación'
    echo '12-26 12:22:12.200 F libc    : Fatal signal 11 (SIGSEGV) in tid 7894'
    echo '12-26 12:22:12.300 F DEBUG   :       #00 pc 0001 /data/app/lib/x86_64/libejemplo.so';;
  "shell pidof "*) echo 7894;;
  "shell dumpsys activity activities") echo '  topResumedActivity=ActivityRecord{1 u0 com.android.launcher3/.Launcher t2}';;
  *) :;;
esac
`;

const MAESTRO_DE_MENTIRA = `#!/bin/sh
for ultimo; do :; done
nombre="\${ultimo##*/}"
echo "$nombre" >> "$ESTADO/corridos"
echo "Tapping at (540, 2200)" > maestro.log
[ "$nombre" != "\${FALLA_EN:-}" ]
`;

describe('correr-android.sh', () => {
  let carpeta: string;
  let bin: string;
  let estado: string;
  let entorno: string;

  const escribirPrograma = (ruta: string, texto: string) => {
    writeFileSync(ruta, texto);
    chmodSync(ruta, 0o755);
  };
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), 'recorridos-'));
    bin = join(carpeta, 'bin');
    estado = join(carpeta, 'aparato');
    entorno = join(carpeta, 'entorno');
    const maestro = join(carpeta, 'herramientas', 'maestro-2.14.0', 'maestro', 'bin');
    for (const d of [bin, estado, entorno, maestro]) mkdirSync(d, { recursive: true });
    // PATH cerrado: la máquina puede tener un adb o un curl de verdad. Sólo entra lo que el guión usa.
    for (const c of ['sed', 'tr', 'grep', 'date', 'mkdir', 'sleep', 'cat', 'cp', 'rm', 'tee', 'tail', 'head', 'basename', 'dirname', 'mktemp']) {
      // Sólo del sistema: un envoltorio puesto antes en el PATH volvería a buscarse a sí mismo acá adentro.
      const real = spawnSync('bash', ['-c', `PATH=/usr/bin:/bin; type -P ${c}`], { encoding: 'utf8' }).stdout.trim();
      escribirPrograma(join(bin, c), `#!/bin/sh\nexec '${real}' "$@"\n`);
    }
    escribirPrograma(join(bin, 'adb'), ADB_DE_MENTIRA);
    escribirPrograma(join(bin, 'curl'), `#!/bin/sh\necho '{"id":"abc"}'\n`);
    escribirPrograma(join(maestro, 'maestro'), MAESTRO_DE_MENTIRA);
    writeFileSync(join(entorno, 'app.env'), 'UC_ENTORNO_ID=abc\n');
    writeFileSync(join(entorno, 'web.log'), 'registro del servidor\n');
    writeFileSync(join(carpeta, 'app.apk'), 'apk');
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));

  const salida = (...partes: string[]) => join(carpeta, 'salida', ...partes);
  const resumen = () => readFileSync(salida('resumen.md'), 'utf8');
  const corridos = () =>
    existsSync(join(estado, 'corridos')) ? readFileSync(join(estado, 'corridos'), 'utf8').trim().split('\n') : [];
  const correrCon = (env: Record<string, string> = {}, etiqueta = '') =>
    spawnSync(
      'bash',
      ['-c', 'PATH="$1"; export PATH; exec "$BASH" "$2" "$3" "$4"', '_', bin, GUION, join(carpeta, 'app.apk'), etiqueta],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ESTADO: estado,
          UC_ENTORNO_DIR: entorno,
          UC_ENTORNO_WEB_PORT: '',
          UC_E2E_HERRAMIENTAS: join(carpeta, 'herramientas'),
          UC_E2E_SALIDA: salida(),
          GITHUB_STEP_SUMMARY: join(carpeta, 'paso.md'),
          ESPERA_RED_S: '1',
          PAUSA_S: '0.1',
          ...env,
        },
      },
    );
  const correr = (env: Record<string, string> = {}, etiqueta = '') => correrCon(env, etiqueta).status;

  it('(a) todo bien: 0, corren todos, con video por guion y los registros', () => {
    expect(GUIONES).toEqual(expect.arrayContaining(['cliente.yaml', 'corte-de-red.yaml', 'listas.yaml']));
    expect(correr()).toBe(0);
    expect(resumen()).toContain(`pasaron ${GUIONES.length} de ${GUIONES.length}`);
    expect(corridos().sort()).toEqual(GUIONES);
    // Sin esto, un cartel de Android tapa la app y fallan todos.
    expect(readFileSync(join(estado, 'ajustes'), 'utf8')).toContain('immersive_mode_confirmations=confirmed');
    expect(existsSync(salida('gasto-1', 'video-1.mp4'))).toBe(true);
    expect(existsSync(salida('logcat.txt'))).toBe(true);
    expect(existsSync(salida('servidor', 'web.log'))).toBe(true);
    expect(existsSync(salida('servidor', 'app.env'))).toBe(false);
  }, 30000);

  it('(b) un guion que falla: 1, y los demás corren igual', () => {
    expect(correr({ FALLA_EN: 'alta.yaml' })).toBe(1);
    expect(corridos().sort()).toEqual(GUIONES);
    expect(resumen()).toContain('FALLA  alta');
    expect(resumen()).toContain(`pasaron ${GUIONES.length - 1} de ${GUIONES.length}`);
  }, 30000);

  it('(b2) de una falla se ve cómo abrió la app y quién la cerró, desde que empezó ese guion', () => {
    const { stdout } = correrCon({ FALLA_EN: 'alta.yaml' }, 'alta');
    expect(stdout.split('Toques:')[1].split('Caídas y cierres')[0]).toContain('Tapping at (540, 2200)');
    const nativa = stdout.split('Caída nativa:')[1].split('Cómo abrió la app:')[0];
    expect(nativa).toContain('SIGSEGV');
    expect(nativa).toContain('libejemplo.so');
    const apertura = stdout.split('Cómo abrió la app:')[1].split('En pantalla:')[0];
    expect(apertura).toContain('START u0 {cmp=app.copiloto.emprendedor.e2e/.MainActivity}');
    expect(apertura).toContain('am_kill');
    // Quién se quedó con la pantalla, y si la app sigue viva detrás.
    expect(apertura).toContain('category.HOME');
    expect(apertura).not.toContain('sin relación');
    expect(apertura).toContain('topResumedActivity=ActivityRecord{1 u0 com.android.launcher3');
    expect(apertura).toContain('proceso de la app: 7894');
    expect(correr({ SIN_HORA: '1' }, 'alta')).toBe(2);
  }, 30000);

  it('(c) una etiqueta que no existe: 1, «0 corridos»', () => {
    expect(correr({}, 'no-existe')).toBe(1);
    expect(corridos()).toHaveLength(0);
  });

  it('(d) está instalada también la de producción: 2', () => {
    expect(correr({ CON_PRODUCCION: '1' })).toBe(2);
    expect(corridos()).toHaveLength(0);
  });

  it('(e) con el modo avión el servidor contesta: 2, y queda apagado', () => {
    expect(correr({ AVION_NO_CORTA: '1' })).toBe(2);
    expect(corridos()).toHaveLength(0);
    expect(existsSync(join(estado, 'avion'))).toBe(false);
  });

  it.each([
    ['vacío', ''],
    ['cortado', 'ftyp mdat'],
  ])('(f) video %s: 1', (_, VIDEO) => {
    expect(correr({ VIDEO }, 'gasto')).toBe(1);
    expect(resumen()).toContain('sin video o con una parte rota');
  });

  it('(g) sin aparato o sin nc: 2', () => {
    expect(correr({ SIN_APARATO: '1' })).toBe(2);
    expect(correr({ SIN_NC: '1' })).toBe(2);
    expect(corridos()).toHaveLength(0);
  });
});

describe('los dos workflows de Android', () => {
  it('usan la misma versión de Android y el mismo emulador', () => {
    const leer = (nombre: string) => {
      const texto = readFileSync(join(WORKFLOWS, nombre), 'utf8');
      return [/ANDROID_API: '(\d+)'/.exec(texto)?.[1], /emulator-build: (\d+)/.exec(texto)?.[1]];
    };
    const [api, build] = leer('android-virtual.yml');
    expect(api).toBeTruthy();
    expect(build).toBeTruthy();
    expect([api, build]).toEqual(leer('android-arranque.yml'));
  });
});

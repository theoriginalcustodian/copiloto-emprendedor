import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GUION = join(__dirname, '..', '..', 'e2e', 'comprobar-arranque.sh');

// Lo que responde un Android 14 sano. Cada variable rompe una sola cosa.
const ADB_DE_MENTIRA = `#!/bin/sh
case "$*" in
  get-state) [ "\${SIN_APARATO:-}" ] && { echo "error: no devices/emulators found" >&2; exit 1; }; echo device;;
  "shell getprop sys.boot_completed") echo "\${BOOT-1}";;
  "shell getprop ro.build.version.sdk") echo "\${SDK-34}";;
  "shell getprop ro.product.cpu.abi") echo x86_64;;
  "shell cat /proc/uptime") echo "41.27 60.11";;
  "shell dumpsys window displays")
    echo "  mCurrentFocus=Window{d1 u0 \${FOCO-com.android.settings/com.android.settings.Settings}}"
    echo "  mFocusedApp=ActivityRecord{a u0 com.android.settings/.Settings t7}";;
  # Visto en GitHub: recién prendido, el almacenamiento compartido todavía no deja escribir.
  "shell screenrecord"*/sdcard/*) echo "Unable to open: Operation not permitted" >&2; exit 1;;
  "exec-out screencap -p") printf %s "\${CAPTURA-PNG}";;
  pull*) printf %s "\${VIDEO-ftyp moov}" > "$3";;
  "logcat -d") echo registro;;
  *) :;;
esac
`;

describe('comprobar-arranque.sh', () => {
  let carpeta: string;
  let bin: string;

  const escribirPrograma = (nombre: string, texto: string) => {
    writeFileSync(join(bin, nombre), texto);
    chmodSync(join(bin, nombre), 0o755);
  };
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), 'arranque-'));
    bin = join(carpeta, 'bin');
    mkdirSync(bin);
    // PATH cerrado: la máquina puede tener un adb de verdad. Sólo entra lo que el guión usa.
    for (const c of ['timeout', 'tr', 'cut', 'grep', 'date', 'mkdir', 'sleep', 'cat']) {
      const real = spawnSync('bash', ['-c', `type -P ${c}`], { encoding: 'utf8' }).stdout.trim();
      escribirPrograma(c, `#!/bin/sh\nexec '${real}' "$@"\n`);
    }
    escribirPrograma('adb', ADB_DE_MENTIRA);
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));

  const salida = (nombre: string) => join(carpeta, 'salida', nombre);
  const resumen = () => join(carpeta, 'resumen.md');
  const correr = (env: Record<string, string> = {}) =>
    spawnSync(
      'bash',
      ['-c', 'PATH="$(cd "$1" && pwd)"; export PATH; exec "$BASH" "$2" "$3"', '_', bin, GUION, join(carpeta, 'salida')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          ANDROID_HOME: '',
          ANDROID_API_ESPERADA: '34',
          ESPERA_VENTANA_S: '1',
          GITHUB_STEP_SUMMARY: resumen(),
          ...env,
        },
      },
    ).status;

  it('(a) todo bien: 0, con captura, video, registro y resumen', () => {
    expect(correr()).toBe(0);
    for (const n of ['captura.png', 'arranque.mp4', 'logcat.txt']) expect(existsSync(salida(n))).toBe(true);
    expect(readFileSync(resumen(), 'utf8')).toContain('41.27');
  });

  it.each([
    ['(b) no terminó de arrancar', { BOOT: '' }],
    ['(c) otra versión de Android', { SDK: '33' }],
    ['(d) otra ventana al frente', { FOCO: 'com.android.launcher3/.Launcher' }],
    ['(d) un cartel del sistema', { FOCO: 'Application Not Responding: com.android.systemui' }],
    ['(e) captura vacía', { CAPTURA: '' }],
    ['(e) video vacío', { VIDEO: '' }],
    ['(e) video cortado', { VIDEO: 'ftyp mdat' }],
  ])('%s: 1, y (g) queda el registro', (_, env) => {
    expect(correr(env)).toBe(1);
    expect(readFileSync(salida('logcat.txt'), 'utf8')).toContain('registro');
  });

  it('(f) sin aparato o sin adb: 2', () => {
    expect(correr({ SIN_APARATO: '1' })).toBe(2);
    rmSync(join(bin, 'adb'));
    expect(correr()).toBe(2);
  });
});

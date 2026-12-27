import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const RAIZ = join(__dirname, '..', '..', '..', '..');
const GUION = 'apps/mobile/e2e/huella-apk.sh';
const WORKFLOW = '.github/workflows/android-virtual.yml';

const leer = (ruta: string) => readFileSync(join(RAIZ, ruta), 'utf8');

// Lo mínimo de un repo como éste. El guion y el workflow son los de verdad; el resto, de relleno.
const COPIADOS = [GUION, WORKFLOW];
const DE_RELLENO = [
  'package.json',
  'package-lock.json',
  'apps/mobile/package.json',
  'apps/mobile/app.json',
  'apps/mobile/app.config.js',
  'apps/mobile/metro.config.js',
  'apps/mobile/babel.config.js',
  'apps/mobile/patches/algo.patch',
  'apps/mobile/assets/icono.png',
  'apps/mobile/app/index.tsx',
  'apps/mobile/app/index.test.tsx',
  'apps/mobile/src/pantalla.tsx',
  'apps/mobile/src/pantalla.test.ts',
  'apps/mobile/src/docs/x.ts',
  'apps/mobile/e2e/compilar-apk.sh',
  'apps/mobile/e2e/plugin/conRed.js',
  'apps/mobile/e2e/flujos/alta.yaml',
  'apps/mobile/e2e/scripts/api.js',
  'apps/mobile/e2e/recorrida/mostrar.py',
  'apps/mobile/e2e/correr-android.sh',
  'apps/mobile/e2e/README.md',
  'packages/core/src/index.ts',
  'packages/core/src/index.test.ts',
  'docs/nota.txt',
  'apps/copiloto/web.py',
];

describe('huella-apk.sh', () => {
  let carpeta: string;
  let repo: string;
  let base: string;

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=p', '-c', 'user.email=p@p', '-c', 'commit.gpgsign=false', ...args],
      { encoding: 'utf8' },
    );
  const escribir = (ruta: string, texto = 'otro\n') => {
    mkdirSync(dirname(join(repo, ruta)), { recursive: true });
    appendFileSync(join(repo, ruta), texto);
  };
  const guardar = () => {
    git('add', '-A');
    git('commit', '-qm', 'cambio');
  };
  const correr = (env: Record<string, string> = {}, raiz = repo, cwd = carpeta) =>
    spawnSync('bash', [join(repo, GUION), raiz], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ImageOS: 'ubuntu24', ImageVersion: '1', ...env },
    });
  const huella = (env: Record<string, string> = {}) => {
    const r = correr(env);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^[0-9a-f]{64}\n$/);
    return r.stdout.trim();
  };

  beforeAll(() => {
    carpeta = mkdtempSync(join(tmpdir(), 'huella-'));
    repo = join(carpeta, 'repo');
    for (const ruta of DE_RELLENO) escribir(ruta, `${ruta}\n`);
    for (const ruta of COPIADOS) {
      mkdirSync(dirname(join(repo, ruta)), { recursive: true });
      copyFileSync(join(RAIZ, ruta), join(repo, ruta));
    }
    git('init', '-q');
    guardar();
    base = git('rev-parse', 'HEAD').trim();
  });
  afterEach(() => {
    git('reset', '-q', '--hard', base);
    git('clean', '-qfd');
  });
  afterAll(() => rmSync(carpeta, { recursive: true, force: true }));

  it.each([
    'apps/mobile/src/pantalla.tsx',
    'apps/mobile/app/index.tsx',
    'apps/mobile/app/index.test.tsx',
    'packages/core/src/index.ts',
    'package-lock.json',
    'package.json',
    'apps/mobile/package.json',
    'apps/mobile/app.json',
    'apps/mobile/app.config.js',
    'apps/mobile/metro.config.js',
    'apps/mobile/babel.config.js',
    'apps/mobile/patches/algo.patch',
    'apps/mobile/e2e/plugin/conRed.js',
    'apps/mobile/assets/icono.png',
    'apps/mobile/e2e/compilar-apk.sh',
    GUION,
    WORKFLOW,
    '.npmrc',
    'carpeta-nueva/cosa.txt',
    'apps/mobile/src/docs/x.ts',
  ])('cambia con %s', (ruta) => {
    const antes = huella();
    // Un comentario: el guion que se toca es el mismo que se corre.
    escribir(ruta, '# otro\n');
    guardar();
    expect(huella()).not.toBe(antes);
  });

  it('cambia al renombrar sin tocar el contenido', () => {
    const antes = huella();
    renameSync(join(repo, 'apps/mobile/src/pantalla.tsx'), join(repo, 'apps/mobile/src/otra.tsx'));
    guardar();
    expect(huella()).not.toBe(antes);
  });

  it('cambia con el permiso de ejecución', () => {
    const antes = huella();
    chmodSync(join(repo, 'apps/mobile/src/pantalla.tsx'), 0o755);
    guardar();
    expect(huella()).not.toBe(antes);
  });

  it('cambia con la versión de Node y con la imagen', () => {
    const bin = join(carpeta, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho v0.0.0\n');
    chmodSync(join(bin, 'node'), 0o755);
    const antes = huella();
    expect(huella({ PATH: `${bin}:${process.env.PATH}` })).not.toBe(antes);
    expect(huella({ ImageOS: 'ubuntu26' })).not.toBe(antes);
    expect(huella({ ImageVersion: '2' })).not.toBe(antes);
  });

  it.each([
    'apps/mobile/e2e/flujos/alta.yaml',
    'apps/mobile/e2e/scripts/api.js',
    'apps/mobile/e2e/recorrida/mostrar.py',
    'apps/mobile/e2e/correr-android.sh',
    'apps/mobile/e2e/README.md',
    'apps/mobile/src/pantalla.test.ts',
    'packages/core/src/index.test.ts',
    'docs/nota.txt',
    'apps/copiloto/web.py',
  ])('no cambia con %s', (ruta) => {
    const antes = huella();
    escribir(ruta);
    guardar();
    expect(huella()).toBe(antes);
  });

  it('da lo mismo desde otra carpeta del repo', () => {
    const app = join(repo, 'apps', 'mobile');
    const r = correr({}, app, app);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(huella());
  });

  const falla = (r: ReturnType<typeof correr>, motivo: string) => {
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(motivo);
  };

  it('con la lista vacía: 2 y nada en la salida', () => {
    const vacio = mkdtempSync(join(carpeta, 'vacio-'));
    const enVacio = (...args: string[]) =>
      execFileSync('git', ['-C', vacio, '-c', 'user.name=p', '-c', 'user.email=p@p', '-c', 'commit.gpgsign=false', ...args]);
    enVacio('init', '-q');
    enVacio('commit', '-qm', 'sin nada', '--allow-empty');
    falla(correr({}, vacio), 'la lista quedó vacía');
  });

  it('sin ImageVersion, fuera de un repo o sin package-lock.json: 2 y nada en la salida', () => {
    falla(correr({ ImageVersion: '' }), 'ImageVersion');
    falla(correr({ GIT_CEILING_DIRECTORIES: tmpdir() }, carpeta), 'git no pudo');
    rmSync(join(repo, 'package-lock.json'));
    guardar();
    falla(correr(), 'no está package-lock.json');
  });
});

describe('las exclusiones de la huella, contra el repo de verdad', () => {
  const versionados = execFileSync('git', ['-C', RAIZ, 'ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  // La lista está una sola vez, en el guion: se lee de ahí.
  const exclusiones = [...(/^EXCLUIR=\(\n([\s\S]*?)^\)/m.exec(leer(GUION))?.[1] ?? '').matchAll(/'(.*)'/g)].map(
    (m) => m[1],
  );

  it('cada una coincide con algún archivo versionado', () => {
    expect(exclusiones.length).toBeGreaterThan(10);
    const sinNada = exclusiones.filter((p) => !versionados.some((v) => new RegExp(`^(?:${p})`).test(v)));
    // `recorrida/` vive en una rama que no se mergea.
    expect(sinNada.filter((p) => p !== 'apps/mobile/e2e/recorrida/')).toEqual([]);
  });

  it('la app no importa pruebas ni nada de fuera de apps/mobile y packages', () => {
    const fuentes = versionados.filter(
      (v) => /^(apps\/mobile\/(app|src)|packages\/core\/src)\/.*\.[jt]sx?$/.test(v) && !/\.test\./.test(v),
    );
    const malos: string[] = [];
    let importados = 0;
    for (const archivo of fuentes) {
      for (const m of leer(archivo).matchAll(/(?:\bfrom\s*|\brequire\(\s*|\bimport\s*\(?\s*)['"]([^'"\n]+)['"]/g)) {
        const pedido = m[1];
        importados += 1;
        const destino = relative(RAIZ, resolve(RAIZ, dirname(archivo), pedido));
        const afuera = pedido.startsWith('.') && !/^(apps\/mobile|packages)\//.test(destino);
        if (afuera || /\.test(\.[jt]sx?)?$/.test(pedido)) malos.push(`${archivo} -> ${pedido}`);
      }
    }
    expect(importados).toBeGreaterThan(100);
    expect(malos).toEqual([]);
  });

  it('el workflow se dispara con todo guion de e2e que usa', () => {
    const texto = leer(WORKFLOW).replace(/^\s*#.*$/gm, '');
    const paths = [...texto.matchAll(/^ {6}- (\S+)$/gm)].map((m) => m[1]);
    const usados = [...texto.matchAll(/\bbash (apps\/mobile\/e2e\/[\w-]+\.sh)/g)].map((m) => m[1]);
    expect(usados).toContain(GUION);
    expect(usados.filter((g) => !paths.includes(g))).toEqual([]);
  });

  it('el APK guardado se comprueba contra la dirección con la que se compila', () => {
    const direccion = /EXPO_PUBLIC_API_BASE=(\S+)/.exec(leer('apps/mobile/e2e/compilar-apk.sh'))?.[1];
    expect(direccion).toBeTruthy();
    expect(leer(WORKFLOW)).toContain(`comprobar-direccion.sh apk-prueba/app-prueba.apk ${direccion}`);
  });
});

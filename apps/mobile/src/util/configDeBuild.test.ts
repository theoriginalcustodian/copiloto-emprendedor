import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Config con la que se compila el APK. Nada de esto se ejecuta en la app, así que un valor viejo
 * sólo se vería en el teléfono: el ícono quedó con el diseño anterior (E1.13a).
 */
const RAIZ = join(__dirname, '..', '..');
const leerJson = (nombre: string) => JSON.parse(readFileSync(join(RAIZ, nombre), 'utf8'));
const API_PRODUCCION = 'https://copilotoemprendedor.duckdns.org';

/** Cabecera IHDR del PNG: ancho y alto en los bytes 16-23, tipo de color en el 25. */
const cabeceraPng = (ruta: string) => {
  const bytes = readFileSync(join(RAIZ, ruta));
  return { ancho: bytes.readUInt32BE(16), alto: bytes.readUInt32BE(20), tipoColor: bytes[25] };
};

describe('config de build de Android', () => {
  const { adaptiveIcon } = leerJson('app.json').expo.android;

  it('el ícono adaptable usa el fondo del diseño nuevo y sus tres imágenes existen', () => {
    expect(adaptiveIcon.backgroundColor).toBe('#DE7250');
    for (const clave of ['foregroundImage', 'backgroundImage', 'monochromeImage']) {
      expect(existsSync(join(RAIZ, adaptiveIcon[clave]))).toBe(true);
    }
  });

  it.each([
    ['foregroundImage', 6], // RGBA: la marca sobre transparente
    ['monochromeImage', 6],
    ['backgroundImage', 2], // RGB: fondo opaco
  ])('%s mide 1024×1024 con tipo de color %i', (clave, tipoColor) => {
    expect(cabeceraPng(adaptiveIcon[clave])).toEqual({ ancho: 1024, alto: 1024, tipoColor });
  });

  it('el perfil production genera un APK interno contra producción', () => {
    expect(leerJson('eas.json').build.production).toEqual({
      distribution: 'internal',
      autoIncrement: true,
      android: { buildType: 'apk' },
      env: { EXPO_PUBLIC_API_BASE: API_PRODUCCION },
    });
  });

  it('el perfil release-medicion no cambió', () => {
    expect(leerJson('eas.json').build['release-medicion']).toEqual({
      extends: 'preview',
      distribution: 'internal',
      android: { buildType: 'apk' },
      env: { EXPO_PUBLIC_API_BASE: API_PRODUCCION },
    });
  });
});

/** E1.26a: el APK de prueba. `app.config.js` se prueba cambiando las dos variables de a una: si se
 * reemplaza `process.env` entero, Babel deja al módulo mirando el objeto viejo y el test no prueba nada. */
describe('APK de prueba (app.config.js)', () => {
  const configurar = require('../../app.config.js');
  const VARIABLES = ['EXPO_PUBLIC_API_BASE', 'UC_APK_PRUEBA'] as const;
  const previas = Object.fromEntries(VARIABLES.map((v) => [v, process.env[v]]));
  const poner = (nombre: (typeof VARIABLES)[number], valor: string | undefined) => {
    if (valor === undefined) delete process.env[nombre];
    else process.env[nombre] = valor;
  };
  beforeEach(() => VARIABLES.forEach((v) => poner(v, undefined)));
  afterAll(() => VARIABLES.forEach((v) => poner(v, previas[v])));

  const conVariables = (base?: string, prueba?: string) => {
    poner('EXPO_PUBLIC_API_BASE', base);
    poner('UC_APK_PRUEBA', prueba);
    return configurar({ config: leerJson('app.json').expo });
  };

  it('(a) sin variables, es la de app.json entera', () => {
    expect(conVariables()).toEqual(leerJson('app.json').expo);
  });

  it('(b) con la dirección de producción, igual', () => {
    expect(conVariables(API_PRODUCCION)).toEqual(leerJson('app.json').expo);
  });

  it.each(['http://10.0.2.2:18099', 'http://127.0.0.1:8099', 'http://localhost:1'])(
    '(c) de prueba contra %s: otro nombre, otro identificador y el plugin; lo demás, igual',
    (base) => {
      const original = leerJson('app.json').expo;
      expect(conVariables(base, '1')).toEqual({
        ...original,
        name: `${original.name} prueba`,
        android: { ...original.android, package: `${original.android.package}.e2e` },
        plugins: [...original.plugins, './e2e/plugin/conRedDePrueba'],
      });
    },
  );

  it.each([
    API_PRODUCCION,
    undefined,
    '',
    'http://10.0.2.2.ejemplo.invalid:80',
    'http://10x0.2.2:80',
    'http://usuario@10.0.2.2:80',
    'http://localhost:80@ejemplo.invalid',
    'http://10.0.2.2',
    'http://10.0.2.2:80/',
    'http://10.0.2.2:80/api',
    'https://10.0.2.2:80',
  ])('(d) de prueba con %s, no compila', (base) => {
    expect(() => conVariables(base, '1')).toThrow('APK de prueba');
  });

  it.each([
    'http://ejemplo.invalid',
    'HTTP://ejemplo.invalid',
    '  http://ejemplo.invalid',
    'http://10x0.2.2:80',
    'http://localhost.ejemplo.invalid',
    'http://localhost:80/api',
  ])('(e) sin la marca, HTTP hacia «%s» no compila', (base) => {
    expect(() => conVariables(base)).toThrow('HTTP sin cifrar');
  });

  it.each(['http://localhost', 'http://10.0.2.2:8099/', 'http://127.0.0.1:8099'])(
    '(e) sin la marca, %s se permite y la configuración queda intacta',
    (base) => {
      expect(conVariables(base)).toEqual(leerJson('app.json').expo);
    },
  );

  it('una marca vacía es como no ponerla', () => {
    expect(conVariables(API_PRODUCCION, '')).toEqual(leerJson('app.json').expo);
  });

  it.each(['true', '0', 'si'])('(f) UC_APK_PRUEBA=%s no compila', (marca) => {
    expect(() => conVariables('http://10.0.2.2:18099', marca)).toThrow('UC_APK_PRUEBA');
  });

  it('(g) el plugin permite HTTP sólo hacia la propia máquina y lo declara en el manifiesto', async () => {
    const plugin = require('../../e2e/plugin/conRedDePrueba');
    const carpeta = mkdtempSync(join(tmpdir(), 'red-de-prueba-'));
    const config = plugin({ name: 'x', slug: 'x' });
    const modRequest = { platformProjectRoot: carpeta, nextMod: (c: unknown) => c };
    await config.mods.android.dangerous({ ...config, modRequest, modResults: {} });
    const manifiesto = await config.mods.android.manifest({
      ...config,
      modRequest,
      modResults: { manifest: { application: [{ $: { 'android:name': '.MainApplication' } }] } },
    });

    const xml = readFileSync(join(carpeta, 'app/src/main/res/xml/red_de_prueba.xml'), 'utf8');
    expect(xml).toContain('<base-config cleartextTrafficPermitted="false" />');
    expect(xml.match(/<domain [^>]*>[^<]+<\/domain>/g)).toEqual([
      '<domain includeSubdomains="false">10.0.2.2</domain>',
      '<domain includeSubdomains="false">127.0.0.1</domain>',
      '<domain includeSubdomains="false">localhost</domain>',
    ]);
    expect(manifiesto.modResults.manifest.application[0].$['android:networkSecurityConfig']).toBe('@xml/red_de_prueba');
    rmSync(carpeta, { recursive: true, force: true });
  });
});

it('todo APK, el real y el de prueba, sale con GWP-ASan apagado (E1.95)', async () => {
  expect(leerJson('app.json').expo.plugins).toContain('./plugins/sinGwpAsan');
  const config = require('../../plugins/sinGwpAsan')({ name: 'x', slug: 'x' });
  const manifiesto = await config.mods.android.manifest({
    ...config,
    modRequest: { nextMod: (c: unknown) => c },
    modResults: { manifest: { application: [{ $: { 'android:name': '.MainApplication' } }] } },
  });
  expect(manifiesto.modResults.manifest.application[0].$['android:gwpAsanMode']).toBe('never');
});

it('todo APK busca el campo siguiente sin leer memoria liberada (E1.99)', async () => {
  expect(leerJson('app.json').expo.plugins).toContain('./plugins/busquedaDeCampoSegura');
  const config = require('../../plugins/busquedaDeCampoSegura')({ name: 'x', slug: 'x' });
  const aplicar = (contents: string) =>
    config.mods.android.mainApplication({
      ...config,
      modRequest: { nextMod: (c: unknown) => c },
      modResults: { path: 'MainApplication.kt', language: 'kt', contents },
    });
  const una = (await aplicar('  fun onCreate() {\n    loadReactNative(this)\n    otra()\n  }\n')).modResults.contents;
  expect(una).toMatch(/loadReactNative\(this\)\n[\s\S]*fixFindShadowNodeByTagRaceCondition\(\): Boolean = true[\s\S]*otra\(\)/);
  expect((await aplicar(una)).modResults.contents).toBe(una);
  await expect(aplicar('  fun onCreate() {}\n')).rejects.toThrow('loadReactNative');
});

it('todo APK pide BlurView sólo a JitPack (E1.133)', async () => {
  expect(leerJson('app.json').expo.plugins).toContain('./plugins/jitpackSoloParaBlurView');
  const config = require('../../plugins/jitpackSoloParaBlurView')({ name: 'x', slug: 'x' });
  const aplicar = (contents: string) =>
    config.mods.android.projectBuildGradle({
      ...config,
      modRequest: { nextMod: (c: unknown) => c },
      modResults: { path: 'build.gradle', language: 'groovy', contents },
    });
  const una = (await aplicar('allprojects {\n  repositories {\n    mavenCentral()\n  }\n}\n')).modResults.contents;
  expect(una).toMatch(
    /repositories \{\n[\s\S]*exclusiveContent \{\n +forRepository \{ maven \{ url 'https:\/\/www\.jitpack\.io' \} \}\n +filter \{ includeGroup 'com\.github\.Dimezis' \}\n +\}\n +mavenCentral\(\)/,
  );
  expect((await aplicar(una)).modResults.contents).toBe(una);
  await expect(aplicar('allprojects {}\n')).rejects.toThrow('allprojects.repositories');
});

describe('comprobar-direccion.sh', () => {
  const ESPERADA = 'http://10.0.2.2:18099';
  const PRODUCCION = new URL(API_PRODUCCION).host;
  // Más de 1 MB, con la de producción al principio y muchas líneas cortas: así `unzip -p | grep -q` corta
  // la tubería y con `pipefail` diría que no está.
  const LAS_DOS = `${PRODUCCION}\n${ESPERADA}\n${'relleno\n'.repeat(200_000)}`;
  let carpeta: string;
  beforeEach(() => {
    carpeta = mkdtempSync(join(tmpdir(), 'paquete-'));
  });
  afterEach(() => rmSync(carpeta, { recursive: true, force: true }));

  const comprobar = (destino: string, esperada = ESPERADA) =>
    spawnSync('bash', [join(RAIZ, 'e2e/comprobar-direccion.sh'), destino, esperada]).status;
  const paquete = (contenido: string) => {
    const ruta = join(carpeta, 'paquete.hbc');
    writeFileSync(ruta, contenido);
    return ruta;
  };
  const apk = (contenido: string) => {
    const zip = join(carpeta, 'app.apk');
    const codigo = 'import sys, zipfile\n'
      + 'with zipfile.ZipFile(sys.argv[1], "w") as z: z.write(sys.argv[2], "assets/index.android.bundle")';
    expect(spawnSync('python3', ['-I', '-c', codigo, zip, paquete(contenido)]).status).toBe(0);
    return zip;
  };

  it('(h) con la esperada: 0, en un paquete, en un apk y en una carpeta', () => {
    expect(comprobar(paquete(`a${ESPERADA}b`))).toBe(0);
    expect(comprobar(apk(`a${ESPERADA}b`))).toBe(0);
    mkdirSync(join(carpeta, 'export/_expo'), { recursive: true });
    writeFileSync(join(carpeta, 'export/_expo/entry.js'), ESPERADA);
    expect(comprobar(join(carpeta, 'export'))).toBe(0);
  });

  it('(h) con las dos: 1, en un paquete y en un apk', () => {
    expect(comprobar(paquete(LAS_DOS))).toBe(1);
    expect(comprobar(apk(LAS_DOS))).toBe(1);
  });

  it('(h) sin la esperada: 1', () => {
    expect(comprobar(paquete('nada'))).toBe(1);
  });

  it('(h) cuando no puede mirar: 2', () => {
    mkdirSync(join(carpeta, 'vacia'));
    expect(comprobar(join(carpeta, 'vacia'))).toBe(2);
    expect(comprobar(join(carpeta, 'no-existe'))).toBe(2);
    expect(comprobar(paquete(ESPERADA), '')).toBe(2);
    writeFileSync(join(carpeta, 'roto.apk'), 'no es un zip');
    expect(comprobar(join(carpeta, 'roto.apk'))).toBe(2);
    expect(spawnSync('bash', [join(RAIZ, 'e2e/comprobar-direccion.sh')]).status).toBe(2);
  });
});

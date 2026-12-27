// Comprueba contra el servidor lo que la pantalla sola no prueba. Lo corre Maestro (GraalJS) en la máquina que
// lo ejecuta, no en el teléfono. Variables: API, CORREO, CLAVE, ACCION y las que pida cada acción.
// Si la comprobación no da, lanza: el guion falla en ese paso.

function exigir(condicion, detalle) {
  if (!condicion) throw new Error(ACCION + ': ' + detalle);
}

function entrar() {
  return http.post(API + '/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: CORREO, password: CLAVE }),
  });
}

function pedir(ruta) {
  const sesion = entrar();
  exigir(sesion.ok, 'no se pudo entrar como ' + CORREO + ' (' + sesion.status + ')');
  const r = http.get(API + ruta, { headers: { Authorization: 'Bearer ' + json(sesion.body).access_token } });
  exigir(r.ok, ruta + ' contestó ' + r.status);
  return json(r.body);
}

// El GraalJS de Maestro no trae temporizadores ni `java`: la pausa es mirando el reloj.
function pausar(ms) {
  const hasta_ = Date.now() + ms;
  while (Date.now() < hasta_);
}

// El servidor confirma después de que la pantalla ya cambió: se mira varias veces antes de dar por fallado.
function hasta(leer, sirve, detalle) {
  for (let i = 0; i < 20; i++) {
    const v = leer();
    if (sirve(v)) return v;
    pausar(500);
  }
  exigir(false, detalle);
}

const mismo = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const gastos = () => pedir('/gastos?limit=50').gastos;
const comprobantes = () => pedir('/afip/comprobantes?cuit=20111111112&limite=200').comprobantes;

// Una sola entrada para las acciones que hacen muchos pedidos.
function sesionUnica() {
  const sesion = entrar();
  exigir(sesion.ok, 'no se pudo entrar como ' + CORREO + ' (' + sesion.status + ')');
  const headers = { Authorization: 'Bearer ' + json(sesion.body).access_token, 'Content-Type': 'application/json' };
  const leida = (r, ruta) => {
    exigir(r.ok, ruta + ' contestó ' + r.status + ': ' + String(r.body).slice(0, 300));
    return json(r.body);
  };
  return {
    leer: (ruta) => leida(http.get(API + ruta, { headers: headers }), ruta),
    mandar: (ruta, cuerpo) => leida(http.post(API + ruta, { headers: headers, body: JSON.stringify(cuerpo) }), ruta),
  };
}

const CUIT = '20111111112';
// «$ 123.456» como lo escribe la app, para buscarlo en pantalla (expresión regular).
const conMiles = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, '.').replace(/\./g, '\\.');

// Un cliente con DNI inventado y una factura sin cobrar: los sembrados no tienen documento y no deben nada.
function clienteConDeuda() {
  const s = sesionUnica();
  const ahora = Math.floor(Date.now() / 1000);
  const dni = String(30000000 + (ahora % 9000000));
  const monto = 100000 + (ahora % 800000);
  const nombre = 'Ficha de recorrido ' + dni;
  const id = s.mandar('/clientes', { nombre: nombre, doc_tipo: 96, doc_nro: dni }).id;

  const factura = '/afip/facturas/' + s.mandar('/afip/facturas', { cuit: CUIT, idem_key: 'e2e-ficha-' + dni }).factura_id;
  const esperar = (sirve, detalle) => hasta(() => s.leer(factura), sirve, detalle);
  esperar((e) => e.contexto_cargado, 'el borrador no cargó');
  // La fecha del negocio (UTC-3), no la de la máquina que corre el guion.
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  s.mandar(factura + '/datos-venta', { fecha: hoy, concepto: 1, condicion_venta: 'Contado' });
  s.mandar(factura + '/items', { descripcion: 'Trabajo de recorrido', cantidad: 1, precio_unitario: String(monto) });
  s.mandar(factura + '/cliente', { nombre: nombre, tipo_doc: 96, nro_doc: dni, condicion_iva: 5 });
  const lista = esperar((e) => e.token_confirmacion, 'el borrador no llegó al resumen');
  s.mandar(factura + '/confirmar', { token: lista.token_confirmacion });
  esperar((e) => e.estado === 'entregada', 'la factura no quedó entregada');
  hasta(() => s.leer('/clientes/' + id), (f) => mismo(f.deuda, monto), 'el cliente no figura debiendo ' + monto);

  output.clienteId = String(id);
  output.clienteNombre = nombre;
  output.importe = conMiles(monto);
}

const archivadoEn = () => pedir('/clientes/' + output.clienteId).cliente.archivado_en;

// Las listas, con la ruta y el tamaño de página que usa la app. `minimo`: lo que hace falta para tener otra página.
const LISTAS = {
  gastos: { ruta: '/gastos', campo: 'gastos', id: (f) => f.id },
  ingresos: {
    ruta: '/ingresos',
    campo: 'ingresos',
    id: (f) => f.id,
    minimo: 105,
    alta: (n) => ({ monto: String(100 + n), concepto: 'Ingreso de lista ' + n, idem_key: 'e2e-lista-i-' + n, confirmar_duplicado: true }),
  },
  presupuestos: {
    ruta: '/presupuestos?limit=200',
    campo: 'presupuestos',
    id: (f) => f.id,
    minimo: 205,
    alta: (n) => ({
      concepto: 'Presupuesto de lista ' + n,
      receptor: { nombre: 'Cliente Prueba 001' },
      items: [{ descripcion: 'Mano de obra', cantidad: 1, precio_unitario: String(1000 + n) }],
      idem_key: 'e2e-lista-p-' + n,
    }),
  },
  comprobantes: { ruta: '/afip/comprobantes?cuit=' + CUIT + '&limite=50', campo: 'comprobantes', id: (f) => f.tipo_cbte + '-' + f.punto_venta + '-' + f.nro },
  clientes: { ruta: '/clientes', campo: 'clientes', id: (f) => f.id },
};

function paginasDe(s, lista) {
  const paginas = [];
  let cursor = null;
  do {
    const union = lista.ruta.indexOf('?') === -1 ? '?' : '&';
    const r = s.leer(lista.ruta + (cursor ? union + 'cursor=' + encodeURIComponent(cursor) : ''));
    paginas.push(r[lista.campo]);
    cursor = r.cursor;
    exigir(paginas.length < 50, lista.ruta + ': el cursor no termina nunca');
  } while (cursor);
  return paginas;
}

// Deja en `output`, por lista: cuántas veces hay que tocar «cargar más», la última fila y la primera de la segunda página.
function prepararListas() {
  const s = sesionUnica();
  for (const nombre in LISTAS) {
    const lista = LISTAS[nombre];
    let paginas = paginasDe(s, lista);
    const hay = paginas.reduce((total, p) => total + p.length, 0);
    if (lista.minimo && hay < lista.minimo) {
      for (let n = hay + 1; n <= lista.minimo; n++) s.mandar(lista.campo === 'ingresos' ? '/ingresos' : '/presupuestos', lista.alta(n));
      paginas = paginasDe(s, lista);
    }
    exigir(paginas.length > 1, nombre + ': entra en una sola página');
    const ultima = paginas[paginas.length - 1];
    output[nombre] = { toques: paginas.length - 1, ultima: String(lista.id(ultima[ultima.length - 1])), segunda: String(lista.id(paginas[1][0])) };
  }
}

// Fotos de E1.131: primero un importe común en «Mercadería»; después se completa hasta doce cifras.
function sembrarE131Chico() {
  const s = sesionUnica();
  // La cuenta vacía nace sin alta: se completa por la API para entrar derecho a la app.
  s.mandar('/perfil-negocio', { nombre_comercial: 'Prueba de recorrido', que_vende: 'Cosas de prueba' });
  s.mandar('/me/legal/aceptar', { version: '2026-11-13' });
  s.mandar('/me/onboarding/completar', {});
  ['mercaderia', 'servicios', 'alquiler', 'sueldos'].forEach((c) => s.mandar('/gastos', { monto: '3555', categoria: c, origen: 'manual', proveedor: 'P' }));
}
function sembrarE131Grande() {
  const s = sesionUnica();
  ['mercaderia', 'servicios', 'alquiler', 'sueldos'].forEach((c) => s.mandar('/gastos', { monto: '987656650766', categoria: c, origen: 'manual', proveedor: 'P' }));
  s.mandar('/ingresos', { monto: '987656654321', cliente_nombre: 'Cliente', concepto: 'Venta', idem_key: 'e131-' + Date.now(), confirmar_duplicado: true });
}

const ACCIONES = {
  e131_chico: sembrarE131Chico,
  e131_grande: sembrarE131Grande,
  terminos: () => hasta(() => pedir('/me'), (m) => m.legal_aceptado === true, 'la cuenta no tiene los términos aceptados'),
  total_antes: () => {
    output.totalAntes = pedir('/gastos/resumen').total;
  },
  gasto_existe: () => hasta(gastos, (l) => l.some((g) => mismo(g.monto, MONTO)), 'no hay un gasto de ' + MONTO),
  total_subio: () =>
    hasta(() => pedir('/gastos/resumen').total, (t) => mismo(t, Number(output.totalAntes) + Number(MONTO)), 'el total del mes no quedó en lo de antes más ' + MONTO),
  sin_gastos: () => hasta(gastos, (l) => l.length === 0, 'el gasto borrado sigue estando'),
  total_volvio: () => hasta(() => pedir('/gastos/resumen').total, (t) => mismo(t, output.totalAntes), 'el total del mes no volvió a lo de antes'),
  cobro_existe: () =>
    hasta(() => pedir('/ingresos?limite=50').ingresos, (l) => l.some((i) => mismo(i.monto, MONTO) && i.origen === 'manual'), 'no hay un cobro de ' + MONTO),
  factura_emitida: () => {
    const f = hasta(comprobantes, (l) => l.some((c) => mismo(c.total, MONTO) && c.estado === 'emitida'), 'no hay una factura emitida por ' + MONTO).filter(
      (c) => mismo(c.total, MONTO) && c.estado === 'emitida',
    )[0];
    exigir(/^99/.test(f.cae), 'la factura no tiene un CAE de prueba: ' + f.cae);
    output.clave = f.tipo_cbte + '-' + f.punto_venta + '-' + f.nro;
  },
  factura_anulada: () =>
    hasta(
      comprobantes,
      (l) => l.some((c) => c.tipo_cbte + '-' + c.punto_venta + '-' + c.nro === output.clave && c.estado === 'anulada'),
      'la factura ' + output.clave + ' no figura anulada',
    ),
  tarea_existe: () =>
    hasta(
      () => pedir('/mi-dia/tablero').solapas,
      (s) => s.some((solapa) => solapa.tarjetas.some((t) => JSON.stringify(t).indexOf(TEXTO) !== -1)),
      'la tarea «' + TEXTO + '» no está en el tablero',
    ),
  exportar: () => exigir(Object.keys(pedir('/cuenta/exportar')).length > 0, 'la exportación vino vacía'),
  ya_no_entra: () => hasta(entrar, (r) => !r.ok, 'la cuenta borrada todavía entra'),
  cliente_con_deuda: clienteConDeuda,
  cliente_archivado: () => hasta(archivadoEn, (a) => !!a, 'el cliente no quedó archivado'),
  cliente_recuperado: () => hasta(archivadoEn, (a) => a === null, 'el cliente sigue archivado'),
  listas_preparar: prepararListas,
};

exigir(ACCIONES[ACCION], 'acción desconocida');
ACCIONES[ACCION]();

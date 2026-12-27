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


// Sólo para las fotos de E1.129: una factura cobrada, un presupuesto y una tarea, con un nombre largo.
function sembrar() {
  const s = sesionUnica();
  const ahora = Math.floor(Date.now() / 1000);
  const dni = String(30000000 + (ahora % 9000000));
  const monto = 1000000 + (ahora % 200000);
  const nombre = 'Constructora y Servicios Generales del Litoral';
  const factura = '/afip/facturas/' + s.mandar('/afip/facturas', { cuit: CUIT, idem_key: 'e2e-129-' + ahora }).factura_id;
  const esperar = (sirve, detalle) => hasta(() => s.leer(factura), sirve, detalle);
  esperar((e) => e.contexto_cargado, 'el borrador no cargó');
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  s.mandar(factura + '/datos-venta', { fecha: hoy, concepto: 1, condicion_venta: 'Contado' });
  s.mandar(factura + '/items', { descripcion: 'Trabajo de recorrido', cantidad: 1, precio_unitario: String(monto) });
  s.mandar(factura + '/cliente', { nombre: nombre, tipo_doc: 96, nro_doc: dni, condicion_iva: 5 });
  const lista = esperar((e) => e.token_confirmacion, 'el borrador no llegó al resumen');
  s.mandar(factura + '/confirmar', { token: lista.token_confirmacion });
  esperar((e) => e.estado === 'entregada', 'la factura no quedó entregada');
  const c = hasta(comprobantes, (l) => l.some((x) => mismo(x.total, monto)), 'no está el comprobante').filter((x) => mismo(x.total, monto))[0];
  s.mandar('/afip/comprobantes/' + c.id + '/cobros', { idem_key: 'e2e-129-c-' + ahora, medio: 'efectivo' });
  s.mandar('/presupuestos', {
    concepto: 'Obra completa',
    receptor: { nombre: nombre },
    items: [{ descripcion: 'Mano de obra', cantidad: 1, precio_unitario: '2350000' }],
    idem_key: 'e2e-129-p-' + ahora,
  });
  s.mandar('/mi-dia/tarjetas', { texto: 'Llamar al corralón por la entrega' });
}

sembrar();

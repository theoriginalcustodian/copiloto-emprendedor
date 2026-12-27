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

// Sólo para las fotos de E1.127: una factura de siete cifras con un cobro parcial y una factura anulada.
function emitir(s, clave, monto, nombre, dni) {
  const factura = '/afip/facturas/' + s.mandar('/afip/facturas', { cuit: CUIT, idem_key: clave }).factura_id;
  const esperar = (sirve, detalle) => hasta(() => s.leer(factura), sirve, detalle);
  esperar((e) => e.contexto_cargado, 'el borrador no cargó');
  const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  s.mandar(factura + '/datos-venta', { fecha: hoy, concepto: 1, condicion_venta: 'Contado' });
  s.mandar(factura + '/items', { descripcion: 'Trabajo de recorrido', cantidad: 1, precio_unitario: String(monto) });
  s.mandar(factura + '/cliente', { nombre: nombre, tipo_doc: 96, nro_doc: dni, condicion_iva: 5 });
  const lista = esperar((e) => e.token_confirmacion, 'el borrador no llegó al resumen');
  s.mandar(factura + '/confirmar', { token: lista.token_confirmacion });
  esperar((e) => e.estado === 'entregada', 'la factura no quedó entregada');
  return hasta(comprobantes, (l) => l.some((x) => mismo(x.total, monto)), 'no está el comprobante').filter((x) => mismo(x.total, monto))[0];
}

function sembrar() {
  const s = sesionUnica();
  const ahora = Math.floor(Date.now() / 1000);
  const nombre = 'Constructora y Servicios Generales del Litoral';
  const dni = String(30000000 + (ahora % 9000000));

  const anulada = emitir(s, 'e2e-127-a-' + ahora, 400000 + (ahora % 90000), nombre, dni);
  const id = s.mandar('/afip/comprobantes/anular', {
    cuit: CUIT, tipo_cbte: anulada.tipo_cbte, punto_venta: anulada.punto_venta, nro: anulada.nro,
  }).anulacion_id;
  const anulacion = () => s.leer('/afip/anulaciones/' + id);
  hasta(anulacion, (e) => e.paso === 'esperando_confirmacion', 'la anulación no pidió confirmación');
  s.mandar('/afip/anulaciones/' + id + '/confirmar', {});
  hasta(anulacion, (e) => e.terminado, 'la anulación no terminó');

  const deuda = emitir(s, 'e2e-127-d-' + ahora, 2000000 + (ahora % 200000), nombre, dni);
  s.mandar('/afip/comprobantes/' + deuda.id + '/cobros', { idem_key: 'e2e-127-c-' + ahora, medio: 'transferencia', monto: '1234567' });
  output.deudaId = String(deuda.id);
}

sembrar();

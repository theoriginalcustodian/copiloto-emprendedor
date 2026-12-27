// Crea datos o cuenta filas en el servidor de prueba para las recorridas. Variables: API, CORREO, CLAVE, ACCION y las de cada una.
const sesion = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
if (!sesion.ok) throw new Error('entrar: ' + sesion.status);
const headers = { Authorization: 'Bearer ' + json(sesion.body).access_token, 'Content-Type': 'application/json' };
const leer = (ruta) => json(http.get(API + ruta, { headers: headers }).body);
const mandar = (ruta, cuerpo) => {
  const r = http.post(API + ruta, { headers: headers, body: JSON.stringify(cuerpo) });
  if (!r.ok) throw new Error(ruta + ' contestó ' + r.status + ': ' + r.body);
  return json(r.body);
};

if (ACCION === 'presupuesto') {
  const p = mandar('/presupuestos', {
    concepto: CONCEPTO,
    receptor: { nombre: 'Cliente de recorrida' },
    items: [{ descripcion: 'Mano de obra', cantidad: 2, precio_unitario: '1500' }, { descripcion: 'Materiales', cantidad: 1, precio_unitario: '4321' }],
    idem_key: 'rec-' + CONCEPTO + '-' + Date.now(),
  }).presupuesto;
  output.presuId = String(p.id);
  console.log('presupuesto id=' + p.id + ' numero=' + p.numero);
} else if (ACCION === 'contar_clientes') {
  const l = leer('/clientes?q=' + encodeURIComponent(TEXTO)).clientes;
  console.log('REC clientes «' + TEXTO + '»: ' + l.length + ' ' + JSON.stringify(l.map((c) => [c.id, c.nombre, c.telefono, c.doc_nro])));
} else if (ACCION === 'contar_presupuestos') {
  const l = leer('/presupuestos?limit=200&incluir_reemplazados=true').presupuestos.filter((p) => p.concepto.indexOf(TEXTO) !== -1);
  console.log('REC presupuestos «' + TEXTO + '»: ' + l.length + ' ' + JSON.stringify(l.map((p) => [p.id, p.numero, p.total, p.estado, p.reemplaza_a, p.reemplazado_por, p.factura_id, p.facturado])));
  if (typeof ESPERA !== 'undefined' && ESPERA !== '' && String(l.length) !== ESPERA) throw new Error('REC presupuestos ' + TEXTO + ': ' + JSON.stringify(l.map((p) => [p.numero, p.total, p.estado, p.facturado])));
} else if (ACCION === 'contar_comprobantes') {
  const l = leer('/afip/comprobantes?cuit=20111111112&limite=200').comprobantes.filter((c) => Math.abs(Number(c.total) - Number(TEXTO)) < 0.005);
  console.log('REC comprobantes de ' + TEXTO + ': ' + l.length + ' ' + JSON.stringify(l.map((c) => [c.nro, c.total, c.estado])));
  if (typeof ESPERA !== 'undefined' && ESPERA !== '' && String(l.length) !== ESPERA) throw new Error('REC comprobantes: ' + l.length);
} else {
  throw new Error('acción desconocida');
}

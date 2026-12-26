// Cuenta en el servidor de prueba los comprobantes por MONTO. ACCION: una, ninguna, contar, cobros, estado.
const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const h = { headers: { Authorization: 'Bearer ' + json(s.body).access_token } };
function mios() {
  const l = json(http.get(API + '/afip/comprobantes?cuit=20111111112&limite=200', h).body).comprobantes;
  return l.filter((c) => Math.abs(Number(c.total) - Number(MONTO)) < 0.005);
}
const v = mios();
console.log('REC ' + ACCION + ' monto=' + MONTO + ' n=' + v.length + ' estados=' + v.map((c) => c.estado + ':' + c.cae).join(','));
if (v.length) output.clave = v[0].tipo_cbte + '-' + v[0].punto_venta + '-' + v[0].nro;
if (ACCION === 'cobros' && v.length) console.log('REC cobros ' + http.get(API + '/afip/comprobantes/' + v[0].id + '/cobros', h).body);
if (ACCION === 'una' && v.length !== 1) throw new Error('hay ' + v.length + ' y se esperaba una');
if (ACCION === 'ninguna' && v.length !== 0) throw new Error('hay ' + v.length + ' y no se esperaba ninguna');

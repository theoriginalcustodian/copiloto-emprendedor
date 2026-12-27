// Cuenta en el servidor de prueba los comprobantes por MONTO y los anota en la consola. ACCION: una, estado, nc.
const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const h = { headers: { Authorization: 'Bearer ' + json(s.body).access_token } };
const v = json(http.get(API + '/afip/comprobantes?cuit=20111111112&limite=200', h).body).comprobantes
  .filter((c) => Math.abs(Math.abs(Number(c.total)) - Number(MONTO)) < 0.005);
const nc = v.filter((c) => Number(c.tipo_cbte) === 13);
console.log('REC ' + ACCION + ' monto=' + MONTO + ' n=' + v.length + ' nc=' + nc.length + ' ' + v.map((c) => c.tipo_cbte + '/' + c.nro + ':' + c.estado + ':doc=' + c.doc_tipo + '-' + c.doc_nro).join(','));
const f = v.filter((c) => Number(c.tipo_cbte) !== 13)[0];
if (f) output.clave = f.tipo_cbte + '-' + f.punto_venta + '-' + f.nro;
if (ACCION === 'una' && v.length !== 1) throw new Error('hay ' + v.length + ' y se esperaba una');
if (ACCION === 'nc' && nc.length !== 1) throw new Error('hay ' + nc.length + ' notas de crédito y se esperaba una');

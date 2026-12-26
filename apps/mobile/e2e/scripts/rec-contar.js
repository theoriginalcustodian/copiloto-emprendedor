// Cuenta en el servidor lo que dejó el guion. ACCION: gastos | ingresos (CUANTOS, MONTOS) | fechas.
function exigir(c, d) { if (!c) throw new Error('rec-contar ' + ACCION + ': ' + d); }
const sesion = http.post(API + '/auth/login', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: CORREO, password: CLAVE }),
});
exigir(sesion.ok, 'no entra ' + sesion.status);
function pedir(ruta) {
  const r = http.get(API + ruta, { headers: { Authorization: 'Bearer ' + json(sesion.body).access_token } });
  exigir(r.ok, ruta + ' contestó ' + r.status);
  return json(r.body);
}
if (ACCION === 'fechas') {
  console.log('REC fechas ' + JSON.stringify(pedir('/gastos?limit=50').gastos.map((g) => [g.monto, g.fecha])) + ' resumen ' + JSON.stringify(pedir('/gastos/resumen')));
} else {
  // El servidor confirma un poco después que la pantalla.
  const hasta = Date.now() + 3000;
  while (Date.now() < hasta);
  const lista = ACCION === 'gastos' ? pedir('/gastos?limit=50').gastos : pedir('/ingresos?limit=50').ingresos;
  const hay = lista.map((x) => Number(x.monto)).sort((a, b) => a - b).join(',');
  exigir(lista.length === Number(CUANTOS), 'esperaba ' + CUANTOS + ' y hay ' + lista.length + ': ' + hay);
  if (typeof MONTOS !== 'undefined' && MONTOS !== 'undefined' && MONTOS !== '') {
    const quiero = MONTOS.split(',').map(Number).sort((a, b) => a - b).join(',');
    exigir(hay === quiero, 'esperaba ' + quiero + ' y hay ' + hay);
  }
}

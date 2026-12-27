// Cuenta en el servidor cuántas filas hay de cada monto. MONTOS y ESPERADO van separados por coma.
const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const r = http.get(API + RUTA, { headers: { Authorization: 'Bearer ' + json(s.body).access_token } });
const filas = json(r.body)[CAMPO];
const hay = MONTOS.split(',').map((m) => filas.filter((f) => Math.abs(Number(f.monto) - Number(m)) < 0.005).length).join(',');
if (hay !== ESPERADO) throw new Error('rec-contar ' + RUTA + ': esperaba ' + ESPERADO + ' de ' + MONTOS + ' y hay ' + hay);

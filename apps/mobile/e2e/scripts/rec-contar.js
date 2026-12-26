// Cuenta en el servidor las tarjetas cuyo texto contiene TEXTO y exige ESPERADO.
const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const r = http.get(API + '/mi-dia/tablero', { headers: { Authorization: 'Bearer ' + json(s.body).access_token } });
let n = 0;
json(r.body).solapas.forEach((x) => x.tarjetas.forEach((t) => { if (String(t.texto).indexOf(TEXTO) !== -1) n++; }));
console.log('rec-contar ' + TEXTO + ' = ' + n + ' (esperado ' + ESPERADO + ')');
if (n !== Number(ESPERADO)) throw new Error('rec-contar: hay ' + n + ', se esperaba ' + ESPERADO);

// Anota en la consola cuántas filas del servidor mencionan TEXTO (en RUTA, lista CAMPO). No falla: se lee después.
const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const r = http.get(API + RUTA, { headers: { Authorization: 'Bearer ' + json(s.body).access_token } });
const n = json(r.body)[CAMPO].filter((f) => JSON.stringify(f).indexOf(TEXTO) !== -1).length;
console.log('REC ' + CAMPO + ' con «' + TEXTO + '»: ' + n);

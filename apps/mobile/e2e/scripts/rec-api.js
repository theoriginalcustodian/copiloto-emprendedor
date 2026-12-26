// Comprueba contra el servidor lo que se guardó desde las pantallas de una recorrida. Si no da, lanza.
const s = http.post(API + '/auth/login', {
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: CORREO, password: CLAVE }),
});
if (!s.ok) throw new Error('no se pudo entrar: ' + s.status);
const h = { Authorization: 'Bearer ' + json(s.body).access_token };
function pedir(ruta) {
  const r = http.get(API + ruta, { headers: h });
  if (!r.ok) throw new Error(ruta + ' contestó ' + r.status);
  return json(r.body);
}
function leer() {
  if (ACCION === 'perfil') return String((pedir('/perfil-negocio').perfil || {})[CAMPO]);
  if (ACCION === 'concepto') {
    return pedir('/conceptos?incluir_inactivos=true').conceptos
      .filter((c) => c.nombre === NOMBRE)
      .map((c) => c.precio_referencia)
      .join('|');
  }
  return String(pedir('/feedback').items.filter((i) => i.texto === TEXTO).length);
}
const esperado = ACCION === 'comentarios' ? CUANTOS : VALOR;
let v = leer();
for (let i = 0; i < 10 && v !== esperado; i++) {
  const hasta = Date.now() + 500;
  while (Date.now() < hasta);
  v = leer();
}
if (v !== esperado) throw new Error(ACCION + ': el servidor tiene «' + v + '» y se esperaba «' + esperado + '»');

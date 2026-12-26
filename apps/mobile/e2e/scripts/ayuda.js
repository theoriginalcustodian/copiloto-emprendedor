// Cambia lo que contesta de mentira el servidor de prueba. QUE: arca (rechazo, caida o vacío) o voz (lo dictado).
const r = http.get('http://127.0.0.1:18200/' + QUE + '?texto=' + encodeURIComponent(TEXTO));
if (!r.ok) throw new Error('ayuda: ' + QUE + ' contestó ' + r.status);

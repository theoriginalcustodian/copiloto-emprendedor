const s = http.post(API + '/auth/login', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CORREO, password: CLAVE }) });
const h = { Authorization: 'Bearer ' + json(s.body).access_token, 'Content-Type': 'application/json' };
const r = http.post(API + '/presupuestos', { headers: h, body: JSON.stringify({ concepto: 'Presupuesto de medida', receptor: { nombre: 'Cliente Prueba 001' }, items: [{ descripcion: 'Mano de obra', cantidad: 1, precio_unitario: '1500' }], idem_key: 'e2e-e119-' + Date.now() }) });
if (!r.ok) throw new Error('presupuesto ' + r.status + ' ' + r.body);
output.presu = String(json(r.body).presupuesto.id);

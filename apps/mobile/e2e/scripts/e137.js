// Sólo para las fotos de E1.137: un presupuesto cuya factura se canceló. Lo corre Maestro (GraalJS).
function exigir(condicion, detalle) {
  if (!condicion) throw new Error('e137: ' + detalle);
}

// El GraalJS de Maestro no trae temporizadores: la pausa es mirando el reloj.
function pausar(ms) {
  const fin = Date.now() + ms;
  while (Date.now() < fin);
}

function sembrar() {
  const sesion = http.post(API + '/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: CORREO, password: CLAVE }),
  });
  exigir(sesion.ok, 'no se pudo entrar (' + sesion.status + ')');
  const headers = { Authorization: 'Bearer ' + json(sesion.body).access_token, 'Content-Type': 'application/json' };
  const leida = (r, ruta) => {
    exigir(r.ok, ruta + ' contestó ' + r.status + ': ' + String(r.body).slice(0, 300));
    return json(r.body);
  };
  const leer = (ruta) => leida(http.get(API + ruta, { headers: headers }), ruta);
  const mandar = (ruta, cuerpo) => leida(http.post(API + ruta, { headers: headers, body: JSON.stringify(cuerpo) }), ruta);

  const id = mandar('/presupuestos', {
    concepto: 'Trabajo de prueba',
    receptor: { nombre: 'Cliente de prueba', doc_tipo: 99, doc_nro: '', condicion_iva: 5 },
    items: [{ descripcion: 'Colocacion de ceramicos', cantidad: 3, precio_unitario: '15000' }],
  }).presupuesto.id;
  const factura = '/afip/facturas/' + mandar('/presupuestos/' + id + '/facturar', {}).factura_id;
  const esperar = (sirve, detalle) => {
    for (let i = 0; i < 40; i++) {
      if (sirve(leer(factura))) return;
      pausar(500);
    }
    exigir(false, detalle);
  };
  esperar((e) => e.contexto_cargado, 'el borrador no cargó');
  mandar(factura + '/cancelar', {});
  esperar((e) => e.estado === 'cancelada', 'la factura no quedó cancelada');
  output.presupuestoId = String(id);
}

sembrar();

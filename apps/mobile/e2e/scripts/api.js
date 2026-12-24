// Comprueba contra el servidor lo que la pantalla sola no prueba. Lo corre Maestro (GraalJS) en la máquina que
// lo ejecuta, no en el teléfono. Variables: API, CORREO, CLAVE, ACCION y las que pida cada acción.
// Si la comprobación no da, lanza: el guion falla en ese paso.

function exigir(condicion, detalle) {
  if (!condicion) throw new Error(ACCION + ': ' + detalle);
}

function entrar() {
  return http.post(API + '/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: CORREO, password: CLAVE }),
  });
}

function pedir(ruta) {
  const sesion = entrar();
  exigir(sesion.ok, 'no se pudo entrar como ' + CORREO + ' (' + sesion.status + ')');
  const r = http.get(API + ruta, { headers: { Authorization: 'Bearer ' + json(sesion.body).access_token } });
  exigir(r.ok, ruta + ' contestó ' + r.status);
  return json(r.body);
}

// El GraalJS de Maestro no trae temporizadores ni `java`: la pausa es mirando el reloj.
function pausar(ms) {
  const hasta_ = Date.now() + ms;
  while (Date.now() < hasta_);
}

// El servidor confirma después de que la pantalla ya cambió: se mira varias veces antes de dar por fallado.
function hasta(leer, sirve, detalle) {
  for (let i = 0; i < 20; i++) {
    const v = leer();
    if (sirve(v)) return v;
    pausar(500);
  }
  exigir(false, detalle);
}

const mismo = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const gastos = () => pedir('/gastos?limit=50').gastos;
const comprobantes = () => pedir('/afip/comprobantes?cuit=20111111112&limite=200').comprobantes;

const ACCIONES = {
  terminos: () => hasta(() => pedir('/me'), (m) => m.legal_aceptado === true, 'la cuenta no tiene los términos aceptados'),
  total_antes: () => {
    output.totalAntes = pedir('/gastos/resumen').total;
  },
  gasto_existe: () => hasta(gastos, (l) => l.some((g) => mismo(g.monto, MONTO)), 'no hay un gasto de ' + MONTO),
  total_subio: () =>
    hasta(() => pedir('/gastos/resumen').total, (t) => mismo(t, Number(output.totalAntes) + Number(MONTO)), 'el total del mes no quedó en lo de antes más ' + MONTO),
  sin_gastos: () => hasta(gastos, (l) => l.length === 0, 'el gasto borrado sigue estando'),
  total_volvio: () => hasta(() => pedir('/gastos/resumen').total, (t) => mismo(t, output.totalAntes), 'el total del mes no volvió a lo de antes'),
  cobro_existe: () =>
    hasta(() => pedir('/ingresos?limite=50').ingresos, (l) => l.some((i) => mismo(i.monto, MONTO) && i.origen === 'manual'), 'no hay un cobro de ' + MONTO),
  factura_emitida: () => {
    const f = hasta(comprobantes, (l) => l.some((c) => mismo(c.total, MONTO) && c.estado === 'emitida'), 'no hay una factura emitida por ' + MONTO).filter(
      (c) => mismo(c.total, MONTO) && c.estado === 'emitida',
    )[0];
    exigir(/^99/.test(f.cae), 'la factura no tiene un CAE de prueba: ' + f.cae);
    output.clave = f.tipo_cbte + '-' + f.punto_venta + '-' + f.nro;
  },
  factura_anulada: () =>
    hasta(
      comprobantes,
      (l) => l.some((c) => c.tipo_cbte + '-' + c.punto_venta + '-' + c.nro === output.clave && c.estado === 'anulada'),
      'la factura ' + output.clave + ' no figura anulada',
    ),
  tarea_existe: () =>
    hasta(
      () => pedir('/mi-dia/tablero').solapas,
      (s) => s.some((solapa) => solapa.tarjetas.some((t) => JSON.stringify(t).indexOf(TEXTO) !== -1)),
      'la tarea «' + TEXTO + '» no está en el tablero',
    ),
  exportar: () => exigir(Object.keys(pedir('/cuenta/exportar')).length > 0, 'la exportación vino vacía'),
  ya_no_entra: () => hasta(entrar, (r) => !r.ok, 'la cuenta borrada todavía entra'),
};

exigir(ACCIONES[ACCION], 'acción desconocida');
ACCIONES[ACCION]();

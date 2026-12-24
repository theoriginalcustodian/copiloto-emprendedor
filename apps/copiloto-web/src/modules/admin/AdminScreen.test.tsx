import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Se mockea SÓLO la capa de transporte de admin (`lib/api/admin`), no el design-system ni los
// providers: mismo criterio que AccountScreen.test.tsx — así el test ejercita el cableado real
// (Badge/Surface/Skeleton/Button de verdad) en vez de una promesa de que existe.
vi.mock('../../lib/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/admin')>();
  return {
    ...actual,
    adminSalud: vi.fn(),
    adminUso: vi.fn(),
    adminErrores: vi.fn(),
    adminSoporte: vi.fn(),
    adminMarcarFeedbackEscuchado: vi.fn(),
    adminAuditoria: vi.fn(),
    adminCambiarEstadoTenant: vi.fn(),
    adminTenants: vi.fn(),
    adminReintentarError: vi.fn(),
    adminListarTicketsSoporte: vi.fn(),
    adminDetalleTicketSoporte: vi.fn(),
    adminResponderTicketSoporte: vi.fn(),
  };
});

import '../../design-system/themes.css';
import { ThemeProvider, THEMES } from '../../design-system/ThemeProvider';
import { ForbiddenError } from '../../lib/api';
import {
  AdminNoDisponibleError,
  adminAuditoria,
  adminCambiarEstadoTenant,
  adminDetalleTicketSoporte,
  adminErrores,
  adminListarTicketsSoporte,
  adminMarcarFeedbackEscuchado,
  adminReintentarError,
  adminResponderTicketSoporte,
  adminSalud,
  adminSoporte,
  adminTenants,
  adminUso,
} from '../../lib/api/admin';
import type { TicketSoporte } from '../../lib/api/admin';
import { AdminScreen } from './AdminScreen';

const SALUD_SANA = {
  ok: true,
  workers: { task_queue: 'agent-emprendedor', pollers: 2, ok: true },
  schedules: { total: 4, pausados: 0, sin_proxima_corrida: 0, ok: true },
};

const SALUD_ROTA = {
  ok: false,
  workers: { task_queue: 'agent-emprendedor', pollers: 0, ok: false },
  schedules: { total: 4, pausados: 1, sin_proxima_corrida: 2, ok: false },
};

const USO = {
  horas: 24,
  gasto_llm: [
    { cliente_id: 'cliente-uno', turnos_llm: 10, tokens_totales: 5000, modelo_mas_usado: 'sonnet' },
  ],
  uso_tools: [{ cliente_id: 'cliente-uno', tool: 'registrar_gasto', llamadas: 3 }],
  error_rate_tools: [
    { cliente_id: 'cliente-uno', errores: 1, llamadas_totales: 4, error_rate_pct: 25 },
  ],
};

const USO_VACIO = { horas: 24, gasto_llm: [], uso_tools: [], error_rate_tools: [] };

// CONS6 — fixtures de A5/A4/A6, con las claves exactas del SELECT de cada módulo backend.
const ERRORES = {
  errores: [
    {
      id: 42,
      motivo_prohibido: null,
      fingerprint: 'fp-abc',
      workflow: 'FacturaWorkflow',
      error_type: 'TimeoutError',
      costura: null,
      estado: 'pendiente',
      ultima_nota: 'el gate rechazó el parche',
      dedupe_count: 7,
      intentos: 2,
      created_at: '2026-08-06T10:00:00Z',
      updated_at: '2026-08-06T12:00:00Z',
      tenants_afectados: 3,
    },
  ],
};

const SOPORTE = {
  tickets: [
    {
      id: 1,
      cliente_id: 'cliente-uno',
      tipo: 'bug',
      texto: 'no me deja facturar',
      created_at: '2026-08-06T11:00:00Z',
      derivo_en_autosanacion: true,
      estado_reparacion: 'reparado',
      origen: { archivo: 'afip_gateway.py' },
      ultima_nota: null,
      dedupe_count: 1,
      escuchado: false,
      escuchado_en: null,
    },
    {
      id: 2,
      cliente_id: 'cliente-dos',
      tipo: 'idea',
      texto: 'estaría bueno exportar a excel',
      created_at: '2026-08-06T11:30:00Z',
      derivo_en_autosanacion: false,
      estado_reparacion: null,
      origen: null,
      ultima_nota: null,
      dedupe_count: null,
      escuchado: false,
      escuchado_en: null,
    },
  ],
};

const AUDITORIA = {
  total: 1,
  eventos: [
    {
      id: 12,
      cliente_id: 'cliente-uno',
      admin_user_id: 'admin-uuid-largo',
      admin_email: 'operador@ejemplo.com',
      accion: 'tenant.estado',
      detalle: { de: 'active', a: 'suspended' },
      resultado: 'exitoso',
      created_at: '2026-08-07T02:14:33Z',
    },
  ],
};

function renderAdmin() {
  return render(
    <ThemeProvider>
      <AdminScreen />
    </ThemeProvider>,
  );
}

describe('AdminScreen (CONS5 — A1 Salud + A3 Uso)', () => {
  beforeEach(() => {
    vi.mocked(adminSalud).mockReset();
    vi.mocked(adminUso).mockReset();
    // Las tres de CONS6 arrancan resolviendo vacío: los tests de A1/A3 no deben romperse por una
    // promesa sin mockear, y un test que necesita datos los pisa con su propio `mockResolvedValue`.
    vi.mocked(adminErrores).mockReset().mockResolvedValue({ errores: [] });
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    // CTA1: por default la lista NO esta disponible — es el estado real de `main` hoy (el GET no
    // existe). Un test que quiera lista la mockea.
    vi.mocked(adminTenants).mockReset().mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    // SOP6: mismo criterio — sección con estado propio, default no-disponible (el endpoint tampoco
    // existe en `main` hoy). No pertenece al alcance de A1/A3, sólo se mockea para no dejar una
    // promesa sin resolver.
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
  });

  it('muestra los datos de salud y de uso cuando ambos endpoints responden', async () => {
    vi.mocked(adminSalud).mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockResolvedValue(USO);
    renderAdmin();

    await waitFor(() => expect(screen.getByTestId('admin-workers')).toBeInTheDocument());
    expect(screen.getByTestId('admin-pollers')).toHaveTextContent('2');
    expect(screen.getByTestId('admin-salud-badge')).toHaveTextContent('Todo en orden');
    expect(screen.getByTestId('admin-gasto')).toHaveTextContent('5.000');
  });

  it('con salud NO ok, el estado se muestra como que requiere atención', async () => {
    // Control negativo del test anterior: sin esto, un badge fijo en "Todo en orden" pasaría igual.
    vi.mocked(adminSalud).mockResolvedValue(SALUD_ROTA);
    vi.mocked(adminUso).mockResolvedValue(USO);
    renderAdmin();

    await waitFor(() =>
      expect(screen.getByTestId('admin-salud-badge')).toHaveTextContent('Requiere atención'),
    );
    expect(screen.getByTestId('admin-sin-proxima')).toHaveTextContent('2');
  });

  it('muestra el esqueleto mientras carga', () => {
    vi.mocked(adminSalud).mockReturnValue(new Promise(() => {}));
    vi.mocked(adminUso).mockReturnValue(new Promise(() => {}));
    renderAdmin();
    expect(screen.getByTestId('admin-cargando')).toBeInTheDocument();
  });

  it('si /admin/* no está montado, lo dice — no muestra un error de parseo ni datos en cero', async () => {
    vi.mocked(adminSalud).mockRejectedValue(new AdminNoDisponibleError('/admin/salud'));
    vi.mocked(adminUso).mockRejectedValue(new AdminNoDisponibleError('/admin/uso'));
    renderAdmin();

    await waitFor(() => expect(screen.getByTestId('admin-no-disponible')).toBeInTheDocument());
    // Lo que NO debe pasar: pintar la consola con ceros como si el sistema estuviera sano.
    expect(screen.queryByTestId('admin-workers')).not.toBeInTheDocument();
  });

  it('un 403 se muestra como falta de permiso, distinto de "no está montado"', async () => {
    vi.mocked(adminSalud).mockRejectedValue(new ForbiddenError('admin claim required'));
    vi.mocked(adminUso).mockRejectedValue(new ForbiddenError('admin claim required'));
    renderAdmin();

    await waitFor(() => expect(screen.getByTestId('admin-sin-permiso')).toBeInTheDocument());
    expect(screen.queryByTestId('admin-no-disponible')).not.toBeInTheDocument();
  });

  it('una ventana sin datos dice "sin actividad", no cero', async () => {
    vi.mocked(adminSalud).mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockResolvedValue(USO_VACIO);
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-gasto-vacio')).toBeInTheDocument());
  });

  it('un error_rate nulo se muestra como "sin llamadas", NO como 0%', async () => {
    // El SQL divide por `nullif(...)`: null = no hubo llamadas. Pintarlo 0% diría "todo sano"
    // sobre una ventana vacía — exactamente el instrumento que confirma en vez de verificar.
    vi.mocked(adminSalud).mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockResolvedValue({
      ...USO,
      error_rate_tools: [
        { cliente_id: 'cliente-uno', errores: 0, llamadas_totales: 0, error_rate_pct: null },
      ],
    });
    renderAdmin();

    await waitFor(() =>
      expect(screen.getByTestId('admin-rate-cliente-uno')).toHaveTextContent('sin llamadas'),
    );
  });

  it.each(THEMES)('renderiza bajo el tema "%s" sin romper', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    vi.mocked(adminSalud).mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockResolvedValue(USO);
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-screen')).toBeInTheDocument());
  });
});

describe('AdminScreen — CONS6 (A5 Errores + A4 Soporte + A6 Auditoría)', () => {
  beforeEach(() => {
    vi.mocked(adminSalud).mockReset().mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminErrores).mockReset().mockResolvedValue(ERRORES);
    vi.mocked(adminSoporte).mockReset().mockResolvedValue(SOPORTE);
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue(AUDITORIA);
    vi.mocked(adminTenants).mockReset().mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    vi.mocked(adminMarcarFeedbackEscuchado)
      .mockReset()
      .mockResolvedValue({ id: 1, escuchado: true, escuchado_en: null } as never);
  });

  it('K-08: «Marcar escuchado» llama con el id de la fila y luego muestra «Escuchado»', async () => {
    renderAdmin();
    const boton = await screen.findByTestId('admin-ticket-marcar-escuchado-1');
    fireEvent.click(boton);
    await waitFor(() =>
      expect(screen.getByTestId('admin-ticket-escuchado-1')).toHaveTextContent('Escuchado'),
    );
    expect(adminMarcarFeedbackEscuchado).toHaveBeenCalledWith(1);
    // El otro ticket no se marca por arrastre.
    expect(screen.getByTestId('admin-ticket-marcar-escuchado-2')).toBeInTheDocument();
  });

  it('K-08: un feedback que YA vino «escuchado» del backend muestra el badge sin clickear (persiste al recargar)', async () => {
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({
      tickets: [{ ...SOPORTE.tickets[0], escuchado: true, escuchado_en: '2026-09-20T10:00:00Z' }],
    });
    renderAdmin();
    expect(await screen.findByTestId('admin-ticket-escuchado-1')).toHaveTextContent('Escuchado');
    expect(screen.queryByTestId('admin-ticket-marcar-escuchado-1')).not.toBeInTheDocument();
    expect(adminMarcarFeedbackEscuchado).not.toHaveBeenCalled();
  });

  it('K-08: si el POST falla NO se afirma «Escuchado» (el botón sigue para reintentar)', async () => {
    vi.mocked(adminMarcarFeedbackEscuchado).mockRejectedValue(new Error('500'));
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-marcar-escuchado-1'));
    await waitFor(() => expect(adminMarcarFeedbackEscuchado).toHaveBeenCalled());
    expect(screen.queryByTestId('admin-ticket-escuchado-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-ticket-marcar-escuchado-1')).toBeInTheDocument();
  });

  it('A5: muestra el error agrupado, con "veces" y "cuentas" SEPARADOS', async () => {
    renderAdmin();
    // 7 repeticiones sobre 3 cuentas no es lo mismo que 7 sobre 1: si la pantalla mostrara un solo
    // número, dos situaciones que piden respuestas opuestas se verían iguales.
    await waitFor(() => expect(screen.getByTestId('admin-dlq-fila-fp-abc')).toBeInTheDocument());
    const fila = screen.getByTestId('admin-dlq-fila-fp-abc');
    expect(fila).toHaveTextContent('FacturaWorkflow');
    expect(fila).toHaveTextContent('TimeoutError');
    expect(screen.getByTestId('admin-dlq-tenants-fp-abc')).toHaveTextContent('3');
    expect(fila).toHaveTextContent('el gate rechazó el parche');
  });

  it('A5: un error sin intentos dice "sin intentos", no una nota vacía', async () => {
    vi.mocked(adminErrores).mockResolvedValue({
      errores: [{ ...ERRORES.errores[0]!, ultima_nota: null }],
    });
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-dlq-fila-fp-abc')).toHaveTextContent('sin intentos'),
    );
  });

  it('A4: un ticket derivado muestra su estado de reparación; uno no derivado dice "sin derivar"', async () => {
    // Los dos casos juntos: sin trauma asociado NO se puede distinguir "esperando" de "el
    // clasificador dijo que no", así que la pantalla no debe afirmar ninguna de las dos.
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-ticket-1')).toBeInTheDocument());
    expect(screen.getByTestId('admin-ticket-reparacion-1')).toHaveTextContent('reparado');
    expect(screen.getByTestId('admin-ticket-reparacion-2')).toHaveTextContent('sin derivar');
  });

  it('A4: el texto del emprendedor se muestra (está DENTRO del boundary, a diferencia de A5)', async () => {
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-ticket-1')).toHaveTextContent('no me deja facturar'),
    );
  });

  it('A6: el `detalle` se renderiza sin asumir claves fijas', async () => {
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-auditoria-detalle-12')).toBeInTheDocument());
    expect(screen.getByTestId('admin-auditoria-detalle-12')).toHaveTextContent('de: active');
    expect(screen.getByTestId('admin-auditoria-detalle-12')).toHaveTextContent('a: suspended');
  });

  it('A6: un `detalle` con OTRAS claves también se muestra -- control del anterior', async () => {
    // Sin este caso, un formateador que leyera `detalle.de`/`detalle.a` a mano pasaría el test de
    // arriba y mostraría vacío en la próxima acción que se agregue. El DoD del contrato pide
    // justamente esto: renderizar sin asumir la forma.
    vi.mocked(adminAuditoria).mockResolvedValue({
      total: 1,
      eventos: [
        {
          ...AUDITORIA.eventos[0]!,
          accion: 'error.reintentar',
          detalle: { trauma_id: 42, motivo: 'manual' },
        },
      ],
    });
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-auditoria-detalle-12')).toHaveTextContent('trauma_id: 42'),
    );
    expect(screen.getByTestId('admin-auditoria-detalle-12')).toHaveTextContent('motivo: manual');
  });

  it('A6: la pantalla lee `eventos`, la clave que manda el handler', async () => {
    // Guard de la costura, no del render. El 2026-08-07 el handler devolvía `{auditoria: [...]}` y
    // se alineó a `{eventos, total}` unas horas después; el cliente se rompió como corresponde
    // (`AdminNoDisponibleError`), pero nada en la suite fijaba la clave. Esto lo fija: si vuelve a
    // cambiar, falla acá con el nombre del problema en el título, no en producción con una tabla
    // que parece "no hay eventos todavía".
    vi.mocked(adminAuditoria).mockResolvedValue(AUDITORIA);
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-auditoria-fila-12')).toBeInTheDocument(),
    );
  });

  it('A6: sin detalle, muestra un guion en vez de "{}" o "null"', async () => {
    vi.mocked(adminAuditoria).mockResolvedValue({
      total: 1,
      eventos: [{ ...AUDITORIA.eventos[0]!, detalle: null }],
    });
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-auditoria-detalle-12')).toHaveTextContent('—'),
    );
  });

  it('las tres áreas vacías dicen qué falta, en vez de mostrar una tabla sin filas', async () => {
    vi.mocked(adminErrores).mockResolvedValue({ errores: [] });
    vi.mocked(adminSoporte).mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockResolvedValue({ eventos: [], total: 0 });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-dlq-vacio')).toBeInTheDocument());
    expect(screen.getByTestId('admin-soporte-vacio')).toBeInTheDocument();
    expect(screen.getByTestId('admin-auditoria-vacia')).toBeInTheDocument();
  });

  it('si UNA de las tres áreas nuevas falla, la pantalla no muestra las otras a medias', async () => {
    // `Promise.all` es deliberado: una consola que pinta 4 áreas sanas y calla la que reventó le
    // miente al operador sobre el estado del sistema. Mejor un error honesto.
    vi.mocked(adminAuditoria).mockRejectedValue(new AdminNoDisponibleError('/admin/auditoria'));
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-no-disponible')).toBeInTheDocument());
    expect(screen.queryByTestId('admin-dlq')).not.toBeInTheDocument();
  });

  it.each(THEMES)('las áreas nuevas renderizan bajo el tema "%s"', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-dlq')).toBeInTheDocument());
    expect(screen.getByTestId('admin-soporte')).toBeInTheDocument();
    expect(screen.getByTestId('admin-auditoria')).toBeInTheDocument();
  });
});

/**
 * CONS7a — la única acción que MUTA que hoy tiene todo lo que necesita.
 *
 * (CONS7b, el reintento, NO está: `GET /admin/errores` no devuelve el `id` del trauma ni el motivo
 * del bloqueo, así que la pantalla no tiene con qué llamar al endpoint ni con qué deshabilitar el
 * botón. Pedido emitido al buzón el 2026-08-07; implementarlo inventando de dónde sacar el `id`
 * sería exactamente codificar la esperanza sobre la costura.)
 */
describe('AdminScreen — CONS7a (suspender / reactivar una cuenta)', () => {
  beforeEach(() => {
    vi.mocked(adminSalud).mockReset().mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminErrores).mockReset().mockResolvedValue({ errores: [] });
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    vi.mocked(adminCambiarEstadoTenant).mockReset();
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
  });

  async function montarYEscribir(id: string) {
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-tenant')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('admin-tenant-input'), { target: { value: id } });
  }

  it('sin id escrito, los dos botones están deshabilitados', async () => {
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-tenant')).toBeInTheDocument());
    expect(screen.getByTestId('admin-tenant-suspender')).toBeDisabled();
    expect(screen.getByTestId('admin-tenant-reactivar')).toBeDisabled();
  });

  it('con id escrito se habilitan — control positivo del anterior', async () => {
    // Sin esto, un `disabled` fijo pasaría el test de arriba y la pantalla no serviría para nada.
    await montarYEscribir('cliente-uno');
    expect(screen.getByTestId('admin-tenant-suspender')).toBeEnabled();
    expect(screen.getByTestId('admin-tenant-reactivar')).toBeEnabled();
  });

  it('suspender dispara POST con el id y el status correctos', async () => {
    vi.mocked(adminCambiarEstadoTenant).mockResolvedValue({
      cliente_id: 'cliente-uno',
      de: 'active',
      a: 'suspended',
    });
    await montarYEscribir('cliente-uno');
    fireEvent.click(screen.getByTestId('admin-tenant-suspender'));
    await waitFor(() =>
      expect(adminCambiarEstadoTenant).toHaveBeenCalledWith('cliente-uno', 'suspended'),
    );
  });

  it('reactivar manda `active` — la vuelta existe, no sólo la ida', async () => {
    vi.mocked(adminCambiarEstadoTenant).mockResolvedValue({
      cliente_id: 'cliente-uno',
      de: 'suspended',
      a: 'active',
    });
    await montarYEscribir('cliente-uno');
    fireEvent.click(screen.getByTestId('admin-tenant-reactivar'));
    await waitFor(() =>
      expect(adminCambiarEstadoTenant).toHaveBeenCalledWith('cliente-uno', 'active'),
    );
  });

  it('muestra `de → a`, no un "listo" — el endpoint es idempotente', async () => {
    // Suspender algo ya suspendido responde 200 igual. Un "listo" pelado no distinguiría "lo
    // cambié" de "ya estaba así", y esas dos cosas le importan a quien está mirando.
    vi.mocked(adminCambiarEstadoTenant).mockResolvedValue({
      cliente_id: 'cliente-uno',
      de: 'suspended',
      a: 'suspended',
    });
    await montarYEscribir('cliente-uno');
    fireEvent.click(screen.getByTestId('admin-tenant-suspender'));
    await waitFor(() =>
      expect(screen.getByTestId('admin-tenant-ok')).toHaveTextContent('suspended → suspended'),
    );
  });

  it('el error del backend se muestra INLINE con su texto, no como excepción', async () => {
    vi.mocked(adminCambiarEstadoTenant).mockRejectedValue(new Error('tenant no encontrado'));
    await montarYEscribir('fantasma');
    fireEvent.click(screen.getByTestId('admin-tenant-suspender'));
    await waitFor(() =>
      expect(screen.getByTestId('admin-tenant-error')).toHaveTextContent('tenant no encontrado'),
    );
    // Y la consola sigue en pie: un error de negocio no tumba la pantalla entera.
    expect(screen.getByTestId('admin-workers')).toBeInTheDocument();
  });

  it('mientras está en vuelo, deshabilita AMBOS botones y dice cuál se está ejecutando', async () => {
    let resolver: (v: { cliente_id: string; de: string; a: 'suspended' }) => void = () => {};
    vi.mocked(adminCambiarEstadoTenant).mockReturnValue(
      new Promise((r) => {
        resolver = r;
      }),
    );
    await montarYEscribir('cliente-uno');
    fireEvent.click(screen.getByTestId('admin-tenant-suspender'));

    await waitFor(() =>
      expect(screen.getByTestId('admin-tenant-suspender')).toHaveTextContent('Suspendiendo…'),
    );
    // El otro también se bloquea: dos mutaciones simultáneas sobre el mismo tenant no tienen
    // orden definido. Y sigue diciendo "Reactivar", no "Reactivando…" — se ve CUÁL está en vuelo.
    expect(screen.getByTestId('admin-tenant-reactivar')).toBeDisabled();
    expect(screen.getByTestId('admin-tenant-reactivar')).toHaveTextContent('Reactivar');

    resolver({ cliente_id: 'cliente-uno', de: 'active', a: 'suspended' });
    await waitFor(() =>
      expect(screen.getByTestId('admin-tenant-suspender')).toHaveTextContent('Suspender'),
    );
  });

  it('tras una mutación exitosa recarga la consola, para que Auditoría muestre el rastro', async () => {
    vi.mocked(adminCambiarEstadoTenant).mockResolvedValue({
      cliente_id: 'cliente-uno',
      de: 'active',
      a: 'suspended',
    });
    await montarYEscribir('cliente-uno');
    const antes = vi.mocked(adminAuditoria).mock.calls.length;
    fireEvent.click(screen.getByTestId('admin-tenant-suspender'));
    await waitFor(() =>
      expect(vi.mocked(adminAuditoria).mock.calls.length).toBeGreaterThan(antes),
    );
  });

  it('NO existe ningún control de acción en lote en la UI', async () => {
    // DoD del contrato. La ausencia del lote es parte del diseño, así que se testea como tal.
    await montarYEscribir('cliente-uno');
    const botones = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(botones.filter((t) => /todos|lote|masiv|seleccionad/i.test(t))).toEqual([]);
  });
});

/**
 * CONS7b — reintentar UN error. Desbloqueado el 2026-08-07 cuando `GET /admin/errores` empezó a
 * devolver `id` y `motivo_prohibido` (pedido → contrato → sustrato, todo por el buzón).
 *
 * Es la acción de más riesgo del sprint y **no reversible**, así que los dos sentidos del gate se
 * testean por separado: un botón siempre habilitado pasa el caso permitido, y uno siempre
 * deshabilitado pasa el caso prohibido. Sólo el par prueba que discrimina.
 */
describe('AdminScreen — CONS7b (reintentar un error)', () => {
  const ERROR_PERMITIDO = { ...ERRORES.errores[0]!, id: 42, motivo_prohibido: null };
  const ERROR_PROHIBIDO = {
    ...ERRORES.errores[0]!,
    id: 99,
    fingerprint: 'fp-afip',
    workflow: 'AfipFacturaWorkflow',
    tenants_afectados: 1,
    motivo_prohibido: 'dominio DIAGNOSTIC_ONLY: afip_gateway -- efecto irreversible y externo',
  };

  beforeEach(() => {
    vi.mocked(adminSalud).mockReset().mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    vi.mocked(adminErrores).mockReset().mockResolvedValue({ errores: [ERROR_PERMITIDO] });
    vi.mocked(adminReintentarError).mockReset();
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
  });

  it('un error reintentable tiene el botón ACTIVO y no muestra motivo', async () => {
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeInTheDocument());
    expect(screen.getByTestId('admin-reintentar-42')).toBeEnabled();
    expect(screen.queryByTestId('admin-motivo-42')).not.toBeInTheDocument();
  });

  it('un dominio prohibido lo deshabilita CON el motivo del backend visible en el DOM', async () => {
    vi.mocked(adminErrores).mockResolvedValue({ errores: [ERROR_PROHIBIDO] });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-99')).toBeDisabled());
    // Visible como texto, NO como `title`: un tooltip no existe en touch ni lo lee un lector de
    // pantalla en el mismo flujo (DoD del contrato).
    const motivo = screen.getByTestId('admin-motivo-99');
    expect(motivo).toBeInTheDocument();
    expect(motivo).toHaveTextContent('afip_gateway');
    expect(motivo).not.toHaveAttribute('title');
  });

  it('el texto del motivo NO lo redacta el front: es el string del backend, tal cual', async () => {
    vi.mocked(adminErrores).mockResolvedValue({
      errores: [{ ...ERROR_PROHIBIDO, motivo_prohibido: 'un motivo completamente distinto' }],
    });
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-motivo-99')).toHaveTextContent(
        'un motivo completamente distinto',
      ),
    );
  });

  it('el copy dice "1 de N" cuando el error afecta a varias cuentas', async () => {
    // La fila está agrupada por firma; el `id` es de UN representante. "Reintentar" a secas sobre
    // una fila que dice "3 cuentas" haría creer que se reintentaron las 3.
    vi.mocked(adminErrores).mockResolvedValue({
      errores: [{ ...ERROR_PERMITIDO, tenants_afectados: 3 }],
    });
    renderAdmin();
    await waitFor(() =>
      expect(screen.getByTestId('admin-reintentar-42')).toHaveTextContent('Reintentar (1 de 3)'),
    );
  });

  it('con UNA sola cuenta afectada, el copy es "Reintentar" a secas — control del anterior', async () => {
    vi.mocked(adminErrores).mockResolvedValue({
      errores: [{ ...ERROR_PERMITIDO, tenants_afectados: 1 }],
    });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeInTheDocument());
    expect(screen.getByTestId('admin-reintentar-42').textContent).toBe('Reintentar');
  });

  it('reintentar manda el `id` del trauma, no el fingerprint', async () => {
    vi.mocked(adminReintentarError).mockResolvedValue({ trauma_id: 42, estado: 'pendiente' });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeEnabled());
    fireEvent.click(screen.getByTestId('admin-reintentar-42'));
    await waitFor(() => expect(adminReintentarError).toHaveBeenCalledWith(42));
  });

  it('un 409 del backend se muestra inline con su motivo, y no tumba la pantalla', async () => {
    // La UI no debería llegar acá (el botón está deshabilitado si hay motivo), pero el listado
    // puede estar desactualizado respecto del gate — y el guard real es el backend, no la pantalla.
    vi.mocked(adminReintentarError).mockRejectedValue(
      new Error('dominio DIAGNOSTIC_ONLY: afip_gateway'),
    );
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeEnabled());
    fireEvent.click(screen.getByTestId('admin-reintentar-42'));
    await waitFor(() =>
      expect(screen.getByTestId('admin-reintento-aviso-42')).toHaveTextContent('afip_gateway'),
    );
    expect(screen.getByTestId('admin-workers')).toBeInTheDocument();
  });

  it('tras reintentar recarga, para que el estado nuevo y la auditoría se vean', async () => {
    vi.mocked(adminReintentarError).mockResolvedValue({ trauma_id: 42, estado: 'pendiente' });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeEnabled());
    const antes = vi.mocked(adminAuditoria).mock.calls.length;
    fireEvent.click(screen.getByTestId('admin-reintentar-42'));
    await waitFor(() => expect(vi.mocked(adminAuditoria).mock.calls.length).toBeGreaterThan(antes));
  });

  it('NO hay ningún control de reintento en LOTE — la ausencia es parte del diseño', async () => {
    vi.mocked(adminErrores).mockResolvedValue({
      errores: [ERROR_PERMITIDO, { ...ERROR_PERMITIDO, id: 43, fingerprint: 'fp-dos' }],
    });
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-reintentar-42')).toBeInTheDocument());
    const textos = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(textos.filter((t) => /todos|lote|masiv|seleccionad/i.test(t))).toEqual([]);
    // Y no hay checkboxes de selección múltiple.
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
  });
});

describe('AdminScreen (CTA1 — listar las cuentas que gestiona)', () => {
  const TENANTS = {
    tenants: [
      { cliente_id: 'c-uno', email: 'ana@test', status: 'active', created_at: '2026-08-01T10:00:00Z' },
      { cliente_id: 'c-dos', email: 'bruno@test', status: 'suspended', created_at: '2026-08-02T10:00:00Z' },
    ],
    total: 2,
  };

  beforeEach(() => {
    vi.mocked(adminSalud).mockReset().mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminErrores).mockReset().mockResolvedValue({ errores: [] });
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    vi.mocked(adminCambiarEstadoTenant).mockReset();
    vi.mocked(adminTenants).mockReset().mockResolvedValue(TENANTS);
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
  });

  it('lista las cuentas con su email y su estado', async () => {
    renderAdmin();
    expect(await screen.findByTestId('admin-tenant-tabla')).toBeTruthy();
    expect(screen.getByText('ana@test')).toBeTruthy();
    expect(screen.getByText('bruno@test')).toBeTruthy();
  });

  it('la fila ofrece la accion CONTRARIA a su estado', async () => {
    renderAdmin();
    await screen.findByTestId('admin-tenant-tabla');
    // Activa -> se ofrece suspender; suspendida -> reactivar. Ofrecer la accion que no hace nada es
    // ruido, aunque el backend la acepte por idempotencia.
    expect(screen.getByTestId('admin-tenant-accion-c-uno').textContent).toContain('Suspender');
    expect(screen.getByTestId('admin-tenant-accion-c-dos').textContent).toContain('Reactivar');
  });

  it('el boton de la fila opera SOBRE ESA FILA, no sobre lo que quedo en el campo manual', async () => {
    // El bug que este test existe para cazar: si el id saliera del estado del input, apretar una
    // fila dispararia contra OTRA cuenta y no habria ningun sintoma — la respuesta seria 200 igual.
    vi.mocked(adminCambiarEstadoTenant).mockResolvedValue({ cliente_id: 'c-dos', de: 'suspended', a: 'active' });
    renderAdmin();
    await screen.findByTestId('admin-tenant-tabla');
    fireEvent.change(screen.getByTestId('admin-tenant-input'), { target: { value: 'OTRA-CUENTA' } });
    fireEvent.click(screen.getByTestId('admin-tenant-accion-c-dos'));
    await waitFor(() => expect(vi.mocked(adminCambiarEstadoTenant)).toHaveBeenCalled());
    expect(vi.mocked(adminCambiarEstadoTenant).mock.calls[0]).toEqual(['c-dos', 'active']);
  });

  it('filtra por email y avisa cuando nada coincide', async () => {
    renderAdmin();
    await screen.findByTestId('admin-tenant-tabla');
    fireEvent.change(screen.getByTestId('admin-tenant-filtro'), { target: { value: 'ana' } });
    expect(screen.getByText('ana@test')).toBeTruthy();
    expect(screen.queryByText('bruno@test')).toBeNull();
    fireEvent.change(screen.getByTestId('admin-tenant-filtro'), { target: { value: 'zzz' } });
    expect(screen.getByTestId('admin-tenant-sin-match')).toBeTruthy();
  });

  it('sin endpoint: degrada al campo manual y NO apaga el resto de la consola', async () => {
    // El caso de HOY. Si `adminTenants` estuviera en el `Promise.all` general, este 404 dejaria la
    // consola entera en "no disponible" — cinco areas sanas apagadas por una que falta.
    vi.mocked(adminTenants).mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    renderAdmin();
    expect(await screen.findByTestId('admin-tenant-lista-no-disp')).toBeTruthy();
    expect(screen.queryByTestId('admin-tenant-tabla')).toBeNull();
    // El campo manual sigue ahi...
    expect(screen.getByTestId('admin-tenant-input')).toBeTruthy();
    // ...y el resto de la consola tambien: control positivo de que no se apago nada.
    expect(screen.getByTestId('admin-salud-badge')).toBeTruthy();
    expect(screen.getByTestId('admin-auditoria')).toBeTruthy();
    expect(screen.queryByTestId('admin-no-disponible')).toBeNull();
  });
});

/**
 * SOP6 — tickets de soporte, respondidos desde la consola. Mismo criterio que CTA1: sección con
 * estado de carga PROPIO (el endpoint tampoco existe en `main` hoy), que degrada sin apagar el
 * resto — y aparte, el "master-detail" de abrir un ticket y responderlo.
 */
describe('AdminScreen (SOP6 — tickets de soporte)', () => {
  const TICKET_ABIERTO: TicketSoporte = {
    id: 7, codigo: 'SOP-0007', canal: 'soporte_tecnico', estado: 'abierto',
    asunto: 'no puedo emitir la factura', created_at: '2026-08-10T10:00:00Z',
    updated_at: '2026-08-10T10:00:00Z',
  };
  const TICKET_RESPONDIDO: TicketSoporte = {
    id: 8, codigo: 'SOP-0008', canal: 'como_uso_la_app', estado: 'respondido',
    asunto: 'cómo cambio el tema', created_at: '2026-08-09T10:00:00Z',
    updated_at: '2026-08-09T11:00:00Z',
  };
  const MENSAJE_USUARIO = { id: 1, autor: 'usuario', texto: 'no puedo emitir', created_at: '2026-08-10T10:00:00Z' };

  beforeEach(() => {
    vi.mocked(adminSalud).mockReset().mockResolvedValue(SALUD_SANA);
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminErrores).mockReset().mockResolvedValue({ errores: [] });
    vi.mocked(adminSoporte).mockReset().mockResolvedValue({ tickets: [] });
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    vi.mocked(adminTenants).mockReset().mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    vi.mocked(adminListarTicketsSoporte)
      .mockReset()
      .mockResolvedValue({ tickets: [TICKET_ABIERTO, TICKET_RESPONDIDO], total: 2 });
    vi.mocked(adminDetalleTicketSoporte).mockReset();
    vi.mocked(adminResponderTicketSoporte).mockReset();
  });

  it('lista los tickets con código, función, estado y asunto', async () => {
    renderAdmin();
    const fila = await screen.findByTestId('admin-ticket-fila-7');
    expect(fila).toHaveTextContent('SOP-0007');
    expect(fila).toHaveTextContent('Soporte técnico');
    expect(fila).toHaveTextContent('Abierto');
    expect(fila).toHaveTextContent('no puedo emitir la factura');
  });

  it('los TRES estados se distinguen por Badge, no sólo por texto (S6-13)', async () => {
    vi.mocked(adminListarTicketsSoporte).mockResolvedValue({
      tickets: [TICKET_ABIERTO, TICKET_RESPONDIDO, { ...TICKET_ABIERTO, id: 9, codigo: 'SOP-0009', estado: 'cerrado' }],
      total: 3,
    });
    renderAdmin();
    await screen.findByTestId('admin-ticket-fila-7');
    // Tres estados, tres variantes de Badge -- si dos cayeran en la misma variante, un cambio real
    // de estado no se notaría a la vista (que es exactamente lo que S6-13 pide evitar).
    const variantes = new Set(
      ['7', '8', '9'].map((id) => {
        const fila = screen.getByTestId(`admin-ticket-fila-${id}`);
        return fila.querySelector('[class*="badge"]')?.className ?? fila.textContent;
      }),
    );
    expect(variantes.size).toBe(3);
  });

  it('filtra por código y estado, y los manda al backend', async () => {
    renderAdmin();
    await screen.findByTestId('admin-ticket-fila-7');
    fireEvent.change(screen.getByTestId('admin-tickets-filtro-codigo'), { target: { value: 'SOP-0007' } });
    await waitFor(() =>
      expect(adminListarTicketsSoporte).toHaveBeenCalledWith(
        expect.objectContaining({ codigo: 'SOP-0007' }),
      ),
    );
    fireEvent.change(screen.getByTestId('admin-tickets-filtro-estado'), { target: { value: 'respondido' } });
    await waitFor(() =>
      expect(adminListarTicketsSoporte).toHaveBeenCalledWith(
        expect.objectContaining({ estado: 'respondido' }),
      ),
    );
  });

  it('click en una fila abre el detalle con el hilo de mensajes', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({
      ticket: TICKET_ABIERTO, mensajes: [MENSAJE_USUARIO],
    });
    renderAdmin();
    const fila = await screen.findByTestId('admin-ticket-fila-7');
    fireEvent.click(fila);
    await waitFor(() => expect(adminDetalleTicketSoporte).toHaveBeenCalledWith(7));
    expect(await screen.findByTestId('admin-ticket-detalle-7')).toHaveTextContent('no puedo emitir');
  });

  it('click de nuevo en la MISMA fila cierra el detalle — es un toggle', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({
      ticket: TICKET_ABIERTO, mensajes: [MENSAJE_USUARIO],
    });
    renderAdmin();
    const fila = await screen.findByTestId('admin-ticket-fila-7');
    fireEvent.click(fila);
    await screen.findByTestId('admin-ticket-detalle-7');
    fireEvent.click(fila);
    await waitFor(() => expect(screen.queryByTestId('admin-ticket-detalle-7')).not.toBeInTheDocument());
  });

  it('mensajes de usuario y operador se distinguen visualmente (clase distinta)', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({
      ticket: TICKET_ABIERTO,
      mensajes: [MENSAJE_USUARIO, { id: 2, autor: 'operador', texto: 'ya lo revisamos', created_at: '2026-08-10T11:00:00Z' }],
    });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    expect(screen.getByText('ya lo revisamos').closest('li')?.className).toContain('operador');
    expect(screen.getByText('no puedo emitir').closest('li')?.className).not.toContain('operador');
  });

  it('responder manda {texto, cerrar: false} por default', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({ ticket: TICKET_ABIERTO, mensajes: [] });
    vi.mocked(adminResponderTicketSoporte).mockResolvedValue({ mensaje_id: 99, estado: 'respondido' });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    fireEvent.change(screen.getByTestId('admin-ticket-respuesta-input'), {
      target: { value: 'ya lo estamos revisando' },
    });
    fireEvent.click(screen.getByTestId('admin-ticket-responder'));
    await waitFor(() =>
      expect(adminResponderTicketSoporte).toHaveBeenCalledWith(7, 'ya lo estamos revisando', false),
    );
  });

  it('"Responder y cerrar" manda cerrar: true — la vuelta existe, no sólo "responder"', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({ ticket: TICKET_ABIERTO, mensajes: [] });
    vi.mocked(adminResponderTicketSoporte).mockResolvedValue({ mensaje_id: 99, estado: 'cerrado' });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    fireEvent.change(screen.getByTestId('admin-ticket-respuesta-input'), { target: { value: 'resuelto' } });
    fireEvent.click(screen.getByTestId('admin-ticket-responder-cerrar'));
    await waitFor(() => expect(adminResponderTicketSoporte).toHaveBeenCalledWith(7, 'resuelto', true));
  });

  it('los dos botones de responder están deshabilitados con el campo vacío', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({ ticket: TICKET_ABIERTO, mensajes: [] });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    expect(screen.getByTestId('admin-ticket-responder')).toBeDisabled();
    expect(screen.getByTestId('admin-ticket-responder-cerrar')).toBeDisabled();
  });

  it('el estado que se muestra tras responder es el que devuelve el SERVIDOR', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({ ticket: TICKET_ABIERTO, mensajes: [] });
    // El servidor decide 'respondido' (no lo asume la UI a partir de cerrar:false).
    vi.mocked(adminResponderTicketSoporte).mockResolvedValue({ mensaje_id: 99, estado: 'respondido' });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    fireEvent.change(screen.getByTestId('admin-ticket-respuesta-input'), { target: { value: 'ya está' } });
    fireEvent.click(screen.getByTestId('admin-ticket-responder'));
    await waitFor(() =>
      expect(screen.getByTestId('admin-ticket-respuesta-aviso')).toHaveTextContent('respondido'),
    );
  });

  it('un ticket CERRADO no ofrece la caja de respuesta', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({
      ticket: { ...TICKET_ABIERTO, estado: 'cerrado' }, mensajes: [MENSAJE_USUARIO],
    });
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-cerrado-aviso');
    expect(screen.queryByTestId('admin-ticket-respuesta-input')).not.toBeInTheDocument();
  });

  it('un error del backend al responder se muestra inline, no como excepción', async () => {
    vi.mocked(adminDetalleTicketSoporte).mockResolvedValue({ ticket: TICKET_ABIERTO, mensajes: [] });
    vi.mocked(adminResponderTicketSoporte).mockRejectedValue(new Error('ticket no encontrado'));
    renderAdmin();
    fireEvent.click(await screen.findByTestId('admin-ticket-fila-7'));
    await screen.findByTestId('admin-ticket-detalle-7');
    fireEvent.change(screen.getByTestId('admin-ticket-respuesta-input'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('admin-ticket-responder'));
    await waitFor(() =>
      expect(screen.getByTestId('admin-ticket-respuesta-aviso')).toHaveTextContent('ticket no encontrado'),
    );
    // La consola sigue en pie -- un error de negocio no tumba la pantalla entera.
    expect(screen.getByTestId('admin-workers')).toBeInTheDocument();
  });

  it('sin endpoint: la sección degrada y NO apaga el resto de la consola', async () => {
    vi.mocked(adminListarTicketsSoporte).mockRejectedValue(new AdminNoDisponibleError('sin endpoint'));
    renderAdmin();
    expect(await screen.findByTestId('admin-tickets-no-disp')).toBeTruthy();
    expect(screen.queryByTestId('admin-tickets-tabla')).toBeNull();
    // Control positivo: el resto sigue sano.
    expect(screen.getByTestId('admin-salud-badge')).toBeTruthy();
    expect(screen.getByTestId('admin-auditoria')).toBeTruthy();
    expect(screen.queryByTestId('admin-no-disponible')).toBeNull();
  });

  it('sin tickets, dice que ninguno coincide en vez de una tabla vacía', async () => {
    vi.mocked(adminListarTicketsSoporte).mockResolvedValue({ tickets: [], total: 0 });
    renderAdmin();
    expect(await screen.findByTestId('admin-tickets-vacio')).toBeTruthy();
  });

  it.each(THEMES)('la sección renderiza bajo el tema "%s" sin romper', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-tickets')).toBeInTheDocument());
    expect(screen.getByTestId('admin-ticket-fila-7')).toBeInTheDocument();
  });
});

describe('AdminScreen — E1.32 (borrados de cuenta demorados)', () => {
  beforeEach(() => {
    vi.mocked(adminSalud).mockReset();
    vi.mocked(adminUso).mockReset().mockResolvedValue(USO);
    vi.mocked(adminErrores).mockReset().mockResolvedValue(ERRORES);
    vi.mocked(adminSoporte).mockReset().mockResolvedValue(SOPORTE);
    vi.mocked(adminAuditoria).mockReset().mockResolvedValue({ eventos: [], total: 0 });
    vi.mocked(adminTenants).mockReset().mockResolvedValue({ tenants: [], total: 0 });
    vi.mocked(adminListarTicketsSoporte).mockReset().mockResolvedValue({ tickets: [], total: 0 });
  });

  const titulo = () => screen.queryByRole('heading', { name: 'Borrados de cuenta' });

  it('con una cuenta trabada muestra la tarjeta, la línea de la cuenta y «Requiere atención»', async () => {
    const desde = '2026-12-24T01:00:00+00:00';
    vi.mocked(adminSalud).mockResolvedValue({
      ...SALUD_SANA,
      ok: false,
      borrados: {
        demorados: 2,
        ok: false,
        cuentas: [
          { cliente_id: 'cuenta-trabada', desde, paso: 'grafo', intentos: 14 },
          { cliente_id: 'cuenta-sin-paso', desde, paso: null, intentos: 0 },
        ],
      },
    });
    renderAdmin();
    await waitFor(() => expect(titulo()).toBeInTheDocument());
    const fecha = new Date(desde).toLocaleString('es-AR');
    expect(screen.getByText('sin terminar')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      expect.arrayContaining([
        `cuenta-trabada: paso grafo, 14 intentos, desde ${fecha}. Se sigue intentando solo.`,
        `cuenta-sin-paso: paso sin dato, 0 intentos, desde ${fecha}. Se sigue intentando solo.`,
      ]),
    );
    expect(screen.getByTestId('admin-salud-badge')).toHaveTextContent('Requiere atención');
  });

  it('sin demorados dice «al día» y que ninguno lleva más de una hora', async () => {
    vi.mocked(adminSalud).mockResolvedValue({
      ...SALUD_SANA,
      schedules: { ...SALUD_SANA.schedules, ok: false },
      borrados: { demorados: 0, cuentas: [], ok: true },
    });
    renderAdmin();
    await waitFor(() => expect(titulo()).toBeInTheDocument());
    const tarjeta = titulo()!.parentElement!.parentElement!;
    expect(tarjeta).toHaveTextContent('al día');
    expect(tarjeta).toHaveTextContent('Ninguno lleva más de una hora.');
  });

  it('con un servidor que no manda `borrados` no hay tarjeta y lo demás se ve igual', async () => {
    vi.mocked(adminSalud).mockResolvedValue(SALUD_SANA);
    renderAdmin();
    await waitFor(() => expect(screen.getByTestId('admin-workers')).toBeInTheDocument());
    expect(screen.getByTestId('admin-schedules')).toBeInTheDocument();
    expect(screen.getByTestId('admin-salud-badge')).toHaveTextContent('Todo en orden');
    expect(titulo()).not.toBeInTheDocument();
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '../../design-system/themes.css';
import type { ReplyChoice } from '../../lib/api';
import { MessageList } from './MessageList';
import type { ChatMessage } from './useChat';

const CONFIRM_CANCEL: ReplyChoice[] = [
  { label: 'Sí, cobrar $15.000', value: 'confirm_charge_1' },
  { label: 'Cancelar', value: 'cancel_charge_1' },
];

const DISAMBIGUATION: ReplyChoice[] = [
  { label: 'Juan Pérez', value: 'juan_perez' },
  { label: 'Juan Gómez', value: 'juan_gomez' },
];

describe('MessageList', () => {
  it('un mensaje que no se envió no dice «recibido»; el que sí, lo dice', () => {
    const mensajes: ChatMessage[] = [
      { id: 'u1', role: 'user', text: 'salió' },
      { id: 'u2', role: 'user', text: 'no salió', noEnviado: true },
      { id: 'u3', role: 'user', text: 'no se sabe', sinAcuse: true },
    ];
    render(<MessageList messages={mensajes} onChoice={vi.fn()} />);
    expect(screen.getByText('no salió')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-bubble-recibido')).toHaveLength(1);
  });

  it.each(['sending', 'error'] as const)('con el envío en «%s», el último mensaje propio no dice «recibido»', (sendStatus) => {
    const mensajes: ChatMessage[] = [
      { id: 'u1', role: 'user', text: 'anterior' },
      { id: 'u2', role: 'user', text: 'en camino' },
    ];
    render(<MessageList messages={mensajes} sendStatus={sendStatus} onChoice={vi.fn()} />);
    expect(screen.getByText('en camino')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-bubble-recibido')).toHaveLength(1);
  });

  const avisos = () => screen.queryAllByTestId('chat-bubble-aviso').map((e) => e.textContent);
  const lista = (messages: ChatMessage[], sendStatus?: 'error') => (
    <MessageList messages={messages} sendStatus={sendStatus} onChoice={vi.fn()} />
  );

  it('cada fallo dice lo suyo, en el lugar de «recibido»', () => {
    render(
      lista([
        { id: 'u1', role: 'user', text: 'no salió', noEnviado: true, noLlego: true },
        { id: 'u2', role: 'user', text: 'guardado viejo', noEnviado: true, sinAcuse: true },
      ]),
    );
    expect(avisos()).toEqual(['No se envió', 'No sabemos si se envió']);
    expect(screen.queryByTestId('chat-bubble-recibido')).toBeNull();
  });

  it('en duda: al llegar su respuesta el aviso se va', () => {
    const mio: ChatMessage = { id: 'u1', role: 'user', text: 'uno', noEnviado: true, sinAcuse: true };
    const { rerender } = render(lista([mio]));
    expect(avisos()).toEqual(['No sabemos si se envió']);
    rerender(lista([mio, { id: 'assistant-1', role: 'assistant', text: 'anotado' }]));
    expect(avisos()).toEqual([]);
    expect(screen.queryByTestId('chat-bubble-recibido')).toBeNull();
  });

  it('en duda, otro aceptado y una sola respuesta: el aviso queda', () => {
    render(
      lista([
        { id: 'u1', role: 'user', text: 'uno', noEnviado: true, sinAcuse: true },
        { id: 'u2', role: 'user', text: 'dos' },
        { id: 'assistant-1', role: 'assistant', text: 'una sola' },
      ]),
    );
    expect(avisos()).toEqual(['No sabemos si se envió']);
  });

  it('falla la respuesta a una tarjeta: su burbuja lleva el aviso; la anterior, no', () => {
    render(
      lista([
        { id: 'u1', role: 'user', text: 'cobrale' },
        { id: 'assistant-1', role: 'assistant', text: '¿Confirmás?' },
        { id: 'u2', role: 'user', text: 'Confirmar', noEnviado: true, noLlego: true },
      ]),
    );
    expect(avisos()).toEqual(['No se envió']);
    expect(screen.getByText('Confirmar').closest('.chat-row')).toContainElement(screen.getByTestId('chat-bubble-aviso'));
  });

  it('en vuelo o sólo `sinAcuse`: sin aviso', () => {
    render(
      lista([
        { id: 'u1', role: 'user', text: 'no se sabe', sinAcuse: true },
        { id: 'u2', role: 'user', text: 'en camino' },
      ]),
    );
    expect(avisos()).toEqual([]);
  });

  it('soporte en `error` (sin marcas en el mensaje): sin aviso', () => {
    render(lista([{ id: 'u1', role: 'user', text: 'ayuda' }], 'error'));
    expect(avisos()).toEqual([]);
  });

  it('muestra el mensaje de bienvenida cuando no hay mensajes', () => {
    render(<MessageList messages={[]} onChoice={vi.fn()} emptyHint="Contame qué necesitás." />);
    expect(screen.getByText('Contame qué necesitás.')).toBeInTheDocument();
  });

  it('sin `mostrarEjemplos` (default), el vacío SÍ dibuja el rodillo de ejemplos (chat general, sin cambios)', () => {
    render(<MessageList messages={[]} onChoice={vi.fn()} emptyHint="Contame qué necesitás." />);
    expect(screen.getByTestId('rodillo-ejemplos')).toBeInTheDocument();
  });

  it('A4 Criterio 3 fila 1: chat general -> isotipo + headline "¿En qué te ayudo?" centrados arriba del rodillo (verbatim proto `#vacio`)', () => {
    render(<MessageList messages={[]} onChoice={vi.fn()} emptyHint="Contame qué necesitás." />);
    expect(screen.getByTestId('chat-vacio')).toBeInTheDocument();
    expect(screen.getByTestId('marca')).toBeInTheDocument();
    expect(screen.getByText('¿En qué te ayudo?')).toBeInTheDocument();
  });

  it('H-A4-4: con `mostrarEjemplos={false}` (Soporte) NO se monta el isotipo/headline del chat general', () => {
    render(
      <MessageList
        messages={[]}
        onChoice={vi.fn()}
        emptyHint="Algo no funciona como debería"
        mostrarEjemplos={false}
      />,
    );
    expect(screen.queryByTestId('chat-vacio')).not.toBeInTheDocument();
    expect(screen.queryByText('¿En qué te ayudo?')).not.toBeInTheDocument();
  });

  it('H-A4-4: con `mostrarEjemplos={false}` (Soporte), el vacío NO dibuja el rodillo de ejemplos del chat general', () => {
    // Control negativo: antes del fix, MessageList montaba RodilloEjemplos siempre que había
    // `emptyHint`, sin importar el chat — Soporte mostraba "Gasté 15 lucas en nafta" etc.
    render(
      <MessageList
        messages={[]}
        onChoice={vi.fn()}
        emptyHint="Algo no funciona como debería"
        mostrarEjemplos={false}
      />,
    );
    expect(screen.getByText('Algo no funciona como debería')).toBeInTheDocument();
    expect(screen.queryByTestId('rodillo-ejemplos')).not.toBeInTheDocument();
  });

  it('renderiza burbuja de usuario y de asistente sin choices', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', text: 'Hola' },
      { id: 'a1', role: 'assistant', text: 'Hola, en qué te ayudo?' },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);
    expect(screen.getByText('Hola')).toBeInTheDocument();
    expect(screen.getByText('Hola, en qué te ayudo?')).toBeInTheDocument();
  });

  it('BL-C3: un separador por cambio de día, con Hoy/Ayer, y ninguno sin fechas', () => {
    const ahora = Date.now();
    const conFechas: ChatMessage[] = [
      { id: 'u1', role: 'user', text: 'de ayer', creadoEn: ahora - 24 * 3600_000 },
      { id: 'u2', role: 'user', text: 'de hoy A', creadoEn: ahora },
      { id: 'u3', role: 'user', text: 'de hoy B', creadoEn: ahora },
    ];
    const { unmount } = render(<MessageList messages={conFechas} onChoice={vi.fn()} />);
    expect(screen.getAllByTestId('separador-dia')).toHaveLength(2);
    expect(screen.getByText('Hoy')).toBeInTheDocument();
    expect(screen.getByText('Ayer')).toBeInTheDocument();
    unmount();
    render(<MessageList messages={[{ id: 'u1', role: 'user', text: 'viejo' }]} onChoice={vi.fn()} />);
    expect(screen.queryByTestId('separador-dia')).not.toBeInTheDocument();
  });

  it('choices de desambiguación -> burbuja + chips (no HitlCard)', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', text: 'Tenés dos "Juan". ¿A cuál le cobro?', choices: DISAMBIGUATION },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);
    expect(screen.getByText('Tenés dos "Juan". ¿A cuál le cobro?')).toBeInTheDocument();
    expect(screen.getByTestId('disambiguation-chips')).toBeInTheDocument();
    expect(screen.queryByTestId(/hitl-card-/)).not.toBeInTheDocument();
  });

  it('choices confirmar/cancelar -> SOLO HitlCard (sin burbuja duplicada), con la app real del `card`', () => {
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        text: 'Voy a generar un link de cobro de MercadoPago por $15.000. ¿Confirmás?',
        choices: CONFIRM_CANCEL,
        card: { service: 'mercadopago', label: 'Mercado Pago' },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);
    expect(screen.getByTestId('hitl-card-mercadopago')).toBeInTheDocument();
    expect(screen.queryByTestId('disambiguation-chips')).not.toBeInTheDocument();
  });

  it('elegir un chip de desambiguación dispara onChoice con (value, label)', () => {
    const onChoice = vi.fn();
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', text: '¿Cuál Juan?', choices: DISAMBIGUATION },
    ];
    render(<MessageList messages={messages} onChoice={onChoice} />);
    fireEvent.click(screen.getByRole('button', { name: 'Juan Gómez' }));
    // BL-D4 — el label ('Juan Gómez') es lo que la burbuja optimista del usuario debe pintar;
    // sin él, el caller sólo tiene el `value` técnico y termina mostrando 'juan_gomez' crudo.
    expect(onChoice).toHaveBeenCalledWith('juan_gomez', 'Juan Gómez');
  });

  it('card `presupuesto_propuesto` -> TarjetaPresupuestoPropuesto editable (no burbuja lisa, no HitlCard)', () => {
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        text: 'Te armé un borrador de presupuesto para Juan Pérez.',
        card: {
          kind: 'presupuesto_propuesto',
          data: {
            concepto: 'diseño de logo',
            receptor: { nombre: 'Juan Pérez' },
            items: [{ descripcion: 'diseño de logo', cantidad: '1', precio_unitario: '50000' }],
          },
        },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);
    expect(screen.getByTestId('presupuesto-propuesto')).toBeInTheDocument();
    expect(screen.getByTestId('presupuesto-concepto')).toHaveValue('diseño de logo');
    expect(screen.queryByTestId(/hitl-card-/)).not.toBeInTheDocument();
    // La burbuja plana con el `text` NO se monta por separado: la card la reemplaza entera.
    expect(screen.queryByText('Te armé un borrador de presupuesto para Juan Pérez.')).not.toBeInTheDocument();
  });

  it('D12: card `factura_propuesta` -> TarjetaFacturaPropuesta (gate de sólo lectura, no burbuja lisa)', () => {
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        text: 'Te armé el borrador de la factura.',
        card: {
          kind: 'factura_propuesta',
          data: {
            factura_id: 'presu-12',
            faltantes: [],
            items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
            cliente: { razon_social: 'Juan Pérez', cuit: '20304050607', condicion_iva: 'CONSUMIDOR_FINAL', del_registro: false },
            total: 50000,
            tipo_comprobante: 'FACTURA_C',
          },
        },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);
    expect(screen.getByTestId('factura-propuesta')).toBeInTheDocument();
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeInTheDocument();
    expect(screen.queryByText('Te armé el borrador de la factura.')).not.toBeInTheDocument();
  });

  it('D12: `factura_propuesta` incompleta + `onFacturar` -> "Completar a mano" navega con el facturaId', () => {
    const onFacturar = vi.fn();
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        text: 'Te armé el borrador de la factura.',
        card: {
          kind: 'factura_propuesta',
          data: {
            factura_id: 'presu-12',
            faltantes: ['fecha_servicio_desde'],
            items: [{ descripcion: 'Service de aire', cantidad: 1, precio_unitario: 50000 }],
            cliente: null,
            total: 50000,
            tipo_comprobante: 'FACTURA_C',
          },
        },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} onFacturar={onFacturar} />);
    fireEvent.click(screen.getByTestId('factura-propuesta-completar'));
    expect(onFacturar).toHaveBeenCalledWith('presu-12');
  });
});

describe('MessageList — C-D3: `card.recibo` en la card final', () => {
  // `confirmed_tool` viaja en el wire pero `ReplyCard` no lo tipa: va por spread.
  const TOOL_OK = {
    confirmed_tool: { activity: 'gmail', name: 'GMAIL_SEND_EMAIL', confirmed: true, status: 'ok' },
  };

  it('🔴 con `recibo` pinta «Mandado a…» con su hora debajo de la burbuja', () => {
    const messages: ChatMessage[] = [
      {
        id: 'assistant-gmail-1',
        role: 'assistant',
        text: 'Listo, mandé el mail a Lucía.',
        card: {
          service: 'gmail',
          label: 'Gmail',
          ...TOOL_OK,
          recibo: { titulo: 'Mandado a lucia@x.com', meta: '15:41', accion: null },
        },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);

    expect(screen.getByText('Listo, mandé el mail a Lucía.')).toBeInTheDocument();
    expect(screen.getByTestId('recibo-ejecutado-titulo')).toHaveTextContent('Mandado a lucia@x.com');
    expect(screen.getByTestId('recibo-ejecutado')).toHaveTextContent('15:41');
  });

  // El control que importa: `confirmed_tool.status === 'ok'` SIN `recibo` NO produce «Mandado a…».
  it('🔴 `confirmed_tool` en ok SIN `recibo` NO pinta recibo (sólo la burbuja)', () => {
    const messages: ChatMessage[] = [
      {
        id: 'assistant-gmail-2',
        role: 'assistant',
        text: 'Listo, mandé el mail a Lucía.',
        card: { service: 'gmail', label: 'Gmail', ...TOOL_OK },
      },
    ];
    render(<MessageList messages={messages} onChoice={vi.fn()} />);

    expect(screen.queryByTestId('recibo-ejecutado')).toBeNull();
    expect(screen.getByText('Listo, mandé el mail a Lucía.')).toBeInTheDocument();
  });
});

/**
 * Blindaje del hide-on-scroll (regresión 2026-07-04, la 3ª sobre el mismo mecanismo). El chrome
 * (tab-bar + composer) se ocultaba solo apenas se mostraba: mostrarlo anima el `padding-bottom` del
 * ancestro del scroller -> lo achica -> el navegador emite un scroll que el usuario NO hizo ->
 * disparaba hide. Fix de raíz: sólo cuenta como hide-on-scroll un scroll con el DEDO APOYADO; el
 * scroll inducido por layout ocurre siempre con el dedo levantado, así que ya no puede ocultar.
 * Estos tests fijan ese contrato por construcción (no dependen de timings ni del navegador real).
 */
function setScrollTop(el: Element, value: number) {
  Object.defineProperty(el, 'scrollTop', { value, configurable: true, writable: true });
}

describe('MessageList — hide-on-scroll sólo con el dedo apoyado', () => {
  it('scroll SIN dedo apoyado (inducido por layout) NO oculta el chrome', () => {
    const onHideChange = vi.fn();
    render(<MessageList messages={[]} onChoice={vi.fn()} onHideChange={onHideChange} />);
    const list = screen.getByTestId('message-list');

    setScrollTop(list, 40); // salto hacia abajo (delta 40, lejos del tope) pero sin pointerdown
    fireEvent.scroll(list);

    expect(onHideChange).not.toHaveBeenCalled();
  });

  it('scroll hacia abajo CON el dedo apoyado oculta el chrome', () => {
    const onHideChange = vi.fn();
    render(<MessageList messages={[]} onChoice={vi.fn()} onHideChange={onHideChange} />);
    const list = screen.getByTestId('message-list');

    fireEvent.pointerDown(list);
    setScrollTop(list, 40);
    fireEvent.scroll(list);

    expect(onHideChange).toHaveBeenCalledWith(true);
  });

  it('tras SOLTAR el dedo, un scroll posterior (inercia/resize) ya no oculta', () => {
    const onHideChange = vi.fn();
    render(<MessageList messages={[]} onChoice={vi.fn()} onHideChange={onHideChange} />);
    const list = screen.getByTestId('message-list');

    fireEvent.pointerDown(list);
    fireEvent.pointerUp(document); // el dedo se levanta (el listener vive en document)
    setScrollTop(list, 80);
    fireEvent.scroll(list);

    expect(onHideChange).not.toHaveBeenCalled();
  });
});

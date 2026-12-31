import { fireEvent, render, screen, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, Text } from 'react-native';
import type { ScrollView } from 'react-native';
import type { FlatList } from 'react-native-gesture-handler';

// Jest (jest-expo) -- describe/it/expect/jest son globales, no se importan de vitest.

/** `TarjetaClientePropuesto` importa `empujarUnaVez`, que toca `expo-router`. */
jest.mock('expo-router', () => ({ router: { push: jest.fn(), back: jest.fn() } }));

import { EJEMPLOS_CHAT, sanitizarHitlRespondido, type ChatMessage, type SendStatus } from '@copiloto/core';

import type { ReactElement } from 'react';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ListaMensajes, siguePegado } from './ListaMensajes';

// `render` de esta versión de @testing-library/react-native es `async` -- hay que awaitearlo.
async function envolver(
  messages: ChatMessage[],
  onChoice = jest.fn(),
  onResolverTarjeta = jest.fn(),
  ejemplos?: readonly string[],
  vacio?: 'completo' | 'ninguno',
  pie?: ReactElement,
) {
  await render(
    <ThemeProvider>
      <ListaMensajes
        messages={messages}
        onChoice={onChoice}
        onResolverTarjeta={onResolverTarjeta}
        ejemplos={ejemplos}
        vacio={vacio}
        pie={pie}
      />
    </ThemeProvider>,
  );
  return { onChoice, onResolverTarjeta };
}

describe('ListaMensajes', () => {
  // PROTO4APP §D: `pie` es un slot al final del hilo (Soporte cuelga la tarjeta de su ticket). Aditivo:
  // sin él (ChatView, MicFuncion) no se pinta nada extra.
  it('`pie` se pinta DESPUÉS de los mensajes, dentro de la lista', async () => {
    const mensajes: ChatMessage[] = [{ id: 'm1', role: 'user', text: 'hola' }];
    await envolver(mensajes, jest.fn(), jest.fn(), undefined, 'ninguno', <Text testID="pie-prueba">pie</Text>);
    expect(screen.getByTestId('pie-prueba')).toBeTruthy();
  });

  it('`pie` se pinta también con la lista VACÍA (primer ingreso a Soporte con un ticket abierto)', async () => {
    await envolver([], jest.fn(), jest.fn(), undefined, 'ninguno', <Text testID="pie-prueba">pie</Text>);
    expect(screen.getByTestId('pie-prueba')).toBeTruthy();
  });

  it('(i) cada mensaje se encuentra por quién habla (E1.26a)', async () => {
    await envolver([
      { id: 'm1', role: 'user', text: 'anotá un gasto' },
      { id: 'm2', role: 'assistant', text: 'listo, lo preparo' },
    ]);
    const persona = within(screen.getByTestId('chat-burbuja-persona'));
    expect(persona.getByText('anotá un gasto')).toBeTruthy();
    expect(persona.queryByText('listo, lo preparo')).toBeNull();
    expect(within(screen.getByTestId('chat-burbuja-odobi')).getByText('listo, lo preparo')).toBeTruthy();
  });

  it('sin `pie` no se pinta nada extra', async () => {
    await envolver([{ id: 'm1', role: 'user', text: 'hola' }]);
    expect(screen.queryByTestId('pie-prueba')).toBeNull();
  });

  it('el estado vacío muestra la marca y el texto de bienvenida', async () => {
    await envolver([]);

    expect(screen.getByTestId('chat-vacio')).toBeTruthy();
    expect(screen.getByText('¿En qué te ayudo?')).toBeTruthy();
    // El isotipo del vacío es el SIGNO de 96 sin badge (`index.html:1876`), no un tile de 64.
    expect(screen.getByTestId('marca-isotipo').props.width).toBe(96);
    expect(screen.getByTestId('marca').props.style.backgroundColor).toBe('transparent');
  });

  // D3: la prop `ejemplos` es aditiva — sin ella el vacío es el de siempre (ChatView, MicFuncion).
  it('vacío SIN `ejemplos`: monta el rodillo con los ejemplos del chat (default intacto)', async () => {
    await envolver([]);
    expect(screen.getByTestId('chat-vacio-rodillo')).toBeTruthy();
    // El margen del rodillo respecto del título viaja en su propio estilo (sin rodillo no deja hueco).
    expect(StyleSheet.flatten(screen.getByTestId('chat-vacio-rodillo').props.style).marginTop).toBeGreaterThan(0);
    expect(screen.getByTestId('chat-vacio-rodillo-0', { includeHiddenElements: true })).toHaveTextContent(EJEMPLOS_CHAT[0] ?? '');
  });

  it('vacío con `ejemplos` propios: el rodillo rota ésos, no los del chat', async () => {
    await envolver([], jest.fn(), jest.fn(), ['uno propio', 'otro propio']);
    expect(screen.getByTestId('chat-vacio-rodillo-0', { includeHiddenElements: true })).toHaveTextContent('uno propio');
    expect(screen.queryByText(EJEMPLOS_CHAT[0] ?? '', { includeHiddenElements: true })).toBeNull();
  });

  // VACIOSOPORTE: `vacio` es aditivo. Sin él (ChatView, MicFuncion) el vacío es el completo de siempre.
  it('vacío SIN `vacio`: pinta el vacío completo (marca de 96, «¿En qué te ayudo?», rodillo y promesa)', async () => {
    await envolver([]);
    expect(screen.getByTestId('chat-vacio')).toBeTruthy();
    expect(screen.getByTestId('marca-isotipo').props.width).toBe(96);
    expect(screen.getByText('¿En qué te ayudo?')).toBeTruthy();
    expect(screen.getByTestId('chat-vacio-rodillo')).toBeTruthy();
    expect(screen.getByText(/Antes de ejecutar algo importante/)).toBeTruthy();
  });

  it("vacío con `vacio='completo'` explícito: es el mismo que el default", async () => {
    await envolver([], jest.fn(), jest.fn(), undefined, 'completo');
    expect(screen.getByTestId('chat-vacio')).toBeTruthy();
    expect(screen.getByText('¿En qué te ayudo?')).toBeTruthy();
  });

  it("vacío con `vacio='ninguno'`: no pinta nada del vacío del chat", async () => {
    await envolver([], jest.fn(), jest.fn(), undefined, 'ninguno');
    expect(screen.getByTestId('lista-mensajes')).toBeTruthy();
    expect(screen.queryByTestId('chat-vacio')).toBeNull();
    expect(screen.queryByText('¿En qué te ayudo?')).toBeNull();
    expect(screen.queryByText(/Antes de ejecutar algo importante/)).toBeNull();
    expect(screen.queryByTestId('chat-vacio-rodillo', { includeHiddenElements: true })).toBeNull();
  });

  it("`vacio='ninguno'` NO afecta a la lista con mensajes (sólo al estado vacío)", async () => {
    await envolver([{ id: 'm1', role: 'user', text: 'hola' } as ChatMessage], jest.fn(), jest.fn(), undefined, 'ninguno');
    expect(screen.getByTestId('lista-mensajes')).toBeTruthy();
    expect(screen.getByText('hola')).toBeTruthy();
  });

  it('vacío con `ejemplos=[]`: no monta el rodillo, y el resto del vacío sigue', async () => {
    await envolver([], jest.fn(), jest.fn(), []);
    expect(screen.queryByTestId('chat-vacio-rodillo')).toBeNull();
    expect(screen.getByText('¿En qué te ayudo?')).toBeTruthy();
  });

  it('un mensaje de usuario se renderiza como burbuja simple', async () => {
    const mensajes: ChatMessage[] = [{ id: 'user-1', role: 'user', text: 'hola copiloto' }];

    await envolver(mensajes);

    expect(screen.getByText('hola copiloto')).toBeTruthy();
    expect(screen.queryByTestId('tarjeta-confirmacion')).toBeNull();
    expect(screen.queryByTestId('chat-bubble-voz')).toBeNull();
  });

  it('BL-J7 (H-A3-7): un mensaje llegado por dictado muestra el chip «Por voz · m:ss»', async () => {
    const mensajes: ChatMessage[] = [
      { id: 'user-2', role: 'user', text: 'anotá un gasto de 500', porVoz: { duracionSeg: 7 } },
    ];

    await envolver(mensajes);

    expect(screen.getByTestId('chat-bubble-voz')).toBeTruthy();
    expect(screen.getByText('Por voz · 0:07')).toBeTruthy();
  });

  it('el gate de confirmación (par confirmar/cancelar) se renderiza como tarjeta, no como burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a enviarle este mail a Juan. ¿Confirmás?',
        choices: [
          { label: 'Enviar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ];

    await envolver(mensajes);

    expect(screen.getByTestId('tarjeta-confirmacion')).toBeTruthy();
    expect(screen.getByText('Vas a enviarle este mail a Juan. ¿Confirmás?')).toBeTruthy();
  });

  it('confirmar manda el value de confirmar, sin payload -- es de sólo lectura, no se edita nada', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a cobrar $500 por MercadoPago. ¿Confirmás?',
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ];
    const { onChoice } = await envolver(mensajes);

    await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));

    // BL-D4 — el label ('Cobrar') viaja en `opts.displayText`: es lo que la burbuja optimista del
    // usuario tiene que pintar, nunca el `value` técnico ('confirm') que espera el backend.
    // H-A4-9 — `opts.hitlMessageId` (`message.id`) es lo que permite a `useChat().send` marcar ESTA
    // card `hitlRespondido` para que quede deshabilitada aun después de un reload.
    expect(onChoice).toHaveBeenCalledWith('confirm', { displayText: 'Cobrar', hitlMessageId: 'assistant-1' });
  });

  it('cancelar manda el value de cancelar', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a publicar en Instagram. ¿Confirmás?',
        choices: [
          { label: 'Publicar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ];
    const { onChoice } = await envolver(mensajes);

    await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-cancelar'));

    expect(onChoice).toHaveBeenCalledWith('cancel', { displayText: 'Cancelar', hitlMessageId: 'assistant-1' });
  });

  // A5 (BL-F1) + H-A4-9 — control positivo + negativo: una card HITL YA respondida (`hitlRespondido`
  // en el mensaje) se resuelve como `Recibo` — sin botones, así que no hay nada que reenviar. Sin
  // este cambio la card seguiría mostrando Confirmar/Cancelar atenuados.
  it('A5: card HITL con hitlRespondido se resuelve como Recibo — sin botones', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a cobrar $500 por MercadoPago. ¿Confirmás?',
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
        hitlRespondido: { value: 'cancel', label: 'Cancelar' },
      },
    ];
    const { onChoice } = await envolver(mensajes);

    // Cancelar ya respondido → título de Recibo «No lo hicimos» (tono tenue).
    expect(screen.getByTestId('tarjeta-confirmacion')).toBeTruthy();
    expect(screen.getByText('No lo hicimos')).toBeTruthy();
    // Sin botones: no hay forma de reenviar confirm/cancel sobre un turno ya resuelto.
    expect(screen.queryByTestId('tarjeta-confirmacion-confirmar')).toBeNull();
    expect(screen.queryByTestId('tarjeta-confirmacion-cancelar')).toBeNull();
    expect(onChoice).not.toHaveBeenCalled();
  });

  it('A5: confirmar ya respondido → Recibo «Confirmado», no «No lo hicimos»', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a cobrar $500 por MercadoPago. ¿Confirmás?',
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
        hitlRespondido: { value: 'confirm', label: 'Cobrar' },
      },
      { id: 'assistant-9', role: 'assistant', text: 'Listo', card: { confirmed_tool: { status: 'ok' } } },
    ];
    await envolver(mensajes);

    expect(screen.getByText('Confirmado')).toBeTruthy();
    expect(screen.queryByText('No lo hicimos')).toBeNull();
    expect(screen.queryByTestId('tarjeta-confirmacion-confirmar')).toBeNull();
  });

  // SM-H7 — la card cancelada que se leía «Confirmado» al recargar (medido en device 2026-11-02,
  // `app-pres-guardado-y-card-calendar-confirmado.png`). Corre la cadena REAL de rehidratación
  // (`sanitizarHitlRespondido` → `mapearGate` → vista): cada mitad probada sola salía verde.
  describe('SM-H7: una card cancelada nunca se lee «Confirmado»', () => {
    const cardCalendar: ChatMessage = {
      id: 'assistant-1',
      role: 'assistant',
      text: 'agendar «Recordatorio para Lucía»',
      choices: [
        { label: 'Confirmar', value: 'confirm:2:0' },
        { label: 'Cancelar', value: 'cancel:2:0' },
      ],
    };

    it('cancelada por el botón, al recargar: la burbuja guarda el label y el recibo dice «No lo hicimos»', async () => {
      await envolver(sanitizarHitlRespondido([cardCalendar, { id: 'u1', role: 'user', text: 'Cancelar' }]));
      expect(screen.getByText('No lo hicimos')).toBeTruthy();
      expect(screen.queryByText('Confirmado')).toBeNull();
    });

    it('la marca mal guardada que ya está persistida en el teléfono se cura al rehidratar', async () => {
      await envolver(
        sanitizarHitlRespondido([
          { ...cardCalendar, hitlRespondido: { value: 'Cancelar', label: 'Cancelar' } },
          { id: 'u1', role: 'user', text: 'Cancelar' },
        ]),
      );
      expect(screen.getByText('No lo hicimos')).toBeTruthy();
      expect(screen.queryByText('Confirmado')).toBeNull();
    });

    it('confirmada por el botón, al recargar: sigue diciendo «Confirmado» (control positivo)', async () => {
      await envolver(
        sanitizarHitlRespondido([
          cardCalendar,
          { id: 'u1', role: 'user', text: 'Confirmar' },
          { id: 'assistant-9', role: 'assistant', text: 'Listo', card: { confirmed_tool: { status: 'ok' } } },
        ]),
      );
      expect(screen.getByText('Confirmado')).toBeTruthy();
    });

    it('confirmada por el botón y sin aviso del servidor: ni «Confirmado» ni botones', async () => {
      await envolver([{ ...cardCalendar, hitlRespondido: { value: 'confirm:2:0', label: 'Confirmar' } }, { id: 'u1', role: 'user', text: 'Confirmar' }]);
      expect(screen.queryByText('Confirmado')).toBeNull();
      expect(screen.getByText('Respondida en el chat')).toBeTruthy();
      expect(screen.queryByTestId('tarjeta-confirmacion-confirmar')).toBeNull();
    });

    it('respondida con texto libre: no se afirma ni que se hizo ni que no', async () => {
      await envolver(sanitizarHitlRespondido([cardCalendar, { id: 'u1', role: 'user', text: 'no, mejor dejalo' }]));
      expect(screen.queryByText('Confirmado')).toBeNull();
      expect(screen.queryByText('No lo hicimos')).toBeNull();
      expect(screen.getByText('Respondida en el chat')).toBeTruthy();
      expect(screen.queryByTestId('tarjeta-confirmacion-confirmar')).toBeNull();
    });

    it('la vista no depende del texto del botón: un rótulo cualquiera con su value resuelve igual', async () => {
      const choices = [
        { label: 'Sí, mandalo', value: 'confirm:7:1' },
        { label: 'Mejor no', value: 'cancel:7:1' },
      ];
      await envolver(
        sanitizarHitlRespondido([
          { ...cardCalendar, choices },
          { id: 'u1', role: 'user', text: 'Mejor no' },
        ]),
      );
      expect(screen.getByText('No lo hicimos')).toBeTruthy();
    });
  });

  it('contestó escribiendo y vino otra card: la vieja queda cerrada en el momento, sin reabrir el chat', async () => {
    const card = (id: string, t: string): ChatMessage => ({
      id,
      role: 'assistant',
      text: 'Mandar un mail',
      choices: [
        { label: 'Confirmar', value: `confirm:${t}` },
        { label: 'Cancelar', value: `cancel:${t}` },
      ],
    });
    const { onChoice } = await envolver([
      card('assistant-1', '1:0'),
      { id: 'u1', role: 'user', text: 'Confirmar', escrito: true },
      card('assistant-2', '2:0'),
    ]);
    expect(screen.getByText('Respondida en el chat')).toBeTruthy();
    expect(screen.queryByText('Confirmado')).toBeNull();
    fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));
    expect(onChoice).toHaveBeenCalledWith('confirm:2:0', { displayText: 'Confirmar', hitlMessageId: 'assistant-2' });
  });

  it('sin hitlRespondido (control negativo): la card sigue activa, press dispara onChoice', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a cobrar $500 por MercadoPago. ¿Confirmás?',
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ];
    const { onChoice } = await envolver(mensajes);

    // control negativo del test H-A4-9 de arriba — misma lectura via `accessibilityState`.
    expect(screen.getByTestId('tarjeta-confirmacion-confirmar').props.accessibilityState?.disabled).toBeFalsy();

    await fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));
    expect(onChoice).toHaveBeenCalledTimes(1);
  });

  it('BL-D3: gate irreversible (Instagram) EXIGE la advertencia, el badge y el servicio', async () => {
    await envolver([
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a publicar en Instagram. ¿Confirmás?',
        card: { kind: 'confirm', service: 'instagram', label: 'Instagram' },
        choices: [
          { label: 'Publicar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.getByTestId('tarjeta-confirmacion-irreversible')).toBeTruthy();
    expect(screen.getByText('IRREVERSIBLE')).toBeTruthy();
    expect(screen.getByText('Instagram')).toBeTruthy();
  });

  it('BL-D3: gate reversible NO muestra la advertencia; Mercado Pago muestra PARA y MONTO', async () => {
    await envolver([
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a cobrarle **Juan Pérez** $15.000, confirmá',
        card: { kind: 'confirm', service: 'mercadopago', label: 'Mercado Pago' },
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.queryByTestId('tarjeta-confirmacion-irreversible')).toBeNull();
    expect(screen.getByText('REVISAR')).toBeTruthy();
    expect(screen.getByTestId('tarjeta-confirmacion-para')).toBeTruthy();
    expect(screen.getByTestId('tarjeta-confirmacion-monto')).toBeTruthy();
  });

  // H-A4-12 (auditoría 2026-09-22): el backend manda el monto CRUDO, sin separador de miles
  // (`f"...por ${amount}..."`, ver `dispatcher_emprendedor.py`). Control positivo de esa forma real +
  // control negativo explícito: con el código viejo (`amount: markdown.match(AMOUNT_RE)?.[1]` sin
  // formatear) esto pintaba `$80000`, no `$80.000`.
  it('H-A4-12: monto CRUDO del backend (sin separadores) se muestra formateado con miles', async () => {
    await envolver([
      {
        id: 'assistant-monto-crudo',
        role: 'assistant',
        text: 'Voy a generar un link de cobro de MercadoPago por $80000 (Diseño de logo). ¿Confirmás?',
        card: { kind: 'confirm', service: 'mercadopago', label: 'Mercado Pago' },
        choices: [
          { label: 'Cobrar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.getByText('$80.000')).toBeTruthy();
    expect(screen.queryByText('$80000')).toBeNull();
  });

  it('BL-D3: el gate pinta el LOGO real del servicio (por serviceKey)', async () => {
    await envolver([
      {
        id: 'assistant-mercadopago',
        role: 'assistant',
        text: 'Confirmá',
        card: { kind: 'confirm', service: 'mercadopago', label: 'Mercado Pago' },
        choices: [
          { label: 'Ok', value: 'confirm' },
          { label: 'No', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.getByTestId('tarjeta-confirmacion-logo')).toBeTruthy();
    expect(screen.queryByTestId('tarjeta-confirmacion-punto')).toBeNull();
  });

  it('BL-D3: un servicio sin logo (Instagram) cae al punto genérico', async () => {
    await envolver([
      {
        id: 'assistant-instagram',
        role: 'assistant',
        text: 'Confirmá',
        card: { kind: 'confirm', service: 'instagram', label: 'Instagram' },
        choices: [
          { label: 'Ok', value: 'confirm' },
          { label: 'No', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.getByTestId('tarjeta-confirmacion-punto')).toBeTruthy();
    expect(screen.queryByTestId('tarjeta-confirmacion-logo')).toBeNull();
  });

  it('BL-C3: el separador de día cambia en la medianoche de Buenos Aires, no en la del runtime', async () => {
    // 21/09 23:59 BA = 22/09 02:59Z; 22/09 00:01 BA = 22/09 03:01Z. En UTC ambos serían «22»: acá son dos días.
    const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 22, 15, 0, 0));
    try {
      await envolver([
        { id: 'u1', role: 'user', text: 'antes', creadoEn: Date.UTC(2026, 8, 22, 2, 59, 0) },
        { id: 'u2', role: 'user', text: 'después', creadoEn: Date.UTC(2026, 8, 22, 3, 1, 0) },
      ]);
      const etiquetas = screen.getAllByTestId('separador-dia').map((n) => n.props.children);
      expect(etiquetas).toEqual(['Ayer', 'Hoy']);
    } finally {
      spy.mockRestore();
    }
  });

  it('BL-D3: sin card, tarjeta neutra sin badge ni advertencia', async () => {
    await envolver([
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Vas a mandar un mail. ¿Confirmás?',
        choices: [
          { label: 'Enviar', value: 'confirm' },
          { label: 'Cancelar', value: 'cancel' },
        ],
      },
    ]);
    expect(screen.queryByTestId('tarjeta-confirmacion-riesgo')).toBeNull();
    expect(screen.queryByTestId('tarjeta-confirmacion-irreversible')).toBeNull();
  });

  it('🔴 un `cliente_propuesto` se renderiza como CARD editable, no como burbuja', async () => {
    // La card no lleva `choices`, así que `mapearGate` la ignora: sin este cableado caería en
    // `Burbuja` y el emprendedor vería el texto del copiloto y ningún lugar donde corregir el nombre.
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Entendí este cliente.',
        card: {
          kind: 'cliente_propuesto',
          data: { nombre: 'Ferretería El Tornillo', doc_tipo: 80, doc_nro: '30712345678', origen: 'voz' },
        },
      },
    ];

    await envolver(mensajes);

    expect(screen.getByTestId('cliente-propuesto')).toBeTruthy();
    expect(screen.getByTestId('cliente-propuesto-formulario')).toBeTruthy();
    // 🔴 Y el texto del copiloto VIAJA a la card. Este test afirmaba lo contrario —que el texto
    // desaparecía— y con eso fijaba el bug: la card reemplaza a la burbuja, así que ahí muere la
    // explicación del backend de un documento que no cierra, que no está en ningún campo.
    expect(screen.getByTestId('cliente-propuesto-texto')).toHaveTextContent('Entendí este cliente.');
  });

  it('una `cliente_propuesto` SIN nombre no pinta un formulario vacío — cae en burbuja', async () => {
    // Pedirle que tipee desde cero lo que ya dictó es peor que mostrarle el texto del copiloto.
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'No entendí el nombre.',
        card: { kind: 'cliente_propuesto', data: { nombre: null, origen: 'voz' } },
      },
    ];

    await envolver(mensajes);

    expect(screen.queryByTestId('cliente-propuesto')).toBeNull();
    expect(screen.getByText('No entendí el nombre.')).toBeTruthy();
  });

  it('🔴 un `ingreso_propuesto` se renderiza como CARD editable, no como burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Entendí este ingreso.',
        card: { kind: 'ingreso_propuesto', data: { monto: '85000.00', medio: 'efectivo' } },
      },
    ];

    await envolver(mensajes);

    expect(screen.getByTestId('ingreso-propuesto')).toBeTruthy();
    expect(screen.getByTestId('ingreso-propuesto-formulario')).toBeTruthy();
  });

  it('un `ingreso_propuesto` SIN monto no pinta un formulario vacío — cae en burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'No entendí cuánto.',
        card: { kind: 'ingreso_propuesto', data: { monto: null } },
      },
    ];

    await envolver(mensajes);

    expect(screen.queryByTestId('ingreso-propuesto')).toBeNull();
    expect(screen.getByText('No entendí cuánto.')).toBeTruthy();
  });

  it('🔴 un `presupuesto_propuesto` se renderiza como CARD editable, no como burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Entendí este presupuesto.',
        card: {
          kind: 'presupuesto_propuesto',
          data: {
            concepto: 'Instalación eléctrica',
            receptor: { nombre: 'Juan Pérez' },
            items: [{ descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '30000' }],
          },
        },
      },
    ];

    await envolver(mensajes);

    expect(screen.getByTestId('presupuesto-propuesto')).toBeTruthy();
    expect(screen.getByTestId('presupuesto-propuesto-formulario')).toBeTruthy();
  });

  it('un `presupuesto_propuesto` SIN ítems no pinta un formulario vacío — cae en burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'No entendí los ítems.',
        card: {
          kind: 'presupuesto_propuesto',
          data: { concepto: 'Instalación eléctrica', receptor: { nombre: 'Juan Pérez' }, items: [] },
        },
      },
    ];

    await envolver(mensajes);

    expect(screen.queryByTestId('presupuesto-propuesto')).toBeNull();
    expect(screen.getByText('No entendí los ítems.')).toBeTruthy();
  });

  it('🔴 una `factura_propuesta` se renderiza como CARD de sólo lectura, no como burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'Esto entendí de tu factura.',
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

    await envolver(mensajes);

    expect(screen.getByTestId('factura-propuesta')).toBeTruthy();
    expect(screen.getByTestId('factura-propuesta-emitir')).toBeTruthy();
  });

  it('una `factura_propuesta` SIN `factura_id` no pinta una card sin nada sobre qué actuar — cae en burbuja', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: 'No pude armar el borrador.',
        card: { kind: 'factura_propuesta', data: { faltantes: [], items: [], total: 0 } },
      },
    ];

    await envolver(mensajes);

    expect(screen.queryByTestId('factura-propuesta')).toBeNull();
    expect(screen.getByText('No pude armar el borrador.')).toBeTruthy();
  });

  it('una card con kind desconocido en un mensaje sin gate no rompe la pantalla', async () => {
    const mensajes: ChatMessage[] = [
      { id: 'assistant-1', role: 'assistant', text: 'todo bien', card: { kind: 'algo_futuro' } },
    ];

    await envolver(mensajes); // si algo rompiera, esto rechazaría la promesa.

    expect(screen.getByText('todo bien')).toBeTruthy();
    expect(screen.queryByTestId('tarjeta-confirmacion')).toBeNull();
  });

  it('un choices que NO es el par confirmar/cancelar no tiene UI dedicada -- se ve el texto igual', async () => {
    const mensajes: ChatMessage[] = [
      {
        id: 'assistant-1',
        role: 'assistant',
        text: '¿Cuál de estos clientes?',
        choices: [
          { label: 'Ana', value: 'ana' },
          { label: 'Beto', value: 'beto' },
          { label: 'Carla', value: 'carla' },
        ],
      },
    ];

    await envolver(mensajes);

    expect(screen.getByText('¿Cuál de estos clientes?')).toBeTruthy();
    expect(screen.queryByTestId('tarjeta-confirmacion')).toBeNull();
  });

  it('BL-F2: una card payment_link se renderiza como tarjeta de cobro, no como burbuja', async () => {
    await envolver([
      {
        id: 'assistant-9',
        role: 'assistant',
        text: 'Listo, ahí tenés el link.',
        card: { kind: 'payment_link', data: { url: 'https://mpago.la/x', amount: 2500, concept: 'Clase' } },
      },
    ]);

    expect(screen.getByTestId('tarjeta-link-cobro')).toBeTruthy();
    expect(screen.getByTestId('tarjeta-link-cobro-monto')).toHaveTextContent('$2.500');
  });

  it('BL-F2: un payment_link sin url cae a la burbuja de texto', async () => {
    await envolver([
      { id: 'assistant-10', role: 'assistant', text: 'No pude armar el link.', card: { kind: 'payment_link', data: {} } },
    ]);

    expect(screen.queryByTestId('tarjeta-link-cobro')).toBeNull();
    expect(screen.getByText('No pude armar el link.')).toBeTruthy();
  });

  // preg-datos (C-D5): la card `datos_negocio` va DEBAJO del texto del agente. Los payloads son los que
  // emite `apps/copiloto/datos_card.py` (medidos en vivo el 2026-10-13), no armados a mano.
  it('preg-datos: una card datos_negocio pinta el texto del agente Y la card con sus cifras', async () => {
    await envolver([
      {
        id: 'assistant-11',
        role: 'assistant',
        text: 'Te deben un total de $205.000,00; de eso, $120.000,00 están vencidos.',
        card: {
          kind: 'datos_negocio',
          data: {
            titulo: 'Lo que te deben',
            cifras: [
              { k: 'Total', v: '$205.000,00' },
              { k: 'Vencido', v: '$120.000,00' },
            ],
            chip: null,
            nota: '«Vencido» es lo emitido hace más de 30 días y todavía impago.',
          },
        },
      },
    ]);

    expect(screen.getByText(/Te deben un total/)).toBeTruthy();
    expect(screen.getByTestId('datos-negocio-titulo')).toHaveTextContent('Lo que te deben');
    expect(screen.getByTestId('datos-negocio-cifra-1')).toHaveTextContent(/Vencido.*\$120\.000,00/);
    expect(screen.getByTestId('datos-negocio-nota')).toBeTruthy();
    expect(screen.queryByTestId('datos-negocio-chip')).toBeNull();
  });

  it('preg-datos: una card datos_negocio sin cifras legibles cae a la burbuja de texto', async () => {
    await envolver([
      {
        id: 'assistant-12',
        role: 'assistant',
        text: 'Todavía no hay nada registrado en tus gastos de este mes.',
        card: { kind: 'datos_negocio', data: { titulo: 'En qué gastaste', cifras: [], chip: null, nota: null } },
      },
    ]);

    expect(screen.queryByTestId('datos-negocio')).toBeNull();
    expect(screen.getByText('Todavía no hay nada registrado en tus gastos de este mes.')).toBeTruthy();
  });

  it('preg-datos: un kind desconocido sigue cayendo a la burbuja (control negativo del despacho)', async () => {
    await envolver([
      {
        id: 'assistant-13',
        role: 'assistant',
        text: 'Algo que la app no conoce.',
        card: { kind: 'kind_que_no_existe', data: { titulo: 'X', cifras: [{ k: 'a', v: 'b' }] } },
      },
    ]);

    expect(screen.queryByTestId('datos-negocio')).toBeNull();
    expect(screen.getByText('Algo que la app no conoce.')).toBeTruthy();
  });

  // C-D3 (piloto Gmail): payloads con la forma que emite `apps/copiloto/hitl_card.py` (cierre_ de backend,
  // 2026-10-13), no armados a mano. `Para` es el EMAIL; `cita` es el cuerpo ENTERO.
  describe('C-D3 — `card.detalle` en el gate y `card.recibo` en la card final', () => {
    // `confirmed_tool` viaja en el wire pero `ReplyCard` no tipa su forma: va por spread.
    const TOOL_OK = {
      confirmed_tool: { activity: 'gmail', name: 'GMAIL_SEND_EMAIL', confirmed: true, status: 'ok' },
    };
    const CUERPO = `Hola Lucía,\n\n${'Te recuerdo la reunión del lunes. '.repeat(30)}\n\nSaludos`;
    const gateGmail = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id: 'assistant-gmail-1',
      role: 'assistant',
      text: 'Voy a mandar un mail a **Lucía**. ¿Confirmás?',
      choices: [
        { label: 'Enviar', value: 'confirm' },
        { label: 'Cancelar', value: 'cancel' },
      ],
      card: {
        kind: 'confirm',
        service: 'gmail',
        label: 'Gmail',
        detalle: {
          titulo: 'Mail a lucia@x.com',
          filas: [
            { k: 'Para', v: 'lucia@x.com', sub: null, editable: false },
            { k: 'Asunto', v: 'Recordatorio', sub: null, editable: false },
          ],
          cita: CUERPO,
          nota: 'Se manda desde tu Gmail.',
        },
      },
      ...extra,
    });

    it('🔴 el gate con `detalle` pinta título, filas, cita ENTERA y nota — no el markdown suelto', async () => {
      await envolver([gateGmail()]);

      expect(screen.getByTestId('confirmacion-detalle-titulo')).toHaveTextContent('Mail a lucia@x.com');
      expect(screen.getAllByTestId('confirmacion-detalle-fila')).toHaveLength(2);
      expect(screen.getByText('lucia@x.com')).toBeTruthy();
      expect(screen.getByText('Recordatorio')).toBeTruthy();
      // La cita entera: ni recortada ni sin sus saltos de línea.
      expect(screen.getByTestId('confirmacion-detalle-cita').props.children).toBe(CUERPO);
      expect(screen.getByTestId('confirmacion-detalle-nota')).toHaveTextContent('Se manda desde tu Gmail.');
      // El nombre/monto/markdown sueltos NO se repiten encima del detalle.
      expect(screen.queryByTestId('tarjeta-confirmacion-para')).toBeNull();
      expect(screen.queryByText(/Voy a mandar un mail a/)).toBeNull();
    });

    it('con `detalle` los botones siguen mandando confirmar/cancelar con el hitlMessageId', async () => {
      const { onChoice } = await envolver([gateGmail()]);

      fireEvent.press(screen.getByTestId('tarjeta-confirmacion-confirmar'));

      expect(onChoice).toHaveBeenCalledWith('confirm', {
        displayText: 'Enviar',
        hitlMessageId: 'assistant-gmail-1',
      });
    });

    it('control negativo: sin `detalle` el gate pinta el markdown de siempre (fallback)', async () => {
      const sinDetalle = gateGmail();
      await envolver([{ ...sinDetalle, card: { kind: 'confirm', service: 'gmail', label: 'Gmail' } }]);

      expect(screen.queryByTestId('confirmacion-detalle')).toBeNull();
      expect(screen.getByText(/Voy a mandar un mail a/)).toBeTruthy();
      expect(screen.getByTestId('tarjeta-confirmacion-para')).toBeTruthy();
    });

    it('🔴 la card final con `recibo` pinta el recibo «Mandado a…» con su hora', async () => {
      await envolver([
        {
          id: 'assistant-gmail-2',
          role: 'assistant',
          text: 'Listo, mandé el mail a Lucía.',
          card: {
            service: 'gmail',
            label: 'Gmail',
            ...TOOL_OK,
            recibo: { titulo: 'Mandado a lucia@x.com', meta: '15:41', accion: null },
          },
        },
      ]);

      expect(screen.getByText('Listo, mandé el mail a Lucía.')).toBeTruthy();
      expect(screen.getByTestId('recibo-ejecutado-titulo')).toHaveTextContent('Mandado a lucia@x.com');
      expect(screen.getByTestId('recibo-ejecutado-detalle-0')).toHaveTextContent('15:41');
    });

    // El control que importa: `confirmed_tool.status === 'ok'` SIN `recibo` NO produce «Mandado a…». La
    // presencia de `card.recibo` es la señal de que la acción se ejecutó, no el status ni el texto.
    it('🔴 `confirmed_tool` en ok SIN `recibo` NO pinta recibo (sólo la burbuja)', async () => {
      await envolver([
        {
          id: 'assistant-gmail-3',
          role: 'assistant',
          text: 'Listo, mandé el mail a Lucía.',
          card: {
            service: 'gmail',
            label: 'Gmail',
            ...TOOL_OK,
          },
        },
      ]);

      expect(screen.queryByTestId('recibo-ejecutado')).toBeNull();
      expect(screen.getByText('Listo, mandé el mail a Lucía.')).toBeTruthy();
    });
  });

  /**
   * GUARDM parte 2 — la parte que ningún test a nivel card puede ver: que `ListaMensajes` derive
   * `resuelto` de CADA campo correcto del mensaje (`gastoResuelto`/`ingresoResuelto`/`clienteResuelto`/
   * `facturaResuelta`/`presupuestoResuelto`) y ate `onResolverTarjeta` al `mensaje.id` real, con el
   * patch envuelto en la clave que le corresponde a esa card. Mismo criterio de control
   * positivo/negativo que H-A4-9 arriba.
   */
  describe('GUARDM parte 2 — wiring de `resuelto`/`onResolverTarjeta` por card', () => {
    it('gasto: con `gastoResuelto` ya seteado, renderiza DIRECTO el terminal (control positivo)', async () => {
      const mensajes: ChatMessage[] = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Entendí este gasto.',
          card: { kind: 'gasto_propuesto', data: { monto: '50000.00' } },
          gastoResuelto: { estado: 'guardado', monto: '50000.00' },
        },
      ];

      await envolver(mensajes);

      expect(screen.getByTestId('gasto-propuesto-guardado')).toBeTruthy();
      expect(screen.queryByTestId('gasto-guardar')).toBeNull();
    });

    it('gasto: sin `gastoResuelto` sigue editable (control negativo)', async () => {
      const mensajes: ChatMessage[] = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Entendí este gasto.',
          card: { kind: 'gasto_propuesto', data: { monto: '50000.00' } },
        },
      ];

      await envolver(mensajes);

      // 14/11: la card es un resumen; «editable» = sigue ofreciendo guardar.
      expect(screen.getByTestId('gasto-guardar')).toBeTruthy();
    });

    it('gasto: descartar llama a `onResolverTarjeta` con el `mensaje.id` real y el patch bajo `gastoResuelto`', async () => {
      const mensajes: ChatMessage[] = [
        {
          id: 'assistant-gasto-7',
          role: 'assistant',
          text: 'Entendí este gasto.',
          card: { kind: 'gasto_propuesto', data: { monto: '50000.00' } },
        },
      ];
      const { onResolverTarjeta } = await envolver(mensajes);

      await fireEvent.press(screen.getByTestId('gasto-cancelar'));

      expect(onResolverTarjeta).toHaveBeenCalledWith('assistant-gasto-7', {
        gastoResuelto: { estado: 'descartado' },
      });
    });

    it('presupuesto: con `presupuestoResuelto` ya seteado, renderiza DIRECTO el terminal', async () => {
      const mensajes: ChatMessage[] = [
        {
          id: 'assistant-1',
          role: 'assistant',
          text: 'Entendí este presupuesto.',
          card: {
            kind: 'presupuesto_propuesto',
            data: {
              concepto: 'Instalación eléctrica',
              receptor: { nombre: 'Juan Pérez' },
              items: [{ descripcion: 'Mano de obra', cantidad: '1', precio_unitario: '30000' }],
            },
          },
          presupuestoResuelto: { estado: 'guardado', numero: 7 },
        },
      ];

      await envolver(mensajes);

      expect(screen.getByTestId('presupuesto-propuesto-guardado')).toHaveTextContent(
        'Presupuesto anotado — N° 7',
      );
      expect(screen.queryByTestId('presupuesto-propuesto-formulario')).toBeNull();
    });

    it('cliente: cancelar llama a `onResolverTarjeta` con el `mensaje.id` real y el patch bajo `clienteResuelto`', async () => {
      const mensajes: ChatMessage[] = [
        {
          id: 'assistant-cliente-3',
          role: 'assistant',
          text: 'Entendí este cliente.',
          card: {
            kind: 'cliente_propuesto',
            data: { nombre: 'Ferretería El Tornillo', doc_tipo: 80, doc_nro: '30712345678', origen: 'voz' },
          },
        },
      ];
      const { onResolverTarjeta } = await envolver(mensajes);

      await fireEvent.press(screen.getByTestId('cliente-propuesto-formulario-cancelar'));

      expect(onResolverTarjeta).toHaveBeenCalledWith('assistant-cliente-3', {
        clienteResuelto: { estado: 'descartado' },
      });
    });
  });
});

// fact-voz (d) — la meta «10:12 ✓✓ recibido» bajo la burbuja PROPIA (`index.html:2164`). «Recibido» es una
// afirmación sobre el servidor: sólo se pinta cuando `POST /chat` aceptó el envío.
describe('ListaMensajes — fact-voz (d): «✓✓ recibido» bajo la burbuja propia', () => {
  const HORA = new Date(2026, 9, 13, 9, 12).getTime();
  const hilo: ChatMessage[] = [
    { id: 'u1', role: 'user', text: 'cobrale 2500 a Lucía', creadoEn: HORA },
    { id: 'a1', role: 'assistant', text: 'Dale, ¿te armo el link?' },
    { id: 'u2', role: 'user', text: 'sí, armalo', creadoEn: HORA + 60_000 },
  ];

  async function montar(messages: ChatMessage[], sendStatus?: SendStatus) {
    await render(
      <ThemeProvider>
        <ListaMensajes messages={messages} onChoice={jest.fn()} sendStatus={sendStatus} />
      </ThemeProvider>,
    );
  }

  it('cada mensaje propio lleva su hora y «✓✓ recibido»; el del asistente no lleva meta', async () => {
    await montar(hilo, 'idle');
    const metas = screen.getAllByTestId('chat-bubble-recibido');
    expect(metas).toHaveLength(2);
    expect(metas[0]).toHaveTextContent('9:12 ✓✓ recibido');
    expect(metas[1]).toHaveTextContent('9:13 ✓✓ recibido');
  });

  it('🔴 con el envío en vuelo, el último mensaje propio NO se rotula recibido (los anteriores sí)', async () => {
    await montar(hilo, 'sending');
    const metas = screen.getAllByTestId('chat-bubble-recibido');
    expect(metas).toHaveLength(1);
    expect(metas[0]).toHaveTextContent('9:12 ✓✓ recibido');
  });

  it('🔴 con el envío FALLIDO tampoco: un «recibido» sobre un mensaje que no llegó es mentirle', async () => {
    await montar([hilo[0]!, { id: 'u2', role: 'user', text: 'sí, armalo', creadoEn: HORA + 60_000 }], 'error');
    expect(screen.getAllByTestId('chat-bubble-recibido')).toHaveLength(1);
  });

  it('con el envío aceptado y la respuesta pendiente (waiting) ya está recibido', async () => {
    await montar(hilo, 'waiting');
    expect(screen.getAllByTestId('chat-bubble-recibido')).toHaveLength(2);
  });

  it('🔴 cuando SÓLO cambia `sendStatus` (envío aceptado, mismos mensajes) la fila se actualiza', async () => {
    const un = [{ id: 'u1', role: 'user' as const, text: 'hola', creadoEn: HORA }];
    // `onChoice` ESTABLE: con un `jest.fn()` nuevo por render, el `renderItem` cambia de identidad por esa
    // vía y el test pasaría aunque la lista no dependiera de `sendStatus`.
    const onChoice = jest.fn();
    const vista = await render(
      <ThemeProvider>
        <ListaMensajes messages={un} onChoice={onChoice} sendStatus="sending" />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('chat-bubble-recibido')).toBeNull();

    await vista.rerender(
      <ThemeProvider>
        <ListaMensajes messages={un} onChoice={onChoice} sendStatus="waiting" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('chat-bubble-recibido')).toHaveTextContent('9:12 ✓✓ recibido');
  });

  it('historial sin `creadoEn`: queda «✓✓ recibido» a secas, sin inventar una hora', async () => {
    await montar([{ id: 'u1', role: 'user', text: 'hola' }], 'idle');
    expect(screen.getByTestId('chat-bubble-recibido').props.children).toBe('✓✓ recibido');
  });
});

// cobro-voz #5 (ENMIENDA FUNDADA): la card `payment_link` va SOLA, y el motivo es que el dictado del
// emprendedor no se pierde — lo que la card reemplaza es el texto del COPILOTO, no el del usuario.
describe('ListaMensajes — cobro-voz #5: la card payment_link reemplaza al texto del copiloto, no al dictado', () => {
  it('el mensaje del usuario sigue siendo burbuja; el texto del asistente cede su lugar a la card', async () => {
    await render(
      <ThemeProvider>
        <ListaMensajes
          messages={[
            { id: 'u1', role: 'user', text: 'hacele un link de cobro de 2500 a Lucía' },
            {
              id: 'a1',
              role: 'assistant',
              text: 'Listo, ahí tenés el link.',
              card: { kind: 'payment_link', data: { url: 'https://mpago.la/x', amount: 2500, concept: 'Clase' } },
            },
          ]}
          onChoice={jest.fn()}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText('hacele un link de cobro de 2500 a Lucía')).toBeTruthy();
    expect(screen.getByTestId('tarjeta-link-cobro')).toBeTruthy();
    expect(screen.queryByText('Listo, ahí tenés el link.')).toBeNull();
  });
});

describe('ListaMensajes — hitl (a.4): «Volver al tablero →» dentro del recibo', () => {
  const TOOL_OK = {
    confirmed_tool: { activity: 'gmail', name: 'GMAIL_SEND_EMAIL', confirmed: true, status: 'ok' },
  };
  const RECIBO = (id: string, titulo: string): ChatMessage => ({
    id,
    role: 'assistant',
    text: 'Listo, mandé el mail.',
    card: {
      service: 'gmail',
      label: 'Gmail',
      ...TOOL_OK,
      recibo: { titulo, meta: '15:41', accion: null },
    },
  });
  const USUARIO = (id: string): ChatMessage => ({ id, role: 'user', text: 'hola' });

  async function montar(
    messages: ChatMessage[],
    props: { onVolverDelRecibo?: () => void; volverDesdeIndice?: number },
  ) {
    await render(
      <ThemeProvider>
        <ListaMensajes messages={messages} onChoice={jest.fn()} {...props} />
      </ThemeProvider>,
    );
  }

  it('🔴 el recibo POSTERIOR al aviso lleva la salida, y tocarla la dispara una vez', async () => {
    const onVolver = jest.fn();
    await montar([USUARIO('u-1'), RECIBO('r-1', 'Mandado a lucia@x.com')], {
      onVolverDelRecibo: onVolver,
      volverDesdeIndice: 0,
    });

    // Control de ceguera: el recibo se MIRÓ (si no hubiera ninguno, el assert de abajo sería vacío).
    expect(screen.getAllByTestId('recibo-ejecutado')).toHaveLength(1);
    expect(screen.getByTestId('recibo-ejecutado-volver')).toHaveTextContent('Volver al tablero →');
    await fireEvent.press(screen.getByTestId('recibo-ejecutado-volver'));
    expect(onVolver).toHaveBeenCalledTimes(1);
  });

  it('🔴 el recibo ANTERIOR al aviso (historial de otra tarea) NO la lleva — y el posterior, en la misma lista, sí', async () => {
    await montar([RECIBO('r-viejo', 'Mandado a otro@x.com'), USUARIO('u-1'), RECIBO('r-nuevo', 'Mandado a lucia@x.com')], {
      onVolverDelRecibo: jest.fn(),
      volverDesdeIndice: 1,
    });

    // Dos recibos mirados, UNA salida: la del que llegó después de que entró el aviso.
    expect(screen.getAllByTestId('recibo-ejecutado')).toHaveLength(2);
    expect(screen.getAllByTestId('recibo-ejecutado-volver')).toHaveLength(1);
    expect(screen.getAllByTestId('recibo-ejecutado-titulo')[1]).toHaveTextContent('Mandado a lucia@x.com');
  });

  it('sin salida (chat sin aviso de origen, o Soporte) el recibo no lleva ningún botón', async () => {
    await montar([RECIBO('r-1', 'Mandado a lucia@x.com')], { volverDesdeIndice: 0 });
    expect(screen.getAllByTestId('recibo-ejecutado')).toHaveLength(1);
    expect(screen.queryByTestId('recibo-ejecutado-volver')).toBeNull();
  });

  it('con salida pero SIN índice de aviso ningún recibo la lleva (no se adivina qué es «posterior»)', async () => {
    await montar([RECIBO('r-1', 'Mandado a lucia@x.com')], { onVolverDelRecibo: jest.fn() });
    expect(screen.getAllByTestId('recibo-ejecutado')).toHaveLength(1);
    expect(screen.queryByTestId('recibo-ejecutado-volver')).toBeNull();
  });
});

describe('ListaMensajes — lo que no salió no se rotula «recibido» (F79)', () => {
  const hilo = [
    { id: 'u1', role: 'user' as const, text: 'no salió', noEnviado: true as const },
    { id: 'u2', role: 'user' as const, text: 'sí salió' },
  ];
  it.each(['idle', 'waiting', 'timeout', undefined] as const)('con el chat en %s, sólo el que salió dice «recibido»', async (sendStatus) => {
    await render(
      <ThemeProvider>
        <ListaMensajes messages={hilo} onChoice={() => {}} sendStatus={sendStatus} />
      </ThemeProvider>,
    );
    expect(screen.getAllByText(/recibido/)).toHaveLength(1);
  });

  it('el que quedó sin acuse (la app se cerró mientras salía) no dice «recibido»', async () => {
    await render(
      <ThemeProvider>
        <ListaMensajes messages={[{ id: 'u3', role: 'user', text: 'quedó saliendo', sinAcuse: true }]} onChoice={() => {}} sendStatus="waiting" />
      </ThemeProvider>,
    );
    expect(screen.queryByText(/recibido/)).toBeNull();
  });
});

describe('siguePegado (E1.93)', () => {
  const evento = (y: number) => ({ y, alto: 400, contenido: 1000 });

  it('cerca del fondo pega, venga de donde venga', () => {
    expect(siguePegado({ pegado: false, y: 600 }, evento(500))).toBe(true);
    expect(siguePegado({ pegado: false, y: 0 }, evento(600))).toBe(true);
  });

  it('lejos y bajando en posición (la persona subió) despega', () => {
    expect(siguePegado({ pegado: true, y: 600 }, evento(200))).toBe(false);
  });

  it('lejos pero avanzando hacia el fondo (animación, contenido que creció) conserva lo que había', () => {
    expect(siguePegado({ pegado: true, y: 100 }, evento(200))).toBe(true);
    expect(siguePegado({ pegado: true, y: 200 }, evento(200))).toBe(true);
    expect(siguePegado({ pegado: false, y: 100 }, evento(200))).toBe(false);
  });
});

describe('ListaMensajes — E1.93: lo último no queda detrás del campo', () => {
  const uno: ChatMessage[] = [{ id: 'm1', role: 'user', text: 'hola' }];
  const dos: ChatMessage[] = [...uno, { id: 'm2', role: 'assistant', text: 'buenas' }];
  const scroll = (y: number) => ({
    nativeEvent: {
      contentOffset: { x: 0, y },
      contentSize: { height: 2000, width: 360 },
      layoutMeasurement: { height: 400, width: 360 },
    },
  });

  async function montar(messages: ChatMessage[]) {
    const ref = React.createRef<FlatList<ChatMessage>>();
    const arbol = (m: ChatMessage[]) => (
      <ThemeProvider>
        <ListaMensajes ref={ref} messages={m} onChoice={jest.fn()} margenInferior={96} />
      </ThemeProvider>
    );
    const { rerender } = await render(arbol(messages));
    const delScroll = jest.spyOn(ref.current!.getScrollResponder() as unknown as ScrollView, 'scrollToEnd');
    const deLaLista = jest.spyOn(ref.current!, 'scrollToEnd');
    return { delScroll, deLaLista, cambiar: (m: ChatMessage[]) => rerender(arbol(m)), lista: screen.getByTestId('lista-mensajes') };
  }

  async function terminarPrimeraBajada() {
    await fireEvent(screen.getByTestId('fila-ultima'), 'layout');
    await new Promise((r) => setTimeout(r, 350));
  }

  it('baja con el scroll de adentro, que cuenta el margen, y no con el de la lista', async () => {
    const { delScroll, deLaLista, cambiar } = await montar(uno);
    await terminarPrimeraBajada();
    await cambiar(dos);
    expect(delScroll).toHaveBeenCalledWith({ animated: true });
    expect(deLaLista).not.toHaveBeenCalled();
  });

  it('al abrir baja sin animación, aunque lleguen mensajes antes de dibujar el último', async () => {
    const tres: ChatMessage[] = [...dos, { id: 'm3', role: 'assistant', text: 'del servidor' }];
    const { delScroll, lista, cambiar } = await montar([]);
    await cambiar(dos);
    await fireEvent(lista, 'contentSizeChange', 360, 2000);
    await cambiar(tres);
    await fireEvent(lista, 'contentSizeChange', 360, 4000);
    expect(delScroll.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(delScroll.mock.calls.every(([opciones]) => (opciones as { animated: boolean }).animated === false)).toBe(true);
  });

  it('quien sube mientras el hilo guardado todavía carga no es arrastrado al fondo', async () => {
    const { delScroll, lista, cambiar } = await montar([]);
    await cambiar(dos);
    await fireEvent.scroll(lista, scroll(1600));
    await fireEvent.scroll(lista, scroll(500));
    const antes = delScroll.mock.calls.length;
    await fireEvent(lista, 'contentSizeChange', 360, 4000);
    expect(delScroll).toHaveBeenCalledTimes(antes);
  });

  it('con el hilo vacío no baja ante un cambio de alto', async () => {
    const { delScroll, lista } = await montar([]);
    await fireEvent(lista, 'contentSizeChange', 360, 900);
    await fireEvent(lista, 'layout', { nativeEvent: { layout: { height: 300, width: 360 } } });
    expect(delScroll).not.toHaveBeenCalled();
  });

  it('las posiciones intermedias hacia el fondo no despegan; subir sí', async () => {
    const { delScroll, lista } = await montar(uno);
    await fireEvent.scroll(lista, scroll(300));
    await fireEvent.scroll(lista, scroll(900));
    await fireEvent(lista, 'contentSizeChange', 360, 2000);
    expect(delScroll).toHaveBeenCalledTimes(1);
    await fireEvent.scroll(lista, scroll(500));
    await fireEvent(lista, 'contentSizeChange', 360, 2100);
    expect(delScroll).toHaveBeenCalledTimes(1);
  });
});

describe('ListaMensajes — aviso bajo el mensaje que falló', () => {
  const lista = (messages: ChatMessage[], sendStatus: SendStatus = 'idle') => (
    <ThemeProvider>
      <ListaMensajes messages={messages} onChoice={() => {}} sendStatus={sendStatus} />
    </ThemeProvider>
  );
  const duda: ChatMessage = { id: 'u1', role: 'user', text: 'uno', noEnviado: true };
  const respuesta: ChatMessage = { id: 'a1', role: 'assistant', text: 'listo' };

  it('seguro que no llegó: «No se envió»', async () => {
    await render(lista([{ ...duda, noLlego: true }]));
    expect(screen.getByTestId('chat-bubble-aviso')).toHaveTextContent('No se envió');
  });

  it('(c) guardado viejo con sólo `noEnviado`: «No sabemos si se envió»', async () => {
    await render(lista([duda]));
    expect(screen.getByTestId('chat-bubble-aviso')).toHaveTextContent('No sabemos si se envió');
  });

  it('no llegó y el siguiente sí: el aviso queda en el primero y «recibido» sólo en el segundo', async () => {
    await render(lista([{ ...duda, noLlego: true }, { id: 'u2', role: 'user', text: 'dos' }, respuesta]));
    expect(screen.getAllByTestId('chat-bubble-aviso')).toHaveLength(1);
    expect(screen.getAllByTestId('chat-bubble-recibido')).toHaveLength(1);
  });

  it('(d) en duda y llega su respuesta: el aviso se va (la fila memo se repinta)', async () => {
    await render(lista([duda]));
    expect(screen.getByTestId('chat-bubble-aviso')).toBeTruthy();
    await screen.rerender(lista([duda, respuesta]));
    expect(screen.queryByTestId('chat-bubble-aviso')).toBeNull();
  });

  it('(e) en duda, otro mensaje aceptado y una sola respuesta: el aviso queda', async () => {
    await render(lista([duda, { id: 'u2', role: 'user', text: 'dos' }, respuesta]));
    expect(screen.getByTestId('chat-bubble-aviso')).toHaveTextContent('No sabemos si se envió');
  });

  it.each([
    ['en vuelo', {}, 'sending'],
    ['sólo `sinAcuse`', { sinAcuse: true }, 'idle'],
    ['(h) envío en error sin marca, como en soporte', {}, 'error'],
  ] as const)('(g) %s: sin aviso', async (_n, extra, sendStatus) => {
    await render(lista([{ id: 'u1', role: 'user', text: 'uno', ...extra }], sendStatus));
    expect(screen.getByText('uno')).toBeTruthy();
    expect(screen.queryByTestId('chat-bubble-aviso')).toBeNull();
  });
});

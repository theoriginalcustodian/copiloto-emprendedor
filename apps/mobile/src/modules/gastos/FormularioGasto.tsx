import { useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  ApiError,
  cambiosDeGasto,
  CATEGORIAS_GASTO,
  corregirGasto,
  crearGasto,
  ETIQUETA_CATEGORIA,
  ETIQUETA_ORIGEN_GASTO,
  esDecimalPositivo,
  esResultadoIncierto,
  formatearImporte,
  normalizarDecimal,
  type CategoriaGasto,
  type Gasto,
  type OrigenGasto,
} from '@copiloto/core';

import { CampoFecha, CampoNumero, CampoSelect, CampoTexto, FilaBotones } from '../../theme/glass/campos';
import { generarId } from '../../util/id';
import { PRESS_FADE, pressableStyle } from '../../theme/glass/presion';
import {
  AccionesResumen,
  CampoAbierto,
  CifraResumen,
  DatoTexto,
  EnlaceAgregar,
  FilaResumen,
  FranjaDatos,
  FranjaPrincipal,
  ResumenTarjeta,
  useCamposAbiertos,
} from '../../theme/ResumenTarjeta';
import { useTema } from '../../theme/ThemeProvider';

/**
 * `FormularioGasto` — el alta manual, y **también** la card editable de la voz (§5 del contrato):
 * son el mismo formulario con distintos valores iniciales y distinto `origen`.
 *
 * 🔴 **Un solo componente para las dos puertas, a propósito.** La card de confirmación por voz tiene
 * que dejar **editar todos los campos** —"repetir un dictado es más tedioso que haber tipeado, y es
 * donde se abandona la función"—, o sea que es un formulario completo con valores pre-cargados. Dos
 * componentes distintos divergirían: el de voz se quedaría sin algún campo que el manual sí tiene, y
 * el emprendedor no podría corregir justo eso.
 *
 * 🔴 **Sólo el monto es obligatorio, y la validación de la app exige EXACTAMENTE eso — ni un campo
 * más.** Exigir de más traba el caso más común y, peor, **esconde bugs de las dos capas**: si la app
 * nunca deja mandar un body sin proveedor, nadie se entera de que el backend lo rechazaba mal.
 *
 * 🔴 **`fecha` no se manda si el usuario no la tocó.** Omitirla es lo que deja que el backend ponga
 * "hoy en Argentina"; calcularla acá con `new Date().toISOString()` daría el día siguiente después de
 * las 21:00 ART y movería el gasto de mes los días 30 y 31 — justo en el resumen.
 */

export interface ValoresInicialesGasto {
  monto?: string;
  categoria?: CategoriaGasto;
  proveedor?: string;
  medioPago?: string;
  descripcion?: string;
  fecha?: string;
  /** Lo que leyó el OCR, para poder medir su precisión después. Ver `Gasto.montoSugerido`. */
  montoSugerido?: string;
}

export interface FormularioGastoProps {
  /** `'manual'` en el alta; `'voz'` o `'foto'` cuando confirma algo que propuso el copiloto. */
  origen: OrigenGasto;
  iniciales?: ValoresInicialesGasto;
  onCreado: (gasto: Gasto) => void;
  onCancelar: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card que envuelve este formulario (IDEM-gasto/BL-V33,
   * mismo mecanismo que `mensajeId` de `FormularioPresupuesto`). Si viene, la `idemKey` se DERIVA de
   * él en vez de nacer con el montaje: sobrevive a un remount de la card (scroll, recarga del hilo,
   * reabrir la app) y el backend dedupea aunque el guard cross-reload de `TarjetaGastoPropuesto`
   * falle abierto. Sin `mensajeId` (alta manual desde `PantallaGastos`, sin card) se mantiene una
   * clave por instancia, como antes.
   */
  mensajeId?: string;
  /**
   * La card del chat (Martin 14/11): el MISMO formulario —mismo estado, misma validación, mismo guardado—
   * presentado como RESUMEN. La cifra grande, una fila por dato que ya tiene valor con «Cambiar» a la
   * derecha, y los opcionales vacíos detrás de un «Agregar…». Todo sigue siendo editable antes de guardar:
   * tocar una fila abre su campo ahí mismo. Abierto entero, con los ocho chips de categoría y tres campos
   * vacíos, la card no entraba en pantalla para un gasto de dos datos.
   *
   * 🔴 Es una PRESENTACIÓN, no un segundo formulario: la regla de «un solo componente para las dos
   * puertas» de arriba se mantiene. Un dato obligatorio que falta (el monto) arranca con su campo abierto.
   */
  resumido?: boolean;
  testID?: string;
  /** Con un gasto, el formulario lo CORRIGE en vez de dar de alta otro. */
  corrige?: Gasto;
  /** La corrección dio 404: el gasto ya no existe. */
  onNoEncontrado?: () => void;
  /** Se cancela después de un resultado incierto: el servidor pudo haber guardado. */
  onReleer?: () => void;
}

type CampoResumen = 'monto' | 'categoria' | 'descripcion' | 'proveedor' | 'medioPago';

export function FormularioGasto({
  origen,
  iniciales,
  onCreado,
  onCancelar,
  mensajeId,
  resumido = false,
  testID = 'formulario-gasto',
  corrige,
  onNoEncontrado,
  onReleer,
}: FormularioGastoProps) {
  const tema = useTema();
  const [monto, setMonto] = useState(corrige?.monto ?? iniciales?.monto ?? '');
  const [categoria, setCategoria] = useState<CategoriaGasto>(corrige?.categoria ?? iniciales?.categoria ?? 'otros');
  const [proveedor, setProveedor] = useState(corrige?.proveedor ?? iniciales?.proveedor ?? '');
  const [medioPago, setMedioPago] = useState(corrige?.medioPago ?? iniciales?.medioPago ?? '');
  const [descripcion, setDescripcion] = useState(corrige?.descripcion ?? iniciales?.descripcion ?? '');
  const [fecha, setFecha] = useState(corrige?.fecha ?? '');
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // IDEM-gasto/BL-V33: misma derivación que `FormularioPresupuesto` — ver el docstring de `mensajeId`.
  const idemKey = useRef(mensajeId != null ? `gasto:${mensajeId}` : generarId());

  // El estado `guardando` llega un redibujo tarde: el candado corta el segundo toque del mismo turno.
  const candado = useRef(false);
  const incierto = useRef(false);

  // Sólo en `resumido`. El monto arranca abierto si no hay uno válido que mostrar.
  const { abiertos, abrir, cerrar } = useCamposAbiertos<CampoResumen>(
    esDecimalPositivo(iniciales?.monto ?? '') ? [] : ['monto'],
  );

  // El backend rechaza monto ausente, cero, negativo o no numérico con 400 (medido). Esta condición
  // es la MISMA, no una más estricta: si divergen, la app traba altas que el backend aceptaría.
  const puedeGuardar = esDecimalPositivo(monto) && !guardando && (corrige == null || fecha !== '');

  function liberar(mensaje: string | null) {
    candado.current = false;
    setGuardando(false);
    setError(mensaje);
  }

  function cancelar() {
    if (incierto.current) onReleer?.();
    onCancelar();
  }

  async function corregir(original: Gasto) {
    const cambios = cambiosDeGasto(original, { monto, fecha, categoria, proveedor, medioPago, descripcion });
    if (Object.keys(cambios).length === 0) {
      onCreado(original);
      return;
    }
    try {
      const res = await corregirGasto(original.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto);
        return;
      }
      if (res.status === 'no_disponible') {
        liberar('Todavía no se puede corregir gastos en tu copiloto.');
        return;
      }
      liberar(null);
      onNoEncontrado?.();
    } catch (err) {
      if (esResultadoIncierto(err)) {
        incierto.current = true;
        liberar('No pudimos confirmar si se guardó. Probá de nuevo.');
        return;
      }
      liberar((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  async function guardar() {
    if (candado.current) return;
    candado.current = true;
    setGuardando(true);
    setError(null);
    if (corrige != null) {
      await corregir(corrige);
      return;
    }
    try {
      const res = await crearGasto({
        monto: normalizarDecimal(monto),
        origen,
        categoria,
        // Los opcionales vacíos NO se mandan: mandar `""` guardaría un proveedor vacío en vez de
        // dejarlo nulo, y después el listado mostraría una card con título en blanco.
        ...(proveedor.trim() !== '' ? { proveedor: proveedor.trim() } : {}),
        ...(medioPago.trim() !== '' ? { medioPago: medioPago.trim() } : {}),
        ...(descripcion.trim() !== '' ? { descripcion: descripcion.trim() } : {}),
        ...(iniciales?.fecha !== undefined ? { fecha: iniciales.fecha } : {}),
        ...(iniciales?.montoSugerido !== undefined ? { montoSugerido: iniciales.montoSugerido } : {}),
        idemKey: idemKey.current,
      });
      if (res.status === 'no_disponible') {
        liberar('Los gastos todavía no están disponibles en tu copiloto.');
        return;
      }
      onCreado(res.gasto);
    } catch (err) {
      // El backend valida a mano justamente para dar un `detail` legible (`"falta monto"`). Se
      // muestra tal cual: re-escribirlo acá sería inventar un mensaje sobre un error que ya vino
      // explicado, y quedaría desincronizado el día que el backend agregue una validación nueva.
      //
      // `err.detail` y NO `err.body.detail`: `mapearError` ya extrae el string del body al construir
      // el `ApiError`. Bajar al `body` a mano es el camino largo — `body` existe para el caso que el
      // string NO cubre (dos causas del mismo status distinguibles por la presencia de un campo,
      // como los dos 409 de facturar), no para leer un texto que ya viene desempaquetado.
      const detalle = err instanceof ApiError ? err.detail : null;
      liberar(detalle != null && detalle !== '' ? detalle : 'No pudimos guardar el gasto.');
    }
  }

  if (resumido) {
    const montoAbierto = abiertos.has('monto') || !esDecimalPositivo(monto);
    const vacio = (v: string, campo: CampoResumen) => v.trim() === '' && !abiertos.has(campo);
    const ocultos: { campo: CampoResumen; nombre: string }[] = [
      ...(vacio(descripcion, 'descripcion') ? [{ campo: 'descripcion' as const, nombre: 'detalle' }] : []),
      ...(vacio(proveedor, 'proveedor') ? [{ campo: 'proveedor' as const, nombre: 'proveedor' }] : []),
      ...(vacio(medioPago, 'medioPago') ? [{ campo: 'medioPago' as const, nombre: 'medio de pago' }] : []),
    ];

    return (
      <ResumenTarjeta testID={testID}>
        <FranjaPrincipal>
          {montoAbierto ? (
            <CampoNumero
              etiqueta="Cuánto gastaste"
              valor={monto}
              onChange={setMonto}
              onBlur={() => cerrar('monto')}
              placeholder="15000,50"
              testID="gasto-monto"
            />
          ) : (
            <CifraResumen
              testID="gasto-monto-cambiar"
              testIDTexto="gasto-monto-cifra"
              nombre="Monto"
              texto={formatearImporte(normalizarDecimal(monto))}
              onCambiar={() => abrir('monto')}
            />
          )}

          {/* Mismo trato que en el formulario abierto: cita del ticket, tocable, sin tilde de validación. */}
          {iniciales?.montoSugerido != null && (
            <Pressable
              testID="gasto-monto-sugerido"
              onPress={() => setMonto(iniciales.montoSugerido as string)}
              style={pressableStyle(undefined, PRESS_FADE)}
              hitSlop={8}
            >
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, textDecorationLine: 'underline' }}>
                Del ticket leímos: {iniciales.montoSugerido} — tocá para usarlo
              </Text>
            </Pressable>
          )}
        </FranjaPrincipal>

        <FranjaDatos>
          {abiertos.has('categoria') ? (
            <CampoAbierto>
              <CampoSelect
                etiqueta="Categoría"
                opciones={CATEGORIAS_GASTO.map((c) => ({ valor: c, etiqueta: ETIQUETA_CATEGORIA[c] }))}
                valor={categoria}
                // Elegir cierra: la categoría es una sola, y con los ocho chips a la vista la card vuelve a crecer.
                onChange={(v) => { setCategoria(v as CategoriaGasto); cerrar('categoria'); }}
                testID="gasto-categoria"
              />
            </CampoAbierto>
          ) : (
            <FilaResumen
              testID="gasto-categoria-cambiar"
              rotulo="Categoría"
              valor={ETIQUETA_CATEGORIA[categoria]}
              onCambiar={() => abrir('categoria')}
            />
          )}
          <DatoTexto
            separado
            abierto={abiertos.has('descripcion')}
            rotulo="Detalle"
            etiqueta="Detalle"
            valor={descripcion}
            onChange={setDescripcion}
            onAbrir={() => abrir('descripcion')}
            onCerrar={() => cerrar('descripcion')}
            maxLength={500}
            multiline
            testID="gasto-descripcion"
          />
          <DatoTexto
            separado
            abierto={abiertos.has('proveedor')}
            rotulo="Proveedor"
            etiqueta="Proveedor"
            valor={proveedor}
            onChange={setProveedor}
            onAbrir={() => abrir('proveedor')}
            onCerrar={() => cerrar('proveedor')}
            maxLength={120}
            testID="gasto-proveedor"
          />
          <DatoTexto
            separado
            abierto={abiertos.has('medioPago')}
            rotulo="Pago"
            etiqueta="Cómo lo pagaste"
            valor={medioPago}
            onChange={setMedioPago}
            onAbrir={() => abrir('medioPago')}
            onCerrar={() => cerrar('medioPago')}
            maxLength={40}
            placeholder="efectivo, transferencia…"
            testID="gasto-medio-pago"
          />
        </FranjaDatos>

        <EnlaceAgregar
          testID="gasto-mas-datos"
          nombres={ocultos.map((o) => o.nombre)}
          onPress={() => abrir(...ocultos.map((o) => o.campo))}
        />

        {error != null && (
          <Text testID="gasto-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.base, paddingBottom: 12 }}>
            {error}
          </Text>
        )}

        <AccionesResumen
          testID="gasto-acciones"
          testIDGuardar="gasto-guardar"
          testIDCancelar="gasto-cancelar"
          etiquetaGuardar={guardando ? 'Guardando…' : 'Guardar el gasto'}
          deshabilitado={!puedeGuardar}
          onGuardar={() => void guardar()}
          onCancelar={onCancelar}
        />
      </ResumenTarjeta>
    );
  }

  return (
    <View style={{ gap: tema.espacio.md }} testID={testID}>
      {corrige != null ? (
        <Text style={{ color: tema.color.texto, fontSize: tema.tipo.titulo, fontWeight: '700' }}>
          Corregir el gasto
        </Text>
      ) : (
        // BL-C4: de dónde salió lo que se está confirmando (voz / foto / a mano).
        <Text
          testID="gasto-origen"
          style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, textTransform: 'uppercase', letterSpacing: 0.6 }}
        >
          {ETIQUETA_ORIGEN_GASTO[origen]}
        </Text>
      )}

      <CampoNumero
        etiqueta="Cuánto gastaste"
        valor={monto}
        onChange={setMonto}
        placeholder="15000,50"
        testID="gasto-monto"
      />

      {/* La sugerencia del OCR se muestra como CITA del ticket, sin ningún tratamiento que sugiera
          validación: nada de tilde verde ni "leído correctamente". Un checkmark al lado de un número
          alucinado le presta la autoridad de la app a una lectura del modelo.
          🔴 Es TOCABLE — llena el campo, no lo pre-carga sola. "Un toque para aceptar la sugerencia.
          Cero fricción si está bien; imposible pasarlo de largo si está mal" (addendum Gastos Fase 2).
          El monto sigue arrancando vacío: el toque es la acción del usuario, no un efecto automático. */}
      {corrige == null && iniciales?.montoSugerido != null && (
        <Pressable
          testID="gasto-monto-sugerido"
          onPress={() => setMonto(iniciales.montoSugerido as string)}
          style={pressableStyle(undefined, PRESS_FADE)}
          hitSlop={8}
        >
          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, textDecorationLine: 'underline' }}>
            Del ticket leímos: {iniciales.montoSugerido} — tocá para usarlo
          </Text>
        </Pressable>
      )}

      {corrige != null && (
        <CampoFecha etiqueta="Fecha" valor={fecha} onChange={setFecha} testID="gasto-fecha" />
      )}

      <CampoSelect
        etiqueta="Categoría"
        opciones={CATEGORIAS_GASTO.map((c) => ({ valor: c, etiqueta: ETIQUETA_CATEGORIA[c] }))}
        valor={categoria}
        onChange={(v) => setCategoria(v as CategoriaGasto)}
        testID="gasto-categoria"
      />

      <CampoTexto
        etiqueta="Proveedor (opcional)"
        valor={proveedor}
        onChange={setProveedor}
        maxLength={120}
        testID="gasto-proveedor"
      />

      <CampoTexto
        etiqueta="Cómo lo pagaste (opcional)"
        valor={medioPago}
        onChange={setMedioPago}
        maxLength={40}
        placeholder="efectivo, transferencia…"
        testID="gasto-medio-pago"
      />

      <CampoTexto
        etiqueta="Detalle (opcional)"
        valor={descripcion}
        onChange={setDescripcion}
        maxLength={500}
        multiline
        testID="gasto-descripcion"
      />

      {error != null && (
        <Text testID="gasto-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
          {error}
        </Text>
      )}

      <FilaBotones
        testID="gasto-acciones"
        botones={[
          { etiqueta: 'Cancelar', onPress: cancelar, testID: 'gasto-cancelar' },
          {
            etiqueta: guardando ? 'Guardando…' : corrige != null ? 'Guardar los cambios' : 'Guardar el gasto',
            onPress: () => void guardar(),
            variante: 'primario',
            deshabilitado: !puedeGuardar,
            testID: 'gasto-guardar',
          },
        ]}
      />
    </View>
  );
}

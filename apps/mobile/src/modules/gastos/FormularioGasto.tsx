import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';

import {
  ApiError,
  AVISO_FECHA_NO_LEIDA,
  avisoFechaGasto,
  avisoMontoLeido,
  cambiosDeGasto,
  CATEGORIAS_GASTO,
  corregirGasto,
  crearGasto,
  ETIQUETA_CATEGORIA,
  ETIQUETA_ORIGEN_GASTO,
  decimalParaEditar,
  esDecimal,
  esDecimalPositivo,
  esResultadoIncierto,
  fechaParaConfirmar,
  formatearFechaLarga,
  formatearImporte,
  hoyArgentinaISO,
  normalizarDecimal,
  preguntaGastoParecido,
  type CambiosGasto,
  type CategoriaGasto,
  type Gasto,
  type OrigenGasto,
} from '@copiloto/core';

import { useSinGuardar } from '../../navegacion/useSinGuardar';
import {
  anotarPreguntaCerrada,
  recienCerradaUnaPregunta,
  useBorrador,
  useTarjetaMontada,
  type Resultado,
} from '../chat/tarjetasMontadas';
import { CampoFecha, CampoNumero, CampoSelect, CampoTexto, FilaBotones } from '../../theme/glass/campos';
import { generarId } from '../../util/id';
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
import { ACOMODAR_MS, useRevelarCampo } from '../../theme/glass/campos/ScrollFormulario';
import { LoLeidoDelTicket } from './LoLeidoDelTicket';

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
  /** Lo que leyó el OCR: carga el campo si `monto` viene vacío. Ver `Gasto.montoSugerido`. */
  montoSugerido?: string;
  /** Lo impreso en el ticket, para «Ver lo que leímos». */
  renglones?: string[];
  /** `false`: el total leído no aparece entre los renglones. */
  montoVisto?: boolean | null;
  /** `false`: `fecha` no salió del ticket. */
  fechaLeida?: boolean;
}

export interface FormularioGastoProps {
  /** `'manual'` en el alta; `'voz'` o `'foto'` cuando confirma algo que propuso el copiloto. */
  origen: OrigenGasto;
  iniciales?: ValoresInicialesGasto;
  /**
   * `abierto` es falso si la respuesta llegó con este formulario ya cerrado: quien escucha actualiza
   * los datos y no mueve la pantalla. Se llama igual en los dos casos.
   */
  onCreado: (gasto: Gasto, abierto: boolean) => void;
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
  /** Sólo en la card del chat: el guardado sin confirmar vive en el mensaje, para que sobreviva a recargar. */
  altaSinConfirmar?: boolean;
  onAltaSinConfirmar?: (sinConfirmar: boolean) => void;
  /** «Cancelar» con un guardado sin confirmar: no se puede decir que no se anotó. */
  onEnDuda?: () => void;
  /** La card que la corrigió hereda la clave de reintento de la primera. */
  idClave?: string;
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
  onNoEncontrado?: (abierto: boolean) => void;
  /**
   * El servidor pudo haber guardado y hay que volver a leer: se cancela después de un resultado
   * incierto, o el resultado incierto llega con el formulario ya cerrado.
   */
  onReleer?: () => void;
  /**
   * Por `id` de gasto, los campos del último pedido de corrección que salió. Lo comparte quien monta
   * varios formularios: así, cerrar y volver a «Corregir» no olvida un pedido sin confirmar.
   */
  enDuda?: Map<number, Set<keyof CambiosGasto>>;
}

/** Se dice al salir del campo: el botón queda deshabilitado y sin esto no se sabría por qué. */
const AVISO_MONTO = 'Revisá el monto: escribilo como 1.500,50.';

type CampoResumen = 'monto' | 'fecha' | 'categoria' | 'descripcion' | 'proveedor' | 'medioPago';

/** Un renglón informativo bajo un dato: no frena guardar. */
function Aviso({ texto, testID, alerta = false }: { texto: string; testID: string; alerta?: boolean }) {
  const tema = useTema();
  return (
    <Text
      testID={testID}
      accessibilityRole={alerta ? 'alert' : undefined}
      style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}
    >
      {texto}
    </Text>
  );
}

/** Una pregunta antes de guardar, en el lugar de los botones. Esperan a que termine de acomodarse. */
function PreguntaEnBotones({
  texto,
  deshabilitado,
  onSi,
  onNo,
  si,
  no,
  testID,
}: {
  texto: string;
  deshabilitado: boolean;
  onSi: () => void;
  onNo: () => void;
  si: { etiqueta: string; testID: string };
  no: { etiqueta: string; testID: string };
  testID: string;
}) {
  const tema = useTema();
  const revelar = useRevelarCampo();
  const caja = useRef<View>(null);
  const [quieta, setQuieta] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setQuieta(true), ACOMODAR_MS);
    return () => clearTimeout(t);
  }, []);
  return (
    <View
      ref={caja}
      testID={testID}
      onLayout={() => caja.current != null && revelar(caja.current)}
      style={{ gap: tema.espacio.md, paddingVertical: tema.espacio.md }}
    >
      <Text accessibilityRole="alert" style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
        {texto}
      </Text>
      <FilaBotones
        botones={[
          { etiqueta: no.etiqueta, onPress: onNo, deshabilitado: !quieta, testID: no.testID },
          {
            etiqueta: si.etiqueta,
            onPress: onSi,
            variante: 'primario',
            deshabilitado: !quieta || deshabilitado,
            testID: si.testID,
          },
        ]}
      />
    </View>
  );
}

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
  enDuda,
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
}: FormularioGastoProps) {
  const tema = useTema();
  // La foto manda `monto` vacío y el total leído aparte: el campo nace con ese total.
  const montoInicial = decimalParaEditar(iniciales?.monto || iniciales?.montoSugerido || '');
  const [monto, setMonto] = useBorrador(mensajeId, 'monto', corrige != null ? decimalParaEditar(corrige.monto) : montoInicial);
  const [categoria, setCategoria] = useBorrador<CategoriaGasto>(mensajeId, 'categoria', corrige?.categoria ?? iniciales?.categoria ?? 'otros');
  const [proveedor, setProveedor] = useBorrador(mensajeId, 'proveedor', corrige?.proveedor ?? iniciales?.proveedor ?? '');
  const [medioPago, setMedioPago] = useBorrador(mensajeId, 'medio_pago', corrige?.medioPago ?? iniciales?.medioPago ?? '');
  const [descripcion, setDescripcion] = useBorrador(mensajeId, 'descripcion', corrige?.descripcion ?? iniciales?.descripcion ?? '');
  const [fecha, setFecha] = useBorrador(mensajeId, 'fecha', corrige?.fecha ?? iniciales?.fecha ?? '');
  // Sólo se manda (y se muestra) la fecha que vino con la propuesta: en el alta a mano la pone el backend.
  const fechaPropuesta = corrige == null && iniciales?.fecha !== undefined;
  const conFecha = corrige != null || fechaPropuesta;
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // IDEM-gasto/BL-V33: misma derivación que `FormularioPresupuesto` — ver el docstring de `mensajeId`.
  const idemKey = useRef(mensajeId != null ? `gasto:${idClave ?? mensajeId}` : generarId());

  // El estado `guardando` llega un redibujo tarde: el candado corta el segundo toque del mismo turno.
  const candado = useRef(false);
  const incierto = useRef(altaSinConfirmar);
  // Alta ya guardada cuya corrección todavía no salió: cancelar no puede decir que no se anotó.
  const yaCreado = useRef<Gasto | null>(null);
  const [dudasPropias] = useState(() => new Map<number, Set<keyof CambiosGasto>>());
  const dudas = enDuda ?? dudasPropias;
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  // Sólo en `resumido`. El monto arranca abierto si no hay uno válido que mostrar.
  const { abiertos, abrir, cerrar } = useCamposAbiertos<CampoResumen>(
    esDecimalPositivo(montoInicial) ? [] : ['monto'],
  );

  // El backend rechaza monto ausente, cero, negativo o no numérico con 400 (medido). Esta condición
  // es la MISMA, no una más estricta: si divergen, la app traba altas que el backend aceptaría.
  // Se avisa y se deja guardar: puede ser un pago ya agendado o un ticket del mes pasado.
  const fechaSinLeer = corrige == null && iniciales?.fechaLeida === false && fecha === iniciales.fecha;
  const avisoFecha = conFecha
    ? [fechaSinLeer ? AVISO_FECHA_NO_LEIDA : null, avisoFechaGasto(fecha, hoyArgentinaISO(Date.now()))]
        .filter(Boolean)
        .join(' ') || null
    : null;
  // El aviso del total leído vale mientras el campo tiene lo que salió de la foto.
  const avisoMonto =
    corrige == null && iniciales?.montoSugerido != null && monto === decimalParaEditar(iniciales.montoSugerido)
      ? avisoMontoLeido(iniciales.montoVisto)
      : null;

  const puedeGuardar = esDecimalPositivo(monto) && !guardando && (!conFecha || fecha !== '');

  // La fecha que trajo la propuesta y nadie cambió se pregunta antes de guardar si es dudosa.
  const [preguntada, setPreguntada] = useState<string | null>(null);
  const confirmada = useRef<string | null>(null);
  const dudaDeFecha = () =>
    fechaPropuesta && fecha === iniciales?.fecha && confirmada.current !== fecha
      ? fechaParaConfirmar(fecha, hoyArgentinaISO(Date.now()))
      : null;
  const pregunta = preguntada === fecha ? dudaDeFecha() : null;
  // El servidor avisó que hay uno parecido.
  const [parecido, setParecido] = useState<string | null>(null);
  // Al irse la pregunta, «Cancelar» queda debajo del dedo: no toma el segundo toque.
  const cerrarPregunta = () => {
    anotarPreguntaCerrada();
    setPreguntada(null);
    setParecido(null);
  };

  function liberar(mensaje: string | null) {
    candado.current = false;
    setGuardando(false);
    setError(mensaje);
  }

  function fallo(motivo: string): Resultado {
    liberar(motivo);
    return { estado: 'fallo', motivo };
  }

  /** Sin respuesta no se sabe si quedó. */
  function sinConfirmar(): Resultado {
    incierto.current = true;
    liberar('No pudimos confirmar si se guardó. Probá de nuevo.');
    return { estado: 'en_duda' };
  }

  /** El servidor dijo que no: la marca se borra sólo si no había una duda de antes. */
  function rechazado() {
    if (!incierto.current) onAltaSinConfirmar?.(false);
  }

  function salirDelMonto() {
    if (normalizarDecimal(monto) !== '' && !esDecimal(monto)) setError(AVISO_MONTO);
    else setError((actual) => (actual === AVISO_MONTO ? null : actual));
  }

  function tocarCancelar() {
    if (!recienCerradaUnaPregunta()) cancelar();
  }

  /** «Cancelar» de la card y «no» escrito o hablado. */
  function cancelar() {
    if (onEnDuda != null && yaCreado.current == null) {
      if (candado.current) {
        setError('Esperá: se está guardando.');
        return;
      }
      if (incierto.current) {
        onEnDuda();
        return;
      }
    }
    if (incierto.current) onReleer?.();
    if (yaCreado.current != null) onCreado(yaCreado.current, true);
    else onCancelar();
  }

  // Foto de lo que había al montar SIN dictado ni foto: lo que ellos trajeron ya cuenta como cambio.
  const [foto] = useState(() =>
    JSON.stringify([
      decimalParaEditar(corrige?.monto ?? ''),
      corrige?.categoria ?? 'otros',
      corrige?.proveedor ?? '',
      corrige?.medioPago ?? '',
      corrige?.descripcion ?? '',
      corrige?.fecha ?? '',
    ]),
  );
  useSinGuardar({
    sucio:
      JSON.stringify([monto, categoria, proveedor, medioPago, descripcion, fecha]) !== foto ||
      // Sin campo propio en el alta: también los trajo el dictado o la foto.
      iniciales?.fecha !== undefined ||
      iniciales?.montoSugerido !== undefined,
    ocupado: guardando,
    // `cancelar` y no `onCancelar`: relee un gasto de resultado incierto.
    alCerrar: cancelar,
  });

  /** Lo escrito, con la forma que compara `cambiosDeGasto`. */
  const escrito = (fechaEscrita: string) =>
    ({ monto, fecha: fechaEscrita, categoria, proveedor, medioPago, descripcion });

  /** Manda la corrección anotando antes sus campos: sin respuesta todavía, ya están en duda. */
  function mandarCorreccion(id: number, cambios: CambiosGasto) {
    dudas.set(id, new Set(Object.keys(cambios) as (keyof CambiosGasto)[]));
    return corregirGasto(id, cambios);
  }

  /**
   * El reintento de un alta devolvió el gasto del primer intento y no es lo que está escrito: se
   * corrige antes de avisar.
   */
  async function corregirAlta(creado: Gasto, cambios: CambiosGasto): Promise<Resultado> {
    yaCreado.current = creado;
    try {
      const res = await mandarCorreccion(creado.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto, vivo.current);
        return { estado: 'guardado' };
      }
      if (res.status === 'no_encontrado') yaCreado.current = null;
      const resultado = fallo(res.status === 'no_disponible'
        ? 'Todavía no se puede corregir gastos en tu copiloto.'
        : 'No pudimos guardar el gasto.');
      if (!vivo.current) onReleer?.();
      return resultado;
    } catch (err) {
      const resultado = esResultadoIncierto(err)
        ? sinConfirmar()
        : fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
      if (!vivo.current) onReleer?.();
      return resultado;
    }
  }

  async function corregir(original: Gasto): Promise<Resultado> {
    const cambios = cambiosDeGasto(original, escrito(fecha), dudas.get(original.id));
    if (Object.keys(cambios).length === 0) {
      onCreado(original, true);
      return { estado: 'guardado' };
    }
    try {
      const res = await mandarCorreccion(original.id, cambios);
      if (res.status === 'ok') {
        onCreado(res.gasto, vivo.current);
        return { estado: 'guardado' };
      }
      if (res.status === 'no_disponible') return fallo('Todavía no se puede corregir gastos en tu copiloto.');
      liberar(null);
      onNoEncontrado?.(vivo.current);
      return { estado: 'fallo', motivo: 'El gasto ya no existe.' };
    } catch (err) {
      if (esResultadoIncierto(err)) {
        const resultado = sinConfirmar();
        if (!vivo.current) onReleer?.();
        return resultado;
      }
      return fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  async function guardar(confirmarDuplicado = false): Promise<Resultado> {
    if (candado.current) return { estado: 'en_curso' };
    if (parecido != null && !confirmarDuplicado) return { estado: 'pregunta', texto: parecido };
    const duda = dudaDeFecha();
    if (duda != null) {
      setPreguntada(fecha);
      return { estado: 'pregunta', texto: duda };
    }
    if (!puedeGuardar) return { estado: 'fallo', motivo: esDecimalPositivo(monto) ? 'Falta la fecha.' : AVISO_MONTO };
    candado.current = true;
    setGuardando(true);
    setError(null);
    if (corrige != null) return corregir(corrige);
    onAltaSinConfirmar?.(true);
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
        ...(fechaPropuesta ? { fecha } : {}),
        ...(iniciales?.montoSugerido !== undefined ? { montoSugerido: iniciales.montoSugerido } : {}),
        idemKey: idemKey.current,
        avisarParecido: true,
        ...(confirmarDuplicado ? { confirmarDuplicado: true } : {}),
      });
      // Después de un alta, «no disponible» puede ser una respuesta que no se entendió: queda en duda.
      if (res.status === 'no_disponible') {
        incierto.current = true;
        liberar('Los gastos todavía no están disponibles en tu copiloto.');
        return { estado: 'en_duda' };
      }
      // Sólo después de un intento sin confirmar: el `repetido` del servidor no alcanza, porque la
      // card del chat repite la clave al remontarse y pisaría lo que ya se corrigió en Gastos.
      if (incierto.current && vivo.current) {
        // Sin campo de fecha (alta a mano) se respeta la del servidor: mandar la vacía sería una corrección mala.
        const escritoAhora = escrito(fechaPropuesta ? fecha : res.gasto.fecha);
        const cambios = cambiosDeGasto(res.gasto, escritoAhora, dudas.get(res.gasto.id));
        if (Object.keys(cambios).length > 0) return corregirAlta(res.gasto, cambios);
      }
      onCreado(res.gasto, vivo.current);
      return { estado: 'guardado' };
    } catch (err) {
      const pregunta = preguntaGastoParecido(err);
      if (pregunta != null) {
        rechazado();
        liberar(null);
        setParecido(pregunta);
        return { estado: 'pregunta', texto: pregunta };
      }
      // Sin respuesta no se sabe si quedó: el detalle del error no puede decir que falló.
      if (esResultadoIncierto(err)) {
        const resultado = sinConfirmar();
        if (!vivo.current) onReleer?.();
        return resultado;
      }
      rechazado();
      // El backend valida a mano justamente para dar un `detail` legible (`"falta monto"`): se muestra tal cual.
      return fallo((err instanceof ApiError && err.detail) || 'No pudimos guardar el gasto.');
    }
  }

  useTarjetaMontada(mensajeId, { guardar: () => guardar(), descartar: cancelar });

  const preguntaDeFecha = (alCambiar?: () => void) =>
    pregunta == null ? null : (
      <PreguntaEnBotones
        testID="gasto-fecha-pregunta"
        texto={pregunta}
        deshabilitado={!puedeGuardar}
        onSi={confirmarFecha}
        onNo={() => {
          cerrarPregunta();
          alCambiar?.();
        }}
        si={{ etiqueta: 'Sí, es esa', testID: 'gasto-fecha-si' }}
        no={{ etiqueta: 'Cambiarla', testID: 'gasto-fecha-cambiarla' }}
      />
    );
  const preguntaDeParecido =
    parecido == null ? null : (
      <PreguntaEnBotones
        testID="gasto-parecido-pregunta"
        texto={parecido}
        deshabilitado={!puedeGuardar}
        onSi={() => {
          cerrarPregunta();
          void guardar(true);
        }}
        onNo={() => {
          cerrarPregunta();
          cancelar();
        }}
        si={{ etiqueta: 'Es otro', testID: 'gasto-parecido-otro' }}
        no={{ etiqueta: 'Es el mismo', testID: 'gasto-parecido-mismo' }}
      />
    );

  function confirmarFecha() {
    confirmada.current = fecha;
    cerrarPregunta();
    void guardar();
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
              conSigno
              etiqueta="Cuánto gastaste"
              valor={monto}
              onChange={setMonto}
              onBlur={() => {
                salirDelMonto();
                // Con un monto que no sirve queda abierto: si no, se cerraría a mitad de la corrección.
                if (esDecimalPositivo(monto)) cerrar('monto');
              }}
              placeholder="Ej.: 15.000,50"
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

          {avisoMonto != null && <Aviso testID="gasto-monto-aviso" texto={avisoMonto} />}

          {corrige == null && origen === 'foto' && iniciales != null && <LoLeidoDelTicket leido={iniciales} />}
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
          {fechaPropuesta &&
            (abiertos.has('fecha') ? (
              <CampoAbierto separado>
                <CampoFecha etiqueta="Fecha" valor={fecha} onChange={setFecha} testID="gasto-fecha" />
              </CampoAbierto>
            ) : (
              <FilaResumen
                separada
                testID="gasto-fecha-cambiar"
                rotulo="Fecha"
                valor={formatearFechaLarga(fecha)}
                onCambiar={() => abrir('fecha')}
              />
            ))}
          {avisoFecha != null && <Aviso testID="gasto-fecha-futura" texto={avisoFecha} alerta />}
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

        {preguntaDeFecha(() => abrir('fecha')) ?? preguntaDeParecido ?? (
          <AccionesResumen
            testID="gasto-acciones"
            testIDGuardar="gasto-guardar"
            testIDCancelar="gasto-cancelar"
            etiquetaGuardar={guardando ? 'Guardando…' : 'Guardar el gasto'}
            deshabilitado={!puedeGuardar}
            onGuardar={() => void guardar()}
            onCancelar={tocarCancelar}
          />
        )}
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
        conSigno
        etiqueta="Cuánto gastaste"
        valor={monto}
        onChange={setMonto}
        onBlur={salirDelMonto}
        placeholder="Ej.: 15.000,50"
        testID="gasto-monto"
      />

      {avisoMonto != null && <Aviso testID="gasto-monto-aviso" texto={avisoMonto} />}

      {corrige == null && origen === 'foto' && iniciales != null && <LoLeidoDelTicket leido={iniciales} />}

      {conFecha && <CampoFecha etiqueta="Fecha" valor={fecha} onChange={setFecha} testID="gasto-fecha" />}
      {avisoFecha != null && <Aviso testID="gasto-fecha-futura" texto={avisoFecha} alerta />}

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

      {preguntaDeFecha() ?? preguntaDeParecido ?? (
        <FilaBotones
          testID="gasto-acciones"
          botones={[
            { etiqueta: 'Cancelar', onPress: tocarCancelar, testID: 'gasto-cancelar' },
            {
              etiqueta: guardando ? 'Guardando…' : corrige != null ? 'Guardar los cambios' : 'Guardar el gasto',
              onPress: () => void guardar(),
              variante: 'primario',
              deshabilitado: !puedeGuardar,
              testID: 'gasto-guardar',
            },
          ]}
        />
      )}
    </View>
  );
}

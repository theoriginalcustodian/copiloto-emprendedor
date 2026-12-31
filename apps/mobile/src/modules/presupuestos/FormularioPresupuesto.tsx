import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import {
  calcularTotalAproximado,
  crearPresupuesto,
  presupuestoVigente,
  esResultadoIncierto,
  sePuedeReemplazar,
  formatearCantidad,
  formatearImporte,
  formatearImporteSinCentavosCero,
  listarConceptos,
  decimalParaEditar,
  esDecimal,
  normalizarDecimal,
  type Concepto,
  type NuevoItemPresupuesto,
  type Presupuesto,
  type SugerenciasPresupuesto,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { useSinGuardar } from '../../navegacion/useSinGuardar';
import {
  CampoSelect,
  CampoTexto,
  FilaBotones,
  type OpcionSelect,
} from '../../theme/glass/campos';
import { anotarBorrador, recienCerradaUnaPregunta, useBorrador, useTarjetaMontada, type Resultado } from '../chat/tarjetasMontadas';
import { generarId } from '../../util/id';
import { PRESS_FADE, pressableStyle } from '../../theme/glass/presion';
import {
  AccionesResumen,
  BotonTexto,
  CampoAbierto,
  CifraResumen,
  DatoTexto,
  DetalleFila,
  EnlaceAgregar,
  EnlaceResumen,
  FilaResumen,
  FranjaDatos,
  FranjaPrincipal,
  ResumenTarjeta,
  useCamposAbiertos,
} from '../../theme/ResumenTarjeta';
import { useTema } from '../../theme/ThemeProvider';
import { elevacion } from '../../theme/BloqueCifra';
import { conAlfa } from '../../theme/glass/conAlfa';

/**
 * `FormularioPresupuesto` — el alta. Y también la corrección, que es la MISMA operación.
 *
 * 🔴 **No hay pantalla de edición, y no es una simplificación: es el contrato.** No existe `PUT` ni
 * `PATCH` — corregir un presupuesto es crear otro con `reemplaza_a` apuntando al anterior. Es append,
 * no mutación, y por eso el reemplazo **consume un número correlativo nuevo**: un presupuesto ya
 * enviado existe afuera del sistema, y dos documentos distintos circulando con el mismo N° 7 serían
 * indistinguibles para el emprendedor y para su cliente.
 *
 * Se le dice al usuario, arriba del formulario, cuando está corrigiendo. Que el número cambie sin
 * aviso sería la clase de sorpresa que hace desconfiar del sistema justo donde hay plata.
 *
 * 🔴 **El total NO se calcula acá.** Lo calcula el backend (`Σ cantidad × precio_unitario`). El
 * "aproximado" que se muestra abajo es una ayuda visual y **está etiquetado como tal**: una segunda
 * aritmética del dinero que se presente como definitiva es exactamente lo que el contrato evita
 * mandando los montos como string. Si difiere del backend, manda el backend.
 */

const OPCIONES_DOC: OpcionSelect[] = [
  { valor: '99', etiqueta: 'Sin identificar' },
  { valor: '96', etiqueta: 'DNI' },
  { valor: '80', etiqueta: 'CUIT' },
];

/** Una fila del formulario. Todo string: es lo que tipea el usuario y lo que viaja al backend. */
interface FilaItem {
  descripcion: string;
  cantidad: string;
  precioUnitario: string;
}

const FILA_VACIA: FilaItem = { descripcion: '', cantidad: '1', precioUnitario: '' };

// BL-D5: el cálculo (multiplicar+sumar+redondear a 2 decimales) vivía acá duplicado línea a línea
// con web — mudado a `packages/core/src/dinero/totalAproximado.ts` (`calcularTotalAproximado`),
// consumido por las dos apps. Ver su docstring para el porqué del bug («$30.000,0000»).

/**
 * Valores de arranque de un presupuesto DICTADO — a diferencia de `corrige`, NO es una corrección
 * (no lleva `reemplazaA`, no muestra "Corregir el N° X") y no exige un `Presupuesto` persistido: es
 * lo que el motor entendió, con la MISMA forma laxa que el resto de las cards `*Propuesto` (todo
 * opcional, se completa/corrige acá antes de guardar). `items` llega editable fila por fila porque el
 * error de transcripción más caro de un presupuesto vive justo ahí — el monto de cada línea.
 */
export interface ValoresInicialesPresupuesto {
  concepto?: string;
  receptor?: {
    nombre?: string;
    docTipo?: number | null;
    docNro?: string | null;
    contacto?: string | null;
  };
  items?: readonly FilaItem[];
}

export interface FormularioPresupuestoProps {
  /** Si viene, el formulario arranca con sus datos y el alta lleva `reemplazaA` — es una corrección. */
  corrige?: Presupuesto | null;
  /** Si viene (y `corrige` no), el formulario arranca con lo dictado — ver `ValoresInicialesPresupuesto`. */
  iniciales?: ValoresInicialesPresupuesto | null;
  onCreado: (presupuesto: Presupuesto, sugerencias: SugerenciasPresupuesto | null) => void;
  onCancelar: () => void;
  /** La card del chat descarta algo que nunca se guardó; en el alta manual, «Cancelar» cierra el formulario. */
  etiquetaCancelar?: string;
  /**
   * El `id` del `ChatMessage` que trae la card que envuelve este formulario (BL-V32/K-01 ampliado). Si
   * viene, la `idem_key` se DERIVA de él en vez de nacer con el montaje — así sobrevive a un remount de
   * la card (scroll, recarga del hilo, reabrir la app) y el backend puede dedupear aunque el guard
   * cross-remount de `TarjetaPresupuestoPropuesto` (best-effort) falle abierto. Sin `mensajeId` (alta
   * manual desde `PantallaPresupuestos`, sin card) se mantiene una clave por instancia, como antes.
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
   * La card del chat (Martin 14/11): el MISMO formulario presentado como resumen —el total, una fila por dato
   * y una por ítem, cada una con «Cambiar», y lo opcional vacío detrás de «Agregar…»—. Ver
   * `theme/ResumenTarjeta`. Es presentación: el estado, la validación y el guardado son los de siempre.
   */
  resumido?: boolean;
  testID?: string;
}

type CampoResumen = 'concepto' | 'nombre' | 'doc' | 'contacto';

/** El primer ítem con algo tipeado que no es un número. Vacío no es error: vale `1` y `0`. */
function avisoDeItems(items: readonly FilaItem[]): string | null {
  const mal = (v: string) => normalizarDecimal(v) !== '' && !esDecimal(v);
  for (const it of items) {
    const nombre = it.descripcion.trim();
    if (nombre === '') continue;
    if (mal(it.cantidad)) return `Revisá la cantidad de «${nombre}»: escribila como 1.500,50.`;
    if (mal(it.precioUnitario)) return `Revisá el precio de «${nombre}»: escribilo como 1.500,50.`;
  }
  return null;
}

export function FormularioPresupuesto({
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
  corrige = null,
  iniciales = null,
  onCreado,
  onCancelar,
  etiquetaCancelar = 'Cancelar',
  mensajeId,
  resumido = false,
  testID = 'formulario-presupuesto',
}: FormularioPresupuestoProps) {
  const tema = useTema();
  const [concepto, setConcepto] = useBorrador(mensajeId, 'concepto', corrige?.concepto ?? iniciales?.concepto ?? '');
  const [nombre, setNombre] = useBorrador(mensajeId, 'nombre_texto', corrige?.receptor.nombre ?? iniciales?.receptor?.nombre ?? '');
  const [docTipo, setDocTipo] = useBorrador(mensajeId, 'doc_tipo_texto',
    String(corrige?.receptor.docTipo ?? iniciales?.receptor?.docTipo ?? 99),
  );
  const [docNro, setDocNro] = useBorrador(mensajeId, 'doc_nro_texto', corrige?.receptor.docNro ?? iniciales?.receptor?.docNro ?? '');
  const [contacto, setContacto] = useBorrador(mensajeId, 'contacto_texto', corrige?.receptor.contacto ?? iniciales?.receptor?.contacto ?? '');
  const [items, setItems] = useBorrador<FilaItem[]>(mensajeId, 'filas', (() => {
    if (corrige != null && corrige.items.length > 0) {
      return corrige.items.map((i) => ({
        descripcion: i.descripcion,
        cantidad: decimalParaEditar(i.cantidad),
        precioUnitario: decimalParaEditar(i.precioUnitario),
      }));
    }
    if (iniciales?.items != null && iniciales.items.length > 0) {
      return iniciales.items.map((i) => ({
        ...i,
        cantidad: decimalParaEditar(i.cantidad),
        precioUnitario: decimalParaEditar(i.precioUnitario),
      }));
    }
    return [{ ...FILA_VACIA }];
  })());
  const [enviando, setEnviando] = useState(false);
  const enviandoRef = useRef(false);
  // K-01 ampliado (IDEM/BL-V32): si viene `mensajeId` (la card sobrevive a un remount), la clave se
  // DERIVA de él — misma card, misma clave, siempre — así el backend dedupea aunque el guard
  // cross-remount de la card (best-effort, ver TarjetaPresupuestoPropuesto.tsx) falle abierto. Sin
  // `mensajeId` (alta manual sin card) se mantiene una clave por instancia, como antes.
  const idemKey = useRef(mensajeId != null ? `presupuesto:${idClave ?? mensajeId}` : generarId());
  const [error, setError] = useState<string | null>(null);
  /**
   * E1.111 — tras un resultado incierto el reintento lleva la misma clave y el servidor devuelve el
   * presupuesto del primer intento sin compararlo: si no es lo escrito, se reemplaza.
   */
  const incierto = useRef(altaSinConfirmar);
  /** Lo que se mandó con la clave de hoy: si siempre fue lo mismo, no hay nada que comparar. */
  const mandados = useRef(new Set<string>());
  /** A quién reemplaza el alta. Cambia junto con la clave y los dos quedan fijos para los reintentos. */
  const reemplaza = useRef(corrige?.id);
  /** El que ya está guardado y todavía no es lo escrito. */
  const yaCreado = useRef<{ presupuesto: Presupuesto; sugerencias: SugerenciasPresupuesto | null } | null>(null);
  const sinConfirmar = useRef(false);
  /** Quedó el del primer intento y no se puede reemplazar: se avisa antes de abrirlo. */
  const [sinReemplazar, setSinReemplazar] = useState<Presupuesto | null>(null);
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  /** Cancelar cuando ya se sabe que quedó guardado avisa lo que quedó. */
  async function cancelar() {
    const creado = yaCreado.current;
    if (creado == null) {
      if (onEnDuda != null && enviandoRef.current) {
        setError('Esperá: se está guardando.');
        return;
      }
      if (onEnDuda != null && incierto.current) {
        onEnDuda();
        return;
      }
      onCancelar();
      return;
    }
    // Con un reemplazo sin confirmar, el que se sabía guardado puede ya no ser el vigente.
    if (!sinConfirmar.current) {
      onCreado(creado.presupuesto, creado.sugerencias);
      return;
    }
    if (enviandoRef.current) return;
    enviandoRef.current = true;
    const vigente = await presupuestoVigente(creado.presupuesto.id);
    enviandoRef.current = false;
    if (vigente !== undefined) {
      onCreado(vigente, vigente.id === creado.presupuesto.id ? creado.sugerencias : null);
      return;
    }
    // La card deja escrito lo que se le avise; la pantalla sólo vuelve a la lista.
    if (mensajeId == null) {
      if (vivo.current) onCancelar();
      return;
    }
    setError('No pudimos confirmar qué quedó guardado. Probá de nuevo.');
  }

  /**
   * El catálogo de lo que vende, para armar el presupuesto **eligiendo** en vez de tipear lo mismo
   * cada vez (contrato §3).
   *
   * 🔴 **Es un ACELERADOR, no un requisito, y por eso su ausencia es invisible.** Si el catálogo está
   * vacío, no está desplegado o falla, acá no se muestra nada: ni un error, ni un vacío explicado. El
   * formulario tiene que seguir funcionando **exactamente igual** que antes — el backend acepta un
   * presupuesto sin ítems del catálogo, y cualquier cosa que sugiera lo contrario sería validación de
   * más disfrazada de ayuda. [[validacion-de-mas-en-la-ui-enmascara-bugs]]
   *
   * 🔴 **Pide los ACTIVOS (el default), al revés que el ABM de Ajustes.** Ofrecer un trabajo que el
   * emprendedor retiró es peor que no ofrecerlo: lo pondría en un presupuesto que ya decidió no
   * vender. Son dos consumidores del mismo endpoint con necesidades opuestas.
   */
  const [conceptos, setConceptos] = useState<readonly Concepto[]>([]);
  // Sólo en `resumido`. Los dos obligatorios arrancan abiertos si no vinieron.
  const { abiertos, abrir, cerrar } = useCamposAbiertos<CampoResumen>([
    ...((corrige?.concepto ?? iniciales?.concepto ?? '').trim() === '' ? (['concepto'] as const) : []),
    ...((corrige?.receptor.nombre ?? iniciales?.receptor?.nombre ?? '').trim() === '' ? (['nombre'] as const) : []),
  ]);
  /** Los ítems abiertos, por índice. Quitar un ítem corre los índices, así que ahí se vacía. */
  const [itemsAbiertos, setItemsAbiertos] = useState<ReadonlySet<number>>(() => new Set());

  const firma = (textos: string[], filas: readonly FilaItem[]) =>
    JSON.stringify([textos, filas.map((i) => [i.descripcion, i.cantidad, i.precioUnitario])]);
  // Foto de lo que había al montar SIN dictado: lo que trajo el dictado ya cuenta como cambio.
  const [foto] = useState(() =>
    firma(
      [
        corrige?.concepto ?? '',
        corrige?.receptor.nombre ?? '',
        String(corrige?.receptor.docTipo ?? 99),
        corrige?.receptor.docNro ?? '',
        corrige?.receptor.contacto ?? '',
      ],
      corrige != null && corrige.items.length > 0
        ? corrige.items.map((i) => ({
            descripcion: i.descripcion,
            cantidad: decimalParaEditar(i.cantidad),
            precioUnitario: decimalParaEditar(i.precioUnitario),
          }))
        : [FILA_VACIA],
    ),
  );
  useSinGuardar({
    sucio: firma([concepto, nombre, docTipo, docNro, contacto], items) !== foto,
    ocupado: enviando,
    alCerrar: () => void cancelar(),
  });

  useEffect(() => {
    let vivo = true;
    void listarConceptos()
      .then((res) => {
        if (vivo && res.status === 'ok') setConceptos(res.conceptos);
      })
      .catch(() => {
        // Silencio deliberado: ver el docstring de `conceptos`.
      });
    return () => {
      vivo = false;
    };
  }, []);

  /**
   * Meter un concepto del catálogo como ítem.
   *
   * Rellena la última fila si está vacía, y si no agrega una — para que tocar tres conceptos seguidos
   * deje tres líneas y no pise la anterior.
   *
   * 🔴 **El precio entra como valor INICIAL y queda editable.** Es de *referencia*: el trabajo de hoy
   * puede salir otro precio, y el presupuesto **congela el suyo** al emitirse. Bloquearlo obligaría a
   * editar el catálogo para cotizar distinto una vez.
   */
  function agregarDelCatalogo(c: Concepto) {
    const fila: FilaItem = {
      descripcion: c.nombre,
      cantidad: '1',
      // Sin precio de referencia queda VACÍO, no en "0": un cero es un precio, y un presupuesto que
      // sale en cero por un default es un documento que se manda mal sin que nadie lo note.
      precioUnitario: decimalParaEditar(c.precioReferencia ?? ''),
    };
    setItems((prev) => {
      const ultima = prev[prev.length - 1];
      const ultimaVacia =
        ultima != null && ultima.descripcion.trim() === '' && ultima.precioUnitario.trim() === '';
      return ultimaVacia ? [...prev.slice(0, -1), fila] : [...prev, fila];
    });
  }

  function actualizarItem(indice: number, campo: keyof FilaItem, valor: string) {
    setItems((prev) => prev.map((it, i) => (i === indice ? { ...it, [campo]: valor } : it)));
  }

  function agregarFila() {
    setItems((prev) => [...prev, { ...FILA_VACIA }]);
  }

  function quitarFila(indice: number) {
    // Nunca se queda sin filas: un formulario de presupuesto sin ninguna línea no tiene qué mostrar
    // ni qué enviar, y el backend lo rechazaría con un 400 que el usuario no puede accionar.
    setItems((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== indice)));
    setItemsAbiertos(new Set());
  }

  const itemsValidos: NuevoItemPresupuesto[] = items
    .filter((it) => it.descripcion.trim() !== '')
    .map((it) => ({
      descripcion: it.descripcion.trim(),
      cantidad: normalizarDecimal(it.cantidad) || '1',
      precioUnitario: normalizarDecimal(it.precioUnitario) || '0',
    }));

  /**
   * 🔴 **Exige exactamente lo que el backend exige, ni un campo más.** Pedir de más acá traba el caso
   * legítimo Y esconde bugs de las dos capas: el formulario nunca llega a mandar el body que el
   * backend rechazaría, así que un desacuerdo entre ambos no da síntoma hasta que alguien pega por
   * HTTP. El contrato pide `concepto`, `receptor.nombre` y ≥1 ítem — eso, y nada más.
   */
  const puedeGuardar = concepto.trim() !== '' && nombre.trim() !== '' && itemsValidos.length > 0;

  async function guardar(): Promise<Resultado> {
    // Guard SÍNCRONO: `enviando` (estado) recién se actualiza en el próximo render, así que dos toques
    // rápidos pasaban los dos. La ref lo cierra en el mismo tick; `idemKey` cubre el reintento de red.
    if (enviandoRef.current) return { estado: 'en_curso' };
    if (sinReemplazar != null) {
      void cancelar();
      return { estado: 'guardado' };
    }
    const fallo = (motivo: string): Resultado => {
      setError(motivo);
      return { estado: 'fallo', motivo };
    };
    if (!puedeGuardar) return fallo('Falta completar el concepto, el cliente o un ítem.');
    const aviso = avisoDeItems(items);
    if (aviso != null) {
      return fallo(aviso);
    }
    enviandoRef.current = true;
    setEnviando(true);
    setError(null);
    onAltaSinConfirmar?.(true);
    const pedido = {
      concepto: concepto.trim(),
      receptor: {
        nombre: nombre.trim(),
        docTipo: Number(docTipo),
        docNro: docNro.trim(),
        contacto: contacto.trim(),
      },
      items: itemsValidos,
    };
    const mandar = async () => {
      const contenido = JSON.stringify(pedido);
      const yaEstaba = mandados.current.has(contenido);
      mandados.current.add(contenido);
      try {
        return await crearPresupuesto({
          ...pedido,
          ...(reemplaza.current !== undefined ? { reemplazaA: reemplaza.current } : {}),
          idemKey: idemKey.current,
        });
      } catch (e) {
        // Lo que el servidor rechazó no se guardó. Si un intento igual quedó en duda, se conserva.
        if (!yaEstaba && !esResultadoIncierto(e)) mandados.current.delete(contenido);
        throw e;
      }
    };
    try {
      let res = await mandar();
      // Con el formulario cerrado no se escribe: quien escucha relee.
      if (
        res.status === 'ok' &&
        incierto.current &&
        vivo.current &&
        // El servidor devolvió la fila de un intento anterior y con esta clave salió algo distinto de lo
        // escrito ahora. No se compara la respuesta: el servidor recorta los decimales.
        res.repetido === true &&
        mandados.current.size > 1
      ) {
        yaCreado.current = { presupuesto: res.presupuesto, sugerencias: res.sugerencias ?? null };
        sinConfirmar.current = false;
        if (!sePuedeReemplazar(res.presupuesto)) {
          setSinReemplazar(res.presupuesto);
          setError(
            `Quedó guardado lo del primer intento, como N° ${res.presupuesto.numero}, y no lo que está escrito ahora. ` +
              'No lo reemplazamos porque ya cambió de estado o tiene factura.',
          );
          return { estado: 'fallo', motivo: 'Quedó guardado el primer intento: mirá la tarjeta.' };
        }
        reemplaza.current = res.presupuesto.id;
        idemKey.current = generarId();
        mandados.current.clear();
        sinConfirmar.current = true;
        try {
          res = await mandar();
        } catch (e) {
          if (!esResultadoIncierto(e)) sinConfirmar.current = false;
          throw e;
        }
      }
      if (res.status === 'no_disponible') {
        setError('Los presupuestos todavía no están disponibles en tu copiloto.');
        // Después de un alta puede ser una respuesta que no se entendió: queda en duda.
        incierto.current = true;
        return { estado: 'en_duda' };
      }
      onCreado(res.presupuesto, res.sugerencias ?? null);
      return { estado: 'guardado' };
    } catch (e) {
      if (esResultadoIncierto(e)) {
        incierto.current = true;
        setError(textoDeFalloAlGuardar(e));
        return { estado: 'en_duda' };
      }
      // El servidor dijo que no: la marca se borra sólo si no había una duda de antes.
      if (!incierto.current) onAltaSinConfirmar?.(false);
      return fallo(textoDeFalloAlGuardar(e) ?? '');
    } finally {
      enviandoRef.current = false;
      setEnviando(false);
    }
  }

  useTarjetaMontada(mensajeId, { guardar, descartar: () => void cancelar() });
  const tocarCancelar = () => {
    if (!recienCerradaUnaPregunta()) void cancelar();
  };
  useEffect(() => {
    anotarBorrador(mensajeId, {
      receptor: { nombre, doc_tipo: Number(docTipo), doc_nro: docNro, contacto },
      items: items.map((i) => ({ descripcion: i.descripcion, cantidad: i.cantidad, precio_unitario: i.precioUnitario })),
    });
  }, [mensajeId, nombre, docTipo, docNro, contacto, items]);

  const aproximado = calcularTotalAproximado(items);

  // El documento son dos controles: van juntos en el formulario abierto y en el resumen.
  const documento = (
    <>
      <CampoSelect
        testID={`${testID}-doc-tipo`}
        etiqueta="Tipo de documento"
        opciones={OPCIONES_DOC}
        valor={docTipo}
        onChange={setDocTipo}
      />
      {/* Sin documento no se puede pedir número — y "Sin identificar" es el default, así que el campo
          no aparece salvo que el usuario elija DNI o CUIT. */}
      {docTipo !== '99' && (
        <CampoTexto
          testID={`${testID}-doc-nro`}
          etiqueta="Número de documento"
          valor={docNro}
          onChange={setDocNro}
          keyboardType="number-pad"
        />
      )}
    </>
  );

  const catalogo = (
    <>
      {/* La tira del catálogo. NO se dibuja si no hay conceptos: un renglón que diga "no tenés nada
          en tu lista" convertiría una función opcional en una carencia. */}
      {conceptos.length > 0 && (
        <View testID={`${testID}-catalogo`} style={styles.catalogo}>
          <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
            Tocá un trabajo de tu lista para sumarlo:
          </Text>
          <View style={styles.chips}>
            {conceptos.map((c) => (
              <Pressable
                key={c.id}
                testID={`${testID}-catalogo-${c.id}`}
                onPress={() => agregarDelCatalogo(c)}
                accessibilityRole="button"
                accessibilityLabel={`Agregar ${c.nombre} al presupuesto`}
                // Pastilla blanca sin borde: siete contornos terracota juntos pesaban más que el formulario.
                style={pressableStyle([styles.chip, elevacion(tema.color.sombra), { backgroundColor: tema.color.superficie }], PRESS_FADE)}
              >
                <Text style={{ color: tema.color.texto, fontSize: tema.tipo.chico, fontFamily: tema.fuente.uiMedium }}>
                  <Text style={{ color: tema.color.acentoTinta, fontFamily: tema.fuente.uiSemibold }}>+ </Text>
                  {c.nombre}
                  {c.precioReferencia != null ? ` · ${formatearImporte(c.precioReferencia)}` : ''}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      )}
    </>
  );

  /** Los campos de un ítem. Los mismos en las dos presentaciones. */
  function editorItem(i: number, it: FilaItem) {
    return (
      <View style={styles.item}>
            <CampoTexto
              testID={`${testID}-item-${i}-descripcion`}
              etiqueta="Descripción"
              valor={it.descripcion}
              onChange={(v) => actualizarItem(i, 'descripcion', v)}
              placeholder="Mano de obra"
            />
            <View style={styles.filaNumeros}>
              <View style={styles.mitad}>
                <CampoTexto
                  testID={`${testID}-item-${i}-cantidad`}
                  etiqueta="Cantidad"
                  valor={it.cantidad}
                  onChange={(v) => actualizarItem(i, 'cantidad', v)}
                  keyboardType="decimal-pad"
                />
              </View>
              <View style={styles.mitad}>
                <CampoTexto
                  testID={`${testID}-item-${i}-precio`}
                  etiqueta="Precio unitario"
                  valor={it.precioUnitario}
                  onChange={(v) => actualizarItem(i, 'precioUnitario', v)}
                  keyboardType="decimal-pad"
                  placeholder="1500,50"
                />
              </View>
            </View>
            {items.length > 1 && (
              <Pressable
                testID={`${testID}-item-${i}-quitar`}
                onPress={() => quitarFila(i)}
                hitSlop={8}
                style={pressableStyle(styles.quitar, PRESS_FADE)}
              >
                <Text style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>Quitar ítem</Text>
              </Pressable>
            )}
          </View>
    );
  }

  if (resumido) {
    const docCompleto = docTipo !== '99' && docNro.trim() !== '';
    const docAbierto = abiertos.has('doc') || (docTipo !== '99' && docNro.trim() === '');
    const docVisible = docAbierto || docCompleto;
    const contactoVisible = contacto.trim() !== '' || abiertos.has('contacto');
    const etiquetaDoc = OPCIONES_DOC.find((o) => o.valor === docTipo)?.etiqueta ?? '';
    const ocultos: { campo: CampoResumen; nombre: string }[] = [
      ...(docVisible ? [] : [{ campo: 'doc' as const, nombre: 'documento' }]),
      ...(contactoVisible ? [] : [{ campo: 'contacto' as const, nombre: 'contacto' }]),
    ];
    const itemAbierto = (i: number, it: FilaItem) => itemsAbiertos.has(i) || it.descripcion.trim() === '';
    const algunItemAbierto = items.some((it, i) => itemAbierto(i, it));

    return (
      <ResumenTarjeta testID={testID}>
        {aproximado != null && (
          <FranjaPrincipal>
            {/* Sin «Cambiar»: el total no se tipea, sale de los ítems. */}
            <CifraResumen
              testID={`${testID}-total`}
              testIDTexto={`${testID}-total-cifra`}
              nombre="Total aproximado"
              texto={formatearImporteSinCentavosCero(aproximado)}
            />
            {/* 🔴 "aproximado" en el texto, no decorativo: el total definitivo lo calcula el backend. */}
            <DetalleFila testID={`${testID}-total-aproximado`}>
              Total aproximado — el definitivo lo calcula el sistema al guardar.
            </DetalleFila>
          </FranjaPrincipal>
        )}

        <FranjaDatos>
          <DatoTexto
            abierto={abiertos.has('concepto') || concepto.trim() === ''}
            rotulo="Concepto"
            etiqueta="Concepto"
            valor={concepto}
            onChange={setConcepto}
            onAbrir={() => abrir('concepto')}
            onCerrar={() => cerrar('concepto')}
            placeholder="Instalación eléctrica"
            maxLength={120}
            testID={`${testID}-concepto`}
          />
          <DatoTexto
            separado
            abierto={abiertos.has('nombre') || nombre.trim() === ''}
            rotulo="Cliente"
            etiqueta="Cliente"
            valor={nombre}
            onChange={setNombre}
            onAbrir={() => abrir('nombre')}
            onCerrar={() => cerrar('nombre')}
            placeholder="Juan Pérez"
            testID={`${testID}-nombre`}
          />
          {docAbierto && <CampoAbierto separado>{documento}</CampoAbierto>}
          {!docAbierto && docCompleto && (
            <FilaResumen
              separada
              testID={`${testID}-doc-cambiar`}
              rotulo="Documento"
              valor={`${etiquetaDoc} ${docNro.trim()}`}
              onCambiar={() => abrir('doc')}
            />
          )}
          <DatoTexto
            separado
            abierto={abiertos.has('contacto')}
            rotulo="Contacto"
            etiqueta="Contacto (mail o teléfono)"
            valor={contacto}
            onChange={setContacto}
            onAbrir={() => abrir('contacto')}
            onCerrar={() => cerrar('contacto')}
            placeholder="juan@mail.com"
            autoCapitalize="none"
            testID={`${testID}-contacto`}
          />

          {items.map((it, i) =>
            itemAbierto(i, it) ? (
              <CampoAbierto key={i} separado>
                <View testID={`${testID}-item-${i}`}>{editorItem(i, it)}</View>
                {/* Un ítem tiene tres campos: «al salir del campo» no sirve para cerrarlo, hace falta decirlo. */}
                {it.descripcion.trim() !== '' && (
                  <View style={styles.listo}>
                    <BotonTexto
                      testID={`${testID}-item-${i}-listo`}
                      etiqueta="Listo"
                      onPress={() =>
                        setItemsAbiertos((a) => {
                          const n = new Set(a);
                          n.delete(i);
                          return n;
                        })
                      }
                    />
                  </View>
                )}
              </CampoAbierto>
            ) : (
              <FilaResumen
                key={i}
                separada
                testID={`${testID}-item-${i}-cambiar`}
                rotulo={`Ítem ${i + 1}`}
                valor={it.descripcion}
                onCambiar={() => setItemsAbiertos((a) => new Set([...a, i]))}
              >
                <DetalleFila>
                  {formatearCantidad(normalizarDecimal(it.cantidad) || '1')} ×{' '}
                  {formatearImporteSinCentavosCero(normalizarDecimal(it.precioUnitario) || '0')}
                </DetalleFila>
              </FilaResumen>
            ),
          )}
        </FranjaDatos>

        {/* La tira «De tu lista» sólo mientras se está armando un ítem: cerrada, ocupaba lugar sin que nadie la pidiera. */}
        {algunItemAbierto && conceptos.length > 0 && <View style={styles.catalogoResumen}>{catalogo}</View>}

        <EnlaceResumen testID={`${testID}-agregar-item`} texto="Agregar ítem" onPress={agregarFila} />
        <EnlaceAgregar
          testID={`${testID}-mas-datos`}
          nombres={ocultos.map((o) => o.nombre)}
          onPress={() => abrir(...ocultos.map((o) => o.campo))}
        />

        {error != null && (
          <Text testID={`${testID}-error`} style={{ color: tema.color.peligro, fontSize: tema.tipo.base, paddingBottom: 12 }}>
            {error}
          </Text>
        )}

        <AccionesResumen
          testID={`${testID}-botones`}
          testIDGuardar={`${testID}-guardar`}
          testIDCancelar={`${testID}-cancelar`}
          etiquetaGuardar={sinReemplazar != null ? `Ver el N° ${sinReemplazar.numero}` : enviando ? 'Guardando…' : 'Guardar el presupuesto'}
          deshabilitado={(!puedeGuardar && sinReemplazar == null) || enviando}
          onGuardar={() => void guardar()}
          onCancelar={tocarCancelar}
          etiquetaCancelar={etiquetaCancelar}
        />
      </ResumenTarjeta>
    );
  }

  return (
    <View testID={testID} style={{ gap: tema.espacio.md }}>
      <Text accessibilityRole="header" style={{ color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: 22, lineHeight: 28 }}>
        {corrige != null ? `Corregir el N° ${corrige.numero}` : 'Nuevo presupuesto'}
      </Text>

      {corrige != null && (
        <Text testID={`${testID}-aviso-correccion`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
          Se va a crear un presupuesto nuevo con número propio que reemplaza al N° {corrige.numero}. El
          anterior queda en el historial — así, si ya se lo mandaste a tu cliente, los dos documentos
          siguen siendo distinguibles.
        </Text>
      )}

      <CampoTexto
        testID={`${testID}-concepto`}
        etiqueta="Concepto"
        valor={concepto}
        onChange={setConcepto}
        placeholder="Instalación eléctrica"
        maxLength={120}
      />
      <Text accessibilityRole="header" style={[styles.subtitulo, { color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }]}>
        Para quién
      </Text>
      <CampoTexto
        testID={`${testID}-nombre`}
        etiqueta="Cliente"
        valor={nombre}
        onChange={setNombre}
        placeholder="Juan Pérez"
      />
      {documento}
      <CampoTexto
        testID={`${testID}-contacto`}
        etiqueta="Contacto (mail o teléfono)"
        valor={contacto}
        onChange={setContacto}
        placeholder="juan@mail.com"
        autoCapitalize="none"
      />

      {/* Rediseño (Martin 16/11): el formulario en dos partes con título —para quién y qué incluye—, en vez de
          una tira de campos con «ÍTEMS» en letra de máquina a mitad de camino. */}
      <Text accessibilityRole="header" style={[styles.subtitulo, { color: tema.color.texto, fontFamily: tema.fuente.display, fontSize: tema.tipo.grande }]}>
        Qué incluye
      </Text>

      {catalogo}

      {items.map((it, i) => (
        <View key={i} testID={`${testID}-item-${i}`} style={[styles.cajaItem, { backgroundColor: conAlfa(tema.color.texto, 0.05) }]}>
          {editorItem(i, it)}
        </View>
      ))}

      <FilaBotones
        compacto
        testID={`${testID}-agregar-botones`}
        botones={[{ etiqueta: 'Agregar ítem', onPress: agregarFila, testID: `${testID}-agregar-item` }]}
      />

      {/* 🔴 "aproximado" en el texto, no decorativo: el total definitivo lo calcula el backend. */}
      {aproximado != null && (
        <Text testID={`${testID}-total-aproximado`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
          Total aproximado: {formatearImporteSinCentavosCero(aproximado)} — el definitivo lo calcula el sistema al
          guardar.
        </Text>
      )}

      {error != null && (
        <Text testID={`${testID}-error`} style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
          {error}
        </Text>
      )}

      <FilaBotones
        testID={`${testID}-botones`}
        botones={[
          {
            etiqueta: sinReemplazar != null ? `Ver el N° ${sinReemplazar.numero}` : enviando ? 'Guardando…' : 'Guardar el presupuesto',
            onPress: () => void guardar(),
            variante: 'primario',
            deshabilitado: (!puedeGuardar && sinReemplazar == null) || enviando,
            testID: `${testID}-guardar`,
          },
          { etiqueta: etiquetaCancelar, onPress: tocarCancelar, testID: `${testID}-cancelar` },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  catalogo: { gap: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  subtitulo: { marginTop: 12 },
  cajaItem: { borderRadius: 22, padding: 14 },
  item: { flex: 1, gap: 8 },
  filaNumeros: { flexDirection: 'row', gap: 8 },
  mitad: { flex: 1 },
  quitar: { alignSelf: 'flex-start' },
  listo: { alignItems: 'flex-start' },
  catalogoResumen: { paddingBottom: 12 },
});

/**
 * `FormularioIngreso` — anotar que entró plata.
 *
 * 🔴 **Lo único obligatorio es el monto, y no es una comodidad: es la función.** Un formulario que
 * exige medio de pago y cliente para anotar que te pagaron es lo que hace que el emprendedor **deje
 * de anotar** — y la caja vuelve a mentir, que es el problema entero que Ingresos viene a resolver. El
 * backend acepta `{monto}` solo; exigir más acá sería validación de más, que además esconde bugs de
 * las dos capas. [[validacion-de-mas-en-la-ui-enmascara-bugs]]
 *
 * 🔴 **Lo que faltó se avisa DESPUÉS de guardar; el duplicado se pregunta ANTES.** No es una
 * inconsistencia: un dato que falta **se ve** y se completa cuando aparezca; un ingreso de más
 * **infla la caja y no se ve nunca**. Por eso el aviso de `falta` aparece con el ingreso ya guardado y
 * la pregunta del duplicado corta el guardado.
 *
 * 🔴 **Completar usa `PATCH` sobre el MISMO ingreso.** Si contestar el aviso creara un registro nuevo,
 * el aviso duplicaría la caja — exactamente el daño que se quiere evitar.
 */
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';


import {
  completarIngreso,
  diferenciasDeIngreso,
  esResultadoIncierto,
  type CambiosIngreso,
  esDecimalPositivo,
  formatearFechaCorta,
  formatearImporte,
  decimalParaEditar,
  esDecimal,
  normalizarDecimal,
  registrarIngreso,
  releerIngreso,
  type FaltanteIngreso,
  type Ingreso,
  type OrigenIngreso,
  textoDeFalloAlGuardar,
} from '@copiloto/core';

import { useSalidaCuidada, useSinGuardar } from '../../navegacion/useSinGuardar';
import { CampoTexto, FilaBotones } from '../../theme/glass/campos';
import {
  AccionesResumen,
  CifraResumen,
  DatoTexto,
  EnlaceAgregar,
  FranjaDatos,
  FranjaPrincipal,
  ResumenTarjeta,
  useCamposAbiertos,
} from '../../theme/ResumenTarjeta';
import { useTema } from '../../theme/ThemeProvider';
import { recienCerradaUnaPregunta, useBorrador, useTarjetaMontada, type Resultado } from '../chat/tarjetasMontadas';
import { generarId } from '../../util/id';

/** Cómo se le pide cada dato que faltó, en el idioma del emprendedor. */
const COMO_SE_PIDE: Record<FaltanteIngreso, string> = {
  cliente: 'de quién',
  medio: 'cómo te pagaron',
  concepto: 'por qué trabajo',
};

/**
 * Valores de arranque de un ingreso DICTADO — mismo criterio que `ValoresInicialesGasto`
 * (`FormularioGasto.tsx`): todos opcionales, y sólo `monto` importa para poder guardar. Sin esto no
 * hay card de voz posible para Ingresos, sólo el alta manual.
 */
export interface ValoresInicialesIngreso {
  monto?: string;
  cliente?: string;
  medio?: string;
  concepto?: string;
  /** 🔴 Silencioso: viaja al guardar pero NO tiene campo propio en este formulario — mismo criterio
   *  que `ValoresInicialesGasto.fecha`. El motor ya resolvió lo que se dictó («ayer», «el lunes»);
   *  omitirlo haría que el backend ponga "hoy" y un ingreso dictado como "lo de ayer" quedara mal. */
  fecha?: string;
}

export interface FormularioIngresoProps {
  iniciales?: ValoresInicialesIngreso;
  /**
   * `undefined` = alta manual (`PantallaIngresos`, sin cambios) — el backend sigue asumiendo `'manual'`
   * en su ausencia. La card dictada (`TarjetaIngresoPropuesto`) manda `'voz'` explícito — ver el
   * docstring de `RegistrarIngresoRequest.origen`.
   */
  origen?: OrigenIngreso;
  onGuardado: (ingreso: Ingreso) => void;
  onCancelar: () => void;
  /**
   * Botón "Así está bien" del aviso post-guardado (`${testID}-listo`) — se pisa APARTE de
   * `onCancelar` porque, a diferencia de éste, se dispara con el ingreso YA guardado (sólo declina
   * completar los datos opcionales). Tratarlo como cancelar es el bug real encontrado en vivo contra
   * prod (2026-08-12, primero en la card web equivalente — mismo componente, mismo botón): un caller
   * con estado terminal propio (`TarjetaIngresoPropuesto`) mostraba "No lo anotamos" sobre un ingreso
   * que sí estaba en la base. Opcional: sin proveerlo cae a `onCancelar`, que es lo que ya hacía
   * `PantallaIngresos` (ahí "así está bien" y "cancelar" llevan al mismo lugar, así que el default
   * preserva su comportamiento).
   */
  onListo?: () => void;
  /**
   * El `id` del `ChatMessage` que trae la card que envuelve este formulario (IDEMINGCLI, mismo
   * mecanismo que `mensajeId` de `FormularioGasto`). Si viene, la `idemKey` se DERIVA de él en vez de
   * nacer con el montaje: sobrevive a un remount de la card (scroll, recarga del hilo, reabrir la app)
   * mientras el POST sigue en vuelo — ventana en la que el guard de `TarjetaIngresoPropuesto` todavía
   * no se escribió (se escribe en `onGuardado`, después del POST). Sin `mensajeId` (alta manual desde
   * `PantallaIngresos`) se mantiene una clave por gesto, como antes.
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
   * La card del chat (Martin 14/11): el MISMO formulario presentado como resumen —la cifra, una fila por dato
   * con valor y los opcionales vacíos detrás de «Agregar…»—. Ver `theme/ResumenTarjeta`. Es presentación: el
   * estado, la validación, el aviso de duplicado y el de «lo que faltó» son los de siempre.
   */
  resumido?: boolean;
  testID?: string;
}

type CampoResumen = 'monto' | 'cliente' | 'medio' | 'concepto';

export function FormularioIngreso({
  altaSinConfirmar = false,
  onAltaSinConfirmar,
  onEnDuda,
  idClave,
  iniciales,
  origen,
  onGuardado,
  onCancelar,
  onListo,
  mensajeId,
  resumido = false,
  testID = 'ingreso-form',
}: FormularioIngresoProps) {
  const tema = useTema();
  const salir = useSalidaCuidada();
  const [monto, setMonto] = useBorrador(mensajeId, 'monto', decimalParaEditar(iniciales?.monto ?? ''));
  const [cliente, setCliente] = useBorrador(mensajeId, 'cliente_nombre', iniciales?.cliente ?? '');
  const [medio, setMedio] = useBorrador(mensajeId, 'medio', iniciales?.medio ?? '');
  const [concepto, setConcepto] = useBorrador(mensajeId, 'concepto', iniciales?.concepto ?? '');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** El 409: hay un ingreso parecido. Se muestra y se deja decidir. */
  const [duplicado, setDuplicado] = useState<{ mensaje: string; candidato: Ingreso | null } | null>(null);
  /** Ya guardado, con lo que faltó. Se queda en pantalla para poder completarlo sin volver a empezar. */
  const [guardado, setGuardado] = useState<Ingreso | null>(null);

  /** Lo que había en los opcionales al anotar: lo escrito después todavía no está guardado. */
  const [anotado, setAnotado] = useState({ cliente: '', medio: '', concepto: '' });

  /**
   * Misma regla que el cobro de una factura: **una clave por GESTO**, conservada entre reintentos y
   * descartada sólo cuando el ingreso entró. Sin esto, un corte de red después de que el backend
   * guardó deja dos ingresos — y un ingreso de más infla la caja sin verse.
   * Con `mensajeId` la clave se deriva de la card: un remount no cambia el gesto (ver el docstring
   * de la prop). La derivación vive en el PUNTO DE USO (`guardar`), no acá — mismo patrón que la
   * card de Ingreso en web y que `FormularioCliente` (mobile/web): si la ref se resetea a `null`
   * tras un `ok` (abajo), un guardado posterior en la misma instancia tiene que poder volver a mirar
   * `mensajeId`, no caer a una clave aleatoria porque el init ya no se vuelve a evaluar.
   */
  const claveGesto = useRef<string | null>(null);
  // Sólo en `resumido`. El monto arranca abierto si no hay uno válido que mostrar.
  const { abiertos, abrir, cerrar } = useCamposAbiertos<CampoResumen>(
    esDecimalPositivo(iniciales?.monto ?? '') ? [] : ['monto'],
  );

  const sinCompletar = (escrito: string, alAnotar: string, enLaFila: string | null | undefined) =>
    escrito.trim() !== '' && escrito.trim() !== alAnotar.trim() && escrito.trim() !== (enLaFila ?? '').trim();

  /** Guardado y sin nada para completar: ya no hay botón que guarde lo que se escriba. */
  const cerrado = guardado != null && (guardado.falta == null || guardado.falta.length === 0);

  // El alta arranca vacía: cualquier dato (tipeado o dictado) es un cambio. Ya guardado, lo que se agregue.
  useSinGuardar({
    sucio:
      guardado == null
        ? monto !== '' || cliente !== '' || medio !== '' || concepto !== '' || iniciales?.fecha !== undefined
        : !cerrado &&
          (sinCompletar(cliente, anotado.cliente, guardado.clienteNombre) ||
            sinCompletar(medio, anotado.medio, guardado.medio) ||
            sinCompletar(concepto, anotado.concepto, guardado.concepto)),
    ocupado: enviando,
    alCerrar: guardado != null ? (onListo ?? onCancelar) : () => void cancelar(),
  });

  /**
   * E1.111 — tras un resultado incierto el reintento lleva la misma clave y el servidor devuelve la
   * fila del primer intento sin compararla: se corrige antes de decir que se anotó.
   */
  const incierto = useRef(altaSinConfirmar);
  // El estado `enviando` llega un redibujo tarde: el candado corta el segundo pedido del mismo turno.
  const candado = useRef(false);
  /** Lo que se mandó con esta clave: si siempre fue lo mismo, no hay nada que comparar. */
  const mandados = useRef(new Set<string>());
  /** Campos de una corrección que salió y no se sabe cómo terminó. */
  const dudas = useRef(new Set<keyof CambiosIngreso>());
  /** La fila que ya está guardada y todavía no se terminó de corregir. */
  const yaCreado = useRef<Ingreso | null>(null);
  const sinConfirmar = useRef(false);
  const releyendo = useRef(false);
  /** Los campos que la persona tocó: en la tarjeta del chat, lo único que puede corregir la fila. */
  const tocados = useRef(new Set<keyof CambiosIngreso>());
  /** Los que salieron escritos desde acá: sólo ésos se pueden vaciar. */
  const conTexto = useRef(new Set<keyof CambiosIngreso>());
  function escribirCampo(campo: keyof CambiosIngreso, poner: (v: string) => void) {
    return (v: string) => {
      tocados.current.add(campo);
      poner(v);
    };
  }
  /** Lo que la persona no decidió se muestra como está guardado. */
  function mostrarLoGuardado(fila: Ingreso, decididos: ReadonlySet<keyof CambiosIngreso>) {
    if (!decididos.has('monto')) setMonto(decimalParaEditar(fila.monto ?? ''));
    if (!decididos.has('clienteNombre')) setCliente(fila.clienteNombre ?? '');
    if (!decididos.has('medio')) setMedio(fila.medio ?? '');
    if (!decididos.has('concepto')) setConcepto(fila.concepto ?? '');
  }
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => { vivo.current = false; };
  }, []);

  function confirmado(ingreso: Ingreso) {
    claveGesto.current = null;
    yaCreado.current = null;
    sinConfirmar.current = false;
    incierto.current = false;
    mandados.current.clear();
    dudas.current.clear();
    setDuplicado(null);
    setAnotado({ cliente, medio, concepto });
    setGuardado(ingreso);
    onGuardado(ingreso);
  }

  /** Cancelar cuando ya se sabe que quedó guardado avisa lo que quedó, no que no se anotó. */
  async function cancelar() {
    const creado = yaCreado.current;
    if (creado == null) {
      if (onEnDuda != null && candado.current) {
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
    let quedo = creado;
    // Con una corrección sin confirmar, lo que se sabía antes de mandarla puede ya no ser cierto.
    if (sinConfirmar.current) {
      if (enviando || releyendo.current) return;
      releyendo.current = true;
      const fila = await releerIngreso(creado.id);
      releyendo.current = false;
      if (fila === undefined) {
        // La card deja escrito lo que se le avise; la pantalla sólo vuelve a la lista.
        if (mensajeId != null) setError('No pudimos confirmar qué quedó guardado. Probá de nuevo.');
        else if (vivo.current) onCancelar();
        return;
      }
      // El listado no dice qué faltó.
      quedo = { ...fila, falta: creado.falta };
    }
    onGuardado(quedo);
    (onListo ?? onCancelar)();
  }

  /** «Es el mismo»: si el candidato es la fila que se estaba corrigiendo, ya trae lo guardado. */
  function esElMismo() {
    const creado = yaCreado.current;
    const candidato = duplicado?.candidato;
    if (creado == null || candidato == null || candidato.id !== creado.id) {
      void cancelar();
      return;
    }
    onGuardado({ ...candidato, falta: creado.falta });
    (onListo ?? onCancelar)();
  }

  async function corregirAlta(creado: Ingreso, cambios: CambiosIngreso): Promise<Resultado> {
    yaCreado.current = creado;
    for (const campo of Object.keys(cambios)) dudas.current.add(campo as keyof CambiosIngreso);
    setDuplicado(null);
    // `creado` se acaba de leer: hasta que la corrección conteste, no se sabe cómo quedó.
    sinConfirmar.current = true;
    let res;
    try {
      res = await completarIngreso(creado.id, cambios);
    } catch (e) {
      if (!esResultadoIncierto(e)) sinConfirmar.current = false;
      throw e;
    }
    if (res.status === 'ok') {
      confirmado(res.ingreso);
      return { estado: 'guardado' };
    }
    if (res.status === 'no_encontrado') {
      yaCreado.current = null;
      setError('No pudimos anotarlo. Probá de nuevo.');
      return { estado: 'fallo', motivo: 'No pudimos anotarlo. Probá de nuevo.' };
    }
    setError('No pudimos confirmar si se guardó. Probá de nuevo.');
    return { estado: 'en_duda' };
  }

  async function guardar(confirmarDuplicado = false): Promise<Resultado> {
    if (candado.current || enviando || releyendo.current) return { estado: 'en_curso' };
    if (duplicado != null && !confirmarDuplicado) return { estado: 'pregunta', texto: duplicado.mensaje };
    let resultado: Resultado = { estado: 'guardado' };
    const fallo = (motivo: string) => {
      setError(motivo);
      resultado = { estado: 'fallo', motivo };
      return resultado;
    };
    const dudoso = (motivo: string) => {
      incierto.current = true;
      setError(motivo);
      resultado = { estado: 'en_duda' };
      return resultado;
    };
    /** El servidor dijo que no: la marca se borra sólo si no había una duda de antes. */
    const rechazado = () => {
      if (!incierto.current) onAltaSinConfirmar?.(false);
    };
    const crudo = monto.trim();
    // La ÚNICA validación, y es la del backend.
    if (crudo === '') {
      return fallo('Escribí cuánto te pagaron.');
    }
    if (!esDecimal(crudo)) {
      return fallo('Revisá el monto: escribilo como 1.500,50.');
    }
    // Mismo patrón que FormularioGasto: la coma decimal del teclado argentino no viaja cruda.
    const importe = normalizarDecimal(crudo);
    candado.current = true;
    setEnviando(true);
    setError(null);
    onAltaSinConfirmar?.(true);
    const clave = claveGesto.current ?? (mensajeId != null ? `ingreso:${idClave ?? mensajeId}` : generarId());
    claveGesto.current = clave;
    const pedido = {
      monto: importe,
      ...(origen !== undefined ? { origen } : {}),
      // Lo vacío NO viaja: mandar `medio: ''` guardaría una cadena en blanco donde debería quedar
      // el hueco que el backend reporta en `falta`.
      ...(cliente.trim() !== '' ? { clienteNombre: cliente.trim() } : {}),
      ...(medio.trim() !== '' ? { medio: medio.trim() } : {}),
      ...(concepto.trim() !== '' ? { concepto: concepto.trim() } : {}),
      ...(iniciales?.fecha !== undefined ? { fecha: iniciales.fecha } : {}),
    };
    mandados.current.add(JSON.stringify(pedido));
    const tocadosAlEnviar = new Set(tocados.current);
    for (const campo of ['clienteNombre', 'medio', 'concepto'] as const) {
      if (campo in pedido) conTexto.current.add(campo);
    }
    try {
      const res = await registrarIngreso({
        ...pedido,
        idemKey: clave,
        ...(confirmarDuplicado ? { confirmarDuplicado: true } : {}),
      });
      if (res.status === 'ok') {
        // Con el formulario cerrado no se escribe: quien escucha relee.
        // Con la clave derivada del mensaje se compara siempre: la tarjeta redibujada no sabe si ya mandó.
        if (vivo.current && (mensajeId != null || (incierto.current && mandados.current.size > 1))) {
          const cambios = diferenciasDeIngreso(
            res.ingreso,
            { monto: crudo, medio, clienteNombre: cliente, concepto },
            dudas.current,
            mensajeId != null ? { campos: tocadosAlEnviar, conTexto: conTexto.current } : undefined,
          );
          // Una fila ya corregida no se pisa en pantalla con lo dictado.
          if (mensajeId != null) {
            // Vaciar sin haber mandado nunca ese dato no lo borra: se vuelve a mostrar el guardado.
            const decididos = new Set(tocados.current);
            for (const campo of tocadosAlEnviar) {
              if (campo !== 'monto' && !(campo in pedido) && !conTexto.current.has(campo)) decididos.delete(campo);
            }
            mostrarLoGuardado(res.ingreso, decididos);
          }
          if (Object.keys(cambios).length > 0) {
            return await corregirAlta(res.ingreso, cambios);
          }
        }
        confirmado(res.ingreso);
        return resultado;
      }
      if (res.status === 'posible_duplicado') {
        rechazado();
        setDuplicado({ mensaje: res.mensaje, candidato: res.candidato });
        return { estado: 'pregunta', texto: res.mensaje };
      }
      if (res.status === 'rechazado') {
        rechazado();
        return fallo(res.motivo);
      }
      // Tras un alta, `core` convierte en `no_disponible` una respuesta ilegible: pudo haber guardado.
      return dudoso('No pudimos anotarlo. Probá de nuevo.');
    } catch (e) {
      if (esResultadoIncierto(e)) return dudoso(textoDeFalloAlGuardar(e) ?? '');
      rechazado();
      return fallo(textoDeFalloAlGuardar(e) ?? '');
    } finally {
      candado.current = false;
      setEnviando(false);
    }
  }

  useTarjetaMontada(mensajeId, { guardar: () => guardar(), descartar: () => void cancelar() });
  const tocarCancelar = () => {
    if (!recienCerradaUnaPregunta()) void cancelar();
  };

  /** Completar lo que faltó, sobre el mismo ingreso. */
  async function completar() {
    if (guardado == null || enviando) return;
    setEnviando(true);
    setError(null);
    try {
      const res = await completarIngreso(guardado.id, {
        ...(cliente.trim() !== '' ? { clienteNombre: cliente.trim() } : {}),
        ...(medio.trim() !== '' ? { medio: medio.trim() } : {}),
        ...(concepto.trim() !== '' ? { concepto: concepto.trim() } : {}),
      });
      if (res.status === 'ok') {
        setAnotado({ cliente, medio, concepto });
        setGuardado(res.ingreso);
        onGuardado(res.ingreso);
        return;
      }
      setError('No pudimos completarlo. Probá de nuevo.');
    } catch (e) {
      setError(textoDeFalloAlGuardar(e));
    } finally {
      setEnviando(false);
    }
  }

  const faltan = guardado?.falta ?? null;

  // Los avisos de después de tocar guardar: los mismos en el formulario abierto y en el resumen.
  const avisos = (
    <>
      {/* 🔴 La pregunta del duplicado. AVISA, NO PROHÍBE: el emprendedor sabe mejor que el sistema si
          le pagaron dos veces, así que el camino de "guardalo igual" siempre está. */}
      {duplicado != null && (
        <View testID={`${testID}-duplicado`} style={styles.aviso}>
          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>{duplicado.mensaje}</Text>
          {duplicado.candidato != null && (
            <Text testID={`${testID}-duplicado-candidato`} style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
              {duplicado.candidato.monto != null ? formatearImporte(duplicado.candidato.monto) : 'Sin monto'}
              {/* H-A4-6: `fecha` llega "YYYY-MM-DD" (sin hora) del backend — ISO crudo si se pinta tal cual. */}
              {duplicado.candidato.fecha != null ? ` · ${formatearFechaCorta(duplicado.candidato.fecha)}` : ''}
              {duplicado.candidato.clienteNombre != null ? ` · ${duplicado.candidato.clienteNombre}` : ''}
            </Text>
          )}
          <FilaBotones
            testID={`${testID}-duplicado-botones`}
            botones={[
              {
                etiqueta: 'Es otro cobro, anotalo',
                onPress: () => void guardar(true),
                variante: 'primario',
                deshabilitado: enviando,
                testID: `${testID}-confirmar-duplicado`,
              },
              {
                etiqueta: 'Es el mismo',
                onPress: esElMismo,
                variante: 'secundario',
                testID: `${testID}-descartar-duplicado`,
              },
            ]}
          />
        </View>
      )}

      {/* 🔴 El aviso de lo que faltó, con el ingreso YA GUARDADO. El texto lo arma la app pero la
          LISTA la calcula el backend: si la app decidiera qué falta, el aviso y el dato divergirían. */}
      {guardado != null && faltan != null && faltan.length > 0 && (
        <View testID={`${testID}-falta`} style={styles.aviso}>
          <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
            Anotado. No me dijiste {faltan.map((f) => COMO_SE_PIDE[f]).join(', ')} — si querés,
            completalo arriba y guardá de nuevo.
          </Text>
          <FilaBotones
            testID={`${testID}-falta-botones`}
            botones={[
              {
                etiqueta: enviando ? 'Guardando…' : 'Completar',
                onPress: () => void completar(),
                variante: 'primario',
                deshabilitado: enviando,
                testID: `${testID}-completar`,
              },
              {
                etiqueta: 'Así está bien',
                // Con algo escrito para completar, pregunta; con el envío en curso todavía no se sabe qué quedó.
                onPress: () => salir(onListo ?? onCancelar),
                variante: 'secundario',
                deshabilitado: enviando,
                testID: `${testID}-listo`,
              },
            ]}
          />
        </View>
      )}

      {guardado != null && faltan != null && faltan.length === 0 && (
        <Text testID={`${testID}-completo`} style={{ color: tema.color.exito, fontSize: tema.tipo.base }}>
          Anotado, con todos los datos.
        </Text>
      )}

      {error != null && (
        <Text testID={`${testID}-error`} style={{ color: tema.color.peligro, fontSize: tema.tipo.base }}>
          {error}
        </Text>
      )}
    </>
  );

  if (resumido) {
    const montoAbierto = abiertos.has('monto') || !esDecimalPositivo(monto);
    const datos: { campo: Exclude<CampoResumen, 'monto'>; rotulo: string; etiqueta: string; nombre: string; valor: string; set: (v: string) => void; placeholder: string }[] = [
      { campo: 'cliente', rotulo: 'De quién', etiqueta: 'De quién', nombre: 'de quién', valor: cliente, set: escribirCampo('clienteNombre', setCliente), placeholder: 'ej.: Panadería La Esquina' },
      { campo: 'medio', rotulo: 'Pago', etiqueta: 'Cómo te pagaron', nombre: 'cómo te pagaron', valor: medio, set: escribirCampo('medio', setMedio), placeholder: 'ej.: efectivo' },
      { campo: 'concepto', rotulo: 'Trabajo', etiqueta: 'Por qué trabajo', nombre: 'por qué trabajo', valor: concepto, set: escribirCampo('concepto', setConcepto), placeholder: 'ej.: pintura del local' },
    ];
    const visibles = datos.filter((d) => d.valor.trim() !== '' || abiertos.has(d.campo));
    const ocultos = datos.filter((d) => !visibles.includes(d));
    const hayAvisos = duplicado != null || guardado != null || error != null;

    return (
      <ResumenTarjeta testID={testID}>
        <FranjaPrincipal>
          {montoAbierto ? (
            <CampoTexto
              etiqueta="Cuánto te pagaron"
              valor={monto}
              onChange={escribirCampo('monto', setMonto)}
              // Con un monto que no sirve queda abierto: si no, se cerraría a mitad de la corrección.
              onBlur={() => {
                if (esDecimalPositivo(monto)) cerrar('monto');
              }}
              placeholder="ej.: 85000"
              keyboardType="decimal-pad"
              testID={`${testID}-monto`}
            />
          ) : (
            <CifraResumen
              testID={`${testID}-monto-cambiar`}
              testIDTexto={`${testID}-monto-cifra`}
              nombre="Monto"
              texto={formatearImporte(normalizarDecimal(monto))}
              onCambiar={() => abrir('monto')}
            />
          )}
        </FranjaPrincipal>

        {visibles.length > 0 && (
          <FranjaDatos>
            {visibles.map((d, i) => (
              <DatoTexto
                key={d.campo}
                separado={i > 0}
                abierto={abiertos.has(d.campo)}
                rotulo={d.rotulo}
                etiqueta={d.etiqueta}
                valor={d.valor}
                onChange={d.set}
                onAbrir={() => abrir(d.campo)}
                onCerrar={() => cerrar(d.campo)}
                placeholder={d.placeholder}
                testID={`${testID}-${d.campo}`}
              />
            ))}
          </FranjaDatos>
        )}

        <EnlaceAgregar
          testID={`${testID}-mas-datos`}
          nombres={ocultos.map((d) => d.nombre)}
          onPress={() => abrir(...ocultos.map((d) => d.campo))}
        />

        {hayAvisos && <View style={styles.avisosResumen}>{avisos}</View>}

        {guardado == null && duplicado == null && (
          <AccionesResumen
            testID={`${testID}-botones`}
            testIDGuardar={`${testID}-guardar`}
            testIDCancelar={`${testID}-cancelar`}
            etiquetaGuardar={enviando ? 'Anotando…' : 'Anotar que me pagaron'}
            deshabilitado={enviando}
            onGuardar={() => void guardar()}
            onCancelar={tocarCancelar}
          />
        )}
      </ResumenTarjeta>
    );
  }

  return (
    <View testID={testID} style={styles.form}>
      <CampoTexto
        etiqueta="Cuánto te pagaron"
        valor={monto}
        onChange={escribirCampo('monto', setMonto)}
        deshabilitado={enviando || cerrado}
        placeholder="ej.: 85000"
        keyboardType="decimal-pad"
        testID={`${testID}-monto`}
      />
      {/* Los tres opcionales van DEBAJO y se dicen opcionales en la etiqueta: si parecieran
          obligatorios, el efecto sería el mismo que exigirlos. */}
      <CampoTexto
        etiqueta="De quién (opcional)"
        valor={cliente}
        onChange={escribirCampo('clienteNombre', setCliente)}
        deshabilitado={enviando || cerrado}
        placeholder="ej.: Panadería La Esquina"
        testID={`${testID}-cliente`}
      />
      <CampoTexto
        etiqueta="Cómo te pagaron (opcional)"
        valor={medio}
        onChange={escribirCampo('medio', setMedio)}
        deshabilitado={enviando || cerrado}
        placeholder="ej.: efectivo"
        testID={`${testID}-medio`}
      />
      <CampoTexto
        etiqueta="Por qué trabajo (opcional)"
        valor={concepto}
        onChange={escribirCampo('concepto', setConcepto)}
        deshabilitado={enviando || cerrado}
        placeholder="ej.: pintura del local"
        testID={`${testID}-concepto`}
      />

      {avisos}

      {/* Los CTA principales desaparecen una vez guardado: desde ahí la conversación es "completar o
          listo", y dejar «Anotar que me pagaron» ahí invitaría a guardarlo dos veces. */}
      {guardado == null && duplicado == null && (
        <FilaBotones
          testID={`${testID}-botones`}
          botones={[
            {
              etiqueta: enviando ? 'Anotando…' : 'Anotar que me pagaron',
              onPress: () => void guardar(),
              variante: 'primario',
              deshabilitado: enviando,
              testID: `${testID}-guardar`,
            },
            { etiqueta: 'Cancelar', onPress: tocarCancelar, variante: 'secundario', testID: `${testID}-cancelar` },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  form: { gap: 12 },
  aviso: { gap: 8 },
  avisosResumen: { gap: 12, paddingBottom: 14 },
});

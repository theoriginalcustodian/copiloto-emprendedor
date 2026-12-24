import { ApiError, LEGAL_VERSION, aceptarLegal, descripcionLegal, ofrecerAceptarLegal } from '@copiloto/core';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';

import { useSession } from '../auth';
import { MisDatos } from '../misDatos/MisDatos';
import { MarcoGlass } from '../../theme/glass/MarcoGlass';
import { FilaBotones } from '../../theme/glass/campos';
import { CambiarCredenciales } from './CambiarCredenciales';
import { Chevron } from './Chevron';
import { FilaGrupo, GrupoFilas } from './GrupoFilas';
import { useTema } from '../../theme/ThemeProvider';

/**
 * "Mi cuenta" — quién sos en el copiloto, la salida, y los ajustes generales de la app.
 *
 * 🔴 **Absorbió dos tiles el 2026-07-22** (contrato de reestructuración de Ajustes): *Datos
 * personales* —que era un andamiaje vacío duplicando este mismo concepto— y *Configuración del
 * sistema*, cuyo contenido entero era **una fila inerte**: el lugar reservado de «No molestar». Un
 * tile propio para una fila que no hace nada es de las cosas que enseñan que la app no anda.
 *
 * 🔴 **Muestra el email REAL de `GET /me`, no uno cacheado ni inventado.** Es el único dato de
 * identidad que el backend expone hoy (`MeResponse` = `cliente_id` + `email`), y es exactamente el
 * que importa acá: en este proyecto el tenant del teléfono resultó ser distinto del que el operador
 * creía, y no había forma de verlo desde la app. Una pantalla de cuenta que no dice con qué cuenta
 * estás adentro no sirve para nada.
 *
 * 🔴 **Cerrar sesión pide confirmación.** No es destructivo para los datos, pero sí lo es para el
 * trabajo en curso: hay que volver a escribir usuario y contraseña, y en un teléfono eso es fricción
 * real. Un toque accidental en una grilla de íconos no puede echarte.
 */
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** SM-K5: `fecha_alta` (`YYYY-MM-DD`) → «marzo de 2021». Cualquier otra forma o `null` → `null`: la línea se omite, no se inventa. */
export function desdeDeAlta(fecha: string | null | undefined): string | null {
  const m = typeof fecha === 'string' ? /^(\d{4})-(\d{2})-\d{2}/.exec(fecha) : null;
  const mes = m ? Number(m[2]) : 0;
  return m && mes >= 1 && mes <= 12 ? `${MESES[mes - 1]} de ${m[1]}` : null;
}

export function PantallaCuenta() {
  const tema = useTema();
  const { me, logout } = useSession();
  const [confirmando, setConfirmando] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  // SM-C4: la aceptación registrada en ESTA sesión pisa lo que trajo `/me` (que no se vuelve a pedir
  // hasta el próximo arranque). Es sólo texto + ocultar la oferta: no toca la sesión ni gatea nada.
  const [aceptadaAhora, setAceptadaAhora] = useState<string | null>(null);
  const [aceptando, setAceptando] = useState(false);
  const [errorAceptar, setErrorAceptar] = useState<string | null>(null);
  const meLegal =
    aceptadaAhora !== null
      ? {
          legal_aceptado: true,
          legal_version_aceptada: aceptadaAhora,
        }
      : me;

  async function aceptar() {
    setAceptando(true);
    setErrorAceptar(null);
    try {
      const r = await aceptarLegal(LEGAL_VERSION);
      setAceptadaAhora(r.version);
    } catch (err) {
      // 409 = el texto que se leyó quedó viejo (el server rotó la versión): no es un error de red.
      setErrorAceptar(
        err instanceof ApiError && err.status === 409
          ? 'Los términos cambiaron mientras los leías. Cerrá y volvé a abrir la app para ver la versión nueva.'
          : 'No pudimos registrar tu aceptación. Probá de nuevo en un rato.',
      );
    } finally {
      setAceptando(false);
    }
  }

  return (
    <MarcoGlass titulo="Mi cuenta" icono="cuenta" sinIcono testID="pantalla-cuenta">
      {/* 🔴 SM-K5: ScrollView, no View. Con la pantalla entera en una `View flex:1` el contenido que no
          entraba se CORTABA contra el borde: en una cuenta con «Aceptar la versión vigente» arriba, la
          confirmación «Sí, cerrar sesión / No» quedaba en el último píxel y no se alcanzaba a fuente
          normal (device 2-nov: [45,1434][675,1465]; sólo con font_scale 0.8). Acción existente pero
          inalcanzable: se arregla con scroll —que sobrevive a fuente grande—, no achicando nada. */}
      <ScrollView
        ref={scrollRef}
        // Con el teclado abierto (confirmar el borrado, cambiar la contraseña), el primer toque aprieta el botón.
        keyboardShouldPersistTaps="handled"
        style={styles.contenedor}
        contentContainerStyle={{ padding: tema.espacio.md, gap: 24, paddingBottom: tema.espacio.xl }}
      >
        <GrupoFilas>
          <FilaGrupo primera testID="cuenta-identidad">
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Con qué entrás a Odobi</Text>
              {/* Sin email el backend devolvió `null` — se DICE, no se inventa un placeholder que
                  parezca una dirección real. */}
              <Text
                testID="cuenta-email"
                style={{ color: tema.color.texto, fontFamily: tema.fuente.uiSemibold, fontSize: tema.tipo.base }}
              >
                {me?.email ?? 'Tu cuenta no tiene un email asociado.'}
              </Text>
              {desdeDeAlta(me?.fecha_alta) != null && (
                <Text testID="cuenta-desde" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
                  Desde {desdeDeAlta(me?.fecha_alta)}
                </Text>
              )}
            </View>
          </FilaGrupo>
          <CambiarCredenciales cuentaGoogle={me?.cuenta_google === true} />
        </GrupoFilas>

        {/* 🔴 **BL-O6 parte A (2026-09-22): van ACÁ y no en el alta, porque mobile no tiene alta.**
            `PantallaLogin` es login-only (no hay `SignupScreen` en esta plataforma, sólo en web). */}
        {/* 🔴 **BL-O6 «Informar» (v2, 2026-10-12): qué versión aceptó el tenant, con los CUATRO estados.**
            La lógica es `descripcionLegal` de core —la misma que usa web—, no una copia. El cuarto
            (el campo no llegó) NO se colapsa en «nunca aceptó»: decir eso cuando en realidad no se
            pudo leer es una mentira sin alarma. Sólo informa: no bloquea nada. */}
        <View style={{ gap: tema.espacio.sm }}>
          <GrupoFilas rotulo="Términos y privacidad">
            <FilaGrupo primera>
              <Text testID="cuenta-legal-version" style={{ flex: 1, color: tema.color.textoTenue, fontSize: tema.tipo.chico, lineHeight: 18 }}>
                {descripcionLegal(meLegal)}
              </Text>
            </FilaGrupo>
            <FilaGrupo testID="cuenta-legal-tos" onPress={() => router.push('/legal?kind=tos')}>
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.uiMedium, flex: 1 }}>
                Términos y Condiciones
              </Text>
              <Chevron />
            </FilaGrupo>
            <FilaGrupo testID="cuenta-legal-privacidad" onPress={() => router.push('/legal?kind=privacidad')}>
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.uiMedium, flex: 1 }}>
                Política de Privacidad
              </Text>
              <Chevron />
            </FilaGrupo>
          </GrupoFilas>
          {/* SM-C4: mobile no tiene alta, así que acá es donde se acepta. Es una OFERTA que registra la
              versión que muestra la pantalla de Términos: no bloquea nada (INFORMA, v2 LEGALNOOPERA). */}
          {ofrecerAceptarLegal(meLegal) && (
            <FilaBotones
              testID="cuenta-legal-aceptar-botones"
              botones={[
                {
                  etiqueta: aceptando ? 'Registrando…' : `Aceptar la versión vigente (${LEGAL_VERSION})`,
                  onPress: () => void aceptar(),
                  deshabilitado: aceptando,
                  testID: 'cuenta-legal-aceptar',
                },
              ]}
            />
          )}
          {errorAceptar !== null && (
            <Text testID="cuenta-legal-aceptar-error" style={{ color: tema.color.peligro, fontSize: tema.tipo.chico }}>
              {errorAceptar}
            </Text>
          )}
        </View>

        {/* 🔴 «No molestar» sigue SIN `onPress` a propósito: muta un ajuste GLOBAL del teléfono y necesita un
            restaurador ante crash (si la app se cae antes de apagarlo, el teléfono queda en silencio sin que
            nadie lo haya decidido). Un toggle que no hace nada sería peor que esta fila. «Pronto» a secas es
            una promesa; con el porqué (la nota) es una explicación. */}
        <GrupoFilas
          rotulo="Avisos"
          rotuloTestID="cuenta-avisos-rotulo"
          notaTestID="cuenta-no-molestar-nota"
          nota="Para silenciarme tengo que tocar una configuración de tu teléfono, y no quiero que se te quede mudo por accidente. Lo estamos terminando con cuidado."
        >
          <FilaGrupo primera testID="cuenta-no-molestar" accessibilityLabel="No molestar (pendiente)">
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base, fontFamily: tema.fuente.uiMedium }}>No molestar</Text>
              <Text style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>Silenciar los avisos de Odobi</Text>
            </View>
            <Text
              testID="cuenta-no-molestar-pronto"
              style={{
                color: tema.color.textoTenue,
                fontSize: tema.tipo.chico,
                fontFamily: tema.fuente.uiSemibold,
                borderColor: tema.color.borde,
                borderWidth: 1,
                borderRadius: tema.radio.completo,
                paddingHorizontal: 10,
                paddingVertical: 3,
              }}
            >
              Pronto
            </Text>
          </FilaGrupo>
        </GrupoFilas>

        <MisDatos />

        {!confirmando ? (
          <FilaBotones
            testID="cuenta-salir-botones"
            botones={[
              {
                etiqueta: 'Cerrar sesión',
                onPress: () => setConfirmando(true),
                variante: 'peligro',
                testID: 'cuenta-cerrar-sesion',
              },
            ]}
          />
        ) : (
          <View
            testID="cuenta-confirmar-salida"
            // Al aparecer la confirmación se lleva a la vista: aparece al pie, justo donde antes se cortaba.
            onLayout={() => scrollRef.current?.scrollToEnd({ animated: true })}
            style={{
              backgroundColor: tema.color.superficie,
              borderRadius: 22,
              padding: tema.espacio.md,
              gap: tema.espacio.sm,
            }}
          >
            <Text style={{ color: tema.color.texto, fontSize: tema.tipo.base }}>
              {me?.cuenta_google === true
                ? 'Vas a tener que volver a entrar con tu cuenta de Google.'
                : 'Vas a tener que volver a entrar con tu usuario y contraseña.'}{' '}
              Tus datos y tus facturas no se borran.
            </Text>
            <FilaBotones
              testID="cuenta-confirmar-botones"
              botones={[
                {
                  etiqueta: 'Sí, cerrar sesión',
                  onPress: logout,
                  variante: 'peligro',
                  testID: 'cuenta-cerrar-sesion-si',
                },
                { etiqueta: 'No', onPress: () => setConfirmando(false), testID: 'cuenta-cerrar-sesion-no' },
              ]}
            />
          </View>
        )}
        {!confirmando && (
          <Text testID="cuenta-cierre-nota" style={{ color: tema.color.textoTenue, fontSize: tema.tipo.chico }}>
            Si cerrás sesión, tus datos quedan guardados: al volver a entrar está todo como lo dejaste.
          </Text>
        )}
      </ScrollView>
    </MarcoGlass>
  );
}

const styles = StyleSheet.create({
  contenedor: { flex: 1 },
});

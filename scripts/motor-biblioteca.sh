#!/usr/bin/env bash
# MOTOR DE LA BIBLIOTECA — toda la lógica de la producción diaria vive ACÁ, no en
# el YAML del workflow. Motivo concreto: pushear archivos en .github/workflows/
# exige el scope "workflow" que el token de Nico no tiene, así que cada cambio en
# el YAML hay que hacerlo a mano por la web. Un script en scripts/ se pushea
# normal → de acá en más el pipeline se cambia sin que Nico toque nada.
#
# Orden de prioridades (el primero que tenga trabajo, lo hace):
#   0. Pedidos de título de los usuarios (lo que pidió gente real, va primero)
#   1. Fichas modernas de negocios (las 38 curadas)      → build-modernos.ts
#   2. Sinopsis + resumen + AUDIO del catálogo de capa 1  → fill-summaries.ts
#   3. Subida a YouTube de lo que tenga audio y no video  → upload-resumenes-youtube.ts
#
# El audio queda en R2 y escuchable en la ficha MIENTRAS no tenga video: la cuota
# de YouTube no puede dejar el catálogo mudo. Una vez que el video está público, el
# mp3 se borra de R2 (etapa "Limpieza de audios ya subidos") y la ficha reproduce
# desde YouTube. Decisión de Nico, 30/11/2026: YouTube es lo que monetiza y R2 se
# usa sólo el tiempo necesario.
set -uo pipefail

PEDIDOS="${PEDIDOS:-10}"
MODERNOS="${MODERNOS:-5}"
BIBLIOTECA="${BIBLIOTECA:-3}"
YOUTUBE="${YOUTUBE:-6}"
# Presupuesto de reloj para el catálogo. El job de GitHub muere a los 350 min y si
# lo mata NO se guarda nada (el snapshot es el último paso), así que se corta antes.
MOTOR_MIN="${MOTOR_MIN:-290}"

# En las corridas AUTOMÁTICAS el YAML manda su valor por defecto (3), que quedó
# corto: en la ventana del job entran ~12 libros, no 3. Cuando corre solo, el
# límite lo pone el reloj y no un número fijo; cuando lo disparás a mano, se
# respeta lo que hayas puesto en el formulario.
# OJO: el 0 es sagrado. Un workflow que pide CERO libros de catálogo (pedidos.yml)
# lo pide en serio. Sin esta guarda, la regla del reloj lo pisaba y el cron de
# pedidos se ponía a generar catálogo hasta chocar con su timeout de 2 horas,
# perdiendo todo lo generado porque nunca llegaba al paso de guardar.
if [ "${GITHUB_EVENT_NAME:-}" = "schedule" ] && [ "$BIBLIOTECA" != "0" ]; then
  BIBLIOTECA="auto"
fi

# Cuota de YouTube ampliada (aprobada sep-2026: video.insert de 100 a 1.100 unidades
# diarias, por 6 meses). El YAML sigue mandando 6 por defecto en las corridas
# automáticas; acá se sube el tope y el techo real lo marca YouTube: el uploader
# corta solo apenas avisa "cuota agotada", y la bitácora registra cuántos entraron.
# Mismo criterio que arriba: el 0 se respeta, y a mano manda el formulario.
# Fichas modernas: el YAML manda 5 por defecto. Con la lista ampliada (49 títulos
# actuales pendientes al 13/10/2026) y el catálogo de clásicos al día, el motor
# tiene tiempo de sobra: se suben a 8 por corrida en las automáticas.
if [ "${GITHUB_EVENT_NAME:-}" = "schedule" ] && [ "$MODERNOS" != "0" ]; then
  MODERNOS="${MODERNOS_AUTO:-8}"
fi

if [ "${GITHUB_EVENT_NAME:-}" = "schedule" ] && [ "$YOUTUBE" != "0" ]; then
  YOUTUBE="${YOUTUBE_AUTO:-60}"
fi

# PRESUPUESTO GLOBAL de la corrida. Cada etapa tenía su propio tope y la suma
# (90 de fichas + 180 de resúmenes + 150 de libros + catálogo) podía pasarse del
# límite de 350 minutos de GitHub. Si GitHub mata el job, NO se guarda nada: el
# snapshot es el último paso. Ahora cada etapa recibe lo que queda, menos una
# reserva para guardar y deployar.
TOTAL_MIN="${MOTOR_TOTAL_MIN:-300}"
RESERVA_MIN=20
restante() {
  local r=$(( TOTAL_MIN - RESERVA_MIN - SECONDS / 60 ))
  [ "$r" -lt 0 ] && r=0
  echo "$r"
}
# Devuelve el menor entre el tope de la etapa y lo que queda de presupuesto.
tope() {
  local pedido="$1" queda
  queda="$(restante)"
  [ "$queda" -lt "$pedido" ] && echo "$queda" || echo "$pedido"
}

echo "▶ Motor: pedidos=$PEDIDOS · modernos=$MODERNOS · biblioteca=$BIBLIOTECA · youtube=$YOUTUBE · libros=${YT_LIBROS:-60} · presupuesto=${TOTAL_MIN}min"

# Cada etapa es independiente: que una falle no debe tirar abajo las otras ni
# impedir que el catálogo se snapshotee y deploye con lo que sí salió bien.
# Además de no cortar la corrida, deja constancia ESCRITA de cada etapa en
# estado-motor.md, que se commitea junto al catálogo.
#
# POR QUÉ: hasta ahora, si una etapa fallaba, el error quedaba enterrado en el log
# de GitHub y la corrida figuraba en verde. Así estuvo semanas sin subir un solo
# video a YouTube "exitosamente". Escribir el resultado en un archivo del repo
# permite ver qué pasó sin entrar a la nube y sin que nadie tenga que copiar logs.
BITACORA="/tmp/motor-bitacora.txt"
: > "$BITACORA"

run_step() {
  local nombre="$1"; shift
  echo ""
  echo "═══ $nombre ═══"
  local salida
  salida="$("$@" 2>&1)"
  local code=$?
  echo "$salida"
  if [ "$code" -eq 0 ]; then
    echo "✓ $nombre ok"
    {
      echo "- ✅ **$nombre**"
      echo "  \`\`\`"
      echo "$salida" | grep -vE '^\s*$' | tail -4 | sed 's/^/  /'
      echo "  \`\`\`"
    } >> "$BITACORA"
  else
    echo "✗ $nombre falló (código $code) — sigo con lo demás"
    {
      echo "- ❌ **$nombre** (código $code)"
      echo "  \`\`\`"
      echo "$salida" | grep -vE '^\s*$' | tail -8 | sed 's/^/  /'
      echo "  \`\`\`"
    } >> "$BITACORA"
  fi
}

# Va PRIMERO: es lo único que pidió una persona de verdad y está esperando.
# (Su cron propio, process-requests.yml, venía fallando cada 2h desde la migración
#  a R2 porque el YAML solo le pasaba BLOB_READ_WRITE_TOKEN. Acá los secrets están
#  bien, así que los pedidos se atienden igual aunque aquel siga roto.)
if [ "$PEDIDOS" != "0" ]; then
  REQ_LIMIT="$PEDIDOS" run_step "Pedidos de títulos" npx tsx scripts/process-requests.ts
fi

if [ "$MODERNOS" != "0" ]; then
  REQ_LIMIT="$MODERNOS" run_step "Fichas modernas" npx tsx scripts/build-modernos.ts
fi

# LIMPIEZA: borra de R2 los mp3 de audiolibros completos cuyo video YA está público
# en YouTube (decisión de Nico, 30/11/2026). Resguardos, todos en el script:
#   · sólo lo que YouTube confirma público, procesado y con duración razonable;
#   · sólo videos subidos hace 20 h o más (o sea: lo de ayer se borra hoy);
#   · nunca un audio que esté sólo en R2.
# Nico confirmó el borrado real y sin tope diario el 30/11/2026 ("borralo de una"),
# después de ver el simulacro (464 audios). LIMPIAR_MAX=0 es sin tope.
#   LIMPIAR_AUDIOS=aplicar (por defecto) → borra
#   LIMPIAR_AUDIOS=simular               → sólo cuenta y lo anota en la bitácora
#   LIMPIAR_AUDIOS=0                     → no corre
# SÓLO en el motor diario: pedidos.yml llama a este mismo script cada 2 horas con
# YOUTUBE=0, y ahí no corre (serían 13 pasadas por día consultando a YouTube).
LIMPIAR_AUDIOS="${LIMPIAR_AUDIOS:-aplicar}"
if [ "$YOUTUBE" != "0" ] && [ "$LIMPIAR_AUDIOS" != "0" ] && [ "$(restante)" -gt 5 ]; then
  if [ "$LIMPIAR_AUDIOS" = "aplicar" ]; then
    APLICAR=1 REQ_LIMIT="${LIMPIAR_MAX:-0}" run_step "Limpieza de audios ya subidos" npx tsx scripts/limpiar-audios-subidos.ts
  else
    APLICAR=0 REQ_LIMIT=0 run_step "Limpieza de audios ya subidos (simulacro)" npx tsx scripts/limpiar-audios-subidos.ts
  fi
fi

# YouTube va ANTES del catálogo, pero con TOPE DE TIEMPO: con la cuota ampliada
# pueden ser ~60 videos de 2-3 min cada uno. Sin tope, un día lento se come el turno
# entero y el catálogo no avanza. A los YT_MAX_MIN minutos corta y el resto va mañana.
if [ "$YOUTUBE" != "0" ] && [ "$(restante)" -gt 5 ]; then
  YT_MAX_MIN="$(tope "${YT_MAX_MIN:-120}")" REQ_LIMIT="$YOUTUBE" run_step "Subida a YouTube" npx tsx scripts/upload-resumenes-youtube.ts
fi

# AUDIOLIBROS COMPLETOS a YouTube. Son videos de 2 a 15 horas: el contenido con
# más tiempo de reproducción del canal, y el que YouTube más recomienda. Van
# DESPUÉS de los resúmenes (que son rápidos) y antes del catálogo, con su propio
# tope de reloj. Armar el video es barato (un tramo de 60 s que se repite sin
# recodificar), así que el tiempo se va casi todo en subir.
# Son el contenido que más horas de reproducción genera, que es lo que mide YouTube
# para monetizar: un resumen son 30 minutos, un libro entero de 2 a 12 horas. La cola
# de resúmenes ya está al día (757 de 758 subidos), así que el turno es para acá:
# 336 libros narrados esperando. 10 por corrida tardaban 35 min, o sea que entran
# muchos más; el techo real lo pone la cuota de YouTube y el uploader corta solo
# cuando se agota.
if [ "${YT_LIBROS:-60}" != "0" ] && [ "$(restante)" -gt 10 ]; then
  YT_LIBROS_MIN="$(tope "${YT_LIBROS_MIN:-150}")" REQ_LIMIT="${YT_LIBROS:-60}" \
    run_step "Audiolibros completos a YouTube" npx tsx scripts/upload-audiolibros-youtube.ts
fi

# MINIATURAS. Va después de las subidas, así los videos de hoy ya salen con la
# suya. Cuesta 50 unidades de cuota por video (una subida cuesta 1600), así que
# entran muchas: con 150 por corrida, los 800 videos viejos quedan cubiertos en
# menos de una semana.
if [ "${YT_MINIATURAS:-150}" != "0" ] && [ "$(restante)" -gt 5 ]; then
  YT_MINIATURAS_MIN="$(tope "${YT_MINIATURAS_MIN:-30}")" REQ_LIMIT="${YT_MINIATURAS:-150}" \
    run_step "Miniaturas de YouTube" npx tsx scripts/miniaturas-youtube.ts
fi

# LINK DE COMPRA en los videos de resúmenes con derechos: agrega en la descripción
# la ficha del libro en la web de su editorial. No hace nada si ya está puesto.
# Va DESPUÉS de subidas y miniaturas: cada edición gasta cuota de YouTube y lo
# primero son los videos nuevos.
if [ "$YOUTUBE" != "0" ] && [ "${YT_LINKS:-150}" != "0" ] && [ "$(restante)" -gt 5 ]; then
  APLICAR=1 REQ_LIMIT="${YT_LINKS:-150}" run_step "Link de la editorial en los resúmenes" npx tsx scripts/actualizar-links-youtube.ts
fi

# El catálogo se lleva TODO el tiempo que sobre, de a un libro por vez.
#
# Antes esto era una sola llamada con REQ_LIMIT fijo (3 libros) y el job se quedaba
# horas ocioso: cada libro son ~25 min (sinopsis + resumen × 2 idiomas × 2 voces),
# así que en una ventana de 5 horas entran ~12, no 3. Pero un número fijo alto es
# peligroso: si se pasa del timeout, GitHub mata el job y se pierde TODO lo generado
# porque nunca llega el paso de snapshot.
#
# Por eso corre contra reloj: procesa de a uno y corta cuando se acaba el
# presupuesto, dejando margen para snapshotear, commitear y deployar lo hecho.
if [ "$BIBLIOTECA" != "0" ]; then
  echo ""
  echo "═══ Catálogo: texto + audio (hasta $MOTOR_MIN min de reloj) ═══"
  # El tope del catálogo nunca puede pasarse del presupuesto global.
  limite_min="$(tope "$MOTOR_MIN")"
  limite=$(( SECONDS + limite_min * 60 ))
  hechos=0
  fallos=0
  while [ "$SECONDS" -lt "$limite" ]; do
    salida="$(REQ_LIMIT=1 npx tsx scripts/fill-summaries.ts 2>&1)" || true
    echo "$salida" | grep -vE '^\s*$' | tail -4
    if echo "$salida" | grep -q "a generar ahora: 0"; then
      echo "✓ No queda nada pendiente en el catálogo."
      break
    fi
    # Corre desatendido de madrugada: si algo se rompe (API caída, credencial
    # vencida), el bucle giraría horas quemando el job sin producir nada. A los 3
    # intentos seguidos sin un libro terminado, corta y deja lo que ya había.
    if ! echo "$salida" | grep -q "✓ listo"; then
      fallos=$((fallos + 1))
      echo "   ⚠️  intento sin resultado ($fallos/3)"
      if [ "$fallos" -ge 3 ]; then
        echo "✗ Tres intentos seguidos sin generar: corto acá y guardo lo hecho."
        break
      fi
      continue
    fi
    fallos=0
    hechos=$((hechos + 1))
    echo "   ── $hechos libro(s) · $((SECONDS / 60)) de $MOTOR_MIN min usados"
    # Tope duro opcional: BIBLIOTECA actúa como techo de cantidad si se quiere.
    if [ "$BIBLIOTECA" != "auto" ] && [ "$hechos" -ge "$BIBLIOTECA" ]; then
      echo "✓ Alcanzado el tope de $BIBLIOTECA libros."
      break
    fi
  done
  echo "✓ Catálogo: $hechos libro(s) esta corrida."
fi

# El guardado va ACÁ y no en el YAML: los pasos inline del workflow hacían
# `git pull --rebase || true` y dejaban el archivo con marcas de conflicto, que
# después `vercel deploy` subía tal cual (sube el directorio, no el commit).
# Haciéndolo bien acá, el paso del YAML no encuentra nada que commitear y el
# directorio queda limpio para el deploy.
# Deja la bitácora en el repo ANTES de guardar, para que viaje en el mismo commit.
#
# Dos archivos, y con HISTORIAL: pedidos.yml llama a este mismo script cada 2 horas
# solo con pedidos, y antes pisaba estado-motor.md → a la mañana ya no quedaba rastro
# de lo que había hecho el motor grande (subidas a YouTube incluidas). Ahora cada
# corrida se agrega arriba y se conservan las últimas ~40.
if [ "$MODERNOS" = "0" ] && [ "$BIBLIOTECA" = "0" ] && [ "$YOUTUBE" = "0" ]; then
  export ESTADO_ARCHIVO="estado-pedidos.md"
else
  export ESTADO_ARCHIVO="estado-motor.md"
fi
{
  echo "# Bitácora (${ESTADO_ARCHIVO%.md}) — la corrida más nueva arriba"
  echo ""
  echo "## \`$(date -u '+%Y-%m-%d %H:%M UTC')\` · pedidos=$PEDIDOS modernos=$MODERNOS biblioteca=$BIBLIOTECA youtube=$YOUTUBE"
  echo ""
  cat "$BITACORA" 2>/dev/null
  echo ""
  # corridas anteriores (sin el título), recortadas a las últimas 40
  if [ -f "$ESTADO_ARCHIVO" ]; then
    awk 'NR>2' "$ESTADO_ARCHIVO" | awk '/^## `/{n++} n<=39' 
  fi
} > /tmp/estado-nuevo.md
mv /tmp/estado-nuevo.md "$ESTADO_ARCHIVO"

bash scripts/guardar-catalogo.sh "Motor biblioteca (auto)"

echo ""
echo "▶ Motor terminado."

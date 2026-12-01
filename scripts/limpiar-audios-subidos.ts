// Borra de R2 los mp3 de AUDIOLIBROS COMPLETOS que ya están públicos en YouTube.
//
// DECISIÓN DE NICO (30/11/2026): el objetivo del sitio es que cada libro tenga su
// audio en YouTube, que es la única vía de monetización. El mp3 propio se guarda
// sólo el tiempo necesario: desde que se narra hasta que el video está público.
// Guardar los dos costaba ~96 GB en R2 (el plan gratis son 10).
//
// REGLAS DE SEGURIDAD (un mp3 borrado no vuelve: habría que narrar el libro de nuevo)
//   1. Sólo versiones con youtubeVideoId Y youtubePublic. Lo que está sólo en R2
//      no se toca nunca.
//   2. YouTube tiene que confirmar AHORA, por su API, que el video es NUESTRO, está
//      público, terminó de procesarse, se puede insertar y dura algo razonable
//      respecto de lo estimado (un video cortado o vacío no pasa).
//   3. El video tiene que tener 20 h o más de subido (youtubeSubidoEn): lo que se
//      subió en la corrida de ayer se borra en la de hoy. Los anteriores a esta
//      regla no tienen fecha y llevan semanas en el canal.
//   4. Si un mismo videoId aparece en más de una versión del catálogo, no se borra
//      ninguna: hay libros distintos apuntando al mismo video (ej. "Treasure
//      Island" y "La isla del tesoro") y uno de esos mp3 NO está en YouTube.
//   3b. El video tiene que durar lo mismo que el mp3 REAL (medido por tamaño y
//      bitrate, no la estimación del catálogo), con 5 segundos de margen. Hubo 72 videos
//      que se subieron sin el final; su mp3 es la única copia completa y se queda.
//      Si el mp3 no se puede medir, también se queda.
//   5. Ante cualquier duda o error, el mp3 se queda y se reintenta otro día.
//   6. Suelto sólo informa. Borra únicamente con APLICAR=1 (así lo llama el motor
//      diario desde que Nico lo confirmó); REQ_LIMIT pone un tope, 0 = sin tope.
//
// Uso:   npx tsx scripts/limpiar-audios-subidos.ts                        (simulacro)
//        APLICAR=1 REQ_LIMIT=50 npx tsx scripts/limpiar-audios-subidos.ts (borra)
import "dotenv/config";
import { prisma } from "./db";
import { r2Delete, r2Exists } from "../src/lib/r2";
import { segundosMp3Url } from "./lib/mp3";

const APLICAR = process.env.APLICAR === "1";
const LIMIT = Number(process.env.REQ_LIMIT ?? 0) || Infinity;
const ESPERA_MS = Number(process.env.LIMPIAR_ESPERA_HORAS ?? 20) * 3_600_000;
const HAY_R2 = !!(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET);
const HAY_YT = !!(process.env.GOOGLE_REFRESH_TOKEN && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

// La key de R2 de un audioUrl, o null si no es un audiolibro completo de NUESTRO R2.
export function keyFromUrl(url: string, pub = process.env.R2_PUBLIC_URL ?? ""): string | null {
  try {
    const m = url.match(/^https:\/\/([^/]+)\/(audiolibro\/[^/?#]+\.mp3)$/);
    if (!m) return null;
    const base = pub.replace(/\/+$/, "");
    if (base ? !url.startsWith(base + "/") : !/^pub-[a-z0-9]+\.r2\.dev$/.test(m[1])) return null;
    return decodeURIComponent(m[2]);
  } catch {
    return null;
  }
}

// "PT10H3M12S" → segundos.
export function segundosISO(d: string | null | undefined): number {
  const m = (d ?? "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + (+(m[4] ?? 0));
}

// ¿Este video justifica borrar el mp3? Devuelve null si sí, o el motivo si no.
// `estimado` es la duración que anotó el narrador (una estimación por largo del
// texto, no una medida): sirve sólo de primer filtro grueso. La comparación que
// decide es contra `real`, la duración medida del mp3 (ver motivoPorDuracionReal).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function motivoParaConservar(video: any | undefined, canalPropio: string, estimado: number | null | undefined): string | null {
  if (!video) return "YouTube no devuelve el video (borrado o privado)";
  if (video.snippet?.channelId !== canalPropio) return "el video no es de nuestro canal";
  if (video.status?.privacyStatus !== "public") return `el video está ${video.status?.privacyStatus ?? "sin estado"}`;
  if (video.status?.uploadStatus !== "processed") return `YouTube todavía no terminó de procesarlo (${video.status?.uploadStatus})`;
  if (video.status?.embeddable === false) return "el video no permite insertarse en el sitio";
  const dur = segundosISO(video.contentDetails?.duration);
  // (Eran 300 s; hay obras legítimas de 4 minutos, como "Mi último adiós". Lo que
  // garantiza que el video está entero es la comparación con el mp3 medido.)
  if (dur < 60) return `el video dura ${dur} s: demasiado corto para un libro`;
  if (estimado && dur < estimado * 0.6) return `el video dura ${Math.round(dur / 60)} min y se esperaban ~${Math.round(estimado / 60)}`;
  return null;
}

// El video tiene que contener el audio ENTERO. `real` = segundos medidos del mp3.
export function motivoPorDuracionReal(segVideo: number, real: number | null): string | null {
  if (!real) return "no pude medir cuánto dura el mp3 real";
  if (segVideo < real - 5) return `al video le falta el final: dura ${Math.round(segVideo / 60)} min y el audio ${Math.round(real / 60)}`;
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function consultarYouTube(ids: string[]): Promise<{ canal: string; videos: Map<string, any> }> {
  const { youtubeClient } = await import("./lib/youtube");
  const yt = youtubeClient();
  const canal = (await yt.channels.list({ part: ["id"], mine: true })).data.items?.[0]?.id;
  if (!canal) throw new Error("No pude identificar el canal propio en YouTube.");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const videos = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 50) {
    const r = await yt.videos.list({ part: ["snippet", "status", "contentDetails"], id: ids.slice(i, i + 50) });
    for (const v of r.data.items ?? []) videos.set(v.id!, v);
  }
  return { canal, videos };
}

async function main() {
  if (APLICAR && !(HAY_R2 && HAY_YT)) throw new Error("APLICAR=1 sin credenciales de R2 y de YouTube: no borro a ciegas.");
  const libros = await prisma.book.findMany({ select: { id: true, slug: true, audioVersions: true } });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Cand = { bookId: string; slug: string; idx: number; v: any; key: string };
  const candidatos: Cand[] = [];
  const usosDelVideo = new Map<string, number>();
  let soloR2 = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const versiones = new Map<string, any[]>();

  for (const b of libros) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let a: any[]; try { a = JSON.parse(b.audioVersions ?? "[]"); } catch { continue; }
    if (!Array.isArray(a)) continue;
    versiones.set(b.id, a);
    a.forEach((v, idx) => {
      if (v?.youtubeVideoId) usosDelVideo.set(v.youtubeVideoId, (usosDelVideo.get(v.youtubeVideoId) ?? 0) + 1);
      if (!v?.audioUrl) return;
      if (!(v.youtubeVideoId && v.youtubePublic)) { soloR2++; return; }
      const key = keyFromUrl(v.audioUrl);
      if (key) candidatos.push({ bookId: b.id, slug: b.slug, idx, v, key });
    });
  }

  const motivos = new Map<string, number>();
  const conservar = (c: Cand, motivo: string, detalle = true) => {
    motivos.set(motivo.replace(/\d+/g, "N"), (motivos.get(motivo.replace(/\d+/g, "N")) ?? 0) + 1);
    if (detalle) console.log(`   conservo ${c.slug} [${c.v.voiceId}]: ${motivo}`);
  };

  // Reglas que no necesitan consultar a YouTube.
  const ahora = Date.now();
  const porConsultar = candidatos.filter((c) => {
    if ((usosDelVideo.get(c.v.youtubeVideoId) ?? 0) > 1) { conservar(c, "su video figura en más de un libro del catálogo"); return false; }
    if (c.v.youtubeSubidoEn) {
      const t = Date.parse(c.v.youtubeSubidoEn);
      if (!Number.isFinite(t) || ahora - t < ESPERA_MS) { conservar(c, "el video se subió hace menos de 20 h", false); return false; }
    }
    return true;
  });

  if (!HAY_YT) {
    console.log(`\n🔎 En R2 y en YouTube: ${candidatos.length} · sólo en R2 (no se tocan): ${soloR2}`);
    console.log(`🧪 SIMULACRO SIN YOUTUBE: ${porConsultar.length} pasarían a consultarse. Faltan credenciales para confirmar cada video. Nada se borró.`);
    return;
  }

  const { canal, videos } = await consultarYouTube([...new Set(porConsultar.map((c) => c.v.youtubeVideoId))]);
  const aBorrar: Cand[] = [];
  for (const c of porConsultar) {
    const video = videos.get(c.v.youtubeVideoId);
    let motivo = motivoParaConservar(video, canal, c.v.durationSeconds);
    // Sólo se mide el mp3 de los que pasaron todo lo demás (es un pedido a R2 por archivo).
    if (!motivo) motivo = motivoPorDuracionReal(segundosISO(video.contentDetails?.duration), await segundosMp3Url(c.v.audioUrl));
    if (motivo) conservar(c, motivo); else aBorrar.push(c);
  }

  let borrados = 0, fallos = 0;
  const tocados = new Set<string>();
  for (const c of aBorrar) {
    if (borrados >= LIMIT) break;
    if (!APLICAR) { borrados++; continue; }
    try {
      await r2Delete(c.key);
      if (await r2Exists(c.key)) throw new Error("sigue existiendo después de borrar");
      const a = versiones.get(c.bookId)!;
      a[c.idx] = { ...c.v, audioUrl: null, audioBorradoEn: new Date().toISOString().slice(0, 10) };
      tocados.add(c.bookId);
      // Se guarda libro por libro: si el job muere a mitad de camino, el catálogo
      // no queda apuntando a archivos que ya no existen.
      await prisma.book.update({ where: { id: c.bookId }, data: { audioVersions: JSON.stringify(a) } });
      borrados++;
      console.log(`🗑  ${c.slug} [${c.v.voiceId}] → queda en https://youtu.be/${c.v.youtubeVideoId}`);
    } catch (e) {
      fallos++;
      console.error(`✗ ${c.slug} [${c.v.voiceId}]: no pude borrar ${c.key} (${(e as Error).message})`);
    }
  }

  console.log(`\n🔎 En R2 y en YouTube: ${candidatos.length} · sólo en R2 (no se tocan): ${soloR2}`);
  for (const [m, n] of motivos) console.log(`   conservados (${n}): ${m}`);
  if (fallos) console.log(`   ✗ ${fallos} no se pudieron borrar (se reintenta en la próxima corrida)`);
  const quedan = aBorrar.length - borrados;
  console.log(APLICAR
    ? `✅ Borrados ${borrados} mp3 de R2 (confirmados en YouTube) · quedan ${quedan} para las próximas corridas.`
    : `🧪 SIMULACRO: ${aBorrar.length} mp3 pasan todos los controles y se borrarían. Nada se borró.`);
}

// Sólo corre si se lo llama directo (las pruebas importan las funciones sin ejecutar).
if (process.argv[1]?.endsWith("limpiar-audios-subidos.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
}

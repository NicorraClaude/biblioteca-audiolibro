// Sube a YouTube los AUDIOLIBROS COMPLETOS (Capa 1, dominio público), en español
// y en inglés.
// Son videos de varias horas: tapa fija + audio entero. Es el contenido con más
// tiempo de reproducción del canal y el que YouTube más recomienda.
//
// Reglas (las mismas que los resúmenes, por algo):
//   · Español primero, después inglés (decisión de Nico, 30/11/2026: todo audio
//     narrado tiene que terminar en YouTube, que es la única vía de monetización;
//     el mp3 propio se borra una vez que el video está público). Los videos en
//     inglés llevan título y descripción en inglés y van a su propia lista.
//   · Los tomos de obras en varios volúmenes también se suben, con el número de
//     tomo en el título para que no se confundan entre sí.
//   · Solo dominio público (Capa 1). Nunca un libro con copyright.
//   · Solo narración propia (voces onyx/nova). Las grabaciones de LibriVox son de
//     otras personas: quedan en la ficha, no se re-publican en nuestro canal.
//   · Registro durable en R2 ANTES de seguir: un video subido y no anotado es un
//     duplicado mañana. Y además se consulta el canal por título.
//
// Uso:  REQ_LIMIT=2 npx tsx scripts/upload-audiolibros-youtube.ts
//       YT_SIMULAR=1 ... (muestra qué subiría, sin subir)
import "dotenv/config";
import { prisma, sleep } from "./db";
import { makeVideo } from "./lib/video";
import { uploadVideo, titulosPublicados, normalizarTitulo, asegurarPlaylist, agregarAPlaylist, youtubeClient } from "./lib/youtube";
import { tituloEspanol } from "./lib/titulo-es";
import { r2GetText, r2Put } from "../src/lib/r2";
import { segundosMp3Archivo, segundosMp3Url } from "./lib/mp3";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";

const LIMIT = Number(process.env.REQ_LIMIT ?? 2);
const MAX_MS = Number(process.env.YT_LIBROS_MIN ?? 0) * 60_000;
const INICIO = Date.now();
const SIMULAR = process.env.YT_SIMULAR === "1";
// Cuota de la API o tope diario de videos del canal ("The user has exceeded the
// number of videos they may upload"): en los dos casos no tiene sentido seguir hoy.
const TOPE_YOUTUBE = /quota|uploadLimitExceeded|rateLimitExceeded|dailyLimitExceeded|exceeded the number of videos/i;
const REEMPLAZOS_MAX = Number(process.env.YT_REEMPLAZOS ?? 60);
const SOLO_SLUGS = (process.env.SOLO_SLUGS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const SITE = "https://biblioteca-audiolibros.vercel.app";
const REGISTRO = "youtube/subidos.json";
const PLAYLIST = {
  es: {
    titulo: "Audiolibros completos en español",
    descripcion: "Libros enteros narrados en español, gratis y sin registro. Obras de dominio público. También en texto y audio en " + SITE,
  },
  en: {
    titulo: "Full audiobooks in English",
    descripcion: "Complete public-domain books narrated in English, free and with no sign-up. Text and audio also at " + SITE,
  },
};
type Idioma = "es" | "en";

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
});

// Baja un mp3 de R2 al disco EN FLUJO (sin cargarlo entero en memoria).
// Un audiolibro de 12 horas son cientos de MB: juntarlo en un Buffer hacía que el
// runner de GitHub se quedara sin memoria y muriera ("the hosted runner lost
// communication with the server", 15/10/2026).
async function downloadFromR2(key: string, dest: string): Promise<void> {
  const res = await s3.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET!, Key: key }));
  await pipeline(res.Body as Readable, createWriteStream(dest));
}

function keyFromUrl(url: string): string {
  const pub = (process.env.R2_PUBLIC_URL ?? "").replace(/\/+$/, "");
  return url.startsWith(pub) ? url.slice(pub.length + 1) : url;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const idiomaDe = (v: any, book: any): string => v.language ?? book.language;

// La versión narrada por nosotros que todavía no tiene video. Si el libro tiene
// pendientes en los dos idiomas, primero la de español (la otra va en otra corrida).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function versionParaSubir(book: any, idioma?: Idioma): any | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let a: any[]; try { a = JSON.parse(book.audioVersions ?? "[]"); } catch { return null; }
  if (!Array.isArray(a)) return null;
  const sirve = (l: Idioma) => a.find((v) =>
    v && v.status === "ready" && typeof v.audioUrl === "string" && v.audioUrl.startsWith("http") &&
    idiomaDe(v, book) === l &&
    ["onyx", "nova"].includes(v.voiceId) && !v.youtubeVideoId) ?? null;
  if (idioma) return sirve(idioma);
  return sirve("es") ?? sirve("en");
}

// Clave del registro durable. La de español es la histórica (sin sufijo): cambiarla
// haría que los 500 videos ya subidos parecieran pendientes.
export const claveRegistro = (slug: string, idioma: string) =>
  idioma === "es" ? `${slug}:completo` : `${slug}:completo:${idioma}`;

// Número de tomo si el título lo trae ("Oliver Twist, Vol. 2 (of 3)" → "2").
export function numeroDeTomo(titulo: string): string | null {
  return titulo.match(/\b(?:vol\.?|volume|volumen|tomo)\s*(\d{1,3})/i)?.[1] ?? null;
}

// El catálogo guarda algunos tomos con el número dos veces ("Oliver Twist, Vol. 2
// (of 3) - Tomo 2"): para el video se saca la repetición. En inglés, además, el
// "- Tomo N" que agrega el catálogo pasa a ", Vol. N".
export function sinTomoRepetido(titulo: string, idioma: Idioma): string {
  let t = titulo;
  const fin = t.match(/^(.*?)\s+-\s+Tomo\s+0*(\d{1,3})$/i);
  if (fin && Number(numeroDeTomo(fin[1]) ?? NaN) === Number(fin[2])) t = fin[1].trim();
  if (idioma === "en") t = t.replace(/\s+-\s+Tomo\s+0*(\d{1,3})$/i, ", Vol. $1");
  return t;
}

// El título para el video no puede perder el tomo: sin él, los tres tomos de una
// obra tendrían el mismo título y el control de repetidos anotaría el video del
// tomo 1 en los otros dos.
export function conTomo(titulo: string, tituloCatalogo: string, idioma: Idioma): string {
  const n = numeroDeTomo(tituloCatalogo);
  if (!n || Number(numeroDeTomo(titulo) ?? NaN) === Number(n)) return titulo;
  return `${titulo}, ${idioma === "es" ? "Tomo" : "Vol."} ${n}`;
}

function horas(seg: number | null | undefined): string {
  if (!seg) return "";
  const h = Math.floor(seg / 3600), m = Math.round((seg % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

// YouTube rechaza el video entero ("invalid video keywords") si una etiqueta trae
// < > o comas, o si entre todas pasan de ~500 caracteres. Un título de catálogo
// largo ("The Philippine Islands, 1493-1898 — Volume 26 of 55…") lo disparaba.
export function etiquetasValidas(crudas: string[]): string[] {
  const out: string[] = []; let total = 0;
  for (const c of crudas) {
    const t = String(c ?? "").replace(/[<>,"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim();
    if (!t || out.some((x) => x.toLowerCase() === t.toLowerCase())) continue;
    if (total + t.length + 3 > 400) continue; // +3: coma y comillas que suma YouTube
    out.push(t); total += t.length + 3;
  }
  return out.slice(0, 15);
}

// ¿A este video le falta el final? `real` = segundos medidos del mp3.
export const videoCortado = (segVideo: number, real: number | null) => !!real && segVideo < real - 5;

// "PT10H3M12S" → segundos.
export function segundosISO(d: string | null | undefined): number {
  const m = (d ?? "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+(m[3] ?? 0)) * 60 + (+(m[4] ?? 0));
}

// Recorta un título a `max` caracteres conservando el número de tomo al final.
export function recortarSinPerderTomo(titulo: string, max: number, idioma: Idioma): string {
  if (titulo.length <= max) return titulo;
  const n = numeroDeTomo(titulo);
  if (!n) return titulo.slice(0, max);
  const cola = `… ${idioma === "es" ? "Tomo" : "Vol."} ${n}`;
  const base = titulo.replace(/[\s,;:([-]*\b(?:vol\.?|volume|volumen|tomo)\s*\d{1,3}.*$/i, "");
  return base.slice(0, max - cola.length).trimEnd() + cola;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function metadataEn(book: any, dur: number | null) {
  const d = horas(dur);
  const titulo = sinTomoRepetido(book.title, "en");
  // El sufijo es lo que distingue este video del de español del mismo libro: si el
  // título es largo se recorta el título, nunca el sufijo.
  const sufijo = ` — Full Audiobook in English · ${book.author}`.slice(0, 60);
  const title = recortarSinPerderTomo(titulo, 100 - sufijo.length, "en") + sufijo;
  const description = [
    `${titulo}, by ${book.author}. Full audiobook${d ? `, ${d}` : ""}.`,
    ``,
    `Public-domain work, narrated with a synthetic voice. Free, no sign-up, uncut.`,
    ``,
    `📖 Full text and more audiobooks: ${SITE}/libro/${book.slug}`,
    ``,
    `#audiobook #fullaudiobook #classics #literature #publicdomain`,
  ].join("\n");
  const tags = etiquetasValidas(["audiobook", "full audiobook", "audiobook in english", "literature", "classics", "public domain", book.title, book.author]);
  return { title, description, tags };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function metadata(book: any, es: { titulo: string; autor: string }, dur: number | null) {
  const d = horas(dur);
  const original = es.titulo !== book.title ? ` (título original: ${book.title})` : "";
  // Sin tomo, el título sale igual que siempre (los ~500 ya subidos no cambian).
  // Con tomo, se recorta el nombre y no el número: si no, dos tomos de un título
  // largo quedarían iguales y uno se anotaría con el video del otro.
  const largo = `${es.titulo} — Audiolibro completo en español · ${es.autor}`;
  const title = largo.length > 100 && numeroDeTomo(es.titulo)
    ? recortarSinPerderTomo(es.titulo, 100 - " — Audiolibro completo".length, "es") + " — Audiolibro completo"
    : largo.slice(0, 100);
  const description = [
    `${es.titulo}, de ${es.autor}${original}. Audiolibro completo${d ? `, ${d}` : ""}.`,
    ``,
    `Obra de dominio público, narrada con voz sintética. Gratis, sin registro y sin cortes.`,
    ``,
    `📖 El texto completo, el resumen y más audiolibros: ${SITE}/libro/${book.slug}`,
    ``,
    `Si te gusta escuchar mientras hacés otra cosa, dejá el video de fondo: se sigue reproduciendo.`,
    ``,
    `#audiolibro #audiolibrocompleto #audiolibrosenespañol #clasicos #literatura`,
  ].join("\n");
  const tags = etiquetasValidas(["audiolibro", "audiolibro completo", "audiolibro en español", "literatura", "clásicos", es.titulo, book.title, es.autor]);
  return { title, description, tags };
}

// REEMPLAZO DE VIDEOS CORTADOS (decisión de Nico, 1/12/2026).
// Hasta el 30/11/2026 el video se armaba con la duración ESTIMADA como tope, y a
// ~105 videos les quedó afuera el final. YouTube no deja cambiar el archivo de un
// video, así que hay que subir uno nuevo y borrar el viejo (se pierden sus vistas
// y comentarios: Nico lo sabe y lo aprobó). Va en dos tiempos, para que el libro
// nunca quede sin video:
//   1. Se sube el video completo y el catálogo pasa a apuntar al nuevo. El viejo
//      queda anotado en `youtubeReemplaza` y sigue público.
//   2. En una corrida posterior, cuando YouTube confirma que el nuevo es nuestro,
//      público, procesado y dura lo que el audio, recién ahí se borra el viejo.
// No se tocan los videos que figuran en más de un libro del catálogo, ni versiones
// cuyo mp3 ya no está (sin mp3 no hay con qué rehacer el video).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function reemplazarCortados(all: any[], registro: Record<string, string>): Promise<number> {
  const yt = youtubeClient();
  const canal = (await yt.channels.list({ part: ["id"], mine: true })).data.items?.[0]?.id;
  if (!canal) throw new Error("no pude identificar el canal propio");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const traer = async (ids: string[]) => { const m = new Map<string, any>(); for (let i = 0; i < ids.length; i += 50) { const r = await yt.videos.list({ part: ["snippet", "status", "contentDetails"], id: ids.slice(i, i + 50) }); for (const v of r.data.items ?? []) m.set(v.id!, v); } return m; };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const versiones = (b: any): any[] => { try { const a = JSON.parse(b.audioVersions ?? "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guardar = async (b: any, a: any[]) => { b.audioVersions = JSON.stringify(a); await prisma.book.update({ where: { id: b.id }, data: { audioVersions: b.audioVersions } }); };

  const usos = new Map<string, number>();
  for (const b of all) for (const v of versiones(b)) if (v?.youtubeVideoId) usos.set(v.youtubeVideoId, (usos.get(v.youtubeVideoId) ?? 0) + 1);

  // ── Tiempo 2: borrar los viejos cuyo reemplazo ya está confirmado.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const porConfirmar: { b: any; i: number }[] = [];
  for (const b of all) versiones(b).forEach((v, i) => { if (v?.youtubeReemplaza && v.youtubeVideoId) porConfirmar.push({ b, i }); });
  if (porConfirmar.length) {
    const info = await traer([...new Set(porConfirmar.flatMap(({ b, i }) => { const v = versiones(b)[i]; return [v.youtubeVideoId, v.youtubeReemplaza]; }))]);
    let borrados = 0, esperan = 0;
    for (const { b, i } of porConfirmar) {
      const a = versiones(b); const v = a[i];
      const nuevo = info.get(v.youtubeVideoId), viejo = info.get(v.youtubeReemplaza);
      const durNuevo = segundosISO(nuevo?.contentDetails?.duration);
      const nuevoBien = nuevo && nuevo.snippet?.channelId === canal && nuevo.status?.privacyStatus === "public" &&
        nuevo.status?.uploadStatus === "processed" && v.durationSeconds > 0 && !videoCortado(durNuevo, v.durationSeconds);
      // El nuevo se perdió o YouTube lo rechazó: si el viejo sigue público, la ficha
      // vuelve al viejo (cortado, pero es un video) y queda otra vez como candidata.
      const nuevoRoto = !nuevo || ["failed", "rejected", "deleted"].includes(nuevo.status?.uploadStatus ?? "") || nuevo.snippet?.channelId !== canal;
      if (nuevoRoto && viejo && viejo.snippet?.channelId === canal && viejo.status?.privacyStatus === "public") {
        const { youtubeReemplaza, youtubeSubidoEn: _s, ...resto } = v;
        a[i] = { ...resto, youtubeVideoId: youtubeReemplaza };
        await guardar(b, a);
        registro[claveRegistro(b.slug, idiomaDe(v, b))] = youtubeReemplaza;
        await r2Put(REGISTRO, JSON.stringify(registro, null, 1), "application/json");
        console.log(`  ↩︎ ${b.slug}: el video nuevo ${v.youtubeVideoId} no sirve (${nuevo?.status?.uploadStatus ?? "no aparece"}); vuelvo al anterior ${youtubeReemplaza} y se reintenta.`);
        continue;
      }
      if (!nuevoBien) { esperan++; console.log(`  ⏳ ${b.slug}: el video nuevo (${v.youtubeVideoId}) todavía no está confirmado (${nuevo?.status?.uploadStatus ?? "no aparece"}, ${durNuevo} s de ${v.durationSeconds}). El viejo sigue público.`); continue; }
      if ((usos.get(v.youtubeReemplaza) ?? 0) > 0) { console.log(`  ⚠️  ${b.slug}: el video viejo ${v.youtubeReemplaza} figura en otra ficha; no lo borro.`); continue; }
      try {
        if (viejo) {
          if (viejo.snippet?.channelId !== canal) throw new Error("el video viejo no es de nuestro canal");
          // Última comprobación: sólo se borra un video que dura MENOS que su reemplazo.
          if (!(segundosISO(viejo.contentDetails?.duration) < durNuevo - 5)) throw new Error("el video viejo no es más corto que el nuevo: no lo borro");
          await yt.videos.delete({ id: v.youtubeReemplaza });
        }
        const { youtubeReemplaza, ...resto } = v;
        a[i] = { ...resto, youtubeReemplazadoEn: new Date().toISOString().slice(0, 10) };
        await guardar(b, a);
        borrados++;
        console.log(`  🗑  ${b.slug}: borrado el video cortado ${youtubeReemplaza} → queda https://youtu.be/${v.youtubeVideoId}`);
      } catch (e) {
        const msg = (e as Error).message;
        console.error(`  ✗ ${b.slug}: no pude borrar el video viejo ${v.youtubeReemplaza} (${msg})`);
        if (/quota|rateLimitExceeded|dailyLimitExceeded/i.test(msg)) break;
      }
    }
    console.log(`\n♻️  Videos cortados: ${borrados} viejos borrados · ${esperan} esperando que YouTube termine de procesar el nuevo.`);
  }

  // ── Tiempo 1: subir el video completo de los que siguen cortados.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const candidatos: { b: any; i: number }[] = [];
  for (const b of all) versiones(b).forEach((v, i) => {
    if (v && v.status === "ready" && typeof v.audioUrl === "string" && v.audioUrl.startsWith("http") &&
      ["onyx", "nova"].includes(v.voiceId) && v.youtubeVideoId && v.youtubePublic && !v.youtubeReemplaza && !v.youtubeReemplazadoEn &&
      usos.get(v.youtubeVideoId) === 1 && ["es", "en"].includes(idiomaDe(v, b))) candidatos.push({ b, i });
  });
  if (!candidatos.length) return 0;
  const info = await traer(candidatos.map(({ b, i }) => versiones(b)[i].youtubeVideoId));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cortados: { b: any; i: number; real: number; dur: number }[] = [];
  for (const { b, i } of candidatos) {
    const v = versiones(b)[i]; const video = info.get(v.youtubeVideoId);
    // Sólo videos nuestros, públicos y ya procesados: de lo demás se ocupan otros controles.
    if (!video || video.snippet?.channelId !== canal || video.status?.uploadStatus !== "processed" || video.status?.privacyStatus !== "public") continue;
    const dur = segundosISO(video.contentDetails?.duration);
    const real = await segundosMp3Url(v.audioUrl);
    if (real && videoCortado(dur, real)) cortados.push({ b, i, real, dur });
  }
  // Primero los que más perdieron.
  cortados.sort((x, y) => (y.real - y.dur) - (x.real - x.dur));
  console.log(`\n✂️  Videos a los que les falta el final: ${cortados.length} · en esta corrida: ${Math.min(cortados.length, REEMPLAZOS_MAX)}`);

  let hechos = 0, tope = false;
  for (const { b: book, i, dur } of cortados.slice(0, REEMPLAZOS_MAX)) {
    if (MAX_MS && Date.now() - INICIO > MAX_MS) { console.log(`\n⏱  Tope de ${MAX_MS / 60_000} min alcanzado.`); break; }
    const a = versiones(book); const v = a[i];
    const idioma: Idioma = idiomaDe(v, book) === "en" ? "en" : "es";
    const dir = await mkdtemp(path.join(tmpdir(), "ytrep-"));
    const audioPath = path.join(dir, "audio.mp3"), videoPath = path.join(dir, "video.mp4");
    try {
      await downloadFromR2(keyFromUrl(v.audioUrl), audioPath);
      const real = await segundosMp3Archivo(audioPath);
      if (!real) throw new Error("no pude medir la duración real del mp3");
      if (!videoCortado(dur, real)) continue; // medido en disco no está cortado: no se toca
      // ¿Ya se subió el reemplazo en una corrida que murió antes de guardar el
      // catálogo? El registro de R2 lo sabe. Si ese video existe y sirve, se adopta
      // en vez de subir un tercero.
      const anotado = registro[claveRegistro(book.slug, idioma)];
      if (anotado && anotado !== v.youtubeVideoId && (usos.get(anotado) ?? 0) === 0) {
        const cand = (await traer([anotado])).get(anotado);
        const estado = cand?.status?.uploadStatus;
        const sirve = cand && cand.snippet?.channelId === canal && cand.status?.privacyStatus === "public" &&
          (estado === "uploaded" || (estado === "processed" && !videoCortado(segundosISO(cand.contentDetails?.duration), real)));
        if (sirve) {
          a[i] = { ...v, durationSeconds: real, youtubeVideoId: anotado, youtubePublic: true, youtubeSubidoEn: new Date().toISOString(), youtubeReemplaza: v.youtubeVideoId };
          await guardar(book, a);
          usos.set(anotado, 1);
          console.log(`\n↺ ${book.slug}: el reemplazo ya estaba subido (${anotado}); lo adopto sin volver a subir.`);
          continue;
        }
      }
      let meta;
      if (idioma === "en") meta = metadataEn(book, real);
      else { const es = await tituloEspanol(book); meta = metadata(book, { ...es, titulo: conTomo(sinTomoRepetido(es.titulo, "es"), book.title, "es") }, real); }
      console.log(`\n→ ${book.slug} [${v.voiceId}/${idioma}] el video dura ${horas(dur)} y el audio ${horas(real)}: lo subo completo`);
      await makeVideo({ coverUrl: book.coverImageUrl, slug: book.slug, audioPath, outPath: videoPath, largo: true, duracionSegundos: real + 2 });
      const nuevoId = await uploadVideo({ videoPath, title: meta.title, description: meta.description, tags: meta.tags, language: idioma, privacyStatus: "public" });
      const viejoId = v.youtubeVideoId;
      console.log(`  ✓ nuevo: https://youtu.be/${nuevoId} (reemplaza a ${viejoId}, que se borra cuando YouTube confirme el nuevo)`);
      // Primero el catálogo (ahí queda anotado cuál es el viejo): si después falla
      // el registro, la próxima corrida no vuelve a subirlo.
      a[i] = { ...v, durationSeconds: real, youtubeVideoId: nuevoId, youtubePublic: true, youtubeSubidoEn: new Date().toISOString(), youtubeReemplaza: viejoId };
      await guardar(book, a);
      registro[claveRegistro(book.slug, idioma)] = nuevoId;
      try { await r2Put(REGISTRO, JSON.stringify(registro, null, 1), "application/json"); }
      catch (e) { console.error(`  ✗ Subido pero NO pude anotarlo en R2 (${(e as Error).message}). Corto para no duplicar.`); process.exit(1); }
      hechos++;
      try { await agregarAPlaylist(await asegurarPlaylist(PLAYLIST[idioma].titulo, PLAYLIST[idioma].descripcion), nuevoId); }
      catch (e) { console.error(`  ⚠️  no pude agregarlo a la lista: ${(e as Error).message}`); }
      await sleep(300);
    } catch (e) {
      const msg = (e as Error).message;
      console.error(`  ✗ ${book.slug}: ${msg}`);
      if (TOPE_YOUTUBE.test(msg)) { console.log("  ⏸  YouTube no acepta más videos por hoy. Sigo en la próxima corrida."); tope = true; break; }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  console.log(`\n♻️  Subidos ${hechos} videos completos en reemplazo de cortados.`);
  // Negativo = YouTube cortó por tope: main no intenta subidas nuevas hoy.
  return tope ? -hechos - 1 : hechos;
}

async function main() {
  if (!process.env.GOOGLE_REFRESH_TOKEN) throw new Error("Falta GOOGLE_REFRESH_TOKEN");
  if (!process.env.R2_BUCKET) throw new Error("Falta R2 config.");
  const txt = await r2GetText(REGISTRO);
  if (txt === null) throw new Error(`No encuentro ${REGISTRO} en R2. No subo nada a ciegas.`);
  const registro = JSON.parse(txt) as Record<string, string>;

  const all = await prisma.book.findMany({ where: { status: "published", contentLayer: 1 } });

  // Lo que el registro ya tiene vuelve al catálogo (por si un guardado se perdió).
  let recuperados = 0;
  for (const b of all) {
    // Cada idioma tiene su propia clave: el video en español de un libro nunca
    // puede quedar anotado en su versión en inglés (ni al revés).
    for (const idioma of ["es", "en"] as Idioma[]) {
      const id = registro[claveRegistro(b.slug, idioma)];
      const v = versionParaSubir(b, idioma);
      if (!id || !v) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a: any[] = JSON.parse(b.audioVersions ?? "[]");
      // La clave no distingue voces: si otra versión ya tiene ese video (ej. Don
      // Quijote, onyx subido y nova no), el video es de la otra, no de ésta.
      if (a.some((x) => x?.youtubeVideoId === id)) continue;
      const i = a.findIndex((x) => x.voiceId === v.voiceId && x.audioUrl === v.audioUrl);
      if (i < 0) continue;
      a[i] = { ...a[i], youtubeVideoId: id, youtubePublic: true };
      b.audioVersions = JSON.stringify(a);
      await prisma.book.update({ where: { id: b.id }, data: { audioVersions: b.audioVersions } });
      recuperados++;
    }
  }
  if (recuperados) console.log(`↺ ${recuperados} videoId(s) recuperados del registro de R2.`);

  // REEMPLAZO de videos cortados: va antes que las subidas nuevas (un video al que
  // le falta el final es un defecto a la vista de quien lo escucha).
  let reemplazados = 0, topeEnReemplazos = false;
  if (!SIMULAR && REEMPLAZOS_MAX > 0 && !SOLO_SLUGS.length) {
    try { reemplazados = await reemplazarCortados(all, registro); if (reemplazados < 0) { topeEnReemplazos = true; reemplazados = -reemplazados - 1; } }
    catch (e) { console.error(`⚠️  Reemplazo de videos cortados: ${(e as Error).message}`); }
  }

  // Orden: los más populares primero (descargas de Gutenberg) y, entre ellos, los
  // que ya tienen el resumen en YouTube: así el canal ofrece las dos piezas juntas.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const conResumen = (b: any) => { try { return JSON.parse(b.summary ?? "{}").es?.resumen?.youtubeVideoId ? 1 : 0; } catch { return 0; } };
  const listos = all.filter((b) => versionParaSubir(b));
  // Español primero (es el público del canal); dentro de cada idioma, lo de siempre.
  const esIngles = (b: (typeof all)[number]) => (idiomaDe(versionParaSubir(b), b) === "en" ? 1 : 0);
  listos.sort((a, b) => esIngles(a) - esIngles(b) || conResumen(b) - conResumen(a) || (b.downloadCount ?? 0) - (a.downloadCount ?? 0));
  const elegibles = SOLO_SLUGS.length ? listos.filter((b) => SOLO_SLUGS.includes(b.slug)) : listos;
  const pend = topeEnReemplazos ? [] : elegibles.slice(0, Math.max(0, LIMIT - reemplazados));
  if (topeEnReemplazos) console.log("⏸  YouTube ya cortó por tope en los reemplazos: hoy no intento subidas nuevas.");
  console.log(`\n📚 Audiolibros completos a subir: ${pend.length} (de ${listos.length} pendientes)\n`);

  const enCanal = SIMULAR ? new Map<string, string>() : await titulosPublicados();
  const reemplazoDe = new Map<string, string>();
  for (const b of all) { try { for (const x of JSON.parse(b.audioVersions ?? "[]")) if (x?.youtubeReemplaza && x.youtubeVideoId) reemplazoDe.set(x.youtubeReemplaza, x.youtubeVideoId); } catch { /* sin versiones */ } }
  let done = 0, anotados = 0, cuotaAgotada = false;
  const errores: string[] = [];

  for (const book of pend) {
    if (MAX_MS && Date.now() - INICIO > MAX_MS) { console.log(`\n⏱  Tope de ${MAX_MS / 60_000} min alcanzado.`); break; }
    const v = versionParaSubir(book);
    if (!v) continue;
    const idioma: Idioma = idiomaDe(v, book) === "en" ? "en" : "es";
    const clave = claveRegistro(book.slug, idioma);
    let meta;
    if (idioma === "en") meta = metadataEn(book, v.durationSeconds);
    else {
      const es = await tituloEspanol(book);
      meta = metadata(book, { ...es, titulo: conTomo(sinTomoRepetido(es.titulo, "es"), book.title, "es") }, v.durationSeconds);
    }
    console.log(`\n→ ${book.slug} [${v.voiceId}/${idioma}] ${horas(v.durationSeconds)}`);
    if (SIMULAR) { console.log(`  [simulación] ${meta.title}\n${meta.description.split("\n").map((l) => "    | " + l).join("\n")}`); done++; continue; }

    // Si ese título corresponde a un video cortado que ya tiene reemplazo, vale el nuevo.
    const yaCrudo = enCanal.get(normalizarTitulo(meta.title));
    const ya = yaCrudo ? (reemplazoDe.get(yaCrudo) ?? yaCrudo) : undefined;
    if (ya) { console.log(`  ⏭️  ya está en el canal (${ya}): lo anoto y sigo.`); registro[clave] = ya; await r2Put(REGISTRO, JSON.stringify(registro, null, 1), "application/json"); anotados++; continue; }

    const dir = await mkdtemp(path.join(tmpdir(), "ytlib-"));
    const audioPath = path.join(dir, "audio.mp3");
    const videoPath = path.join(dir, "video.mp4");
    try {
      console.log("  · descargando audio de R2...");
      await downloadFromR2(keyFromUrl(v.audioUrl), audioPath);
      console.log("  · armando mp4 (tapa + audio largo)...");
      // La duración se MIDE del archivo. La del catálogo es una estimación por largo
      // del texto y makeVideo la usa de tope: cuando el audio real era más largo, el
      // video perdía el final. Si no se puede medir, no se sube (mejor pendiente que cortado).
      const real = await segundosMp3Archivo(audioPath);
      if (!real) throw new Error("no pude medir la duración real del mp3: no lo subo para no cortarlo");
      await makeVideo({ coverUrl: book.coverImageUrl, slug: book.slug, audioPath, outPath: videoPath, largo: true, duracionSegundos: real + 2 });
      console.log(`  · subiendo (${((await stat(videoPath)).size / 1024 / 1024).toFixed(0)} MB)...`);
      const videoId = await uploadVideo({ videoPath, title: meta.title, description: meta.description, tags: meta.tags, language: idioma, privacyStatus: "public" });
      console.log(`  ✓ videoId: ${videoId} → https://youtu.be/${videoId}`);

      registro[clave] = videoId;
      try {
        await r2Put(REGISTRO, JSON.stringify(registro, null, 1), "application/json");
      } catch (e) {
        console.error(`  ✗ Subido pero NO pude anotarlo en R2 (${(e as Error).message}). Corto para no duplicar.`);
        process.exit(1);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a: any[] = JSON.parse(book.audioVersions ?? "[]");
      const i = a.findIndex((x) => x.voiceId === v.voiceId && x.audioUrl === v.audioUrl);
      // youtubeSubidoEn: la limpieza de R2 espera 20 h desde acá antes de borrar el mp3.
      // durationSeconds pasa a ser la duración medida (antes era la estimada).
      if (i >= 0) a[i] = { ...a[i], durationSeconds: real, youtubeVideoId: videoId, youtubePublic: true, youtubeSubidoEn: new Date().toISOString() };
      await prisma.book.update({ where: { id: book.id }, data: { audioVersions: JSON.stringify(a) } });
      done++;
      enCanal.set(normalizarTitulo(meta.title), videoId);
      try { await agregarAPlaylist(await asegurarPlaylist(PLAYLIST[idioma].titulo, PLAYLIST[idioma].descripcion), videoId); console.log(`  ✓ agregado a la lista "${PLAYLIST[idioma].titulo}"`); }
      catch (e) { console.error(`  ⚠️  no pude agregarlo a la lista: ${(e as Error).message}`); }
      await sleep(300);
    } catch (e) {
      const msg = (e as Error).message;
      if (TOPE_YOUTUBE.test(msg)) {
        cuotaAgotada = true;
        console.log("  ⏸  YouTube: cuota diaria agotada. Corto acá.");
      } else { errores.push(`${book.slug}: ${msg}`); console.error(`  ✗ ${msg}`); }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (cuotaAgotada) break;
  }
  if (errores.length) { console.error(`\n⚠️  ${errores.length} fallaron:`); for (const e of errores) console.error(`   · ${e}`); }
  if (pend.length > 0 && done === 0 && anotados === 0 && !cuotaAgotada && !errores.length) { console.error("\n✗ Había para subir y no entró ninguno."); process.exit(1); }
  console.log(`\n✅ Subidos ${done} audiolibros completos${cuotaAgotada ? " · techo de cuota" : ""}.\n`);
}

// Sólo corre si se lo llama directo (las pruebas importan las funciones sin ejecutar).
if (process.argv[1]?.endsWith("upload-audiolibros-youtube.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
}

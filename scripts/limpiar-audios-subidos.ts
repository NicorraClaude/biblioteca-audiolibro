// Borra de R2 los mp3 de AUDIOLIBROS COMPLETOS que ya están públicos en YouTube.
//
// DECISIÓN DE NICO (30/11/2026): el objetivo del sitio es que cada libro tenga su
// audio en YouTube, que es la única vía de monetización. El mp3 propio se guarda
// sólo el tiempo necesario: desde que se narra hasta que el video está público.
// Guardar los dos costaba ~96 GB en R2 (el plan gratis son 10).
//
// REGLAS DE SEGURIDAD (un mp3 borrado no vuelve: habría que narrar el libro de nuevo)
//   · Sólo se borra si la versión tiene youtubeVideoId Y youtubePublic.
//   · Y sólo si YouTube confirma AHORA que el video está visible (oembed = 200).
//     Ante cualquier otra respuesta o error de red, NO se borra: se deja para la
//     próxima corrida.
//   · Un audio que está sólo en R2 (sin video) no se toca nunca.
//   · Corre ANTES de la subida del día: lo subido hoy recién se borra mañana, con
//     el video ya procesado por YouTube.
//   · Por defecto sólo informa. Borra únicamente con APLICAR=1.
//
// Uso:   npx tsx scripts/limpiar-audios-subidos.ts            (simulacro)
//        APLICAR=1 npx tsx scripts/limpiar-audios-subidos.ts  (borra)
//        REQ_LIMIT=5 ...                                      (tope de archivos)
import "dotenv/config";
import { prisma, sleep } from "./db";
import { r2Delete, r2Exists } from "../src/lib/r2";

const APLICAR = process.env.APLICAR === "1";
const LIMIT = Number(process.env.REQ_LIMIT ?? 0) || Infinity;
// Sin credenciales (prueba local) se puede simular igual, salteando el chequeo en R2.
const HAY_R2 = !!(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET);

export function keyFromUrl(url: string, pub = process.env.R2_PUBLIC_URL ?? ""): string | null {
  // Sólo archivos de la carpeta de audiolibros completos, y sólo de NUESTRO R2.
  const m = url.match(/^https:\/\/([^/]+)\/(audiolibro\/[^?#]+\.mp3)$/);
  if (!m) return null;
  const base = pub.replace(/\/+$/, "");
  if (base && !url.startsWith(base + "/")) return null;
  if (!base && !/^pub-[a-z0-9]+\.r2\.dev$/.test(m[1])) return null;
  return decodeURIComponent(m[2]);
}

// true = visible · false = YouTube dice que no · null = no se pudo saber.
async function videoPublico(id: string): Promise<boolean | null> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`);
      if (r.status === 200) return true;
      if (r.status === 401 || r.status === 403 || r.status === 404) return false;
    } catch { /* red: reintento */ }
    await sleep(800 * (i + 1));
  }
  return null;
}

async function main() {
  if (APLICAR && !HAY_R2) throw new Error("APLICAR=1 sin credenciales de R2: no borro a ciegas.");
  const libros = await prisma.book.findMany({ select: { id: true, slug: true, audioVersions: true } });
  let candidatos = 0, borrados = 0, sinVideo = 0, dudosos = 0, soloR2 = 0;

  for (const b of libros) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let a: any[]; try { a = JSON.parse(b.audioVersions ?? "[]"); } catch { continue; }
    if (!Array.isArray(a)) continue;
    let cambio = false;

    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (!v?.audioUrl) continue;
      if (!(v.youtubeVideoId && v.youtubePublic)) { soloR2++; continue; } // sólo en R2: no se toca
      const key = keyFromUrl(v.audioUrl);
      if (!key) continue;
      if (borrados >= LIMIT) continue;
      candidatos++;

      const ok = await videoPublico(v.youtubeVideoId);
      if (ok === false) { sinVideo++; console.log(`⚠️  ${b.slug} [${v.voiceId}]: el video ${v.youtubeVideoId} NO está visible → conservo el mp3`); continue; }
      if (ok === null) { dudosos++; console.log(`…  ${b.slug} [${v.voiceId}]: no pude consultar YouTube → conservo el mp3`); continue; }

      if (!APLICAR) { borrados++; continue; }
      try {
        await r2Delete(key);
        // Confirmar que de verdad ya no está antes de sacarlo del catálogo.
        if (await r2Exists(key)) throw new Error("sigue existiendo después de borrar");
        a[i] = { ...v, audioUrl: null, audioBorradoEn: new Date().toISOString().slice(0, 10) };
        cambio = true;
        borrados++;
        console.log(`🗑  ${b.slug} [${v.voiceId}] → queda en https://youtu.be/${v.youtubeVideoId}`);
      } catch (e) {
        dudosos++;
        console.error(`✗ ${b.slug} [${v.voiceId}]: no pude borrar ${key} (${(e as Error).message})`);
      }
    }
    if (cambio) await prisma.book.update({ where: { id: b.id }, data: { audioVersions: JSON.stringify(a) } });
  }

  console.log(`\n🔎 En R2 y en YouTube: ${candidatos} · sólo en R2 (no se tocan): ${soloR2}`);
  if (sinVideo || dudosos) console.log(`   conservados por las dudas: ${sinVideo} con video no visible · ${dudosos} sin poder comprobar`);
  console.log(APLICAR ? `✅ Borrados ${borrados} mp3 de R2 (ya están en YouTube).` : `🧪 SIMULACRO: se borrarían ${borrados} mp3. Nada se borró.`);
}

// Sólo corre si se lo llama directo (los tests importan keyFromUrl sin ejecutar).
if (process.argv[1]?.endsWith("limpiar-audios-subidos.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
}

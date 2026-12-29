// Agrega, en la descripción de los videos de RESÚMENES de libros con derechos, el
// link para comprar el libro en la web de su editorial (decisión de Nico, 29/12/2026).
// Sólo toca videos del canal propio y sólo agrega una línea: el resto de la
// descripción, el título y las etiquetas quedan como están. Si la línea ya está
// (con el mismo link), no hace nada: se puede correr todos los días.
//
// Uso:  npx tsx scripts/actualizar-links-youtube.ts            (simulacro: lista qué cambiaría)
//       APLICAR=1 REQ_LIMIT=150 npx tsx scripts/actualizar-links-youtube.ts
import "dotenv/config";
import { prisma } from "./db";
import { youtubeClient } from "./lib/youtube";
import { conLinkEditorial, lineaCompraYouTube, type LinkCompra } from "./lib/links-compra";

const APLICAR = process.env.APLICAR === "1";
const LIMIT = Number(process.env.REQ_LIMIT ?? 0) || Infinity;
const MARCA = "🛒 Conseguí el libro original en su sitio oficial";
const MARCA_EN = "🛒 Get the original book from its official site";

// Inserta (o reemplaza) la línea de compra. Va justo después de la línea que manda
// a la ficha del sitio; si no la encuentra, al principio del segundo párrafo.
export function conLineaDeCompra(descripcion: string, linea: string): string {
  // Salen también las dos líneas viejas ("En esa misma página está el link…"): con
  // el link de la editorial a la vista, "esa misma página" ya no se entiende.
  const lineas = descripcion.split("\n").filter((l) => !l.startsWith(MARCA) && !l.startsWith(MARCA_EN) &&
    !l.startsWith("🛒 En esa misma página") && !l.startsWith("(Comprándolo desde ahí"));
  let i = lineas.findIndex((l) => l.includes("/libro/"));
  if (i < 0) i = Math.min(1, lineas.length - 1);
  lineas.splice(i + 1, 0, "", linea);
  return lineas.join("\n").replace(/\n{3,}/g, "\n\n").slice(0, 4900);
}

async function main() {
  const libros = await prisma.book.findMany({ where: { contentLayer: 2 }, select: { slug: true, summary: true, affiliateLinks: true } });
  type Tarea = { slug: string; videoId: string; linea: string };
  const tareas: Tarea[] = [];
  let sinLink = 0;
  for (const b of libros) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let s: any; try { s = JSON.parse(b.summary ?? "{}"); } catch { continue; }
    let links: LinkCompra[] = []; try { links = JSON.parse(b.affiliateLinks ?? "[]"); } catch { links = []; }
    links = conLinkEditorial(b.slug, links);
    for (const idioma of ["es", "en"] as const) {
      const videoId = s?.[idioma]?.resumen?.youtubeVideoId;
      if (!videoId) continue;
      const linea = lineaCompraYouTube(links, idioma);
      if (!linea) { sinLink++; continue; }
      tareas.push({ slug: b.slug, videoId, linea });
    }
  }
  console.log(`\n🛒 Videos de resúmenes con derechos: ${tareas.length + sinLink} · con link de editorial: ${tareas.length} · sin ficha oficial: ${sinLink}`);
  if (!tareas.length) return;
  if (!process.env.GOOGLE_REFRESH_TOKEN) { console.log("Sin credenciales de YouTube: no consulto ni cambio nada."); return; }

  const yt = youtubeClient();
  const canal = (await yt.channels.list({ part: ["id"], mine: true })).data.items?.[0]?.id;
  if (!canal) throw new Error("No pude identificar el canal propio en YouTube.");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const videos = new Map<string, any>();
  const ids = [...new Set(tareas.map((t) => t.videoId))];
  for (let i = 0; i < ids.length; i += 50) {
    const r = await yt.videos.list({ part: ["snippet", "status"], id: ids.slice(i, i + 50) });
    for (const v of r.data.items ?? []) videos.set(v.id!, v);
  }

  let hechos = 0, yaEstaban = 0, noEstan = 0, fallos = 0;
  for (const t of tareas) {
    const v = videos.get(t.videoId);
    // Sólo videos nuestros y públicos: uno retirado o pasado a privado no se toca.
    if (!v || v.snippet?.channelId !== canal || v.status?.privacyStatus !== "public") { noEstan++; continue; }
    const actual: string = v.snippet.description ?? "";
    if (actual.includes(t.linea)) { yaEstaban++; continue; }
    if (hechos >= LIMIT) continue;
    const nueva = conLineaDeCompra(actual, t.linea);
    if (!APLICAR) { hechos++; console.log(`  [simulacro] ${t.slug} (${t.videoId}): ${t.linea}`); continue; }
    try {
      // videos.update reemplaza el snippet entero: se reenvía todo lo que ya tenía.
      await yt.videos.update({
        part: ["snippet"],
        requestBody: { id: t.videoId, snippet: {
          title: v.snippet.title, description: nueva, tags: v.snippet.tags ?? [],
          categoryId: v.snippet.categoryId,
          ...(v.snippet.defaultLanguage ? { defaultLanguage: v.snippet.defaultLanguage } : {}),
          ...(v.snippet.defaultAudioLanguage ? { defaultAudioLanguage: v.snippet.defaultAudioLanguage } : {}),
        } },
      });
      hechos++;
      console.log(`  ✓ ${t.slug} (${t.videoId})`);
    } catch (e) {
      fallos++;
      const msg = (e as Error).message;
      console.error(`  ✗ ${t.slug} (${t.videoId}): ${msg}`);
      if (/quota|rateLimitExceeded|dailyLimitExceeded/i.test(msg)) { console.log("  ⏸  Cuota de YouTube agotada. Sigo en la próxima corrida."); break; }
    }
  }
  console.log(`\n${APLICAR ? "✅ Descripciones actualizadas" : "🧪 SIMULACRO, cambiarían"}: ${hechos} · ya lo tenían: ${yaEstaban} · no están en el canal (retirados o privados): ${noEstan}${fallos ? ` · fallaron: ${fallos}` : ""}`);
}

if (process.argv[1]?.endsWith("actualizar-links-youtube.ts")) {
  main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
}

// Link de compra OFICIAL de cada libro con derechos vigentes: la ficha del libro en
// la web de su editorial (decisión de Nico, 29/12/2026, después de la falta de
// derechos de autor que Grijalbo le puso al canal por un resumen).
//
// Los datos viven en scripts/data/links-editorial.json: { slug: { editorial, url } }.
// REGLA: ahí sólo entran URLs comprobadas una por una (la página abre y es de ese
// libro). Si no hay ficha oficial comprobada, el libro queda sólo con Amazon: un
// link roto o a otro libro es peor que ninguno.
import { readFileSync } from "node:fs";
import path from "node:path";

export type LinkEditorial = { editorial: string; url: string };
export type LinkCompra = { store: string; url: string; oficial?: boolean };

let cache: Record<string, LinkEditorial> | null = null;
export function linksEditoriales(): Record<string, LinkEditorial> {
  if (!cache) {
    // Si el archivo falta o está roto, que falle: seguir con {} le quitaría el link
    // oficial a todos los libros sin que nadie se entere.
    cache = JSON.parse(readFileSync(path.join(process.cwd(), "scripts/data/links-editorial.json"), "utf8"));
  }
  return cache!;
}

// Devuelve la lista de links con el de la editorial PRIMERO. No duplica ni pisa
// los demás (Amazon, Bajalibros). Si el libro no tiene link oficial, la deja igual.
export function conLinkEditorial(slug: string, links: LinkCompra[], datos = linksEditoriales()): LinkCompra[] {
  const sinOficial = (links ?? []).filter((l) => l && !l.oficial);
  const e = datos[slug];
  if (!e?.url || !/^https:\/\//.test(e.url)) return sinOficial;
  return [{ store: e.editorial, url: e.url, oficial: true }, ...sinOficial];
}

// La línea que va en la descripción del video de YouTube.
export function lineaCompraYouTube(links: LinkCompra[], idioma: "es" | "en" = "es"): string | null {
  const o = (links ?? []).find((l) => l?.oficial && l.url);
  if (!o) return null;
  return idioma === "es"
    ? `🛒 Conseguí el libro original en su sitio oficial (${o.store}): ${o.url}`
    : `🛒 Get the original book from its official site (${o.store}): ${o.url}`;
}

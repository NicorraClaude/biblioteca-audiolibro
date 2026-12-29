// Pone en el catálogo (prisma/seed-data.json) el link oficial de la editorial de
// cada libro con derechos, primero en la lista de "Dónde conseguirlo".
// Uso: node scripts/aplicar-links-editorial.mjs   (se puede correr las veces que haga falta)
import fs from "node:fs";
const datos = JSON.parse(fs.readFileSync("scripts/data/links-editorial.json", "utf8"));
const F = "prisma/seed-data.json";
const crudo = fs.readFileSync(F, "utf8");
// Se respeta la sangría que ya tiene el archivo: si no, el diff es el archivo entero.
const sangria = (crudo.match(/^\[\n( +)\{/) ?? [, "  "])[1].length;
const libros = JSON.parse(crudo);
let puestos = 0, sinLink = 0;
for (const b of libros) {
  if (b.contentLayer !== 2) continue;
  let links = []; try { links = JSON.parse(b.affiliateLinks ?? "[]"); } catch { links = []; }
  const resto = links.filter((l) => l && !l.oficial);
  const e = datos[b.slug];
  const nuevos = e?.url && /^https:\/\//.test(e.url) ? [{ store: e.editorial, url: e.url, oficial: true }, ...resto] : resto;
  if (e?.url) puestos++; else sinLink++;
  b.affiliateLinks = JSON.stringify(nuevos);
}
fs.writeFileSync(F, JSON.stringify(libros, null, sangria) + "\n");
console.log(`Link de la editorial: ${puestos} libros · sin ficha oficial comprobada (quedan con Amazon): ${sinLink}`);

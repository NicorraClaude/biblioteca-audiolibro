// Fusiona dos snapshots de seed-data.json SIN descartar nada.
// Unión por slug; por campo se queda con el valor más "rico".
import fs from 'fs';

const A = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); // base (origin) — define el orden
const B = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')); // local
const OUT = process.argv[4];

// Campos de CONTENIDO: gana el más largo / no nulo (contenido caro e irrecuperable).
const RICH = new Set([
  'summary', 'librivoxUrl', 'coverImageUrl', 'affiliateLinks', 'audioVersions',
  'ebookPdfUrl', 'ebookEpubUrl', 'textPath', 'description', 'licenseRecord', 'categories',
]);
// Campos numéricos: gana el mayor.
const MAXN = new Set(['downloadCount', 'viewsCached']);

const empty = (v) => v === null || v === undefined || v === '' || v === '[]' || v === '{}';

function pick(field, a, b) {
  if (empty(a)) return b;
  if (empty(b)) return a;
  if (MAXN.has(field)) return Math.max(Number(a) || 0, Number(b) || 0);
  if (RICH.has(field)) return String(b).length > String(a).length ? b : a;
  return b; // resto: gana el working local (es la edición más reciente)
}

// audioVersions se fusiona POR VERSIÓN (voz + idioma), no sólo "gana el más largo":
//   · El video de YouTube se une: si un lado lo tiene y el elegido no, se copia.
//     (Un checkout viejo, más largo porque aún trae el audioUrl, le ganaba a uno
//     nuevo que ya tenía el videoId, y el video se perdía del catálogo.)
//   · Un mp3 borrado de R2 no "resucita": si cualquiera de los dos lados marcó la
//     versión con audioBorradoEn, queda sin audioUrl… pero SÓLO si la versión tiene
//     video. Sin video no se anula nunca: dejaría el libro mudo.
const lista = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : []; } catch { return []; } };
const claveVersion = (v) => `${v?.voiceId}|${v?.language ?? ''}`;
function fusionarVersiones(elegido, a, b) {
  const otros = [...lista(a), ...lista(b)].filter(Boolean);
  let cambio = false;
  const out = lista(elegido).map((v) => {
    if (!v) return v;
    const grupo = otros.filter((o) => claveVersion(o) === claveVersion(v));
    let r = v;
    if (!r.youtubeVideoId) {
      const conVideo = grupo.find((o) => o.youtubeVideoId);
      if (conVideo) {
        r = { ...r, youtubeVideoId: conVideo.youtubeVideoId, youtubePublic: conVideo.youtubePublic ?? false };
        if (conVideo.youtubeSubidoEn) r.youtubeSubidoEn = conVideo.youtubeSubidoEn;
        cambio = true;
      }
    }
    // Video reemplazado (el anterior estaba cortado): gana el lado que hizo el
    // reemplazo, aunque el "elegido" sea el otro. Si no, una corrida que arrancó
    // antes devolvería el catálogo al video viejo, que se borra del canal.
    const reemplazo = grupo.find((o) => (o.youtubeReemplaza || o.youtubeReemplazadoEn) && o.youtubeVideoId);
    if (reemplazo && !r.youtubeReemplaza && !r.youtubeReemplazadoEn && r.youtubeVideoId !== reemplazo.youtubeVideoId) {
      r = { ...r, youtubeVideoId: reemplazo.youtubeVideoId, youtubePublic: reemplazo.youtubePublic ?? true };
      for (const k of ['youtubeSubidoEn', 'youtubeReemplaza', 'youtubeReemplazadoEn', 'durationSeconds']) if (reemplazo[k] != null) r[k] = reemplazo[k];
      cambio = true;
    }
    // Reemplazo ya confirmado de un lado y todavía pendiente del otro: queda confirmado.
    const confirmado = grupo.find((o) => o.youtubeReemplazadoEn && o.youtubeVideoId === r.youtubeVideoId);
    if (confirmado && r.youtubeReemplaza) {
      const { youtubeReemplaza: _viejo, ...resto } = r;
      r = { ...resto, youtubeReemplazadoEn: confirmado.youtubeReemplazadoEn };
      cambio = true;
    }
    const borrado = grupo.find((o) => o.audioBorradoEn);
    if (borrado && r.youtubeVideoId && (r.audioUrl || !r.audioBorradoEn)) {
      r = { ...r, audioUrl: null, audioBorradoEn: borrado.audioBorradoEn };
      cambio = true;
    }
    return r;
  });
  if (!cambio) return elegido;
  return typeof elegido === 'string' ? JSON.stringify(out) : out;
}

function mergeBook(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = pick(k, a[k], b[k]);
  if (!empty(out.audioVersions)) out.audioVersions = fusionarVersiones(out.audioVersions, a.audioVersions, b.audioVersions);
  return out;
}

const bm = new Map(B.map((x) => [x.slug, x]));
const am = new Map(A.map((x) => [x.slug, x]));
const merged = A.map((a) => mergeBook(a, bm.get(a.slug)));
const extras = B.filter((b) => !am.has(b.slug));
merged.push(...extras);

fs.writeFileSync(OUT, JSON.stringify(merged, null, 2) + '\n');
console.log(`base=${A.length} local=${B.length} → merged=${merged.length} (nuevos de local: ${extras.length})`);
console.log('  ' + extras.map((e) => e.slug).join('\n  '));

// Uso:
//   git show origin/main:prisma/seed-data.json > /tmp/seed-origin.json
//   cp prisma/seed-data.json /tmp/seed-local.json
//   node scripts/merge-seed.mjs /tmp/seed-origin.json /tmp/seed-local.json prisma/seed-data.json
//
// POR QUÉ EXISTE: el merge de texto de git sobre seed-data.json PIERDE libros y
// campos en silencio (comprobado: se comió un libro entero y dos portadas). El
// `summary` es contenido caro e irrecuperable. Este script hace unión por slug y
// se queda con el valor más rico de cada campo, así ningún lado se descarta.

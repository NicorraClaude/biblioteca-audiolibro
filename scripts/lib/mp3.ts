// Duración REAL de un mp3 de los nuestros, sin ffprobe: tamaño × 8 / bitrate.
// Vale porque el narrador genera mp3 de bitrate constante (los 762 audiolibros
// medidos el 30/11/2026 son de 48 kbps). Si el archivo trae cabecera de bitrate
// variable (Xing/VBRI) o no se entiende, devuelve null: quien llama decide, y ante
// la duda NO se borra nada ni se recorta ningún video.
//
// POR QUÉ EXISTE: la duración guardada en el catálogo (durationSeconds) es una
// estimación por largo del texto. El video se armaba con esa estimación como tope,
// así que cuando el audio real era más largo el video perdía el final (72 de 486
// videos, mediana 25 minutos). Y la limpieza comparaba contra la misma estimación,
// o sea que no lo veía.
import { open, stat } from "node:fs/promises";

const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

// kbps del primer cuadro de audio (Layer III), o null.
export function kbpsDeCabecera(u: Uint8Array): number | null {
  let o = 0;
  if (u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) {
    o = 10 + (((u[6] & 127) << 21) | ((u[7] & 127) << 14) | ((u[8] & 127) << 7) | (u[9] & 127));
  }
  for (; o < u.length - 4; o++) {
    if (u[o] !== 0xff || (u[o + 1] & 0xe0) !== 0xe0) continue;
    const version = (u[o + 1] >> 3) & 3, capa = (u[o + 1] >> 1) & 3, indice = u[o + 2] >> 4;
    if (version === 1 || capa !== 1 || indice === 0 || indice === 15) continue; // no es un cuadro válido
    // Bitrate variable: el tamaño ya no alcanza para saber la duración.
    const cuadro = Buffer.from(u.subarray(o, Math.min(u.length, o + 200))).toString("latin1");
    if (/Xing|VBRI/.test(cuadro)) return null;
    return (version === 3 ? KBPS_V1 : KBPS_V2)[indice] || null;
  }
  return null;
}

export function segundosMp3(cabecera: Uint8Array, bytesTotales: number): number | null {
  const kbps = kbpsDeCabecera(cabecera);
  if (!kbps || !Number.isFinite(bytesTotales) || bytesTotales <= 0) return null;
  return Math.round((bytesTotales * 8) / (kbps * 1000));
}

export async function segundosMp3Archivo(ruta: string): Promise<number | null> {
  const f = await open(ruta, "r");
  try {
    const buf = Buffer.alloc(16384);
    const { bytesRead } = await f.read(buf, 0, buf.length, 0);
    return segundosMp3(buf.subarray(0, bytesRead), (await stat(ruta)).size);
  } finally { await f.close(); }
}

export async function segundosMp3Url(url: string): Promise<number | null> {
  for (let intento = 0; intento < 4; intento++) {
    try {
      const r = await fetch(url, { headers: { Range: "bytes=0-16383" } });
      if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 3000 * (intento + 1))); continue; }
      if (r.status !== 206) return null;
      const total = Number((r.headers.get("content-range") ?? "").split("/")[1]);
      return segundosMp3(new Uint8Array(await r.arrayBuffer()), total);
    } catch { await new Promise((s) => setTimeout(s, 2000)); }
  }
  return null;
}

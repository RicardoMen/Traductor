// Tabla de letras de Mega Man Zero (Zero/ZX Legacy Collection). No es ASCII.
// Mensajes terminados en 0xFF dentro del segmento .data del main.
const ONE: Record<number, string> = { 0x00: ' ', 0xe5: '!', 0xeb: "'", 0xca: '?', 0xfc: '{n}', 0xfd: '{p}' };
for (let i = 0; i < 10; i++) ONE[0x01 + i] = String(i); // dígitos: por verificar en el juego
for (let i = 0; i < 26; i++) {
  ONE[0x0b + i] = String.fromCharCode(65 + i);
  ONE[0x25 + i] = String.fromCharCode(97 + i);
}
const F0: Record<number, string> = {
  0x10: 'á', 0x13: 'ã', 0x14: 'é', 0x15: 'ê', 0x16: 'í', 0x17: 'ó', 0x19: 'õ', 0x1a: 'ú', 0x1b: 'ç',
  0x28: 'ñ', 0x2a: '¡', 0x2b: '¿', 0xe9: '.', 0xec: ',',
};
const hex = (b: number) => b.toString(16).padStart(2, '0');

export function decodeZero(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if ((c === 0xf0 || c === 0xf3) && i + 1 < b.length) {
      const n = b[++i];
      out += c === 0xf0 && F0[n] ? F0[n] : `{f${c === 0xf0 ? 0 : 3}:${hex(n)}}`;
    } else out += ONE[c] ?? `{${hex(c)}}`;
  }
  return out;
}

const REV = new Map<string, number[]>();
for (const [b, ch] of Object.entries(ONE)) REV.set(ch, [Number(b)]);
for (const [b, ch] of Object.entries(F0)) REV.set(ch, [0xf0, Number(b)]);

export function encodeZero(text: string): Uint8Array {
  const out: number[] = [];
  const tokens = text.replace(/\r?\n/g, '{n}').match(/\{(?:f[03]:)?[0-9a-f]{2}\}|\{[np]\}|[\s\S]/gi) ?? [];
  for (const t of tokens) {
    const code = /^\{(?:(f[03]):)?([0-9a-f]{2})\}$/i.exec(t);
    if (code) {
      if (code[1]) out.push(parseInt(code[1], 16));
      out.push(parseInt(code[2], 16));
      continue;
    }
    // Letra sin código conocido: se usa sin acento; si tampoco existe, '?'
    const known = REV.get(t.toLowerCase() === '{n}' || t.toLowerCase() === '{p}' ? t.toLowerCase() : t)
      ?? REV.get(t.normalize('NFD')[0]) ?? [0xca];
    out.push(...known);
  }
  return new Uint8Array(out);
}

export function findZeroMessages(buf: Uint8Array): Array<{ offset: number; length: number; text: string }> {
  const found: Array<{ offset: number; length: number; text: string }> = [];
  let start = 0;
  for (let end = 0; end < buf.length; end++) {
    if (buf[end] !== 0xff) continue;
    let s = Math.max(start, end - 4000);
    start = end + 1;
    // Saltar tablas u otros datos que preceden al primer mensaje de un bloque
    const portrait = buf.subarray(s, end).indexOf(0xf3);
    if (portrait >= 0) s += portrait;
    else {
      for (let i = s; i < Math.min(end, s + 200); i++) {
        if (buf[i] === 0xf0) i++;
        else if (ONE[buf[i]] === undefined && buf[i] < 0xc0) s = i + 1;
      }
    }
    if (end - s < 6) continue;
    const text = decodeZero(buf.subarray(s, end));
    const plain = text.replace(/\{[^}]*\}/g, ' ');
    const words = plain.match(/(?<![A-Za-zÀ-ÿ])[A-Za-z]?[a-zà-ÿ]{2,}(?![A-Za-zÀ-ÿ])/g)?.length ?? 0;
    const unknown = text.match(/\{[0-9a-f]{2}\}/g)?.length ?? 0;
    if (words >= 2 && unknown <= text.length * 0.08) found.push({ offset: s, length: end - s, text });
  }
  return found;
}

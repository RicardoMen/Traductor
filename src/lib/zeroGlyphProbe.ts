import { decompressLz4Block, parseNso0Header } from './switchNso';
import { decodeZero, encodeZero, findZeroMessages } from './zeroText';

export type GlyphProbeMode = 'f0' | 'single';

export interface GlyphProbePreset {
  id: string;
  label: string;
  mode: GlyphProbeMode;
  start: number;
  end: number;
}

export const GLYPH_PROBE_PRESETS: GlyphProbePreset[] = [
  { id: 'f0-00', label: 'F0 00–1F', mode: 'f0', start: 0x00, end: 0x1f },
  { id: 'f0-10', label: 'F0 10–2F (á–¿)', mode: 'f0', start: 0x10, end: 0x2f },
  { id: 'f0-20', label: 'F0 20–3F', mode: 'f0', start: 0x20, end: 0x3f },
  { id: 'f0-40', label: 'F0 40–5F', mode: 'f0', start: 0x40, end: 0x5f },
  { id: 'f0-d0', label: 'F0 D0–EF', mode: 'f0', start: 0xd0, end: 0xef },
  { id: 's-40', label: 'Byte 3F–5E', mode: 'single', start: 0x3f, end: 0x5e },
  { id: 's-60', label: 'Byte 60–7F', mode: 'single', start: 0x60, end: 0x7f },
  { id: 's-80', label: 'Byte 80–9F', mode: 'single', start: 0x80, end: 0x9f },
  { id: 's-a0', label: 'Byte A0–BF', mode: 'single', start: 0xa0, end: 0xbf },
  { id: 's-c0', label: 'Byte C0–DF', mode: 'single', start: 0xc0, end: 0xdf },
];

const hex2 = (b: number) => b.toString(16).padStart(2, '0');

/**
 * Generates a labeled glyph test string that fits strictly within `maxBytes`
 * using only characters guaranteed to be 1-byte in zeroText.ts (0-9, a-f, space, {n}).
 * Keeps an existing leading {f3:xx} portrait tag so the game renders the dialogue box normally.
 */
export function buildGlyphProbeText(opts: {
  mode: GlyphProbeMode;
  start: number;
  end: number;
  maxBytes: number;
  originalEnglish?: string;
}): { text: string; byteLength: number; includedCount: number; totalRequested: number } {
  const portraitMatch = opts.originalEnglish ? /^(\{f3:[0-9a-f]{2}\})/i.exec(opts.originalEnglish) : null;
  const prefix = portraitMatch ? portraitMatch[1] : '';

  const start = Math.max(0, Math.min(0xfe, opts.start));
  const end = Math.max(start, Math.min(0xfe, opts.end));
  const totalRequested = end - start + 1;

  const items: string[] = [];
  let bestText = prefix;
  let bestLen = encodeZero(prefix).length;

  for (let code = start; code <= end; code++) {
    // Avoid 0xFC ({n}), 0xFD ({p}), 0xFF (end terminator) in single-byte probes
    if (opts.mode === 'single' && (code === 0xf0 || code === 0xf3 || code === 0xfc || code === 0xfd || code === 0xff)) {
      continue;
    }
    const label = hex2(code);
    const token = opts.mode === 'f0' ? `{f0:${label}}` : `{${label}}`;
    const nextItem = `${label}${token}`;
    const candidateItems = [...items, nextItem];
    const parts: string[] = [];
    for (let i = 0; i < candidateItems.length; i++) {
      if (i > 0) {
        parts.push(i % 4 === 0 ? '{n}' : ' ');
      }
      parts.push(candidateItems[i]);
    }
    const candidate = prefix + parts.join('');
    const len = encodeZero(candidate).length;
    if (len > opts.maxBytes) break;
    items.push(nextItem);
    bestText = candidate;
    bestLen = len;
  }

  return {
    text: bestText,
    byteLength: bestLen,
    includedCount: items.length,
    totalRequested,
  };
}

function getDataSegment(bytes: Uint8Array): Uint8Array {
  const hdr = parseNso0Header(bytes);
  if (!hdr) return bytes;
  const seg = hdr.segments.data;
  if (seg.fileOffset >= bytes.length || seg.fileSize === 0) return new Uint8Array(0);
  const raw = bytes.subarray(seg.fileOffset, Math.min(bytes.length, seg.fileOffset + seg.fileSize));
  if (!seg.compressed) {
    return raw.subarray(0, Math.min(raw.length, seg.decompressedSize));
  }
  return decompressLz4Block(raw, seg.decompressedSize);
}

interface CodeStats {
  enCount: number;
  ptCount: number;
  enSample: string;
  ptSample: string;
}

const KNOWN_SINGLE = new Set<number>([0x00, 0xe5, 0xeb, 0xca, 0xf0, 0xf3, 0xfc, 0xfd, 0xff]);
for (let i = 0; i < 10; i++) KNOWN_SINGLE.add(0x01 + i);
for (let i = 0; i < 26; i++) {
  KNOWN_SINGLE.add(0x0b + i);
  KNOWN_SINGLE.add(0x25 + i);
}

function scanDataCodes(
  buf: Uint8Array,
  f0Map: Map<number, CodeStats>,
  hiMap: Map<number, CodeStats>,
  side: 'en' | 'pt',
): number {
  const msgs = findZeroMessages(buf);
  for (const m of msgs) {
    const slice = buf.subarray(m.offset, m.offset + m.length);
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i];
      if (b === 0xf3 && i + 1 < slice.length) {
        i++;
        continue;
      }
      if (b === 0xf0 && i + 1 < slice.length) {
        const sub = slice[++i];
        const cur = f0Map.get(sub) ?? { enCount: 0, ptCount: 0, enSample: '', ptSample: '' };
        if (side === 'en') {
          cur.enCount++;
          if (!cur.enSample) {
            const ctxStart = Math.max(0, i - 7);
            const ctxEnd = Math.min(slice.length, i + 7);
            cur.enSample = decodeZero(slice.subarray(ctxStart, ctxEnd));
          }
        } else {
          cur.ptCount++;
          if (!cur.ptSample) {
            const ctxStart = Math.max(0, i - 7);
            const ctxEnd = Math.min(slice.length, i + 7);
            cur.ptSample = decodeZero(slice.subarray(ctxStart, ctxEnd));
          }
        }
        f0Map.set(sub, cur);
        continue;
      }
      if (!KNOWN_SINGLE.has(b)) {
        const cur = hiMap.get(b) ?? { enCount: 0, ptCount: 0, enSample: '', ptSample: '' };
        if (side === 'en') {
          cur.enCount++;
          if (!cur.enSample) {
            const ctxStart = Math.max(0, i - 6);
            const ctxEnd = Math.min(slice.length, i + 6);
            cur.enSample = decodeZero(slice.subarray(ctxStart, ctxEnd));
          }
        } else {
          cur.ptCount++;
          if (!cur.ptSample) {
            const ctxStart = Math.max(0, i - 6);
            const ctxEnd = Math.min(slice.length, i + 6);
            cur.ptSample = decodeZero(slice.subarray(ctxStart, ctxEnd));
          }
        }
        hiMap.set(b, cur);
      }
    }
  }
  return msgs.length;
}

export interface ZeroGlyphInspection {
  enMessageCount: number;
  ptMessageCount: number;
  f0Codes: Array<{ code: number; enCount: number; ptCount: number; sample: string }>;
  unknownSingleCodes: Array<{ code: number; enCount: number; ptCount: number; sample: string }>;
  summaryText: string;
}

export function inspectZeroGlyphCodes(
  enBytes: Uint8Array,
  ptBytes?: Uint8Array | null,
): ZeroGlyphInspection {
  const f0Map = new Map<number, CodeStats>();
  const hiMap = new Map<number, CodeStats>();

  const enData = getDataSegment(enBytes);
  const enMessageCount = scanDataCodes(enData, f0Map, hiMap, 'en');

  let ptMessageCount = 0;
  if (ptBytes) {
    const ptData = getDataSegment(ptBytes);
    ptMessageCount = scanDataCodes(ptData, f0Map, hiMap, 'pt');
  }

  const f0Codes = Array.from(f0Map.entries())
    .map(([code, s]) => ({
      code,
      enCount: s.enCount,
      ptCount: s.ptCount,
      sample: s.ptSample || s.enSample,
    }))
    .sort((a, b) => a.code - b.code);

  const unknownSingleCodes = Array.from(hiMap.entries())
    .map(([code, s]) => ({
      code,
      enCount: s.enCount,
      ptCount: s.ptCount,
      sample: s.ptSample || s.enSample,
    }))
    .sort((a, b) => a.code - b.code);

  const lines: string[] = [
    `=== INSPECCIÓN DE CÓDIGOS F0 / BYTES EN DIÁLOGOS ZERO ===`,
    `Mensajes EN: ${enMessageCount}${ptBytes ? ` | Mensajes PT: ${ptMessageCount}` : ''}`,
    '',
    `[CÓDIGOS 0xF0 xx] (${f0Codes.length} distintos)`,
  ];
  if (f0Codes.length === 0) {
    lines.push('  (ninguno)');
  } else {
    for (const r of f0Codes) {
      lines.push(
        `  f0:${hex2(r.code)}  EN=${r.enCount}${ptBytes ? `  PT=${r.ptCount}` : ''}  muestra: ${r.sample}`,
      );
    }
  }

  lines.push('', `[BYTES SUELTOS FUERA DE ONE] (${unknownSingleCodes.length} distintos)`);
  if (unknownSingleCodes.length === 0) {
    lines.push('  (ninguno)');
  } else {
    for (const r of unknownSingleCodes) {
      lines.push(
        `  0x${hex2(r.code)}   EN=${r.enCount}${ptBytes ? `  PT=${r.ptCount}` : ''}  muestra: ${r.sample}`,
      );
    }
  }

  return {
    enMessageCount,
    ptMessageCount,
    f0Codes,
    unknownSingleCodes,
    summaryText: lines.join('\n'),
  };
}

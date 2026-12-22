import { decompressLz4Block, parseNso0Header, type Nso0SegmentHeader } from './switchNso';
import { decodeZero } from './zeroText';

export interface DiffHunk {
  segment: 'text' | 'rodata' | 'data' | 'raw';
  offset: number;
  length: number;
  baseHex: string;
  modHex: string;
  baseZero: string;
  modZero: string;
  likelyKind: 'code_or_ptr' | 'zero_text' | 'bitmap_or_table';
}

export interface NsoBinaryDiffReport {
  totalChangedBytes: number;
  totalHunks: number;
  segmentSummaries: Array<{
    segment: 'text' | 'rodata' | 'data' | 'raw';
    baseLen: number;
    modLen: number;
    changedBytes: number;
    hunkCount: number;
  }>;
  hunks: DiffHunk[];
  summaryText: string;
}

function getSegBytes(bytes: Uint8Array, seg: Nso0SegmentHeader): Uint8Array {
  if (seg.fileOffset >= bytes.length || seg.fileSize === 0) return new Uint8Array(0);
  const raw = bytes.subarray(seg.fileOffset, Math.min(bytes.length, seg.fileOffset + seg.fileSize));
  if (!seg.compressed) {
    return raw.subarray(0, Math.min(raw.length, seg.decompressedSize));
  }
  return decompressLz4Block(raw, seg.decompressedSize);
}

function hexSlice(buf: Uint8Array, start: number, len: number): string {
  const s = Math.max(0, start);
  const e = Math.min(buf.length, s + len);
  const out: string[] = [];
  for (let i = s; i < e; i++) {
    out.push(buf[i].toString(16).padStart(2, '0'));
  }
  return out.join(' ');
}

function classifyHunk(
  seg: 'text' | 'rodata' | 'data' | 'raw',
  base: Uint8Array,
  mod: Uint8Array,
  offset: number,
  length: number,
): DiffHunk['likelyKind'] {
  if (seg === 'text') return 'code_or_ptr';
  // Check whether surrounding bytes contain printable Zero letters or 0xF0/0xF3/0xFF
  const s = Math.max(0, offset - 8);
  const e = Math.min(Math.min(base.length, mod.length), offset + length + 8);
  let letterLike = 0;
  let hasF0 = false;
  for (let i = s; i < e; i++) {
    const b = mod[i];
    if (b === 0xf0) hasF0 = true;
    if (b === 0x00 || (b >= 0x0b && b <= 0x3e) || b === 0xfc || b === 0xfd) letterLike++;
  }
  if (e > s && (letterLike / (e - s) >= 0.55 || (hasF0 && letterLike >= 4))) {
    return 'zero_text';
  }
  // Check 8-byte aligned pointer pattern (many zero high bytes)
  if (seg === 'rodata' && length <= 16 && offset % 8 === 0) {
    return 'code_or_ptr';
  }
  return 'bitmap_or_table';
}

function diffBuffer(
  seg: 'text' | 'rodata' | 'data' | 'raw',
  base: Uint8Array,
  mod: Uint8Array,
  maxHunksForSeg = 25,
): { changedBytes: number; hunkCount: number; hunks: DiffHunk[] } {
  const common = Math.min(base.length, mod.length);
  let changedBytes = 0;
  let hunkCount = 0;
  const hunks: DiffHunk[] = [];

  let i = 0;
  while (i < common) {
    if (base[i] === mod[i]) {
      i++;
      continue;
    }
    const start = i;
    let lastDiff = i;
    while (i < common) {
      if (base[i] !== mod[i]) {
        changedBytes++;
        lastDiff = i;
        i++;
      } else if (i - lastDiff <= 2) {
        // Group bytes separated by <= 2 identical bytes into one readable hunk
        i++;
      } else {
        break;
      }
    }
    const len = lastDiff - start + 1;
    hunkCount++;
    if (hunks.length < maxHunksForSeg) {
      const ctxStart = Math.max(0, start - 4);
      const showLen = Math.min(40, len + 8);
      hunks.push({
        segment: seg,
        offset: start,
        length: len,
        baseHex: hexSlice(base, start, Math.min(40, len)),
        modHex: hexSlice(mod, start, Math.min(40, len)),
        baseZero: decodeZero(base.subarray(ctxStart, Math.min(base.length, ctxStart + showLen))),
        modZero: decodeZero(mod.subarray(ctxStart, Math.min(mod.length, ctxStart + showLen))),
        likelyKind: classifyHunk(seg, base, mod, start, len),
      });
    }
  }

  return { changedBytes, hunkCount, hunks };
}

const STANDARD_ASCII_ZERO = new Set<number>([0x00, 0xe5, 0xeb, 0xca, 0xfc, 0xfd, 0xff]);
for (let i = 0; i < 10; i++) STANDARD_ASCII_ZERO.add(0x01 + i);
for (let i = 0; i < 26; i++) {
  STANDARD_ASCII_ZERO.add(0x0b + i);
  STANDARD_ASCII_ZERO.add(0x25 + i);
}

function collectModTextCodes(
  base: Uint8Array,
  mod: Uint8Array,
): Array<{ key: string; count: number; examples: string[] }> {
  const common = Math.min(base.length, mod.length);
  const stats = new Map<string, { count: number; examples: string[] }>();

  const record = (key: string, pos: number) => {
    const entry = stats.get(key) ?? { count: 0, examples: [] };
    entry.count++;
    if (entry.examples.length < 3) {
      const cs = Math.max(0, pos - 8);
      const ce = Math.min(mod.length, pos + 10);
      const sample = decodeZero(mod.subarray(cs, ce)).replace(/\s+/g, ' ').trim();
      if (sample && !entry.examples.includes(sample)) {
        entry.examples.push(sample);
      }
    }
    stats.set(key, entry);
  };

  let i = 0;
  while (i < common) {
    if (base[i] === mod[i]) {
      i++;
      continue;
    }
    const start = i;
    let lastDiff = i;
    while (i < common) {
      if (base[i] !== mod[i]) {
        lastDiff = i;
        i++;
      } else if (i - lastDiff <= 2) {
        i++;
      } else {
        break;
      }
    }
    const end = lastDiff + 1;
    if (classifyHunk('data', base, mod, start, end - start) !== 'zero_text') {
      continue;
    }

    for (let p = start; p < end; p++) {
      const b = mod[p];
      if (b === 0xf3 && p + 1 < end) {
        p++;
        continue;
      }
      if (b === 0xf0 && p + 1 < end) {
        const sub = mod[++p];
        record(`f0:${sub.toString(16).padStart(2, '0')}`, p - 1);
        continue;
      }
      if (!STANDARD_ASCII_ZERO.has(b) && b !== 0xf7 && b !== 0xf8 && b !== 0xf9 && b !== 0xfa && b !== 0xfb && b !== 0xfe) {
        record(`0x${b.toString(16).padStart(2, '0')}`, p);
      }
    }
  }

  return Array.from(stats.entries())
    .map(([key, v]) => ({ key, count: v.count, examples: v.examples }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Compares two Switch main binaries (base vs modified, e.g. original vs Claude's fixed main)
 * segment by segment and emits a compact text report of exact changed bytes and Zero-decoded context.
 */
export function compareTwoMainFiles(baseBytes: Uint8Array, modBytes: Uint8Array): NsoBinaryDiffReport {
  const baseHdr = parseNso0Header(baseBytes);
  const modHdr = parseNso0Header(modBytes);

  const lines: string[] = [
    '=== COMPARACIÓN EXACTA DE DOS ARCHIVOS MAIN ===',
    `Base: ${(baseBytes.length / (1024 * 1024)).toFixed(2)} MB (${baseBytes.length} B) | Formato: ${baseHdr ? `NSO0 ${baseHdr.shortBuildId} flags=0x${baseHdr.flags.toString(16)}` : 'raw'}`,
    `Mod:  ${(modBytes.length / (1024 * 1024)).toFixed(2)} MB (${modBytes.length} B) | Formato: ${modHdr ? `NSO0 ${modHdr.shortBuildId} flags=0x${modHdr.flags.toString(16)}` : 'raw'}`,
    `Delta tamaño archivo: ${modBytes.length - baseBytes.length >= 0 ? '+' : ''}${modBytes.length - baseBytes.length} B`,
    '',
  ];

  const segmentSummaries: NsoBinaryDiffReport['segmentSummaries'] = [];
  const allHunks: DiffHunk[] = [];
  let totalChangedBytes = 0;
  let totalHunks = 0;
  let modDataCodes: Array<{ key: string; count: number; examples: string[] }> = [];

  if (baseHdr && modHdr) {
    lines.push(`[HEADER] bss base=0x${baseHdr.bssSize.toString(16)} mod=0x${modHdr.bssSize.toString(16)}`);
    for (const segName of ['text', 'rodata', 'data'] as const) {
      const bSeg = baseHdr.segments[segName];
      const mSeg = modHdr.segments[segName];
      const bData = getSegBytes(baseBytes, bSeg);
      const mData = getSegBytes(modBytes, mSeg);
      const d = diffBuffer(segName, bData, mData, 25);
      if (segName === 'data') {
        modDataCodes = collectModTextCodes(bData, mData);
      }
      segmentSummaries.push({
        segment: segName,
        baseLen: bData.length,
        modLen: mData.length,
        changedBytes: d.changedBytes,
        hunkCount: d.hunkCount,
      });
      totalChangedBytes += d.changedBytes;
      totalHunks += d.hunkCount;
      allHunks.push(...d.hunks);
      lines.push(
        `[.${segName}] len base=0x${bData.length.toString(16)} mod=0x${mData.length.toString(16)} (${mData.length - bData.length >= 0 ? '+' : ''}${mData.length - bData.length} B) | comp base=${bSeg.compressed ? 'si' : 'no'} mod=${mSeg.compressed ? 'si' : 'no'} | changedBytes=${d.changedBytes} | hunks=${d.hunkCount}`,
      );
      if (d.hunks.length > 0) {
        const shown = d.hunks.slice(0, 20);
        for (const h of shown) {
          lines.push(
            `  .${segName}@0x${h.offset.toString(16)} len=${h.length}B [${h.likelyKind}]`,
          );
          lines.push(`    BASE hex: ${h.baseHex}`);
          lines.push(`    MOD  hex: ${h.modHex}`);
          if (h.likelyKind === 'zero_text') {
            lines.push(`    BASE txt: ${h.baseZero}`);
            lines.push(`    MOD  txt: ${h.modZero}`);
          }
        }
        if (d.hunkCount > shown.length) {
          lines.push(`  ... (${d.hunkCount - shown.length} hunks adicionales en .${segName})`);
        }
      }
      lines.push('');
    }
  } else {
    const d = diffBuffer('raw', baseBytes, modBytes, 40);
    modDataCodes = collectModTextCodes(baseBytes, modBytes);
    segmentSummaries.push({
      segment: 'raw',
      baseLen: baseBytes.length,
      modLen: modBytes.length,
      changedBytes: d.changedBytes,
      hunkCount: d.hunkCount,
    });
    totalChangedBytes = d.changedBytes;
    totalHunks = d.hunkCount;
    allHunks.push(...d.hunks);
    lines.push(`[raw] changedBytes=${d.changedBytes} | hunks=${d.hunkCount}`);
    for (const h of d.hunks.slice(0, 30)) {
      lines.push(`  @0x${h.offset.toString(16)} len=${h.length}B [${h.likelyKind}]`);
      lines.push(`    BASE hex: ${h.baseHex}`);
      lines.push(`    MOD  hex: ${h.modHex}`);
      if (h.likelyKind === 'zero_text') {
        lines.push(`    BASE txt: ${h.baseZero}`);
        lines.push(`    MOD  txt: ${h.modZero}`);
      }
    }
  }

  if (modDataCodes.length > 0) {
    lines.push(`[MAPA DE BYTES ESPECIALES EN TEXTOS DEL MOD] (${modDataCodes.length} códigos)`);
    for (const c of modDataCodes) {
      lines.push(`  ${c.key} (x${c.count}): ${c.examples.join(' | ')}`);
    }
  }

  return {
    totalChangedBytes,
    totalHunks,
    segmentSummaries,
    hunks: allHunks,
    summaryText: lines.join('\n'),
  };
}

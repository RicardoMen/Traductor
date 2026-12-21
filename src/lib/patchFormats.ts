import { crc32 } from './checksums';
import { applyVcdiffPatch, isVcdiffMagic } from './vcdiff';

export type PatchFormat = 'ips' | 'bps' | 'ups';
export type ReadablePatchFormat = PatchFormat | 'xdelta';

export interface LoadedFile {
  name: string;
  bytes: Uint8Array;
  crc32: number;
  sha1?: string;
}

export interface DiffHunk {
  offset: number;
  length: number;
  originalBytes: Uint8Array;
  modifiedBytes: Uint8Array;
  kind: 'modify' | 'append' | 'truncate';
}

export interface PatchApplyResult {
  bytes: Uint8Array;
  format: ReadablePatchFormat;
  warnings: string[];
  sourceCrcExpected?: number;
  sourceCrcActual: number;
  targetCrcExpected?: number;
  targetCrcActual: number;
  patchCrcValid?: boolean;
  sourceCrcValid?: boolean;
  targetCrcValid?: boolean;
  metadata?: string;
}

const IPS_MAX_SIZE = 0x1000000; // 16 MB
const IPS_EOF_OFFSET = 0x454f46; // "EOF"

function pushUint32LE(out: number[], value: number): void {
  const v = value >>> 0;
  out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function encodeVLV(data: number, out: number[]): void {
  let x = data;
  while (true) {
    const b = x & 0x7f;
    x = Math.floor(x / 128);
    if (x === 0) {
      out.push(0x80 | b);
      break;
    }
    out.push(b);
    x -= 1;
  }
}

function decodeVLV(bytes: Uint8Array, state: { pos: number }, limit: number): number {
  let data = 0;
  let shift = 1;
  while (true) {
    if (state.pos >= limit) {
      throw new Error('El archivo de parche está incompleto o corrupto.');
    }
    const x = bytes[state.pos++];
    data += (x & 0x7f) * shift;
    if ((x & 0x80) !== 0) break;
    shift *= 128;
    data += shift;
  }
  return data;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function detectPatchFormat(bytes: Uint8Array): ReadablePatchFormat | null {
  if (matchesAscii(bytes, 0, 'PATCH')) return 'ips';
  if (matchesAscii(bytes, 0, 'BPS1')) return 'bps';
  if (matchesAscii(bytes, 0, 'UPS1')) return 'ups';
  if (isVcdiffMagic(bytes)) return 'xdelta';
  return null;
}

export function computeDiffStats(
  source: Uint8Array,
  target: Uint8Array,
): { changedBytes: number; hunkCount: number } {
  const maxLen = Math.max(source.length, target.length);
  let changedBytes = 0;
  let hunkCount = 0;
  let inDiff = false;

  for (let i = 0; i < maxLen; i++) {
    const srcMissing = i >= source.length;
    const dstMissing = i >= target.length;
    const isDifferent = srcMissing || dstMissing || source[i] !== target[i];
    if (isDifferent) {
      changedBytes++;
      if (!inDiff) {
        hunkCount++;
        inDiff = true;
      }
    } else {
      inDiff = false;
    }
  }

  return { changedBytes, hunkCount };
}

export function computeDiffHunks(
  source: Uint8Array,
  target: Uint8Array,
  maxHunks = 500,
): { hunks: DiffHunk[]; truncated: boolean } {
  const maxLen = Math.max(source.length, target.length);
  const hunks: DiffHunk[] = [];
  let i = 0;
  let truncated = false;

  while (i < maxLen) {
    const srcExists = i < source.length;
    const dstExists = i < target.length;
    const isDiff = !srcExists || !dstExists || source[i] !== target[i];

    if (!isDiff) {
      i++;
      continue;
    }

    if (hunks.length >= maxHunks) {
      truncated = true;
      break;
    }

    const kind: DiffHunk['kind'] = !srcExists
      ? 'append'
      : !dstExists
        ? 'truncate'
        : 'modify';
    const start = i;

    while (i < maxLen) {
      const s = i < source.length;
      const d = i < target.length;
      const currentKind: DiffHunk['kind'] = !s ? 'append' : !d ? 'truncate' : 'modify';
      const different = !s || !d || source[i] !== target[i];
      if (!different || currentKind !== kind) break;
      i++;
    }

    hunks.push({
      offset: start,
      length: i - start,
      originalBytes:
        kind === 'append' ? new Uint8Array(0) : source.slice(start, Math.min(i, source.length)),
      modifiedBytes:
        kind === 'truncate' ? new Uint8Array(0) : target.slice(start, Math.min(i, target.length)),
      kind,
    });
  }

  return { hunks, truncated };
}

function writeIpsRecord(out: number[], offset: number, data: Uint8Array): void {
  let pos = 0;
  while (pos < data.length) {
    let chunkLen = Math.min(0xffff, data.length - pos);
    let recordOffset = offset + pos;

    // Check for RLE opportunity at start of chunk
    const firstByte = data[pos];
    let runLen = 1;
    while (runLen < chunkLen && data[pos + runLen] === firstByte) {
      runLen++;
    }

    if (runLen >= 13 && recordOffset !== IPS_EOF_OFFSET) {
      out.push((recordOffset >>> 16) & 0xff, (recordOffset >>> 8) & 0xff, recordOffset & 0xff);
      out.push(0x00, 0x00);
      out.push((runLen >>> 8) & 0xff, runLen & 0xff);
      out.push(firstByte);
      pos += runLen;
      continue;
    }

    if (recordOffset === IPS_EOF_OFFSET) {
      // Shift back by 1 byte so record header isn't parsed as "EOF"
      recordOffset -= 1;
      const adjustedLen = Math.min(0xffff, chunkLen + 1);
      const prevByte = data[pos - 1] ?? 0;
      out.push((recordOffset >>> 16) & 0xff, (recordOffset >>> 8) & 0xff, recordOffset & 0xff);
      out.push((adjustedLen >>> 8) & 0xff, adjustedLen & 0xff);
      out.push(prevByte);
      for (let k = 0; k < adjustedLen - 1; k++) {
        out.push(data[pos + k]);
      }
      pos += adjustedLen - 1;
      continue;
    }

    // Stop literal chunk before a long RLE run
    let literalEnd = pos + chunkLen;
    for (let k = pos + 1; k < pos + chunkLen; k++) {
      let r = 1;
      while (k + r < pos + chunkLen && data[k + r] === data[k] && r < 14) {
        r++;
      }
      if (r >= 14) {
        literalEnd = k;
        break;
      }
    }
    chunkLen = literalEnd - pos;

    out.push((recordOffset >>> 16) & 0xff, (recordOffset >>> 8) & 0xff, recordOffset & 0xff);
    out.push((chunkLen >>> 8) & 0xff, chunkLen & 0xff);
    for (let k = 0; k < chunkLen; k++) {
      out.push(data[pos + k]);
    }
    pos += chunkLen;
  }
}

export function createIpsPatch(source: Uint8Array, target: Uint8Array): Uint8Array {
  if (target.length > IPS_MAX_SIZE || source.length > IPS_MAX_SIZE) {
    throw new Error(
      'El formato IPS solo admite archivos de hasta 16 MB. Usa BPS o UPS para archivos más grandes.',
    );
  }

  const out: number[] = [0x50, 0x41, 0x54, 0x43, 0x48]; // "PATCH"
  const limit = target.length;
  let i = 0;

  while (i < limit) {
    const srcByte = i < source.length ? source[i] : undefined;
    if (srcByte !== undefined && srcByte === target[i]) {
      i++;
      continue;
    }

    let start = i;
    // Avoid starting a record at IPS_EOF_OFFSET
    if (start === IPS_EOF_OFFSET) {
      start = Math.max(0, start - 1);
    }

    let end = i + 1;
    let sameRun = 0;
    while (end < limit) {
      const s = end < source.length ? source[end] : undefined;
      if (s !== undefined && s === target[end]) {
        sameRun++;
        // Bridge tiny unchanged gaps (< 6 bytes) to avoid 5-byte record header overhead
        if (sameRun >= 6) {
          end -= sameRun - 1;
          break;
        }
      } else {
        sameRun = 0;
      }
      end++;
    }
    if (end === limit && sameRun > 0) {
      end -= sameRun;
    }

    const slice = target.subarray(start, end);
    if (start === IPS_EOF_OFFSET) {
      const expanded = new Uint8Array(slice.length + 1);
      expanded[0] = start - 1 < target.length ? target[start - 1] : 0;
      expanded.set(slice, 1);
      writeIpsRecord(out, start - 1, expanded);
    } else {
      writeIpsRecord(out, start, slice);
    }

    i = Math.max(end, i + 1);
  }

  // Ensure output grows to exact target size if target is larger and ends with matching/zero bytes
  if (target.length > source.length) {
    const lastOffset = target.length - 1;
    const expectedLast = lastOffset === IPS_EOF_OFFSET ? target.subarray(lastOffset - 1) : target.subarray(lastOffset);
    const writeAt = lastOffset === IPS_EOF_OFFSET ? lastOffset - 1 : lastOffset;
    if (expectedLast.length > 0) {
      writeIpsRecord(out, writeAt, expectedLast);
    }
  }

  out.push(0x45, 0x4f, 0x46); // "EOF"

  // IPS truncation extension (supported by Flips, RetroArch, etc.)
  if (target.length < source.length) {
    out.push((target.length >>> 16) & 0xff, (target.length >>> 8) & 0xff, target.length & 0xff);
  }

  return new Uint8Array(out);
}

export function applyIpsPatch(source: Uint8Array, patch: Uint8Array): PatchApplyResult {
  if (!matchesAscii(patch, 0, 'PATCH')) {
    throw new Error('Cabecera IPS inválida: el archivo no comienza con PATCH.');
  }

  const warnings: string[] = [];
  let pos = 5;
  let maxSize = source.length;
  const records: Array<
    | { offset: number; rle: false; data: Uint8Array }
    | { offset: number; rle: true; size: number; value: number }
  > = [];

  while (pos < patch.length) {
    if (pos + 3 > patch.length) {
      throw new Error('Parche IPS truncado antes del marcador EOF.');
    }

    if (matchesAscii(patch, pos, 'EOF')) {
      pos += 3;
      break;
    }

    const offset = (patch[pos] << 16) | (patch[pos + 1] << 8) | patch[pos + 2];
    pos += 3;

    if (pos + 2 > patch.length) {
      throw new Error('Parche IPS corrupto: falta la longitud del bloque.');
    }
    const size = (patch[pos] << 8) | patch[pos + 1];
    pos += 2;

    if (size === 0) {
      if (pos + 3 > patch.length) {
        throw new Error('Parche IPS corrupto: bloque RLE incompleto.');
      }
      const rleSize = (patch[pos] << 8) | patch[pos + 1];
      const value = patch[pos + 2];
      pos += 3;
      records.push({ offset, rle: true, size: rleSize, value });
      if (offset + rleSize > maxSize) maxSize = offset + rleSize;
    } else {
      if (pos + size > patch.length) {
        throw new Error('Parche IPS corrupto: datos del bloque incompletos.');
      }
      records.push({ offset, rle: false, data: patch.subarray(pos, pos + size) });
      pos += size;
      if (offset + size > maxSize) maxSize = offset + size;
    }
  }

  let truncateSize: number | null = null;
  if (pos + 3 === patch.length) {
    truncateSize = (patch[pos] << 16) | (patch[pos + 1] << 8) | patch[pos + 2];
  } else if (pos < patch.length) {
    warnings.push('El archivo IPS contiene bytes extra después del marcador EOF que fueron ignorados.');
  }

  const finalSize = truncateSize !== null ? truncateSize : maxSize;
  const output = new Uint8Array(Math.max(finalSize, maxSize));
  output.set(source);

  for (const rec of records) {
    if (rec.rle) {
      output.fill(rec.value, rec.offset, rec.offset + rec.size);
    } else {
      output.set(rec.data, rec.offset);
    }
  }

  const result = truncateSize !== null ? output.slice(0, truncateSize) : output;
  const sourceCrc = crc32(source);
  const targetCrc = crc32(result);

  warnings.push(
    'El formato IPS no incluye sumas de verificación CRC32; comprueba que usaste la ROM base correcta.',
  );

  return {
    bytes: result,
    format: 'ips',
    warnings,
    sourceCrcActual: sourceCrc,
    targetCrcActual: targetCrc,
  };
}

export function createBpsPatch(
  source: Uint8Array,
  target: Uint8Array,
  metadata = '',
): Uint8Array {
  const out: number[] = [0x42, 0x50, 0x53, 0x31]; // "BPS1"
  encodeVLV(source.length, out);
  encodeVLV(target.length, out);

  const metaBytes = metadata ? new TextEncoder().encode(metadata) : new Uint8Array(0);
  encodeVLV(metaBytes.length, out);
  for (let i = 0; i < metaBytes.length; i++) {
    out.push(metaBytes[i]);
  }

  let pos = 0;
  const targetLen = target.length;
  const sourceLen = source.length;

  while (pos < targetLen) {
    if (pos < sourceLen && source[pos] === target[pos]) {
      let runEnd = pos + 1;
      while (runEnd < targetLen && runEnd < sourceLen && source[runEnd] === target[runEnd]) {
        runEnd++;
      }
      const len = runEnd - pos;
      encodeVLV((len - 1) * 4 + 0, out); // SourceRead
      pos = runEnd;
    } else {
      let runEnd = pos + 1;
      while (runEnd < targetLen) {
        if (runEnd < sourceLen && source[runEnd] === target[runEnd]) {
          // Stop if matching run is at least 3 bytes
          if (
            runEnd + 1 < targetLen &&
            runEnd + 1 < sourceLen &&
            source[runEnd + 1] === target[runEnd + 1] &&
            runEnd + 2 < targetLen &&
            runEnd + 2 < sourceLen &&
            source[runEnd + 2] === target[runEnd + 2]
          ) {
            break;
          }
        }
        runEnd++;
      }
      const len = runEnd - pos;
      encodeVLV((len - 1) * 4 + 1, out); // TargetRead
      for (let k = pos; k < runEnd; k++) {
        out.push(target[k]);
      }
      pos = runEnd;
    }
  }

  pushUint32LE(out, crc32(source));
  pushUint32LE(out, crc32(target));
  const body = new Uint8Array(out);
  pushUint32LE(out, crc32(body));
  return new Uint8Array(out);
}

export function applyBpsPatch(
  source: Uint8Array,
  patch: Uint8Array,
  ignoreChecksumMismatch = false,
): PatchApplyResult {
  if (!matchesAscii(patch, 0, 'BPS1') || patch.length < 16) {
    throw new Error('Archivo BPS inválido o demasiado pequeño.');
  }

  const footerOffset = patch.length - 12;
  const sourceCrcExpected = readUint32LE(patch, footerOffset);
  const targetCrcExpected = readUint32LE(patch, footerOffset + 4);
  const patchCrcExpected = readUint32LE(patch, footerOffset + 8);
  const patchCrcActual = crc32(patch, patch.length - 4);
  const patchCrcValid = patchCrcActual === patchCrcExpected;

  const sourceCrcActual = crc32(source);
  const sourceCrcValid = sourceCrcActual === sourceCrcExpected;
  const warnings: string[] = [];

  if (!patchCrcValid) {
    warnings.push('La suma CRC32 interna del parche BPS no coincide (posible archivo dañado).');
  }

  if (!sourceCrcValid) {
    if (!ignoreChecksumMismatch) {
      throw new Error(
        `La ROM base no coincide con el CRC32 esperado (${sourceCrcExpected
          .toString(16)
          .toUpperCase()
          .padStart(8, '0')} ≠ ${sourceCrcActual.toString(16).toUpperCase().padStart(8, '0')}).`,
      );
    }
    warnings.push('Se omitió la verificación CRC32 de la ROM base.');
  }

  const state = { pos: 4 };
  const sourceSize = decodeVLV(patch, state, footerOffset);
  const targetSize = decodeVLV(patch, state, footerOffset);
  const metadataSize = decodeVLV(patch, state, footerOffset);

  let metadata = '';
  if (metadataSize > 0) {
    if (state.pos + metadataSize > footerOffset) {
      throw new Error('Metadatos BPS truncados.');
    }
    metadata = new TextDecoder().decode(patch.subarray(state.pos, state.pos + metadataSize));
    state.pos += metadataSize;
  }

  if (source.length !== sourceSize) {
    warnings.push(
      `El tamaño de la ROM base (${source.length} B) difiere del esperado (${sourceSize} B).`,
    );
  }

  const target = new Uint8Array(targetSize);
  let outputOffset = 0;
  let sourceRelativeOffset = 0;
  let targetRelativeOffset = 0;

  while (state.pos < footerOffset) {
    const data = decodeVLV(patch, state, footerOffset);
    const command = data & 3;
    const length = Math.floor(data / 4) + 1;

    if (outputOffset + length > targetSize) {
      throw new Error('El parche BPS intenta escribir fuera del tamaño final.');
    }

    if (command === 0) {
      // SourceRead
      for (let i = 0; i < length; i++) {
        target[outputOffset] = outputOffset < source.length ? source[outputOffset] : 0;
        outputOffset++;
      }
    } else if (command === 1) {
      // TargetRead
      if (state.pos + length > footerOffset) {
        throw new Error('Bloque TargetRead BPS incompleto.');
      }
      target.set(patch.subarray(state.pos, state.pos + length), outputOffset);
      state.pos += length;
      outputOffset += length;
    } else if (command === 2) {
      // SourceCopy
      const offsetData = decodeVLV(patch, state, footerOffset);
      const delta = (offsetData & 1 ? -1 : 1) * Math.floor(offsetData / 2);
      sourceRelativeOffset += delta;
      for (let i = 0; i < length; i++) {
        if (sourceRelativeOffset < 0 || sourceRelativeOffset >= source.length) {
          throw new Error('Bloque SourceCopy BPS fuera de rango.');
        }
        target[outputOffset++] = source[sourceRelativeOffset++];
      }
    } else {
      // TargetCopy
      const offsetData = decodeVLV(patch, state, footerOffset);
      const delta = (offsetData & 1 ? -1 : 1) * Math.floor(offsetData / 2);
      targetRelativeOffset += delta;
      for (let i = 0; i < length; i++) {
        if (targetRelativeOffset < 0 || targetRelativeOffset >= outputOffset) {
          throw new Error('Bloque TargetCopy BPS fuera de rango.');
        }
        target[outputOffset++] = target[targetRelativeOffset++];
      }
    }
  }

  const targetCrcActual = crc32(target);
  const targetCrcValid = targetCrcActual === targetCrcExpected;
  if (!targetCrcValid) {
    warnings.push('El CRC32 del archivo generado no coincide con el esperado en el parche BPS.');
  }

  return {
    bytes: target,
    format: 'bps',
    warnings,
    sourceCrcExpected,
    sourceCrcActual,
    targetCrcExpected,
    targetCrcActual,
    patchCrcValid,
    sourceCrcValid,
    targetCrcValid,
    metadata: metadata || undefined,
  };
}

export function createUpsPatch(source: Uint8Array, target: Uint8Array): Uint8Array {
  const out: number[] = [0x55, 0x50, 0x53, 0x31]; // "UPS1"
  encodeVLV(source.length, out);
  encodeVLV(target.length, out);

  const maxLen = Math.max(source.length, target.length);
  let prevOffset = 0;
  let i = 0;

  while (i < maxLen) {
    const s = i < source.length ? source[i] : 0;
    const t = i < target.length ? target[i] : 0;
    if (s === t) {
      i++;
      continue;
    }

    encodeVLV(i - prevOffset, out);
    while (i < maxLen) {
      const sb = i < source.length ? source[i] : 0;
      const tb = i < target.length ? target[i] : 0;
      const x = sb ^ tb;
      if (x === 0) break;
      out.push(x);
      i++;
    }
    out.push(0x00);
    i++;
    prevOffset = i;
  }

  pushUint32LE(out, crc32(source));
  pushUint32LE(out, crc32(target));
  const body = new Uint8Array(out);
  pushUint32LE(out, crc32(body));
  return new Uint8Array(out);
}

export function applyUpsPatch(
  source: Uint8Array,
  patch: Uint8Array,
  ignoreChecksumMismatch = false,
): PatchApplyResult {
  if (!matchesAscii(patch, 0, 'UPS1') || patch.length < 16) {
    throw new Error('Archivo UPS inválido o demasiado pequeño.');
  }

  const footerOffset = patch.length - 12;
  const sourceCrcExpected = readUint32LE(patch, footerOffset);
  const targetCrcExpected = readUint32LE(patch, footerOffset + 4);
  const patchCrcExpected = readUint32LE(patch, footerOffset + 8);
  const patchCrcActual = crc32(patch, patch.length - 4);
  const patchCrcValid = patchCrcActual === patchCrcExpected;

  const sourceCrcActual = crc32(source);
  const sourceCrcValid = sourceCrcActual === sourceCrcExpected;
  const warnings: string[] = [];

  if (!patchCrcValid) {
    warnings.push('La suma CRC32 interna del parche UPS no coincide (posible archivo dañado).');
  }

  if (!sourceCrcValid) {
    if (!ignoreChecksumMismatch) {
      throw new Error(
        `La ROM base no coincide con el CRC32 esperado (${sourceCrcExpected
          .toString(16)
          .toUpperCase()
          .padStart(8, '0')} ≠ ${sourceCrcActual.toString(16).toUpperCase().padStart(8, '0')}).`,
      );
    }
    warnings.push('Se omitió la verificación CRC32 de la ROM base.');
  }

  const state = { pos: 4 };
  const sourceSize = decodeVLV(patch, state, footerOffset);
  const targetSize = decodeVLV(patch, state, footerOffset);
  const target = new Uint8Array(targetSize);
  target.set(source.subarray(0, Math.min(source.length, targetSize)));

  if (source.length !== sourceSize) {
    warnings.push(
      `El tamaño de la ROM base (${source.length} B) difiere del esperado (${sourceSize} B).`,
    );
  }

  let offset = 0;
  while (state.pos < footerOffset) {
    offset += decodeVLV(patch, state, footerOffset);
    while (state.pos < footerOffset) {
      const d = patch[state.pos++];
      if (d === 0) {
        offset++;
        break;
      }
      if (offset < targetSize) {
        const sb = offset < source.length ? source[offset] : 0;
        target[offset] = sb ^ d;
      }
      offset++;
    }
  }

  const targetCrcActual = crc32(target);
  const targetCrcValid = targetCrcActual === targetCrcExpected;
  if (!targetCrcValid) {
    warnings.push('El CRC32 del archivo generado no coincide con el esperado en el parche UPS.');
  }

  return {
    bytes: target,
    format: 'ups',
    warnings,
    sourceCrcExpected,
    sourceCrcActual,
    targetCrcExpected,
    targetCrcActual,
    patchCrcValid,
    sourceCrcValid,
    targetCrcValid,
  };
}

export function createPatch(
  format: PatchFormat,
  source: Uint8Array,
  target: Uint8Array,
  metadata?: string,
): Uint8Array {
  if (format === 'ips') return createIpsPatch(source, target);
  if (format === 'bps') return createBpsPatch(source, target, metadata);
  return createUpsPatch(source, target);
}

export function applyPatch(
  source: Uint8Array,
  patch: Uint8Array,
  ignoreChecksumMismatch = false,
): PatchApplyResult {
  const format = detectPatchFormat(patch);
  if (!format) {
    throw new Error(
      'Formato no reconocido. Solo se admiten archivos de parche IPS, BPS, UPS o xdelta (VCDIFF) válidos.',
    );
  }
  if (format === 'ips') return applyIpsPatch(source, patch);
  if (format === 'bps') return applyBpsPatch(source, patch, ignoreChecksumMismatch);
  if (format === 'ups') return applyUpsPatch(source, patch, ignoreChecksumMismatch);

  const bytes = applyVcdiffPatch(source, patch);
  return {
    bytes,
    format: 'xdelta',
    warnings: [
      'El formato xdelta/VCDIFF aplicado no incluye verificación CRC32 externa; comprueba que la ROM base sea la versión correcta.',
    ],
    sourceCrcActual: crc32(source),
    targetCrcActual: crc32(bytes),
  };
}

export function createSampleRomPair(): { original: LoadedFile; modified: LoadedFile } {
  const size = 2048;
  const enc = new TextEncoder();
  const orig = new Uint8Array(size);
  orig.fill(0xff);

  // Header block
  orig.set(enc.encode('DEMO-EMU-ROM v1 '), 0x0000);
  orig.set(enc.encode('TITULO: ISLA PERDIDA    '), 0x0020);
  orig.set(enc.encode('PRESS START TO PLAY     '), 0x0050);

  // Player initial stats at 0x0100
  orig[0x0100] = 0x03; // vidas
  orig[0x0101] = 0x64; // energia (100)
  orig[0x0102] = 0x00; // monedas
  orig[0x0103] = 0x05; // velocidad

  // Dialogue text table at 0x0140
  orig.set(enc.encode('Welcome to the village! '), 0x0140);
  orig.set(enc.encode('Your quest begins now.  '), 0x0160);

  // Level table pattern
  for (let i = 0; i < 64; i++) {
    orig[0x0200 + i] = (i * 7 + 13) & 0xff;
  }

  // Clone and apply realistic ROM-hack edits
  const mod = new Uint8Array(orig);
  mod.set(enc.encode('PULSA INICIO PARA JUGAR '), 0x0050); // traducción
  mod[0x0100] = 0x09; // 9 vidas
  mod[0x0101] = 0xff; // 255 energía
  mod[0x0103] = 0x08; // más velocidad
  mod.set(enc.encode('Bienvenido a la aldea!  '), 0x0140);
  mod.set(enc.encode('Tu aventura empieza hoy.'), 0x0160);

  return {
    original: {
      name: 'isla_perdida_original.bin',
      bytes: orig,
      crc32: crc32(orig),
    },
    modified: {
      name: 'isla_perdida_esp.bin',
      bytes: mod,
      crc32: crc32(mod),
    },
  };
}

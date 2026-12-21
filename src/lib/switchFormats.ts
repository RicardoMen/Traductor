import JSZip from 'jszip';
import { crc32, formatOffset } from './checksums';
import { detectPatchFormat } from './patchFormats';
import {
  decompressLz4Block,
  decodeMmzBytes,
  parseNso0Header,
  type SwitchSegmentName,
} from './switchNso';
import { isBmg, isMsbt, isU8Archive, parseWiiFile, tryDecompressYaz0 } from './wii';

export type DetectedFormatId =
  | 'nso0'
  | 'nro0'
  | 'npdm'
  | 'pfs0'
  | 'hfs0'
  | 'nca'
  | 'capcom_arc'
  | 'capcom_gmd'
  | 'yaz0'
  | 'sarc'
  | 'u8'
  | 'bmg'
  | 'msbt'
  | 'zlib'
  | 'gzip'
  | 'zip'
  | 'rar'
  | '7z'
  | 'patch_ips'
  | 'patch_ips32'
  | 'patch_bps'
  | 'patch_ups'
  | 'patch_xdelta'
  | 'patch_pchtxt'
  | 'text_script'
  | 'gba_rom'
  | 'media_audio'
  | 'media_video'
  | 'media_image'
  | 'font_or_shader'
  | 'cri_archive'
  | 'binary_unknown';

export interface FormatInfo {
  id: DetectedFormatId;
  label: string;
  category: 'executable' | 'archive' | 'text' | 'patch' | 'compressed' | 'media' | 'unknown';
  headerHex: string;
  note?: string;
}

export interface EmbeddedGbaHit {
  gameCode: string;
  gameTitle: string;
  segment: SwitchSegmentName | 'file';
  offset: number;
  headerValid: boolean;
}

export interface ExtractedTextRecord {
  sourcePath: string;
  containerPath?: string;
  format: DetectedFormatId | 'mmz' | 'utf8' | 'utf16le';
  id: string;
  text: string;
}

export interface RecursiveFileReport {
  path: string;
  parentZip?: string;
  fileName: string;
  extension: string; // '(sin ext)' when extensionless
  size: number;
  crc32?: number;
  format: FormatInfo;
  role: 'exefs_main' | 'exefs_other' | 'patch' | 'romfs_resource' | 'script_or_text' | 'media' | 'unknown';
  status: 'decompressed' | 'texts_found' | 'patch_detected' | 'media_skipped' | 'uninterpreted' | 'error';
  decompressedNote?: string;
  textCount: number;
  textSamples: string[];
  reason?: string;
  matchedOrigPath?: string;
  differsFromOrig?: boolean;
  bytes?: Uint8Array;
}

export interface CapcomArcEntry {
  path: string;
  typeHash: number;
  compressedSize: number;
  uncompressedSize: number;
  offset: number;
  data?: Uint8Array;
  decompressed?: boolean;
  error?: string;
}

export interface RecursiveModReport {
  sourceLabel: string;
  sourceKind: 'zip' | 'folder';
  detectedTitleId: string | null;
  totalFiles: number;
  files: RecursiveFileReport[];
  formatsSummary: Array<{ id: DetectedFormatId; label: string; count: number }>;
  decompressedList: Array<{ path: string; format: string; detail: string }>;
  filesWithTexts: RecursiveFileReport[];
  uninterpretedFiles: RecursiveFileReport[];
  patchFiles: RecursiveFileReport[];
  embeddedGbaHits: EmbeddedGbaHit[];
  extractedTexts: ExtractedTextRecord[];
  romfsProvidedCount: number;
  romfsMatchedCount: number;
  romfsDiffCount: number;
  hasRealTexts: boolean;
  concreteDiagnosis: string;
  reportText: string;
}

function readU32LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function readU16LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

function headerHex(bytes: Uint8Array, count = 16): string {
  const n = Math.min(bytes.length, count);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(' ');
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function extOf(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0 || idx === fileName.length - 1) return '(sin ext)';
  return fileName.slice(idx).toLowerCase();
}

function isLikelyPlainText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const sampleLen = Math.min(bytes.length, 4096);
  let bad = 0;
  let printable = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (b === 0) return false;
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e) || b >= 0xc2) {
      printable++;
    } else if (b < 0x20 || b === 0x7f) {
      bad++;
    }
  }
  if (bad > sampleLen * 0.02) return false;
  return printable >= sampleLen * 0.7;
}

/**
 * Magic-byte binary format sniffer for Nintendo Switch, Capcom MT Framework,
 * patch formats, archives, compressed streams, and media assets.
 */
export function detectBinaryFormat(bytes: Uint8Array, fileName = ''): FormatInfo {
  const hex = headerHex(bytes, 16);
  const lower = fileName.toLowerCase();
  const ext = extOf(fileName);

  if (bytes.length >= 4) {
    if (asciiAt(bytes, 0, 'NSO0')) {
      return { id: 'nso0', label: 'Ejecutable Switch NSO0', category: 'executable', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'NRO0')) {
      return { id: 'nro0', label: 'Módulo Switch NRO0', category: 'executable', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'META')) {
      return { id: 'npdm', label: 'Metadatos NPDM (META)', category: 'executable', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'PFS0')) {
      return { id: 'pfs0', label: 'Partición Switch PFS0/NSP', category: 'archive', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'HFS0')) {
      return { id: 'hfs0', label: 'Partición Switch HFS0/XCI', category: 'archive', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'ARC\0')) {
      return { id: 'capcom_arc', label: 'Archivo Capcom MT Framework (ARC)', category: 'archive', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'GMD\0')) {
      return { id: 'capcom_gmd', label: 'Tabla de mensajes Capcom (GMD)', category: 'text', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'Yaz0')) {
      return { id: 'yaz0', label: 'Comprimido Nintendo Yaz0', category: 'compressed', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'SARC')) {
      return { id: 'sarc', label: 'Archivo Nintendo SARC', category: 'archive', headerHex: hex };
    }
    if (isU8Archive(bytes)) {
      return { id: 'u8', label: 'Archivo Nintendo U8', category: 'archive', headerHex: hex };
    }
    if (isBmg(bytes)) {
      return { id: 'bmg', label: 'Mensajes Nintendo BMG', category: 'text', headerHex: hex };
    }
    if (isMsbt(bytes)) {
      return { id: 'msbt', label: 'Mensajes Nintendo MSBT', category: 'text', headerHex: hex };
    }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) {
      return { id: 'zip', label: 'Archivo ZIP (contenedor anidado)', category: 'archive', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'Rar!')) {
      return { id: 'rar', label: 'Archivo RAR (no ZIP)', category: 'archive', headerHex: hex };
    }
    if (bytes.length >= 6 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf && bytes[4] === 0x27 && bytes[5] === 0x1c) {
      return { id: '7z', label: 'Archivo 7-Zip (.7z)', category: 'archive', headerHex: hex };
    }
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      return { id: 'gzip', label: 'Stream comprimido GZip', category: 'compressed', headerHex: hex };
    }
    if (bytes[0] === 0x78 && (bytes[1] === 0x01 || bytes[1] === 0x5e || bytes[1] === 0x9c || bytes[1] === 0xda)) {
      return { id: 'zlib', label: 'Stream comprimido zlib', category: 'compressed', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'IPS32')) {
      return { id: 'patch_ips32', label: 'Parche IPS32 (Switch exefs)', category: 'patch', headerHex: hex };
    }
    const patchFmt = detectPatchFormat(bytes);
    if (patchFmt === 'ips') {
      return { id: 'patch_ips', label: 'Parche IPS', category: 'patch', headerHex: hex };
    }
    if (patchFmt === 'bps') {
      return { id: 'patch_bps', label: 'Parche BPS1', category: 'patch', headerHex: hex };
    }
    if (patchFmt === 'ups') {
      return { id: 'patch_ups', label: 'Parche UPS1', category: 'patch', headerHex: hex };
    }
    if (patchFmt === 'xdelta') {
      return { id: 'patch_xdelta', label: 'Parche xdelta3 (VCDIFF)', category: 'patch', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'BNTX') || asciiAt(bytes, 0, 'BNSH') || asciiAt(bytes, 0, 'FFNT') || asciiAt(bytes, 0, 'TEX\0')) {
      return { id: 'font_or_shader', label: 'Textura / Fuente / Shader Switch', category: 'media', headerHex: hex };
    }
    if (asciiAt(bytes, 0, '@UTF') || asciiAt(bytes, 0, 'CRID') || asciiAt(bytes, 0, 'AFS2') || asciiAt(bytes, 0, 'CPK ')) {
      return { id: 'cri_archive', label: 'Contenedor multimedia CRIWARE', category: 'media', headerHex: hex };
    }
    if (asciiAt(bytes, 0, 'RIFF') || asciiAt(bytes, 0, 'OggS') || asciiAt(bytes, 0, 'fLaC') || asciiAt(bytes, 0, 'FSTM') || asciiAt(bytes, 0, 'FWAV')) {
      return { id: 'media_audio', label: 'Audio', category: 'media', headerHex: hex };
    }
    if ((bytes[0] === 0x89 && asciiAt(bytes, 1, 'PNG')) || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) || asciiAt(bytes, 0, 'DDS ')) {
      return { id: 'media_image', label: 'Imagen / Textura', category: 'media', headerHex: hex };
    }
    if (bytes.length >= 0xc0 && bytes[0xb2] === 0x96 && bytes[0xb3] === 0x00) {
      const code = String.fromCharCode(bytes[0xac], bytes[0xad], bytes[0xae], bytes[0xaf]);
      return { id: 'gba_rom', label: `ROM GBA (${code})`, category: 'archive', headerHex: hex };
    }
  }

  if (ext === '.pchtxt') {
    return { id: 'patch_pchtxt', label: 'Parche de texto pchtxt (Switch)', category: 'patch', headerHex: hex };
  }
  if (bytes.length >= 0x204 && asciiAt(bytes, 0x200, 'NCA3')) {
    return { id: 'nca', label: 'Archivo NCA3 de Switch', category: 'archive', headerHex: hex };
  }
  if (/\.(mp4|webm|avi|mkv|usm|mov)$/i.test(lower)) {
    return { id: 'media_video', label: 'Video', category: 'media', headerHex: hex };
  }
  if (/\.(ogg|wav|mp3|flac|hca|adx|acb|awb|bfstm|bfwav|bwav|opus)$/i.test(lower)) {
    return { id: 'media_audio', label: 'Audio', category: 'media', headerHex: hex };
  }
  if (/\.(png|jpg|jpeg|dds|tga|bmp|bntx|tex)$/i.test(lower)) {
    return { id: 'media_image', label: 'Imagen / Textura', category: 'media', headerHex: hex };
  }
  if (/\.(ttf|otf|bffnt|bnsh|glsl|hlsl|spv)$/i.test(lower)) {
    return { id: 'font_or_shader', label: 'Fuente / Shader', category: 'media', headerHex: hex };
  }
  if (/\.(txt|json|csv|xml|ini|tbl|tpl|po|msg|md)$/i.test(lower) || isLikelyPlainText(bytes)) {
    return { id: 'text_script', label: 'Texto / Script legible', category: 'text', headerHex: hex };
  }

  return {
    id: 'binary_unknown',
    label: ext === '(sin ext)' ? 'Binario sin extensión' : `Binario (${ext})`,
    category: 'unknown',
    headerHex: hex,
    note: 'Cabecera no reconocida como contenedor de texto estándar.',
  };
}

async function decompressWithStream(
  bytes: Uint8Array,
  algo: 'deflate' | 'gzip',
  maxBytes = 64 * 1024 * 1024,
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new DecompressionStream(algo);
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    void writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Parses Capcom MT Framework ARC\0 archives (used by Mega Man Zero/ZX Legacy Collection).
 * Standard entry size: 80 bytes (64-byte ASCII path, u32 typeHash, u32 compSize, u32 decompSizeFlags, u32 offset).
 */
export async function parseCapcomArc(bytes: Uint8Array): Promise<{
  version: number;
  entries: CapcomArcEntry[];
  error?: string;
}> {
  if (bytes.length < 16 || !asciiAt(bytes, 0, 'ARC\0')) {
    return { version: 0, entries: [], error: 'No es un archivo Capcom ARC válido.' };
  }
  const version = readU16LE(bytes, 4);
  const fileCount = readU16LE(bytes, 6);
  if (fileCount === 0 || fileCount > 10000) {
    return { version, entries: [], error: `Número de entradas ARC sospechoso (${fileCount}).` };
  }

  const entrySize = 80;
  const tableEnd = 8 + fileCount * entrySize;
  if (tableEnd > bytes.length) {
    return {
      version,
      entries: [],
      error: `Tabla ARC truncada o con formato de entrada distinto (v${version}, ${fileCount} archivos).`,
    };
  }

  const entries: CapcomArcEntry[] = [];
  const dec = new TextDecoder('ascii', { fatal: false });
  for (let i = 0; i < fileCount; i++) {
    const base = 8 + i * entrySize;
    const rawName = bytes.subarray(base, base + 64);
    let nameEnd = rawName.indexOf(0);
    if (nameEnd < 0) nameEnd = 64;
    const path = dec.decode(rawName.subarray(0, nameEnd)).replace(/\\/g, '/').trim();
    const typeHash = readU32LE(bytes, base + 64);
    const compressedSize = readU32LE(bytes, base + 68);
    const rawUncomp = readU32LE(bytes, base + 72);
    const uncompressedSize = rawUncomp & 0x1fffffff; // top 3 bits hold flags in MT Framework
    const offset = readU32LE(bytes, base + 76);

    const entry: CapcomArcEntry = { path, typeHash, compressedSize, uncompressedSize, offset };
    if (offset + compressedSize <= bytes.length && compressedSize > 0) {
      const slice = bytes.subarray(offset, offset + compressedSize);
      if (slice.length >= 2 && slice[0] === 0x78) {
        const decomp = await decompressWithStream(slice, 'deflate');
        if (decomp) {
          entry.data = decomp;
          entry.decompressed = true;
        } else {
          entry.data = slice;
          entry.decompressed = false;
          entry.error = 'No se pudo descomprimir zlib interno.';
        }
      } else {
        entry.data = slice;
        entry.decompressed = false;
      }
    }
    entries.push(entry);
  }
  return { version, entries };
}

/**
 * Parses Capcom MT Framework GMD\0 message tables (v1/v2).
 */
export function parseCapcomGmd(bytes: Uint8Array): {
  version: number;
  language: number;
  name: string;
  messages: Array<{ id: string; key: string; text: string }>;
  error?: string;
} {
  if (bytes.length < 0x28 || !asciiAt(bytes, 0, 'GMD\0')) {
    return { version: 0, language: 0, name: '', messages: [], error: 'Cabecera GMD inválida.' };
  }
  const version = readU32LE(bytes, 0x04);
  const language = readU32LE(bytes, 0x08);
  const keyCount = readU32LE(bytes, 0x14);
  const strCount = readU32LE(bytes, 0x18);
  const keyBlockSize = readU32LE(bytes, 0x1c);
  const strBlockSize = readU32LE(bytes, 0x20);
  const nameLen = readU32LE(bytes, 0x24);

  if (strCount === 0 || strCount > 50000 || strBlockSize > bytes.length) {
    return {
      version,
      language,
      name: '',
      messages: [],
      error: `Cabecera GMD no estándar (v${version}, claves=${keyCount}, cadenas=${strCount}).`,
    };
  }

  const dec = new TextDecoder('utf-8', { fatal: false });
  const nameStart = 0x28;
  const name = nameStart + nameLen <= bytes.length ? dec.decode(bytes.subarray(nameStart, nameStart + nameLen)).replace(/\0+$/, '') : '';

  // In GMD v1/v2, string block usually sits at the very end of the file
  const strBlockStart = Math.max(0, bytes.length - strBlockSize);
  const keyBlockStart = Math.max(0, strBlockStart - keyBlockSize);

  const keys: string[] = [];
  if (keyBlockSize > 0 && keyBlockStart < strBlockStart) {
    let p = keyBlockStart;
    while (p < strBlockStart && keys.length < strCount) {
      let end = p;
      while (end < strBlockStart && bytes[end] !== 0) end++;
      if (end > p) keys.push(dec.decode(bytes.subarray(p, end)));
      p = end + 1;
    }
  }

  const messages: Array<{ id: string; key: string; text: string }> = [];
  let p = strBlockStart;
  let idx = 0;
  while (p < bytes.length && idx < strCount) {
    let end = p;
    while (end < bytes.length && bytes[end] !== 0) end++;
    const text = dec.decode(bytes.subarray(p, end));
    messages.push({
      id: `${name || 'gmd'}#${idx}`,
      key: keys[idx] ?? `MSG_${idx}`,
      text,
    });
    p = end + 1;
    idx++;
  }

  return { version, language, name, messages };
}

const MMZ_GBA_CODES: Record<string, string> = {
  BZ3E: 'Mega Man Zero 3 (USA)',
  BZ3P: 'Mega Man Zero 3 (EUR)',
  BZ3J: 'Rockman Zero 3 (JPN)',
  AZCE: 'Mega Man Zero (USA)',
  AE7E: 'Mega Man Zero 2 (USA)',
  B4ZE: 'Mega Man Zero 4 (USA)',
};

/**
 * Scans a buffer for embedded GBA ROM headers matching Mega Man Zero 1-4 game codes.
 */
export function findEmbeddedGbaRoms(
  bytes: Uint8Array,
  segment: SwitchSegmentName | 'file',
): EmbeddedGbaHit[] {
  const hits: EmbeddedGbaHit[] = [];
  const codes = Object.keys(MMZ_GBA_CODES);
  const enc = new TextEncoder();
  const codeBytes = codes.map((c) => ({ code: c, pat: enc.encode(c) }));

  for (const { code, pat } of codeBytes) {
    const p0 = pat[0];
    const limit = bytes.length - 8;
    for (let i = 0; i <= limit; i++) {
      if (bytes[i] !== p0) continue;
      if (bytes[i + 1] === pat[1] && bytes[i + 2] === pat[2] && bytes[i + 3] === pat[3]) {
        const fixedOk = i + 6 < bytes.length && bytes[i + 6] === 0x96;
        hits.push({
          gameCode: code,
          gameTitle: MMZ_GBA_CODES[code],
          segment,
          offset: i,
          headerValid: fixedOk,
        });
        if (hits.length >= 16) return hits;
      }
    }
  }
  return hits;
}

function quickExtractMmzAndUtf8Samples(
  buf: Uint8Array,
  sourcePath: string,
  containerPath?: string,
): { count: number; samples: string[]; records: ExtractedTextRecord[] } {
  const records: ExtractedTextRecord[] = [];
  const samples: string[] = [];
  let i = 0;

  // Quick scan for MMZ3-style dialogue blocks ({f3}{xx}, CIEL{f0}{04}, {fd}, {eb}, {d0})
  while (i + 6 < buf.length && records.length < 300) {
    const b = buf[i];
    const isPortrait = b === 0xf3 && i + 2 < buf.length && buf[i + 1] <= 0x7f;
    const isCielOp =
      b === 0x43 && buf[i + 1] === 0x49 && buf[i + 2] === 0x45 && buf[i + 3] === 0x4c && buf[i + 4] === 0xf0;
    const isSoldierOp =
      b === 0x53 && buf[i + 1] === 0x4f && buf[i + 2] === 0x4c && buf[i + 3] === 0x44 && buf[i + 4] === 0x49 && buf[i + 5] === 0x45 && buf[i + 6] === 0x52 && buf[i + 7] === 0xf0;

    if (!isPortrait && !isCielOp && !isSoldierOp) {
      i++;
      continue;
    }

    const start = i;
    let cur = i;
    let ascii = 0;
    let letters = 0;
    let bad = false;
    while (cur < buf.length && cur - start < 800) {
      const ch = buf[cur];
      if (ch === 0x00 || ch === 0xfe || ch === 0xff) break;
      if ((ch === 0xf3 || ch === 0xf0) && cur + 1 < buf.length) {
        cur += 2;
        continue;
      }
      if (ch >= 0xd0 && ch <= 0xfd) {
        cur++;
        continue;
      }
      if (ch === 0x0a || ch === 0x0d || ch === 0x09) {
        cur++;
        continue;
      }
      if (ch >= 0x20 && ch <= 0x7e) {
        ascii++;
        if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) letters++;
        cur++;
        continue;
      }
      bad = true;
      break;
    }
    const len = cur - start;
    if (!bad && len >= 8 && letters >= 4 && ascii >= Math.floor(len * 0.4)) {
      const txt = decodeMmzBytes(buf.subarray(start, cur));
      if (/[A-Za-z]{2,}/.test(txt.replace(/\{[0-9a-fA-F]{2}\}/g, ''))) {
        records.push({
          sourcePath,
          containerPath,
          format: 'mmz',
          id: `${sourcePath}@${formatOffset(start)}`,
          text: txt,
        });
        if (samples.length < 3) samples.push(txt.slice(0, 80).replace(/\n/g, ' ↵ '));
        i = cur + 1;
        continue;
      }
    }
    i++;
  }

  return { count: records.length, samples, records };
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function detectTitleId(paths: string[]): string | null {
  for (const p of paths) {
    const m = p.match(/(?:contents|load|titles)[/\\]([0-9a-fA-F]{16})(?:[/\\]|$)/i);
    if (m) return m[1].toUpperCase();
  }
  return null;
}

function yieldMacro(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Recursively analyzes a Portuguese mod package (.zip or extracted folder),
 * sniffing EVERY file (including extensionless files) by magic bytes, decompressing
 * supported containers (NSO0, ARC, GMD, Yaz0, zlib, gzip, MSBT, BMG, nested ZIP),
 * matching against optional original Eden RomFS files, and reporting exact reasons
 * when texts cannot yet be interpreted.
 */
export async function inspectRecursiveModPackage(
  source: File | File[],
  origMainBytes?: Uint8Array | null,
  origRomfsFiles?: File[] | null,
  onProgress?: (msg: string) => void,
): Promise<RecursiveModReport> {
  const files: RecursiveFileReport[] = [];
  const decompressedList: RecursiveModReport['decompressedList'] = [];
  const embeddedGbaHits: EmbeddedGbaHit[] = [];
  const extractedTexts: ExtractedTextRecord[] = [];

  // Index optional original Eden RomFS files by normalized relative path & filename
  const origRomfsByPath = new Map<string, File>();
  const origRomfsByName = new Map<string, File[]>();
  if (origRomfsFiles && origRomfsFiles.length > 0) {
    for (const f of origRomfsFiles) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      const norm = normalizeRelPath(rel);
      const afterRomfs = norm.includes('romfs/') ? norm.slice(norm.indexOf('romfs/') + 6) : norm;
      origRomfsByPath.set(afterRomfs, f);
      const arr = origRomfsByName.get(f.name.toLowerCase()) ?? [];
      arr.push(f);
      origRomfsByName.set(f.name.toLowerCase(), arr);
    }
  }

  let romfsMatchedCount = 0;
  let romfsDiffCount = 0;

  const inspectOneFile = async (
    path: string,
    fileName: string,
    bytes: Uint8Array,
    parentZip?: string,
    depth = 0,
  ): Promise<void> => {
    const ext = extOf(fileName);
    const fmt = detectBinaryFormat(bytes, fileName);
    const crc = bytes.length <= 128 * 1024 * 1024 ? crc32(bytes) : undefined;

    const lowerPath = normalizeRelPath(path);
    const role: RecursiveFileReport['role'] =
      fmt.id === 'nso0' || fileName.toLowerCase() === 'main' || fileName.toLowerCase() === 'main.nso'
        ? 'exefs_main'
        : fmt.category === 'patch'
          ? 'patch'
          : fmt.id === 'npdm' || lowerPath.includes('exefs/')
            ? 'exefs_other'
            : fmt.category === 'media'
              ? 'media'
              : fmt.category === 'text'
                ? 'script_or_text'
                : lowerPath.includes('romfs/')
                  ? 'romfs_resource'
                  : 'unknown';

    const report: RecursiveFileReport = {
      path,
      parentZip,
      fileName,
      extension: ext,
      size: bytes.length,
      crc32: crc,
      format: fmt,
      role,
      status: fmt.category === 'media' ? 'media_skipped' : 'uninterpreted',
      textCount: 0,
      textSamples: [],
      bytes:
        role === 'exefs_main' || role === 'patch' || fmt.category === 'text'
          ? bytes
          : undefined,
    };

    // Match against optional original Eden RomFS folder
    const afterRomfs = lowerPath.includes('romfs/') ? lowerPath.slice(lowerPath.indexOf('romfs/') + 6) : lowerPath;
    let origMatch = origRomfsByPath.get(afterRomfs);
    if (!origMatch) {
      const byName = origRomfsByName.get(fileName.toLowerCase());
      if (byName && byName.length === 1) origMatch = byName[0];
    }
    if (origMatch) {
      romfsMatchedCount++;
      report.matchedOrigPath = (origMatch as File & { webkitRelativePath?: string }).webkitRelativePath || origMatch.name;
      if (origMatch.size !== bytes.length) {
        report.differsFromOrig = true;
        romfsDiffCount++;
      } else if (origMatch.size <= 64 * 1024 * 1024) {
        const origBuf = new Uint8Array(await origMatch.arrayBuffer());
        report.differsFromOrig = crc32(origBuf) !== crc;
        if (report.differsFromOrig) romfsDiffCount++;
      }
    }

    // Recurse into nested ZIPs (depth <= 2)
    if (fmt.id === 'zip' && depth < 2) {
      try {
        const nested = await JSZip.loadAsync(bytes);
        const entries = Object.entries(nested.files).filter(([p, z]) => !z.dir && !/__MACOSX/i.test(p));
        report.status = 'decompressed';
        report.decompressedNote = `ZIP anidado abierto (${entries.length} archivos internos).`;
        decompressedList.push({ path, format: 'ZIP', detail: `${entries.length} archivos internos` });
        files.push(report);
        for (const [np, nz] of entries) {
          const nBytes = await nz.async('uint8array');
          if (nBytes.length <= 256 * 1024 * 1024) {
            await inspectOneFile(`${path} → ${np}`, np.split('/').pop() || np, nBytes, path, depth + 1);
          }
        }
        return;
      } catch {
        report.status = 'error';
        report.reason = 'No se pudo descomprimir el ZIP anidado (posible contraseña o ZIP64).';
        files.push(report);
        return;
      }
    }

    // Handle Patch files
    if (fmt.category === 'patch') {
      report.status = 'patch_detected';
      report.reason = `Parche ${fmt.label} detectado. ${origMainBytes ? 'Listo para aplicarse al main original.' : 'Carga también el archivo original correspondiente para aplicarlo.'}`;
      files.push(report);
      return;
    }

    // Handle NSO0 (Switch executable)
    if (fmt.id === 'nso0') {
      const hdr = parseNso0Header(bytes);
      if (!hdr) {
        report.status = 'error';
        report.reason = 'Cabecera NSO0 corrupta o incompleta.';
        files.push(report);
        return;
      }
      const details: string[] = [];
      let totalMmz = 0;
      const samples: string[] = [];
      for (const segName of ['text', 'rodata', 'data'] as const) {
        const seg = hdr.segments[segName];
        if (seg.fileOffset >= bytes.length || seg.fileSize === 0) continue;
        try {
          const raw = bytes.subarray(seg.fileOffset, Math.min(bytes.length, seg.fileOffset + seg.fileSize));
          const decomp = seg.compressed ? decompressLz4Block(raw, seg.decompressedSize) : raw;
          details.push(`.${segName}=${(decomp.length / (1024 * 1024)).toFixed(1)}MB${seg.compressed ? '(LZ4)' : ''}`);
          const gba = findEmbeddedGbaRoms(decomp, segName);
          embeddedGbaHits.push(...gba);
          const scan = quickExtractMmzAndUtf8Samples(decomp, `${path}:.${segName}`, path);
          totalMmz += scan.count;
          for (const s of scan.samples) {
            if (samples.length < 3) samples.push(s);
          }
          extractedTexts.push(...scan.records);
        } catch (e) {
          details.push(`.${segName}=ERROR(${e instanceof Error ? e.message : 'LZ4'})`);
        }
      }
      report.decompressedNote = `NSO0 BuildID ${hdr.shortBuildId} · ${details.join(', ')}`;
      decompressedList.push({ path, format: 'NSO0 (LZ4)', detail: report.decompressedNote });
      if (totalMmz > 0) {
        report.status = 'texts_found';
        report.textCount = totalMmz;
        report.textSamples = samples;
      } else {
        report.status = 'decompressed';
        report.reason =
          embeddedGbaHits.length > 0
            ? `Se encontró cabecera ROM GBA (${embeddedGbaHits[0].gameCode}) dentro del binario, pero los textos no coincidieron con ASCII/{f3}{xx} directo (posible tabla de bytes personalizada o compresión interna).`
            : 'Los segmentos .text/.rodata/.data se descomprimieron correctamente, pero no se hallaron diálogos con códigos {f3}{xx}/{f0}{xx} ni texto plano directo.';
      }
      files.push(report);
      return;
    }

    // Handle Capcom MT Framework ARC\0
    if (fmt.id === 'capcom_arc') {
      const arc = await parseCapcomArc(bytes);
      if (arc.error) {
        report.status = 'error';
        report.reason = arc.error;
        files.push(report);
        return;
      }
      const decompCount = arc.entries.filter((e) => e.decompressed).length;
      report.status = 'decompressed';
      report.decompressedNote = `ARC v${arc.version} · ${arc.entries.length} entradas (${decompCount} descomprimidas con zlib).`;
      decompressedList.push({ path, format: `Capcom ARC v${arc.version}`, detail: report.decompressedNote });
      files.push(report);

      for (const ae of arc.entries) {
        if (!ae.data || ae.data.length === 0) continue;
        const innerName = ae.path.split('/').pop() || `entry_${ae.typeHash.toString(16)}`;
        const innerFmt = detectBinaryFormat(ae.data, innerName);
        if (innerFmt.id === 'capcom_gmd') {
          const gmd = parseCapcomGmd(ae.data);
          const nonEmpty = gmd.messages.filter((m) => m.text.trim().length > 0);
          files.push({
            path: `${path} → ${ae.path}`,
            parentZip: path,
            fileName: innerName,
            extension: extOf(innerName),
            size: ae.data.length,
            format: innerFmt,
            role: 'script_or_text',
            status: nonEmpty.length > 0 ? 'texts_found' : 'uninterpreted',
            textCount: nonEmpty.length,
            textSamples: nonEmpty.slice(0, 3).map((m) => m.text.slice(0, 80)),
            reason: gmd.error,
          });
          for (const m of nonEmpty.slice(0, 300)) {
            extractedTexts.push({
              sourcePath: `${path} → ${ae.path}`,
              containerPath: path,
              format: 'capcom_gmd',
              id: m.id,
              text: m.text,
            });
          }
        } else if (innerFmt.category === 'text' || innerFmt.id === 'bmg' || innerFmt.id === 'msbt') {
          await inspectOneFile(`${path} → ${ae.path}`, innerName, ae.data, path, depth + 1);
        }
      }
      return;
    }

    // Handle Capcom GMD\0 standalone
    if (fmt.id === 'capcom_gmd') {
      const gmd = parseCapcomGmd(bytes);
      const nonEmpty = gmd.messages.filter((m) => m.text.trim().length > 0);
      if (nonEmpty.length > 0) {
        report.status = 'texts_found';
        report.textCount = nonEmpty.length;
        report.textSamples = nonEmpty.slice(0, 3).map((m) => m.text.slice(0, 80));
        report.decompressedNote = `GMD v${gmd.version} · ${nonEmpty.length} mensajes extraídos.`;
        for (const m of nonEmpty.slice(0, 300)) {
          extractedTexts.push({ sourcePath: path, format: 'capcom_gmd', id: m.id, text: m.text });
        }
      } else {
        report.status = 'uninterpreted';
        report.reason = gmd.error ?? 'GMD sin cadenas legibles.';
      }
      files.push(report);
      return;
    }

    // Handle Nintendo Yaz0 / BMG / MSBT / U8
    if (fmt.id === 'yaz0' || fmt.id === 'bmg' || fmt.id === 'msbt' || fmt.id === 'u8') {
      if (fmt.id === 'yaz0') {
        const dec = tryDecompressYaz0(bytes);
        if (dec) {
          decompressedList.push({ path, format: 'Yaz0', detail: `${dec.length.toLocaleString('es-ES')} B descomprimidos` });
          report.status = 'decompressed';
          report.decompressedNote = `Yaz0 descomprimido (${dec.length.toLocaleString('es-ES')} B).`;
          files.push(report);
          await inspectOneFile(`${path} (decomp)`, `${fileName}.bin`, dec, path, depth + 1);
          return;
        }
      }
      try {
        const parsed = parseWiiFile(fileName, bytes, path);
        if (parsed.strings.length > 0) {
          report.status = 'texts_found';
          report.textCount = parsed.strings.length;
          report.textSamples = parsed.strings.slice(0, 3).map((s) => s.english.slice(0, 80));
          for (const s of parsed.strings.slice(0, 300)) {
            extractedTexts.push({ sourcePath: path, format: fmt.id, id: s.id, text: s.english });
          }
        } else {
          report.reason = 'Contenedor Nintendo válido, pero sin cadenas legibles.';
        }
      } catch (e) {
        report.status = 'error';
        report.reason = e instanceof Error ? e.message : 'Error leyendo BMG/MSBT/U8.';
      }
      files.push(report);
      return;
    }

    // Handle standalone zlib / gzip
    if (fmt.id === 'zlib' || fmt.id === 'gzip') {
      const algo = fmt.id === 'zlib' ? 'deflate' : 'gzip';
      const dec = await decompressWithStream(bytes, algo);
      if (dec) {
        report.status = 'decompressed';
        report.decompressedNote = `${fmt.id.toUpperCase()} descomprimido (${dec.length.toLocaleString('es-ES')} B).`;
        decompressedList.push({ path, format: fmt.id.toUpperCase(), detail: report.decompressedNote });
        files.push(report);
        await inspectOneFile(`${path} (decomp)`, `${fileName}.bin`, dec, path, depth + 1);
        return;
      }
      report.reason = `Cabecera ${fmt.id.toUpperCase()} detectada, pero la descompresión falló.`;
      files.push(report);
      return;
    }

    // Handle GBA ROM embedded or loose
    if (fmt.id === 'gba_rom') {
      const gba = findEmbeddedGbaRoms(bytes, 'file');
      embeddedGbaHits.push(...gba);
      const scan = quickExtractMmzAndUtf8Samples(bytes, path);
      if (scan.count > 0) {
        report.status = 'texts_found';
        report.textCount = scan.count;
        report.textSamples = scan.samples;
        extractedTexts.push(...scan.records);
      } else {
        report.reason = 'ROM GBA detectada, pero usa tabla de caracteres propia o texto comprimido.';
      }
      files.push(report);
      return;
    }

    // Handle plain text scripts
    if (fmt.id === 'text_script') {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      report.status = lines.length > 0 ? 'texts_found' : 'uninterpreted';
      report.textCount = lines.length;
      report.textSamples = lines.slice(0, 3).map((l) => l.slice(0, 80));
      for (let li = 0; li < Math.min(lines.length, 300); li++) {
        extractedTexts.push({ sourcePath: path, format: 'utf8', id: `${path}#${li + 1}`, text: lines[li] });
      }
      files.push(report);
      return;
    }

    // Unknown binary — still check for embedded GBA header or MMZ tokens before marking uninterpreted
    if (bytes.length >= 32) {
      const gba = findEmbeddedGbaRoms(bytes, 'file');
      if (gba.length > 0) embeddedGbaHits.push(...gba);
      const mmzCheck = quickExtractMmzAndUtf8Samples(bytes, path);
      if (mmzCheck.count >= 5) {
        report.status = 'texts_found';
        report.textCount = mmzCheck.count;
        report.textSamples = mmzCheck.samples;
        report.decompressedNote = `Contiene ${mmzCheck.count} bloques MMZ con códigos {f3}/{f0}.`;
        extractedTexts.push(...mmzCheck.records);
        files.push(report);
        return;
      }
    }

    if (fmt.category !== 'media') {
      report.reason = `Formato no interpretado aún (cabecera: ${fmt.headerHex}).`;
    }
    files.push(report);
  };

  let sourceLabel = '';
  let sourceKind: 'zip' | 'folder' = 'zip';

  if (Array.isArray(source)) {
    sourceKind = 'folder';
    const firstRel = (source[0] as File & { webkitRelativePath?: string })?.webkitRelativePath || '';
    sourceLabel = firstRel.split('/')[0] || 'Carpeta del mod';
    for (let idx = 0; idx < source.length; idx++) {
      const f = source[idx];
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      if (/__MACOSX/i.test(rel)) continue;
      if (idx % 5 === 0) {
        onProgress?.(`Inspeccionando ${idx + 1}/${source.length}: ${f.name}…`);
        await yieldMacro();
      }
      if (f.size > 512 * 1024 * 1024) {
        files.push({
          path: rel,
          fileName: f.name,
          extension: extOf(f.name),
          size: f.size,
          format: { id: 'binary_unknown', label: 'Archivo > 512 MB (omitido)', category: 'unknown', headerHex: '' },
          role: 'unknown',
          status: 'uninterpreted',
          textCount: 0,
          textSamples: [],
          reason: 'Supera el límite seguro de 512 MB en navegador.',
        });
        continue;
      }
      const bytes = new Uint8Array(await f.arrayBuffer());
      await inspectOneFile(rel, f.name, bytes);
    }
  } else {
    sourceKind = 'zip';
    sourceLabel = source.name;
    onProgress?.(`Verificando contenedor "${source.name}"…`);
    const head = new Uint8Array(await source.slice(0, 16).arrayBuffer());
    const topFmt = detectBinaryFormat(head, source.name);
    if (topFmt.id === 'rar') {
      throw new Error('Este archivo es RAR (no ZIP). Descomprímelo en tu PC y súbelo con "Subir carpeta del mod".');
    }
    if (topFmt.id === '7z') {
      throw new Error('Este archivo es 7-Zip (.7z). Descomprímelo en tu PC y súbelo con "Subir carpeta del mod".');
    }
    if (topFmt.id === 'nso0') {
      const bytes = new Uint8Array(await source.arrayBuffer());
      await inspectOneFile(`exefs/${source.name}`, source.name, bytes);
    } else if (topFmt.id === 'zip') {
      onProgress?.(`Leyendo índice recursivo de "${source.name}"…`);
      let zip: JSZip;
      try {
        const input =
          source.size <= 350 * 1024 * 1024
            ? new Uint8Array(await source.arrayBuffer())
            : source;
        zip = await JSZip.loadAsync(input);
      } catch {
        throw new Error('No se pudo abrir el índice del ZIP (ZIP64, contraseña o archivo dañado). Descomprímelo en tu PC y usa "Subir carpeta del mod".');
      }
      const entries = Object.entries(zip.files).filter(([p, z]) => !z.dir && !/__MACOSX/i.test(p));
      for (let idx = 0; idx < entries.length; idx++) {
        const [entryPath, zipObj] = entries[idx];
        const fileName = entryPath.split('/').pop() || entryPath;
        if (!fileName || fileName.startsWith('.')) continue;
        onProgress?.(`Inspeccionando ${idx + 1}/${entries.length}: ${entryPath}…`);
        await yieldMacro();
        const bytes = await zipObj.async('uint8array');
        if (bytes.length > 512 * 1024 * 1024) continue;
        await inspectOneFile(entryPath, fileName, bytes);
      }
    } else {
      throw new Error(`Formato raíz no reconocido (cabecera: ${topFmt.headerHex}). Descomprime el mod y usa "Subir carpeta del mod".`);
    }
  }

  // Summarize formats
  const fmtCounts = new Map<DetectedFormatId, { id: DetectedFormatId; label: string; count: number }>();
  for (const f of files) {
    const prev = fmtCounts.get(f.format.id);
    if (prev) prev.count++;
    else fmtCounts.set(f.format.id, { id: f.format.id, label: f.format.label, count: 1 });
  }
  const formatsSummary = Array.from(fmtCounts.values()).sort((a, b) => b.count - a.count);
  const filesWithTexts = files.filter((f) => f.status === 'texts_found');
  const uninterpretedFiles = files.filter((f) => f.status === 'uninterpreted' || f.status === 'error');
  const patchFiles = files.filter((f) => f.status === 'patch_detected');
  const hasRealTexts = filesWithTexts.some((f) => f.role !== 'unknown' && f.textCount > 0 && !/^(leeme|readme)/i.test(f.fileName));

  let concreteDiagnosis = '';
  if (hasRealTexts) {
    const totalCount = filesWithTexts.reduce((s, f) => s + f.textCount, 0);
    concreteDiagnosis = `Se identificaron ${filesWithTexts.length} archivo(s) con texto legible (~${totalCount.toLocaleString('es-ES')} bloques/líneas).`;
  } else if (patchFiles.length > 0 && !origMainBytes) {
    concreteDiagnosis = `El mod contiene ${patchFiles.length} parche(s) (${patchFiles.map((p) => p.format.label).join(', ')}). Falta el archivo original sobre el que aplicarlos para extraer los textos portugueses.`;
  } else if (embeddedGbaHits.length > 0) {
    concreteDiagnosis = `Se encontró ROM GBA embebida (${embeddedGbaHits.map((h) => h.gameCode).join(', ')}), pero los diálogos no aparecen como ASCII ni {f3}{xx} directo. Es probable que usen una tabla de caracteres propia de MMZ o compresión interna.`;
  } else if (uninterpretedFiles.length > 0) {
    concreteDiagnosis = `No se encontraron textos legibles todavía: hay ${uninterpretedFiles.length} archivo(s) binario(s) sin interpretar (revisa su cabecera hexadecimal en la lista inferior para implementar el descompresor/lector exacto).`;
  } else {
    concreteDiagnosis = 'No se detectaron textos del mod portugués en el paquete subido. Verifica que el ZIP/carpeta contenga los archivos de traducción (exefs/main, romfs/ o parches).';
  }

  const reportLines: string[] = [
    `=== DIAGNÓSTICO RECURSIVO DE MOD — FORJAROM ===`,
    `Origen: ${sourceLabel} (${sourceKind})`,
    `Title ID detectado: ${detectTitleId(files.map((f) => f.path)) ?? 'no encontrado'}`,
    `Archivos totales: ${files.length} | Con texto: ${filesWithTexts.length} | Descomprimidos: ${decompressedList.length} | Parches: ${patchFiles.length} | Sin interpretar: ${uninterpretedFiles.length}`,
    origRomfsFiles && origRomfsFiles.length > 0
      ? `RomFS original Eden: ${origRomfsFiles.length} archivos (${romfsMatchedCount} coincidentes, ${romfsDiffCount} modificados)`
      : `RomFS original Eden: no cargado`,
    `Estado: ${hasRealTexts ? 'TEXTOS ENCONTRADOS' : 'PENDIENTE — SIN TEXTOS LEGIBLES IDENTIFICADOS'}`,
    `Diagnóstico: ${concreteDiagnosis}`,
    '',
    'FORMATOS DETECTADOS:',
    ...formatsSummary.map((f) => `- ${f.label}: ${f.count}`),
    '',
    'ARCHIVOS ANALIZADOS:',
    ...files.slice(0, 120).map((f) =>
      `[${f.status}] ${f.path} (${f.extension}, ${f.size.toLocaleString('es-ES')} B) · ${f.format.label} · hdr=${f.format.headerHex}${f.decompressedNote ? ` · ${f.decompressedNote}` : ''}${f.reason ? ` · ${f.reason}` : ''}${f.textCount > 0 ? ` · textos=${f.textCount}` : ''}`,
    ),
  ];

  if (embeddedGbaHits.length > 0) {
    reportLines.push(
      '',
      'CABECERAS GBA DETECTADAS:',
      ...embeddedGbaHits.map((h) => `- ${h.gameCode} (${h.gameTitle}) en .${h.segment} @${formatOffset(h.offset)} (cabecera válida=${h.headerValid ? 'sí' : 'parcial'})`),
    );
  }

  return {
    sourceLabel,
    sourceKind,
    detectedTitleId: detectTitleId(files.map((f) => f.path)),
    totalFiles: files.length,
    files,
    formatsSummary,
    decompressedList,
    filesWithTexts,
    uninterpretedFiles,
    patchFiles,
    embeddedGbaHits,
    extractedTexts,
    romfsProvidedCount: origRomfsFiles?.length ?? 0,
    romfsMatchedCount,
    romfsDiffCount,
    hasRealTexts,
    concreteDiagnosis,
    reportText: reportLines.join('\n'),
  };
}

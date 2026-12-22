import JSZip from 'jszip';
import { classifyStringKind, type StringKind } from './nds';
import { encodeZero, findZeroMessages } from './zeroText';

export type SwitchEncoding = 'utf8' | 'utf16le' | 'latin1' | 'mmz' | 'zero';
export type SwitchSegmentName = 'rodata' | 'data' | 'text' | 'raw';
export type SwitchFileFormat = 'nso0' | 'raw-bin';

export interface Nso0SegmentHeader {
  name: 'text' | 'rodata' | 'data';
  fileOffset: number;
  memoryOffset: number;
  decompressedSize: number;
  fileSize: number;
  compressed: boolean;
  checkHash: boolean;
  hashOffset: number; // header offset of SHA-256 (0xA0 / 0xC0 / 0xE0)
  storedHashHex: string;
}

export interface Nso0Header {
  version: number;
  flags: number;
  moduleNameOffset: number;
  moduleNameSize: number;
  moduleName: string;
  bssSize: number;
  buildIdHex: string; // 32 bytes (64 hex chars)
  shortBuildId: string; // first 16 hex chars (8 bytes)
  segments: {
    text: Nso0SegmentHeader;
    rodata: Nso0SegmentHeader;
    data: Nso0SegmentHeader;
  };
}

export interface SwitchStringEntry {
  id: string;
  segment: SwitchSegmentName;
  offset: number; // offset inside decompressed segment (or raw file)
  memoryOffset: number; // virtual offset inside NSO0 (0 for raw)
  byteLength: number; // original text byte length (excluding null terminator)
  originalSlotBytes: number; // original length strictly without stealing padding
  maxBytes: number; // safe max bytes including trailing zero alignment padding (minus terminator)
  encoding: SwitchEncoding;
  english: string;
  portuguese?: string;
  spanish: string;
  kind: StringKind;
  isMmz3Hint: boolean;
}

export interface SwitchParsedFile {
  fileName: string;
  fileKey: string;
  format: SwitchFileFormat;
  formatLabel: string;
  size: number;
  nsoHeader: Nso0Header | null;
  strings: SwitchStringEntry[];
  segmentSizes: Record<SwitchSegmentName, number>;
  dialogueCount: number;
  menuCount: number;
  mmz3HintCount: number;
}

export interface SwitchCluster {
  segment: SwitchSegmentName;
  startOffset: number;
  endOffset: number;
  matchCount: number;
  totalInRange: number;
  preview: string;
}

function readU16LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

function readU32LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU16LE(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

function writeU32LE(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function alignTo(value: number, alignment: number): number {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

const MMZ_TWO_BYTE_PREFIXES = new Set([0xf3, 0xf0]);
const MMZ_KNOWN_TOKENS = new Set([
  0xfd, 0xfb, 0xfa, 0xfc, 0xf9, 0xf8, 0xf7, 0xf6, 0xf5, 0xf4,
  0xf2, 0xf1, 0xef, 0xee, 0xed, 0xec, 0xeb, 0xea, 0xe9, 0xe8,
  0xe7, 0xe6, 0xe5, 0xe4, 0xe3, 0xe2, 0xe1, 0xe0,
  0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7,
  0xd8, 0xd9, 0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf,
]);

function isMmzControlByte(b: number): boolean {
  return b >= 0xd0 && b <= 0xfd;
}

function isMmzInlineDigitByte(b: number): boolean {
  return b >= 0x01 && b <= 0x0f;
}

/**
 * Decodes Mega Man Zero (Zero/ZX Legacy Collection) inline control-coded bytes
 * into readable text with {xx} hex tokens (never emits U+FFFD replacement symbols).
 */
export function decodeMmzBytes(slice: Uint8Array): string {
  let out = '';
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    if (b === 0x0a) {
      out += '\n';
    } else if (b >= 0x20 && b <= 0x7e) {
      out += String.fromCharCode(b);
    } else if (MMZ_TWO_BYTE_PREFIXES.has(b) && i + 1 < slice.length) {
      out += `{${b.toString(16).padStart(2, '0')}}{${slice[i + 1].toString(16).padStart(2, '0')}}`;
      i++;
    } else {
      out += `{${b.toString(16).padStart(2, '0')}}`;
    }
  }
  return out;
}

/**
 * Losslessly encodes text with {xx} hex tokens back to raw Mega Man Zero bytes.
 */
export function encodeMmzBytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (
      text[i] === '{' &&
      i + 3 < text.length &&
      text[i + 3] === '}' &&
      /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 3;
      continue;
    }
    const code = text.charCodeAt(i);
    if (code === 0x0a) bytes.push(0x0a);
    else if (code >= 0x20 && code <= 0x7e) bytes.push(code);
    else if (code <= 0xff) bytes.push(code);
    else bytes.push(0x3f);
  }
  return new Uint8Array(bytes);
}

export function encodeSwitchText(text: string, encoding: SwitchEncoding): Uint8Array {
  if (encoding === 'zero') {
    return encodeZero(text);
  }
  if (encoding === 'mmz') {
    return encodeMmzBytes(text);
  }
  if (encoding === 'utf8') {
    return new TextEncoder().encode(text);
  }
  if (encoding === 'utf16le') {
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      writeU16LE(out, i * 2, text.charCodeAt(i));
    }
    return out;
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i] = code <= 0xff ? code : 0x3f;
  }
  return out;
}

export function getSwitchEncodedByteLength(text: string, encoding: SwitchEncoding): number {
  if (!text) return 0;
  return encodeSwitchText(text, encoding).length;
}

/**
 * Pure TypeScript raw LZ4 block decompressor (used by Nintendo Switch NSO0 segments).
 */
export function decompressLz4Block(
  src: Uint8Array,
  decompressedSize: number,
  maxOutput = 256 * 1024 * 1024,
): Uint8Array {
  if (decompressedSize === 0) return new Uint8Array(0);
  if (decompressedSize > maxOutput) {
    throw new Error(
      `El segmento NSO0 descomprimido supera el límite seguro (${Math.round(decompressedSize / (1024 * 1024))} MB).`,
    );
  }

  const out = new Uint8Array(decompressedSize);
  let ip = 0;
  let op = 0;

  while (ip < src.length && op < decompressedSize) {
    const token = src[ip++];

    // Literal length
    let litLen = token >>> 4;
    if (litLen === 15) {
      let extra = 255;
      while (extra === 255 && ip < src.length) {
        extra = src[ip++];
        litLen += extra;
      }
    }

    if (ip + litLen > src.length || op + litLen > decompressedSize) {
      // Some Switch encoders omit trailing mismatch when exact boundary is hit; clamp safely
      const safeLit = Math.min(litLen, src.length - ip, decompressedSize - op);
      out.set(src.subarray(ip, ip + safeLit), op);
      ip += safeLit;
      op += safeLit;
      break;
    }

    out.set(src.subarray(ip, ip + litLen), op);
    ip += litLen;
    op += litLen;

    // End of block (LZ4 blocks end with a literal sequence)
    if (ip >= src.length || op >= decompressedSize) break;

    if (ip + 2 > src.length) {
      throw new Error('Bloque LZ4 truncado al leer offset de coincidencia.');
    }
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw new Error(`Offset LZ4 inválido (${offset} en posición ${op}).`);
    }

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let extra = 255;
      while (extra === 255 && ip < src.length) {
        extra = src[ip++];
        matchLen += extra;
      }
    }

    let matchSrc = op - offset;
    const endOp = Math.min(decompressedSize, op + matchLen);
    // Byte-by-byte copy handles overlapping RLE matches properly
    while (op < endOp) {
      out[op++] = out[matchSrc++];
    }
  }

  return out;
}

/**
 * Valid raw LZ4 block literal-only encoder (compact enough for synthetic test/sample NSO0 files).
 */
export function compressLz4Literals(input: Uint8Array): Uint8Array {
  const n = input.length;
  if (n === 0) return new Uint8Array(0);
  const extraLenBytes = n >= 15 ? Math.floor((n - 15) / 255) + 1 : 0;
  const out = new Uint8Array(1 + extraLenBytes + n);
  let pos = 0;

  if (n < 15) {
    out[pos++] = (n << 4) & 0xf0;
  } else {
    out[pos++] = 0xf0;
    let rem = n - 15;
    while (rem >= 255) {
      out[pos++] = 255;
      rem -= 255;
    }
    out[pos++] = rem;
  }

  out.set(input, pos);
  return out;
}

export function isNso0(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 0x100 &&
    bytes[0] === 0x4e && // N
    bytes[1] === 0x53 && // S
    bytes[2] === 0x4f && // O
    bytes[3] === 0x30 // 0
  );
}

export function parseNso0Header(bytes: Uint8Array): Nso0Header | null {
  if (!isNso0(bytes)) return null;

  const version = readU32LE(bytes, 0x04);
  const flags = readU32LE(bytes, 0x0c);

  const textFileOffset = readU32LE(bytes, 0x10);
  const textMemOffset = readU32LE(bytes, 0x14);
  const textDecompSize = readU32LE(bytes, 0x18);
  const moduleNameOffset = readU32LE(bytes, 0x1c);

  const rodataFileOffset = readU32LE(bytes, 0x20);
  const rodataMemOffset = readU32LE(bytes, 0x24);
  const rodataDecompSize = readU32LE(bytes, 0x28);
  const moduleNameSize = readU32LE(bytes, 0x2c);

  const dataFileOffset = readU32LE(bytes, 0x30);
  const dataMemOffset = readU32LE(bytes, 0x34);
  const dataDecompSize = readU32LE(bytes, 0x38);
  const bssSize = readU32LE(bytes, 0x3c);

  const buildIdBytes = bytes.subarray(0x40, 0x60);
  const buildIdHex = toHex(buildIdBytes);
  const shortBuildId = buildIdHex.slice(0, 16);

  const textFileSize = readU32LE(bytes, 0x60);
  const rodataFileSize = readU32LE(bytes, 0x64);
  const dataFileSize = readU32LE(bytes, 0x68);

  let moduleName = '';
  if (moduleNameOffset > 0 && moduleNameSize > 0 && moduleNameOffset + moduleNameSize <= bytes.length) {
    const slice = bytes.subarray(moduleNameOffset, moduleNameOffset + moduleNameSize);
    let end = slice.length;
    while (end > 0 && slice[end - 1] === 0) end--;
    moduleName = new TextDecoder('utf-8', { fatal: false }).decode(slice.subarray(0, end));
  }

  return {
    version,
    flags,
    moduleNameOffset,
    moduleNameSize,
    moduleName,
    bssSize,
    buildIdHex,
    shortBuildId,
    segments: {
      text: {
        name: 'text',
        fileOffset: textFileOffset,
        memoryOffset: textMemOffset,
        decompressedSize: textDecompSize,
        fileSize: textFileSize,
        compressed: (flags & 0x01) !== 0,
        checkHash: (flags & 0x08) !== 0,
        hashOffset: 0xa0,
        storedHashHex: toHex(bytes.subarray(0xa0, 0xc0)),
      },
      rodata: {
        name: 'rodata',
        fileOffset: rodataFileOffset,
        memoryOffset: rodataMemOffset,
        decompressedSize: rodataDecompSize,
        fileSize: rodataFileSize,
        compressed: (flags & 0x02) !== 0,
        checkHash: (flags & 0x10) !== 0,
        hashOffset: 0xc0,
        storedHashHex: toHex(bytes.subarray(0xc0, 0xe0)),
      },
      data: {
        name: 'data',
        fileOffset: dataFileOffset,
        memoryOffset: dataMemOffset,
        decompressedSize: dataDecompSize,
        fileSize: dataFileSize,
        compressed: (flags & 0x04) !== 0,
        checkHash: (flags & 0x20) !== 0,
        hashOffset: 0xe0,
        storedHashHex: toHex(bytes.subarray(0xe0, 0x100)),
      },
    },
  };
}

function getSegmentRawSlice(bytes: Uint8Array, seg: Nso0SegmentHeader): Uint8Array {
  if (seg.fileOffset >= bytes.length || seg.fileSize === 0) return new Uint8Array(0);
  const end = Math.min(bytes.length, seg.fileOffset + seg.fileSize);
  return bytes.subarray(seg.fileOffset, end);
}

function getSegmentDecompressed(bytes: Uint8Array, seg: Nso0SegmentHeader): Uint8Array {
  const raw = getSegmentRawSlice(bytes, seg);
  if (raw.length === 0) return new Uint8Array(0);
  if (!seg.compressed) {
    return new Uint8Array(raw.subarray(0, Math.min(raw.length, seg.decompressedSize)));
  }
  return decompressLz4Block(raw, seg.decompressedSize);
}

export async function computeSha256(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const view = new Uint8Array(bytes);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', view);
    return new Uint8Array(digest);
  }
  throw new Error('Este navegador no soporta Web Crypto SHA-256 para actualizar el NSO0.');
}

const MMZ3_HINT_REGEX =
  /\b(zero|ciel|omega|weil|copy x|neo arcadia|resistance|cyber[- ]?elf|dark elf|elpizo|harbour|craft|pantheon|reploid|maverick|leviathan|harpuia|fefnir|phantom|anubis|mantisk|blizzack|volteel|foxter|tretista|childre|hellbat|deathtanz|sub[- ]?tank|ex skill|mother elf|secret disk|trans server|area x|cerberus|ragnarok|guardians|alouette|cerveau|rouge|jaune|hirondelle|hibou|missile|saber|buster|recoil rod|shield boomerang)\b/i;

function isSwitchCodeNoise(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return true;

  // C++ / linker / engine / audio / graphics symbols
  if (/^(_Z|_ZN|NSt|std::|boost::|nn::|nvn|NVN_|GL_|VK_|SDL_|CRI_|CRIWARE|FMOD|WWISE|AK_|ADX|HCA|BGM_|SE_|SFX_|VOICE_|SND_|AUDIO_|TEX_|FONT_|MESH_|ANIM_|MW_|MT_)/.test(t)) {
    return true;
  }
  if (/^(__|[A-Z][a-z]+[A-Z][A-Za-z0-9]+$)/.test(t) && !t.includes(' ')) return true;
  if (/^[a-z]+[A-Z][A-Za-z0-9]+$/.test(t) && !t.includes(' ')) return true;
  if (/^[A-Za-z0-9_]+::[A-Za-z0-9_]+/.test(t)) return true;

  // Music, audio, video, texture, shader, font, archive, and source file extensions
  if (
    /\.(cpp|cxx|cc|hpp|h|c|png|jpg|jpeg|bmp|tga|dds|tex|bntx|arc|bin|dat|szs|sarc|bmg|msbt|ogg|wav|mp3|flac|aac|hca|adx|acb|awb|usm|cpk|bfstm|bfsar|bfwav|bwav|opus|mp4|webm|lua|json|xml|ini|cfg|glsl|hlsl|spv|shader|bnsh|bffnt|ttf|otf|fnt|nso|nro|npdm|dll|exe|so)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  // Music/audio/resource directory references
  if (/(^|[./\\])(sound|audio|music|bgm|se|sfx|voice|movie|video|shader|texture|model|font|script|debug|test|asset|romfs)[/\\]/i.test(t)) {
    return true;
  }
  if (/^[./\\]*[A-Za-z0-9_-]+\/[A-Za-z0-9_./\\-]+$/.test(t)) return true;
  if (/^[A-Za-z]:\\/.test(t)) return true;
  if (/^https?:\/\//i.test(t)) return true;
  // Audio codec / RIFF / Ogg / CRI headers
  if (/^(RIFF|WAVE|OggS|fLaC|AFS2|@UTF|CRID|SFD|BINA|BNTX|BNSH|SARC|Yaz0|YAZ0)/i.test(t) && !t.includes(' ')) {
    return true;
  }

  // Pure identifiers with underscores/digits and no spaces
  if (!t.includes(' ') && /[_@#$/\\{}[\]<>|=+*^~]/.test(t)) return true;

  // Excessive printf / control noise with almost no words
  const letterCount = (t.match(/[A-Za-z]/g) ?? []).length;
  if (letterCount < 2 || letterCount / t.length < 0.42) return true;

  // Single short nonsense token without vowels (unless UI acronym)
  if (!t.includes(' ') && t.length >= 4 && !/[aeiouAEIOU]/.test(t) && !/^(CTRL|MENU|QUIT|PLAY|LOAD|SAVE|BACK|NEXT|EXIT|HELP|SKIP|HOLD|RANK)$/.test(t)) {
    return true;
  }

  return false;
}

function isReadableUtf8Byte(b: number): boolean {
  return (b >= 0x20 && b <= 0x7e) || b === 0x0a || b === 0x0d || b === 0x09;
}

function isReadableUtf16Unit(u: number): boolean {
  return (
    (u >= 0x20 && u <= 0x7e) ||
    u === 0x0a ||
    u === 0x0d ||
    (u >= 0x00a1 && u <= 0x00ff) ||
    (u >= 0x2013 && u <= 0x2026)
  );
}

function classifySwitchString(text: string): { kind: StringKind; isMmz3Hint: boolean } {
  const isMmz3Hint = MMZ3_HINT_REGEX.test(text);
  if (isSwitchCodeNoise(text)) {
    return { kind: isMmz3Hint ? 'menu' : 'technical', isMmz3Hint };
  }

  const base = classifyStringKind(text);
  if (base === 'dialogue' || base === 'menu') {
    return { kind: base, isMmz3Hint };
  }

  if (isMmz3Hint) {
    return {
      kind: text.includes(' ') && text.split(/\s+/).length >= 3 ? 'dialogue' : 'menu',
      isMmz3Hint,
    };
  }

  // Natural sentence heuristic for Switch dialogues (multi-word with lowercase + punctuation)
  const words = text.trim().split(/\s+/);
  if (words.length >= 3 && /[a-z]{2,}/.test(text) && !/[_\\<>]/.test(text)) {
    return { kind: 'dialogue', isMmz3Hint };
  }

  // Clean uppercase UI labels
  if (/^[A-Z0-9][A-Z0-9 .!?:'"-]{2,28}$/.test(text.trim()) && /[A-Z]{2,}/.test(text)) {
    return { kind: 'menu', isMmz3Hint };
  }

  return { kind: base, isMmz3Hint };
}

function scanUtf8Strings(
  buffer: Uint8Array,
  segment: SwitchSegmentName,
  memoryBase: number,
  fileKey: string,
  minLength: number,
  maxResults: number,
  encoding: 'utf8' | 'latin1' = 'utf8',
): SwitchStringEntry[] {
  const results: SwitchStringEntry[] = [];
  const decoder = new TextDecoder(encoding === 'utf8' ? 'utf-8' : 'windows-1252', { fatal: false });
  let i = 0;

  while (i < buffer.length && results.length < maxResults) {
    // Allow ASCII start or UTF-8 multi-byte leading byte (>= 0xC2)
    const b0 = buffer[i];
    if (!isReadableUtf8Byte(b0) && !(encoding === 'utf8' && b0 >= 0xc2 && b0 <= 0xf4)) {
      i++;
      continue;
    }

    const start = i;
    while (i < buffer.length) {
      const b = buffer[i];
      if (isReadableUtf8Byte(b)) {
        i++;
        continue;
      }
      // Valid 2/3-byte UTF-8 punctuation / Latin-1 accents (skip raw binary garbage)
      if (encoding === 'utf8' && b >= 0xc2 && b <= 0xdf && i + 1 < buffer.length) {
        const b1 = buffer[i + 1];
        if (b1 >= 0x80 && b1 <= 0xbf) {
          i += 2;
          continue;
        }
      }
      if (encoding === 'utf8' && b === 0xe2 && i + 2 < buffer.length) {
        const b1 = buffer[i + 1];
        const b2 = buffer[i + 2];
        // Curly quotes, dashes, ellipsis (U+2000..U+206F)
        if ((b1 === 0x80 || b1 === 0x81) && b2 >= 0x80 && b2 <= 0xbf) {
          i += 3;
          continue;
        }
      }
      break;
    }

    const end = i;
    const byteLength = end - start;

    // Must be null-terminated (safety for in-place C-string replacement in NSO0)
    const hasNull = end < buffer.length && buffer[end] === 0;
    let nullEnd = end;
    while (nullEnd < buffer.length && buffer[nullEnd] === 0) nullEnd++;

    if (hasNull && byteLength >= minLength && byteLength <= 2800) {
      const text = decoder.decode(buffer.subarray(start, end));
      const trimmed = text.trim();
      if (trimmed.length >= minLength) {
        const { kind, isMmz3Hint } = classifySwitchString(text);
        if (kind !== 'noise') {
          const pad = nullEnd - end;
          // Preserve at least 1 null byte terminator
          const maxBytes = pad > 1 ? byteLength + pad - 1 : byteLength;
          results.push({
            id: `${fileKey}:${segment}:${start}:${encoding}`,
            segment,
            offset: start,
            memoryOffset: memoryBase + start,
            byteLength,
            originalSlotBytes: byteLength,
            maxBytes,
            encoding,
            english: text,
            spanish: '',
            kind,
            isMmz3Hint,
          });
        }
      }
    }

    i = Math.max(nullEnd, end + 1);
  }

  return results;
}

function scanUtf16LeStrings(
  buffer: Uint8Array,
  segment: SwitchSegmentName,
  memoryBase: number,
  fileKey: string,
  minLength: number,
  maxResults: number,
  occupiedRanges: Array<readonly [number, number]>,
): SwitchStringEntry[] {
  const results: SwitchStringEntry[] = [];
  const overlaps = (s: number, e: number) => occupiedRanges.some(([os, oe]) => s < oe && e > os);
  let i = 0;

  while (i + 1 < buffer.length && results.length < maxResults) {
    const first = readU16LE(buffer, i);
    if (!isReadableUtf16Unit(first)) {
      i += 2;
      continue;
    }

    const start = i;
    let text = '';
    while (i + 1 < buffer.length && text.length < 2800) {
      const u = readU16LE(buffer, i);
      if (!isReadableUtf16Unit(u)) break;
      text += String.fromCharCode(u);
      i += 2;
    }

    const end = i;
    const byteLength = end - start;
    const hasNull = end + 1 < buffer.length && readU16LE(buffer, end) === 0;
    let nullEnd = end;
    while (nullEnd + 1 < buffer.length && readU16LE(buffer, nullEnd) === 0) nullEnd += 2;

    if (hasNull && text.length >= minLength && !overlaps(start, end)) {
      const { kind, isMmz3Hint } = classifySwitchString(text);
      if (kind === 'dialogue' || kind === 'menu' || isMmz3Hint) {
        const pad = nullEnd - end;
        const maxBytes = pad > 2 ? byteLength + pad - 2 : byteLength;
        results.push({
          id: `${fileKey}:${segment}:${start}:utf16le`,
          segment,
          offset: start,
          memoryOffset: memoryBase + start,
          byteLength,
          originalSlotBytes: byteLength,
          maxBytes,
          encoding: 'utf16le',
          english: text,
          spanish: '',
          kind,
          isMmz3Hint,
        });
      }
    }

    i = Math.max(nullEnd, end + 2);
  }

  return results;
}

function yieldMacroTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Scans .rodata/.data for Mega Man Zero inline-coded dialogue blocks
 * (containing {f3}{xx}, {fd}, {f2}..{f1}, CIEL{f0}{04}, SOLDIER{f0}{04}, {eb}, {d0}).
 * Handles {f3}{00} safely without truncating at the 0x00 portrait parameter byte.
 */
function scanMmzDialogueStrings(
  buffer: Uint8Array,
  segment: SwitchSegmentName,
  memoryBase: number,
  fileKey: string,
  maxResults = 30000,
): SwitchStringEntry[] {
  const results: SwitchStringEntry[] = [];
  const seenOffsets = new Set<number>();

  let i = 0;
  while (i + 6 < buffer.length && results.length < maxResults) {
    const b = buffer[i];
    const nextAfterPortrait = i + 2 < buffer.length ? buffer[i + 2] : 0;
    const isValidAfterPortrait =
      (nextAfterPortrait >= 0x20 && nextAfterPortrait <= 0x7e) ||
      nextAfterPortrait === 0x0a ||
      nextAfterPortrait === 0x0d ||
      isMmzControlByte(nextAfterPortrait);
    const isPortraitStart =
      b === 0xf3 && i + 2 < buffer.length && buffer[i + 1] <= 0x7f && isValidAfterPortrait;
    const isOperatorStart =
      (b === 0x43 && // CIEL{f0}{04}
        buffer[i + 1] === 0x49 &&
        buffer[i + 2] === 0x45 &&
        buffer[i + 3] === 0x4c &&
        buffer[i + 4] === 0xf0) ||
      (b === 0x53 && // SOLDIER{f0}{04}
        i + 8 < buffer.length &&
        buffer[i + 1] === 0x4f &&
        buffer[i + 2] === 0x4c &&
        buffer[i + 3] === 0x44 &&
        buffer[i + 4] === 0x49 &&
        buffer[i + 5] === 0x45 &&
        buffer[i + 6] === 0x52 &&
        buffer[i + 7] === 0xf0);
    let isColorStart = false;
    if (b === 0xf2 && i + 3 < buffer.length && buffer[i + 1] >= 0x20 && buffer[i + 1] <= 0x7e) {
      const scanLimit = Math.min(buffer.length, i + 48);
      for (let k = i + 2; k < scanLimit; k++) {
        const ck = buffer[k];
        if (ck === 0x00) break;
        if (ck === 0xf1) {
          isColorStart = true;
          break;
        }
        if (ck < 0x20 && ck !== 0x0a && ck !== 0x0d) break;
      }
    }

    // Also allow mid-dialogue ASCII starts (must sit right after a terminator) that contain an MMZ token
    const prevByte = i > 0 ? buffer[i - 1] : 0;
    const atBoundary = i === 0 || prevByte === 0x00 || prevByte === 0xfe || prevByte === 0xff;
    const isAsciiStart =
      atBoundary && ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a));

    if (!isPortraitStart && !isOperatorStart && !isColorStart && !isAsciiStart) {
      i++;
      continue;
    }

    const start = i;
    let cur = i;
    let asciiCount = 0;
    let letterCount = 0;
    let badCtrlCount = 0;
    let hasControl = false;
    let digitRun = 0;

    while (cur < buffer.length && cur - start < 2400) {
      const ch = buffer[cur];
      if (ch === 0x00 || ch === 0xfe || ch === 0xff) break;

      if (MMZ_TWO_BYTE_PREFIXES.has(ch) && cur + 1 < buffer.length) {
        hasControl = true;
        digitRun = 0;
        cur += 2;
        continue;
      }
      if (MMZ_KNOWN_TOKENS.has(ch) || isMmzControlByte(ch)) {
        hasControl = true;
        digitRun = 0;
        cur++;
        continue;
      }
      if (ch === 0x0a || ch === 0x0d || ch === 0x09) {
        digitRun = 0;
        cur++;
        continue;
      }
      if (ch >= 0x20 && ch <= 0x7e) {
        asciiCount++;
        digitRun = 0;
        if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) letterCount++;
        cur++;
        continue;
      }
      // Allow isolated game digit bytes like {04} inside sentences (reject binary runs >= 3)
      if (isMmzInlineDigitByte(ch) && digitRun < 2 && asciiCount >= 2) {
        hasControl = true;
        digitRun++;
        cur++;
        continue;
      }
      // Reject unprintable control junk immediately
      badCtrlCount++;
      break;
    }

    const end = cur;
    const byteLength = end - start;
    const isTerminated =
      end < buffer.length &&
      (buffer[end] === 0x00 || buffer[end] === 0xfe || buffer[end] === 0xff);

    if (
      isTerminated &&
      hasControl &&
      badCtrlCount === 0 &&
      byteLength >= 6 &&
      letterCount >= 3 &&
      asciiCount >= Math.floor(byteLength * 0.35) &&
      !seenOffsets.has(start)
    ) {
      const decoded = decodeMmzBytes(buffer.subarray(start, end));
      const visible = decoded.replace(/\{[0-9a-fA-F]{2}\}/g, '');
      const hasKnownPrefix = isPortraitStart || isOperatorStart || isColorStart;
      if (/[A-Za-z]{2,}/.test(visible) && (hasKnownPrefix || visible.trim().includes(' '))) {
        seenOffsets.add(start);
        let nullEnd = end;
        while (nullEnd < buffer.length && buffer[nullEnd] === 0x00) nullEnd++;
        const pad = nullEnd - end;
        const maxBytes = pad > 1 ? byteLength + pad - 1 : byteLength;
        const isMmz3Hint = MMZ3_HINT_REGEX.test(visible);
        results.push({
          id: `${fileKey}:${segment}:${start}:mmz`,
          segment,
          offset: start,
          memoryOffset: memoryBase + start,
          byteLength,
          originalSlotBytes: byteLength,
          maxBytes,
          encoding: 'mmz',
          english: decoded,
          spanish: '',
          kind: isColorStart && !visible.includes('\n') && visible.length < 32 ? 'menu' : 'dialogue',
          isMmz3Hint,
        });
        i = Math.max(nullEnd, end + 1);
        continue;
      }
    }

    i++;
  }

  return results;
}

export async function parseSwitchFile(
  fileName: string,
  bytes: Uint8Array,
  options?: {
    encodingMode?: 'auto' | SwitchEncoding;
    minLength?: number;
    includeTextSegment?: boolean;
    onProgress?: (msg: string) => void;
  },
): Promise<SwitchParsedFile> {
  const encodingMode = options?.encodingMode ?? 'auto';
  const minLength = options?.minLength ?? 4;
  // High cap so scanning large Switch .rodata (>40 MB) never stops before offset 0x287dd4a
  const maxPerSegment = 200000;
  const fileKey = `${fileName}::${bytes.length}`;

  const nsoHeader = parseNso0Header(bytes);
  const strings: SwitchStringEntry[] = [];
  const segmentSizes: Record<SwitchSegmentName, number> = {
    rodata: 0,
    data: 0,
    text: 0,
    raw: 0,
  };

  const scanBuf = (
    buf: Uint8Array,
    segName: SwitchSegmentName,
    memBase: number,
  ) => {
    if (buf.length === 0) return;

    // Diálogos de Mega Man Zero con tabla de letras propia (solo .data)
    if (segName === 'data' && (encodingMode === 'auto' || encodingMode === 'zero')) {
      const hits = findZeroMessages(buf);
      if (encodingMode === 'zero' || hits.length > 200) {
        if (encodingMode === 'auto') strings.length = 0; // descartar ruido de .rodata
        for (const h of hits) {
          strings.push({
            id: `${fileKey}:${segName}:${h.offset}:zero`,
            segment: segName,
            offset: h.offset,
            memoryOffset: memBase + h.offset,
            byteLength: h.length,
            originalSlotBytes: h.length,
            maxBytes: h.length,
            encoding: 'zero',
            english: h.text,
            spanish: '',
            kind: 'dialogue',
            isMmz3Hint: false,
          });
        }
        return;
      }
    }
    if (encodingMode === 'zero') return;

    // 1. Always detect Mega Man Zero inline control-coded dialogues first in auto/mmz mode
    if (encodingMode === 'auto' || encodingMode === 'mmz') {
      const mmzHits = scanMmzDialogueStrings(buf, segName, memBase, fileKey, 50000);
      strings.push(...mmzHits);
      if (encodingMode === 'mmz') return;
    }

    if (encodingMode === 'utf16le') {
      strings.push(...scanUtf16LeStrings(buf, segName, memBase, fileKey, minLength, maxPerSegment, []));
      return;
    }
    const primaryEnc: 'utf8' | 'latin1' = encodingMode === 'latin1' ? 'latin1' : 'utf8';
    const utf8Hits = scanUtf8Strings(buf, segName, memBase, fileKey, minLength, maxPerSegment, primaryEnc);
    // Skip technical C++ symbols when we already found plenty of real dialogues
    const existingOffsets = new Set(strings.map((s) => `${s.segment}:${s.offset}`));
    for (const h of utf8Hits) {
      if (!existingOffsets.has(`${h.segment}:${h.offset}`)) {
        if (h.kind === 'dialogue' || h.kind === 'menu' || strings.length < 30000) {
          strings.push(h);
        }
      }
    }

    if (encodingMode === 'auto') {
      const occupied = utf8Hits
        .filter((h) => h.kind === 'dialogue' || h.kind === 'menu')
        .map((h) => [h.offset, h.offset + h.byteLength] as const);
      const utf16Hits = scanUtf16LeStrings(
        buf,
        segName,
        memBase,
        fileKey,
        minLength,
        20000,
        occupied,
      );
      strings.push(...utf16Hits);
    }
  };

  if (nsoHeader) {
    options?.onProgress?.('Descomprimiendo segmento .rodata (LZ4)…');
    await yieldMacroTask();
    const rodata = getSegmentDecompressed(bytes, nsoHeader.segments.rodata);
    segmentSizes.rodata = rodata.length;
    options?.onProgress?.(`Analizando textos en .rodata (${(rodata.length / (1024 * 1024)).toFixed(1)} MB)…`);
    await yieldMacroTask();
    scanBuf(rodata, 'rodata', nsoHeader.segments.rodata.memoryOffset);

    options?.onProgress?.('Descomprimiendo segmento .data (LZ4)…');
    await yieldMacroTask();
    const data = getSegmentDecompressed(bytes, nsoHeader.segments.data);
    segmentSizes.data = data.length;
    options?.onProgress?.(`Analizando textos en .data (${(data.length / (1024 * 1024)).toFixed(1)} MB)…`);
    await yieldMacroTask();
    scanBuf(data, 'data', nsoHeader.segments.data.memoryOffset);

    segmentSizes.text = nsoHeader.segments.text.decompressedSize;
    if (options?.includeTextSegment) {
      options?.onProgress?.('Analizando segmento .text…');
      await yieldMacroTask();
      const textSeg = getSegmentDecompressed(bytes, nsoHeader.segments.text);
      scanBuf(textSeg, 'text', nsoHeader.segments.text.memoryOffset);
    }
  } else {
    segmentSizes.raw = bytes.length;
    options?.onProgress?.('Analizando archivo binario de Switch…');
    await yieldMacroTask();
    scanBuf(bytes, 'raw', 0);
  }

  let dialogueCount = 0;
  let menuCount = 0;
  let mmz3HintCount = 0;
  for (const s of strings) {
    if (s.kind === 'dialogue') dialogueCount++;
    else if (s.kind === 'menu') menuCount++;
    if (s.isMmz3Hint) mmz3HintCount++;
  }

  return {
    fileName,
    fileKey,
    format: nsoHeader ? 'nso0' : 'raw-bin',
    formatLabel: nsoHeader ? `NSO0 (${nsoHeader.shortBuildId})` : 'Binario descomprimido',
    size: bytes.length,
    nsoHeader,
    strings,
    segmentSizes,
    dialogueCount,
    menuCount,
    mmz3HintCount,
  };
}

/**
 * Finds dense offset clusters matching Mega Man Zero 3 keywords so users can isolate
 * MMZ3 dialogue blocks inside a large Legacy Collection main executable.
 */
export function findMmz3Clusters(strings: SwitchStringEntry[]): SwitchCluster[] {
  const hints = strings
    .filter((s) => s.isMmz3Hint)
    .sort((a, b) => a.segment.localeCompare(b.segment) || a.offset - b.offset);

  if (hints.length === 0) return [];

  const GAP_THRESHOLD = 0x12000; // 72 KB proximity window
  const rawGroups: Array<{ segment: SwitchSegmentName; items: SwitchStringEntry[] }> = [];

  for (const h of hints) {
    const last = rawGroups[rawGroups.length - 1];
    if (last && last.segment === h.segment && h.offset - last.items[last.items.length - 1].offset <= GAP_THRESHOLD) {
      last.items.push(h);
    } else {
      rawGroups.push({ segment: h.segment, items: [h] });
    }
  }

  return rawGroups
    .filter((g) => g.items.length >= 2)
    .map((g) => {
      const startOffset = Math.max(0, g.items[0].offset - 0x4000);
      const endOffset = g.items[g.items.length - 1].offset + 0x4000;
      const totalInRange = strings.filter(
        (s) => s.segment === g.segment && s.offset >= startOffset && s.offset <= endOffset,
      ).length;
      return {
        segment: g.segment,
        startOffset,
        endOffset,
        matchCount: g.items.length,
        totalInRange,
        preview: g.items
          .slice(0, 3)
          .map((i) => i.english.slice(0, 42))
          .join(' · '),
      };
    })
    .sort((a, b) => b.matchCount - a.matchCount)
    .slice(0, 8);
}

/**
 * Rebuilds a Switch NSO0 executable (or raw binary) with in-place fixed-slot Spanish translations.
 * Modified NSO0 segments are written uncompressed with cleared LZ4 flag bits and fresh SHA-256 hashes.
 * Unmodified segments (e.g. .text) remain byte-identical with their original compression and hash.
 */
export async function rebuildSwitchFile(
  parsed: SwitchParsedFile,
  sourceBytes: Uint8Array,
  entries: SwitchStringEntry[],
  options?: { strictOriginalLength?: boolean },
): Promise<{
  bytes: Uint8Array;
  appliedCount: number;
  skippedOverflow: number;
  modifiedSegments: SwitchSegmentName[];
}> {
  const strictOrig = Boolean(options?.strictOriginalLength);
  let appliedCount = 0;
  let skippedOverflow = 0;

  const applyToSegmentBuffer = (buf: Uint8Array, segEntries: SwitchStringEntry[]): number => {
    let segApplied = 0;
    for (const e of segEntries) {
      if (!e.spanish || e.spanish.trim().length === 0) continue;
      const limit = strictOrig ? e.originalSlotBytes : e.maxBytes;
      const encoded = encodeSwitchText(e.spanish, e.encoding);
      if (encoded.length > limit) {
        skippedOverflow++;
        continue;
      }
      if (e.offset + limit > buf.length) {
        skippedOverflow++;
        continue;
      }
      buf.set(encoded, e.offset);
      // Zero-fill remainder of slot cleanly so C-string terminates properly
      buf.fill(e.encoding === 'zero' ? 0xff : 0x00, e.offset + encoded.length, e.offset + limit);
      segApplied++;
    }
    return segApplied;
  };

  if (parsed.format !== 'nso0' || !parsed.nsoHeader) {
    const out = new Uint8Array(sourceBytes);
    appliedCount = applyToSegmentBuffer(out, entries);
    return {
      bytes: out,
      appliedCount,
      skippedOverflow,
      modifiedSegments: appliedCount > 0 ? ['raw'] : [],
    };
  }

  // Sin compresión: parchear en el mismo sitio, sin mover nada ni cambiar el tamaño
  if ((parsed.nsoHeader.flags & 0x07) === 0) {
    const out = new Uint8Array(sourceBytes);
    const changed: SwitchSegmentName[] = [];
    for (const seg of Object.values(parsed.nsoHeader.segments)) {
      const segEntries = entries.filter((e) => e.segment === seg.name && e.spanish.trim().length > 0);
      if (segEntries.length === 0) continue;
      const view = out.subarray(seg.fileOffset, seg.fileOffset + seg.fileSize);
      const n = applyToSegmentBuffer(view, segEntries);
      if (n === 0) continue;
      appliedCount += n;
      changed.push(seg.name);
      out.set(await computeSha256(view), seg.hashOffset);
    }
    return { bytes: out, appliedCount, skippedOverflow, modifiedSegments: changed };
  }

  const hdr = parsed.nsoHeader;
  const segList: Nso0SegmentHeader[] = [hdr.segments.text, hdr.segments.rodata, hdr.segments.data];
  // Sort by original file offset to preserve moduleName/extra metadata before the first segment
  const orderedSegs = [...segList].sort((a, b) => a.fileOffset - b.fileOffset);
  const firstSegOffset = Math.max(0x100, orderedSegs[0].fileOffset);

  const prefix = new Uint8Array(sourceBytes.subarray(0, firstSegOffset));
  let nextFlags = hdr.flags;
  const modifiedSegments: SwitchSegmentName[] = [];

  const segPayloads: Array<{ seg: Nso0SegmentHeader; data: Uint8Array }> = [];

  for (const seg of orderedSegs) {
    const segEntries = entries.filter(
      (e) => e.segment === seg.name && e.spanish.trim().length > 0,
    );

    if (segEntries.length === 0) {
      segPayloads.push({ seg, data: getSegmentRawSlice(sourceBytes, seg) });
      continue;
    }

    const decomp = getSegmentDecompressed(sourceBytes, seg);
    const segApplied = applyToSegmentBuffer(decomp, segEntries);
    if (segApplied === 0) {
      segPayloads.push({ seg, data: getSegmentRawSlice(sourceBytes, seg) });
      continue;
    }

    appliedCount += segApplied;
    modifiedSegments.push(seg.name);

    // Clear LZ4 compression flag bit for this modified segment (0=text, 1=rodata, 2=data)
    const bitIdx = seg.name === 'text' ? 0 : seg.name === 'rodata' ? 1 : 2;
    nextFlags &= ~(1 << bitIdx);

    // Recompute authoritative SHA-256 hash for this segment
    const digest = await computeSha256(decomp);
    prefix.set(digest, seg.hashOffset);

    segPayloads.push({ seg, data: decomp });
  }

  if (modifiedSegments.length === 0) {
    return {
      bytes: new Uint8Array(sourceBytes),
      appliedCount: 0,
      skippedOverflow,
      modifiedSegments: [],
    };
  }

  // Write updated segment offsets & sizes
  const chunks: Uint8Array[] = [prefix];
  let cursor = prefix.length;

  for (const { seg, data } of segPayloads) {
    const aligned = alignTo(cursor, 0x10);
    if (aligned > cursor) {
      chunks.push(new Uint8Array(aligned - cursor));
      cursor = aligned;
    }

    const headerSegOffset = seg.name === 'text' ? 0x10 : seg.name === 'rodata' ? 0x20 : 0x30;
    const headerFileSizeOffset = seg.name === 'text' ? 0x60 : seg.name === 'rodata' ? 0x64 : 0x68;
    writeU32LE(prefix, headerSegOffset, cursor);
    writeU32LE(prefix, headerFileSizeOffset, data.length);

    chunks.push(data);
    cursor += data.length;
  }

  writeU32LE(prefix, 0x0c, nextFlags);

  const output = new Uint8Array(cursor);
  let p = 0;
  for (const c of chunks) {
    output.set(c, p);
    p += c.length;
  }

  return {
    bytes: output,
    appliedCount,
    skippedOverflow,
    modifiedSegments,
  };
}

export async function buildSwitchModZip(opts: {
  titleId: string;
  modName: string;
  fileName: string;
  patchedBytes: Uint8Array;
  isNso0: boolean;
  buildId?: string;
}): Promise<Uint8Array> {
  const cleanTitleId =
    opts.titleId.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16) || '010025C00D410000';
  const safeMod =
    opts.modName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'MMZ3_ES';

  const targetSub = opts.isNso0 ? `exefs/${opts.fileName}` : `romfs/${opts.fileName}`;
  const readme = `====================================================================
${opts.modName} — Traducción al Español para Nintendo Switch
====================================================================

Title ID:  ${cleanTitleId} (Mega Man Zero/ZX Legacy Collection)
Archivo:   ${targetSub}
${opts.buildId ? `Build ID:  ${opts.buildId}\n` : ''}
CÓMO USAR EN EMULADORES Y CONSOLA
--------------------------------------------------------------------
1. Ryujinx:
   Copia la carpeta "${safeMod}" (con "${targetSub}") en:
     mods/contents/${cleanTitleId}/${safeMod}/${targetSub}
   O haz clic derecho en el juego -> "Open Mods Directory".

2. Yuzu / Eden / Citron / Sudachi:
   Copia en:
     load/${cleanTitleId}/${safeMod}/${targetSub}
   (En propiedades del juego verifica que el mod esté marcado).

3. Nintendo Switch real (Atmosphère):
   Descomprime la carpeta "atmosphere/" en la raíz de tu tarjeta microSD:
     sdmc:/atmosphere/contents/${cleanTitleId}/${targetSub}

NOTAS
--------------------------------------------------------------------
- Tu juego base (NSP / XCI) nunca se modifica.
- Los segmentos modificados del archivo main mantienen sus punteros
  originales intactos y su hash SHA-256 actualizado.

Generado localmente con ForjaROM.
`;

  const zip = new JSZip();
  zip.file(`atmosphere/contents/${cleanTitleId}/${targetSub}`, opts.patchedBytes);
  zip.file('LEEME_SWITCH.txt', readme);

  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

export interface UnzippedSwitchFile {
  path: string;
  fileName: string;
  bytes: Uint8Array;
  kind: 'main' | 'script' | 'other';
}

/**
 * Unpacks a user-uploaded .zip and classifies Switch executables (main/NSO0),
 * script files (.txt), and other mod assets.
 */
export type UploadedContainerKind = 'zip' | 'rar' | '7z' | 'nso0' | 'other';

export async function detectUploadedContainer(source: Blob): Promise<UploadedContainerKind> {
  const head = new Uint8Array(await source.slice(0, 8).arrayBuffer());
  if (
    head.length >= 4 &&
    head[0] === 0x4e &&
    head[1] === 0x53 &&
    head[2] === 0x4f &&
    head[3] === 0x30
  ) {
    return 'nso0';
  }
  if (
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07) &&
    (head[3] === 0x04 || head[3] === 0x06 || head[3] === 0x08)
  ) {
    return 'zip';
  }
  if (
    head.length >= 4 &&
    head[0] === 0x52 &&
    head[1] === 0x61 &&
    head[2] === 0x72 &&
    head[3] === 0x21
  ) {
    return 'rar';
  }
  if (
    head.length >= 6 &&
    head[0] === 0x37 &&
    head[1] === 0x7a &&
    head[2] === 0xbc &&
    head[3] === 0xaf &&
    head[4] === 0x27 &&
    head[5] === 0x1c
  ) {
    return '7z';
  }
  return 'other';
}

export async function extractSwitchInputsFromZip(
  zipSource: Uint8Array | Blob,
  options?: { onlyMainOrScripts?: boolean },
): Promise<UnzippedSwitchFile[]> {
  if (zipSource instanceof Blob) {
    const kind = await detectUploadedContainer(zipSource);
    if (kind === 'rar') {
      throw new Error(
        'Este archivo en realidad es un RAR (no ZIP). Descomprímelo en tu PC con WinRAR o 7-Zip y sube solo el archivo exefs/main (sin comprimir).',
      );
    }
    if (kind === '7z') {
      throw new Error(
        'Este archivo en realidad es un 7-Zip (.7z). Descomprímelo en tu PC con 7-Zip o WinRAR y sube solo el archivo exefs/main (sin comprimir).',
      );
    }
    if (kind !== 'zip') {
      throw new Error(
        'El archivo no tiene cabecera ZIP válida (puede estar dañado o incompleto). Descomprímelo en tu PC y sube solo el archivo exefs/main.',
      );
    }
  }

  // Load via ArrayBuffer for <= 350 MB to avoid browser Blob/FileReader quirks in JSZip
  let zip: JSZip;
  try {
    const input =
      zipSource instanceof Blob && zipSource.size <= 350 * 1024 * 1024
        ? new Uint8Array(await zipSource.arrayBuffer())
        : zipSource;
    zip = await JSZip.loadAsync(input);
  } catch {
    throw new Error(
      'No se pudo leer el índice del .zip (suele pasar si es ZIP64, tiene contraseña o está incompleto). Descomprímelo en tu PC y sube directamente el archivo exefs/main.',
    );
  }

  const results: UnzippedSwitchFile[] = [];
  const onlyMainOrScripts = Boolean(options?.onlyMainOrScripts);

  const candidates = Object.entries(zip.files).filter(([entryPath, entry]) => {
    if (entry.dir) return false;
    if (/__MACOSX/i.test(entryPath)) return false;
    const fileName = entryPath.split('/').pop() || entryPath;
    if (!fileName || fileName.startsWith('.')) return false;
    if (/\.(mp4|webm|avi|mkv|ogg|wav|mp3|flac|hca|adx|acb|awb|usm|bfstm|bfwav|png|jpg|jpeg|dds|bntx|pak|cpk|arc|bfsar|bwav|opus|bnsh|bffnt|ttf|otf)$/i.test(fileName)) {
      return false;
    }
    return true;
  });

  // Prioritize exact exefs/main or main.nso names so we never waste RAM on huge unrelated files
  const mainNamed = candidates.filter(([entryPath]) => {
    const fileName = (entryPath.split('/').pop() || '').toLowerCase();
    return fileName === 'main' || fileName === 'main.nso';
  });

  const targetEntries = onlyMainOrScripts
    ? [
        ...mainNamed,
        ...candidates.filter(([entryPath]) => {
          const fileName = (entryPath.split('/').pop() || '').toLowerCase();
          return (
            fileName.endsWith('.txt') &&
            !fileName.startsWith('leeme') &&
            !fileName.startsWith('readme')
          );
        }),
      ]
    : candidates;

  for (const [entryPath, entry] of targetEntries) {
    const fileName = entryPath.split('/').pop() || entryPath;
    const lower = fileName.toLowerCase();
    const bytes = await entry.async('uint8array');
    if (bytes.length === 0 || bytes.length > 512 * 1024 * 1024) continue;

    let kind: 'main' | 'script' | 'other' = 'other';
    if (lower === 'main' || lower === 'main.nso' || isNso0(bytes)) {
      kind = 'main';
    } else if (lower.endsWith('.txt') && !lower.startsWith('leeme') && !lower.startsWith('readme')) {
      kind = 'script';
    }

    results.push({ path: entryPath, fileName, bytes, kind });
  }

  return results;
}

function isCleanMmzBytes(
  slice: Uint8Array,
  allowCustomHighBytes = false,
): { ok: boolean; hasMmzToken: boolean } {
  if (slice.length < 2) return { ok: false, hasMmzToken: false };
  let ascii = 0;
  let letters = 0;
  let hasMmzToken = false;
  let digitRun = 0;

  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    if (b === 0) return { ok: false, hasMmzToken };
    if (b === 0x0a || b === 0x0d || b === 0x09) {
      digitRun = 0;
      continue;
    }
    if (b >= 0x20 && b <= 0x7e) {
      ascii++;
      digitRun = 0;
      if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) letters++;
      continue;
    }
    if (MMZ_TWO_BYTE_PREFIXES.has(b) && i + 1 < slice.length) {
      hasMmzToken = true;
      digitRun = 0;
      i++;
      continue;
    }
    if (MMZ_KNOWN_TOKENS.has(b) || isMmzControlByte(b)) {
      hasMmzToken = true;
      digitRun = 0;
      continue;
    }
    if (isMmzInlineDigitByte(b) && digitRun < 2 && ascii >= 2) {
      hasMmzToken = true;
      digitRun++;
      continue;
    }
    if (allowCustomHighBytes && b >= 0x80) {
      // Custom single-byte accented glyphs (e.g. PT-BR ã, õ, ç, é) rendered as {xx}
      digitRun = 0;
      continue;
    }
    // Reject non-text binary bytes
    return { ok: false, hasMmzToken };
  }

  return {
    ok: (hasMmzToken || allowCustomHighBytes) && letters >= 3 && ascii / slice.length >= 0.35,
    hasMmzToken,
  };
}

function tryDecodeCleanDiffSlice(
  slice: Uint8Array,
  allowCustomHighBytes = false,
): { text: string; encoding: SwitchEncoding } | null {
  if (slice.length < 2) return null;

  // Reject any control bytes 0x01..0x08, 0x0B..0x0C, 0x0E..0x1F, 0x7F unless MMZ 2-byte prefix
  const mmzCheck = isCleanMmzBytes(slice, false);
  if (mmzCheck.ok) {
    const text = decodeMmzBytes(slice);
    const vis = text.replace(/\{[0-9a-fA-F]{2}\}/g, '');
    if (/[A-Za-z]{2,}/.test(vis)) {
      return { text, encoding: 'mmz' };
    }
  }

  // Otherwise require strict valid UTF-8 with ZERO replacement chars and readable letters
  try {
    const strict = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/.test(strict)) return null;
    const letters = (strict.match(/[A-Za-zÁÉÍÓÚáéíóúÃÕãõÇçÑñ]/g) ?? []).length;
    if (letters < 3 || letters / strict.length < 0.42) return null;
    if (!/[A-Za-z]{2,}/.test(strict)) return null;
    return { text: strict, encoding: 'utf8' };
  } catch {
    if (allowCustomHighBytes) {
      const customCheck = isCleanMmzBytes(slice, true);
      if (customCheck.ok) {
        const text = decodeMmzBytes(slice);
        const vis = text.replace(/\{[0-9a-fA-F]{2}\}/g, '');
        if (/[A-Za-z]{2,}/.test(vis)) {
          return { text, encoding: 'mmz' };
        }
      }
    }
    return null;
  }
}

function diffSegmentStrings(
  baseBuf: Uint8Array,
  modBuf: Uint8Array,
  segment: SwitchSegmentName,
  memBase: number,
  fileKey: string,
): SwitchStringEntry[] {
  const len = Math.min(baseBuf.length, modBuf.length);
  const results: SwitchStringEntry[] = [];
  const seenStarts = new Set<number>();

  let i = 0;
  while (i < len && results.length < 40000) {
    if (baseBuf[i] === modBuf[i]) {
      i++;
      continue;
    }

    // Expand left to enclosing null byte (0x00), stepping safely past {f3}{00} / {f0}{00}
    let start = i;
    let backSteps = 0;
    while (start > 0 && backSteps < 1024) {
      const prevB = baseBuf[start - 1];
      const prevM = modBuf[start - 1];
      const prev2B = start >= 2 ? baseBuf[start - 2] : 0;
      const prev2M = start >= 2 ? modBuf[start - 2] : 0;
      const isParamZero =
        (prevB === 0 && MMZ_TWO_BYTE_PREFIXES.has(prev2B)) ||
        (prevM === 0 && MMZ_TWO_BYTE_PREFIXES.has(prev2M));
      if ((prevB === 0 && !isParamZero) || (prevM === 0 && !isParamZero)) break;
      if (prevB === 0xfe || prevB === 0xff || prevM === 0xfe || prevM === 0xff) break;
      start--;
      backSteps++;
    }

    // Expand right from string start skipping 2-byte {f3}{00}/{f0}{00} tokens
    const scanEnd = (buf: Uint8Array): number => {
      let p = start;
      while (p < buf.length && p - start < 2400) {
        const ch = buf[p];
        if (MMZ_TWO_BYTE_PREFIXES.has(ch) && p + 1 < buf.length) {
          p += 2;
          continue;
        }
        if (ch === 0 || ch === 0xfe || ch === 0xff) break;
        p++;
      }
      return p;
    };

    const endBase = scanEnd(baseBuf);
    const endMod = scanEnd(modBuf);
    const contentEnd = Math.max(endBase, endMod);

    let nullEnd = contentEnd;
    while (nullEnd < len && baseBuf[nullEnd] === 0 && modBuf[nullEnd] === 0) nullEnd++;

    if (!seenStarts.has(start) && contentEnd > start) {
      seenStarts.add(start);
      const baseSlice = baseBuf.subarray(start, endBase);
      const modSlice = modBuf.subarray(start, endMod);

      const decBase = tryDecodeCleanDiffSlice(baseSlice, false);
      // Allow custom 1-byte accented glyphs in the PT mod ONLY when base is already verified clean text
      const decMod = decBase ? tryDecodeCleanDiffSlice(modSlice, true) : null;

      // Keep ONLY clean human-readable text changes (zero binary mojibake)
      if (decBase && decMod && decBase.text !== decMod.text) {
        const english = decBase.text;
        const portuguese = decMod.text;
        const vis = english.replace(/\{[0-9a-fA-F]{2}\}/g, '');
        if (vis.trim().length >= 2) {
          const { kind, isMmz3Hint } = classifySwitchString(vis);
          const pad = nullEnd - contentEnd;
          const originalSlotBytes = Math.max(baseSlice.length, modSlice.length);
          const maxBytes = pad > 1 ? originalSlotBytes + pad - 1 : originalSlotBytes;
          const encoding: SwitchEncoding =
            decBase.encoding === 'mmz' || decMod.encoding === 'mmz' ? 'mmz' : 'utf8';

          results.push({
            id: `${fileKey}:${segment}:${start}:${encoding}`,
            segment,
            offset: start,
            memoryOffset: memBase + start,
            byteLength: baseSlice.length,
            originalSlotBytes,
            maxBytes,
            encoding,
            english,
            portuguese,
            spanish: '',
            kind:
              encoding === 'mmz'
                ? 'dialogue'
                : kind === 'noise' || kind === 'technical'
                  ? vis.includes(' ')
                    ? 'dialogue'
                    : 'menu'
                  : kind,
            isMmz3Hint,
          });
        }
      }
    }

    i = Math.max(i + 1, nullEnd, contentEnd + 1);
  }

  return results;
}

/**
 * Compares an original English Switch main (NSO0 or raw) against a Portuguese mod main,
 * isolating ONLY the exact text strings modified by the mod (zero audio, shader, or engine noise).
 */
export async function diffSwitchNsoFiles(
  baseFileName: string,
  baseBytes: Uint8Array,
  modBytes: Uint8Array,
  onProgress?: (msg: string) => void,
): Promise<SwitchParsedFile & { sizeMismatchWarning?: string }> {
  const base = await parseSwitchFile(baseFileName, baseBytes, { onProgress });
  if (base.strings.some((e) => e.encoding === 'zero')) return base;

  const baseHdr = parseNso0Header(baseBytes);
  const modHdr = parseNso0Header(modBytes);
  const fileKey = `diff:${baseFileName}::${baseBytes.length}:${modBytes.length}`;
  const strings: SwitchStringEntry[] = [];
  const segmentSizes: Record<SwitchSegmentName, number> = {
    rodata: 0,
    data: 0,
    text: 0,
    raw: 0,
  };
  let sizeMismatchWarning: string | undefined;

  if (baseHdr && modHdr) {
    onProgress?.('Descomprimiendo .rodata (EN vs PT)…');
    await yieldMacroTask();
    const baseRodata = getSegmentDecompressed(baseBytes, baseHdr.segments.rodata);
    const modRodata = getSegmentDecompressed(modBytes, modHdr.segments.rodata);
    segmentSizes.rodata = baseRodata.length;
    if (baseRodata.length !== modRodata.length) {
      sizeMismatchWarning =
        'El tamaño descomprimido de .rodata/.data difiere entre el original y el mod (puede que el mod haya reubicado punteros).';
    }
    strings.push(
      ...diffSegmentStrings(baseRodata, modRodata, 'rodata', baseHdr.segments.rodata.memoryOffset, fileKey),
    );

    onProgress?.('Descomprimiendo .data (EN vs PT)…');
    await yieldMacroTask();
    const baseData = getSegmentDecompressed(baseBytes, baseHdr.segments.data);
    const modData = getSegmentDecompressed(modBytes, modHdr.segments.data);
    segmentSizes.data = baseData.length;
    if (baseData.length !== modData.length) {
      sizeMismatchWarning =
        'El tamaño descomprimido de .rodata/.data difiere entre el original y el mod (puede que el mod haya reubicado punteros).';
    }
    strings.push(
      ...diffSegmentStrings(baseData, modData, 'data', baseHdr.segments.data.memoryOffset, fileKey),
    );
    segmentSizes.text = baseHdr.segments.text.decompressedSize;
  } else {
    onProgress?.('Comparando binarios descomprimidos (EN vs PT)…');
    await yieldMacroTask();
    segmentSizes.raw = baseBytes.length;
    if (baseBytes.length !== modBytes.length) {
      sizeMismatchWarning = 'El tamaño de ambos binarios es distinto; se comparó la parte común.';
    }
    strings.push(...diffSegmentStrings(baseBytes, modBytes, 'raw', 0, fileKey));
  }

  let dialogueCount = 0;
  let menuCount = 0;
  let mmz3HintCount = 0;
  for (const s of strings) {
    if (s.kind === 'dialogue') dialogueCount++;
    else if (s.kind === 'menu') menuCount++;
    if (s.isMmz3Hint) mmz3HintCount++;
  }

  return {
    fileName: baseFileName,
    fileKey,
    format: baseHdr ? 'nso0' : 'raw-bin',
    formatLabel: baseHdr
      ? `NSO0 diff EN vs PT (${baseHdr.shortBuildId})`
      : 'Diff binario EN vs PT',
    size: baseBytes.length,
    nsoHeader: baseHdr,
    strings,
    segmentSizes,
    dialogueCount,
    menuCount,
    mmz3HintCount,
    sizeMismatchWarning,
  };
}

/**
 * Generates a real, LZ4-compressed Nintendo Switch NSO0 sample ("main") with
 * Mega Man Zero 3 style dialogues so users can immediately test extraction,
 * cluster filtering, translation, SHA-256 rebuilding, and LayeredFS ZIP export.
 */
export async function createSampleSwitchNso(): Promise<{
  fileName: string;
  bytes: Uint8Array;
}> {
  const textRaw = new Uint8Array(64);
  textRaw.set([0xc0, 0x03, 0x5f, 0xd6], 0); // ARM64 RET

  const rodataStrings = [
    '_ZN4game12RenderEngine6UpdateEv',
    'shaders/postprocess.glsl',
    'Zero! Can you hear me? Weil is activating Omega!',
    'Ciel, stay inside the Resistance Base until I return.',
    'The Dark Elf has been detected in Area X-2.',
    'I am the Messiah! Nobody can stop Copy X now!',
    'Equip a Cyber-Elf to raise your Sub-Tank energy.',
    'Warning! Self-destruct sequence started. Escape now!',
  ];
  const rodataChunks: Uint8Array[] = [];
  for (const s of rodataStrings) {
    const enc = new TextEncoder().encode(s);
    const aligned = alignTo(enc.length + 1, 4);
    const slot = new Uint8Array(aligned);
    slot.set(enc, 0);
    rodataChunks.push(slot);
  }
  const rodataRawLen = rodataChunks.reduce((a, c) => a + c.length, 0);
  const rodataRaw = new Uint8Array(rodataRawLen);
  let rp = 0;
  for (const c of rodataChunks) {
    rodataRaw.set(c, rp);
    rp += c.length;
  }

  const dataStrings = ['NEW GAME', 'CONTINUE', 'SAVE DATA', 'EX SKILL', 'SUB-TANK'];
  const dataChunks: Uint8Array[] = [];
  for (const s of dataStrings) {
    const enc = new TextEncoder().encode(s);
    const aligned = alignTo(enc.length + 1, 4);
    const slot = new Uint8Array(aligned);
    slot.set(enc, 0);
    dataChunks.push(slot);
  }
  const dataRawLen = dataChunks.reduce((a, c) => a + c.length, 0);
  const dataRaw = new Uint8Array(dataRawLen);
  let dp = 0;
  for (const c of dataChunks) {
    dataRaw.set(c, dp);
    dp += c.length;
  }

  const textComp = compressLz4Literals(textRaw);
  const rodataComp = compressLz4Literals(rodataRaw);
  const dataComp = compressLz4Literals(dataRaw);

  const textHash = await computeSha256(textRaw);
  const rodataHash = await computeSha256(rodataRaw);
  const dataHash = await computeSha256(dataRaw);

  const modName = new TextEncoder().encode('mmz3_sample\0');
  const modNameOffset = 0x100;
  const textOff = alignTo(modNameOffset + modName.length, 0x10);
  const rodataOff = alignTo(textOff + textComp.length, 0x10);
  const dataOff = alignTo(rodataOff + rodataComp.length, 0x10);
  const totalLen = dataOff + dataComp.length;

  const out = new Uint8Array(totalLen);
  out.set(new TextEncoder().encode('NSO0'), 0x00);
  writeU32LE(out, 0x04, 0); // version
  writeU32LE(out, 0x0c, 0x3f); // all 3 segments LZ4 compressed + verify all 3 SHA-256 hashes

  writeU32LE(out, 0x10, textOff);
  writeU32LE(out, 0x14, 0x0000);
  writeU32LE(out, 0x18, textRaw.length);
  writeU32LE(out, 0x1c, modNameOffset);

  writeU32LE(out, 0x20, rodataOff);
  writeU32LE(out, 0x24, 0x1000);
  writeU32LE(out, 0x28, rodataRaw.length);
  writeU32LE(out, 0x2c, modName.length);

  writeU32LE(out, 0x30, dataOff);
  writeU32LE(out, 0x34, 0x2000);
  writeU32LE(out, 0x38, dataRaw.length);
  writeU32LE(out, 0x3c, 0x100);

  // Sample 32-byte Build ID
  out.set([0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0x33, 0x03, 0x20, 0x26], 0x40);

  writeU32LE(out, 0x60, textComp.length);
  writeU32LE(out, 0x64, rodataComp.length);
  writeU32LE(out, 0x68, dataComp.length);

  out.set(textHash, 0xa0);
  out.set(rodataHash, 0xc0);
  out.set(dataHash, 0xe0);

  out.set(modName, modNameOffset);
  out.set(textComp, textOff);
  out.set(rodataComp, rodataOff);
  out.set(dataComp, dataOff);

  return { fileName: 'main', bytes: out };
}

export interface SwitchSegmentDiagnostic {
  segment: SwitchSegmentName;
  decompressedBytes: number;
  compressed: boolean;
  fileOffset: number;
  counts: {
    f3_04: number;
    f3_00: number;
    f0_04: number;
    ciel: number;
    zero: number;
    trailer: number;
    disposal: number;
    resistance: number;
    cielUtf16: number;
    zeroUtf16: number;
  };
  firstSampleHex: string | null;
  firstSampleAscii: string | null;
  firstSampleOffset: number | null;
  diffRanges?: number;
}

export interface SwitchMainDiagnostics {
  format: SwitchFileFormat;
  fileSize: number;
  buildId: string | null;
  segments: SwitchSegmentDiagnostic[];
  sampleDiffs: Array<{
    segment: SwitchSegmentName;
    offset: number;
    baseHex: string;
    modHex: string;
    basePreview: string;
    modPreview: string;
  }>;
  hint: string;
  summaryText: string;
}

function countPattern(buf: Uint8Array, pat: Uint8Array): { count: number; firstOffset: number } {
  const pLen = pat.length;
  if (pLen === 0 || buf.length < pLen) return { count: 0, firstOffset: -1 };
  let count = 0;
  let firstOffset = -1;
  const p0 = pat[0];
  const limit = buf.length - pLen;
  for (let i = 0; i <= limit; i++) {
    if (buf[i] !== p0) continue;
    let ok = true;
    for (let j = 1; j < pLen; j++) {
      if (buf[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      if (firstOffset < 0) firstOffset = i;
      count++;
      if (count >= 9999) break;
    }
  }
  return { count, firstOffset };
}

function toUtf16LeBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = (c >>> 8) & 0xff;
  }
  return out;
}

function hexPreview(buf: Uint8Array, start: number, maxLen = 40): string {
  const slice = buf.subarray(Math.max(0, start), Math.min(buf.length, Math.max(0, start) + maxLen));
  return Array.from(slice)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

function safeAsciiPreview(buf: Uint8Array, start: number, maxLen = 40): string {
  const slice = buf.subarray(Math.max(0, start), Math.min(buf.length, Math.max(0, start) + maxLen));
  let out = '';
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else if (b === 0x0a) out += '\\n';
    else out += `{${b.toString(16).padStart(2, '0')}}`;
  }
  return out;
}

function readU64LEUnsafe(buf: Uint8Array, off: number): number | null {
  if (off < 0 || off + 8 > buf.length) return null;
  const lo = readU32LE(buf, off);
  const hi = readU32LE(buf, off + 4);
  if (hi > 0x1fffff) return null; // keep within JS safe integer range
  return hi * 0x100000000 + lo;
}

function fmtSignedHex(n: number): string {
  return n >= 0 ? `+0x${n.toString(16)}` : `-0x${Math.abs(n).toString(16)}`;
}

function shannonEntropy(buf: Uint8Array, start: number, len: number): number {
  const s = Math.max(0, start);
  const e = Math.min(buf.length, s + len);
  const n = e - s;
  if (n <= 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = s; i < e; i++) counts[buf[i]]++;
  let ent = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / n;
    ent -= p * Math.log2(p);
  }
  return ent;
}

/**
 * Single-pass shift-invariant scan using adjacent byte deltas (mod 256)
 * so any constant-shift single-byte alphabet (e.g. A -> 0x0B or A -> 0x81)
 * is detected immediately without 256 passes.
 */
function findShiftedKeywordHits(
  buf: Uint8Array,
  keywords: string[],
): Array<{ keyword: string; shift: number; offset: number; preview: string }> {
  const hits: Array<{ keyword: string; shift: number; offset: number; preview: string }> = [];
  if (buf.length < 8) return hits;

  const specs = keywords
    .filter((k) => k.length >= 4)
    .map((kw) => {
      const codes = Array.from(kw, (c) => c.charCodeAt(0));
      const deltas = new Int16Array(codes.length - 1);
      for (let i = 0; i < deltas.length; i++) {
        deltas[i] = (codes[i + 1] - codes[i]) & 0xff;
      }
      return { kw, codes, deltas };
    });

  const foundKeys = new Set<string>();
  for (let i = 0; i + 8 < buf.length && hits.length < 8; i++) {
    const d0 = (buf[i + 1] - buf[i]) & 0xff;
    for (let s = 0; s < specs.length; s++) {
      const spec = specs[s];
      if (spec.deltas[0] !== d0) continue;
      if (i + spec.codes.length >= buf.length) continue;
      let ok = true;
      for (let j = 1; j < spec.deltas.length; j++) {
        if (((buf[i + j + 1] - buf[i + j]) & 0xff) !== spec.deltas[j]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const shift = (buf[i] - spec.codes[0]) & 0xff;
      const signedShift = shift > 127 ? shift - 256 : shift;
      // Ignore plain ASCII (shift=0) since plain counts are already reported
      if (signedShift === 0) continue;
      const key = `${spec.kw}:${signedShift}`;
      if (foundKeys.has(key)) continue;
      // Filter out trivial flat patterns / verify surrounding bytes look text-like under the same shift
      let printable = 0;
      const ps = Math.max(0, i - 6);
      const pe = Math.min(buf.length, i + spec.codes.length + 12);
      for (let p = ps; p < pe; p++) {
        const dec = (buf[p] - signedShift) & 0xff;
        if ((dec >= 0x20 && dec <= 0x7e) || dec === 0x0a || dec === 0x0d) printable++;
      }
      if (printable < Math.floor((pe - ps) * 0.65)) continue;
      foundKeys.add(key);
      let decoded = '';
      for (let p = ps; p < pe; p++) {
        const dec = (buf[p] - signedShift) & 0xff;
        decoded += dec >= 0x20 && dec <= 0x7e ? String.fromCharCode(dec) : `{${buf[p].toString(16).padStart(2, '0')}}`;
      }
      hits.push({ keyword: spec.kw, shift: signedShift, offset: i, preview: decoded });
    }
  }
  return hits;
}

function findAllOccurrences(buf: Uint8Array, pat: Uint8Array, maxHits: number): number[] {
  const out: number[] = [];
  const pLen = pat.length;
  if (pLen === 0 || buf.length < pLen) return out;
  const p0 = pat[0];
  const limit = buf.length - pLen;
  for (let i = 0; i <= limit && out.length < maxHits; i++) {
    if (buf[i] !== p0) continue;
    let ok = true;
    for (let j = 1; j < pLen; j++) {
      if (buf[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(i);
  }
  return out;
}

function resolveVaddr(
  segs: Array<{ name: 'text' | 'rodata' | 'data'; memOff: number; buf: Uint8Array }>,
  vaddr: number,
): { seg: 'text' | 'rodata' | 'data'; localOff: number; buf: Uint8Array } | null {
  for (const s of segs) {
    if (vaddr >= s.memOff && vaddr < s.memOff + s.buf.length) {
      return { seg: s.name, localOff: vaddr - s.memOff, buf: s.buf };
    }
  }
  return null;
}

function topPrintableDataDiffRanges(
  base: Uint8Array,
  mod: Uint8Array,
): {
  longest: Array<{ offset: number; len: number; basePreview: string; modPreview: string; baseHex: string; modHex: string }>;
  totalDiffBytes: number;
  baseLen: number;
  modLen: number;
} {
  const common = Math.min(base.length, mod.length);
  const ranges: Array<{ offset: number; len: number }> = [];
  let totalDiffBytes = 0;
  let i = 0;
  while (i < common) {
    if (base[i] !== mod[i]) {
      const s = i;
      while (i < common && base[i] !== mod[i]) {
        totalDiffBytes++;
        i++;
      }
      ranges.push({ offset: s, len: i - s });
    } else {
      i++;
    }
  }
  ranges.sort((a, b) => b.len - a.len);
  const picked = ranges.slice(0, 6).map((r) => ({
    offset: r.offset,
    len: r.len,
    basePreview: safeAsciiPreview(base, r.offset, Math.min(48, Math.max(24, r.len))),
    modPreview: safeAsciiPreview(mod, r.offset, Math.min(48, Math.max(24, r.len))),
    baseHex: hexPreview(base, r.offset, 28),
    modHex: hexPreview(mod, r.offset, 28),
  }));
  return { longest: picked, totalDiffBytes, baseLen: base.length, modLen: mod.length };
}

function inspectRelaDiffs(
  baseSegs: Array<{ name: 'text' | 'rodata' | 'data'; memOff: number; buf: Uint8Array }>,
  modSegs: Array<{ name: 'text' | 'rodata' | 'data'; memOff: number; buf: Uint8Array }>,
): string[] {
  const baseRodata = baseSegs.find((s) => s.name === 'rodata')?.buf;
  const modRodata = modSegs.find((s) => s.name === 'rodata')?.buf;
  if (!baseRodata || !modRodata) return [];

  const limit = Math.min(baseRodata.length, modRodata.length) - 24;
  let totalRela = 0;
  let changedRela = 0;
  const deltaCounts = new Map<number, number>();
  const samples: Array<{
    relaOff: number;
    rOff: number;
    enAdd: number;
    ptAdd: number;
    delta: number;
  }> = [];
  const seenDeltasInSamples = new Set<number>();

  // Elf64_Rela = { r_offset (8), r_info (8), r_addend (8) }
  for (let off = 0; off <= limit; off += 8) {
    const infoLo = readU32LE(baseRodata, off + 8);
    const infoHi = readU32LE(baseRodata, off + 12);
    if (infoLo !== 0x403 || infoHi !== 0) continue;
    const mInfoLo = readU32LE(modRodata, off + 8);
    const mInfoHi = readU32LE(modRodata, off + 12);
    if (mInfoLo !== 0x403 || mInfoHi !== 0) continue;
    totalRela++;
    const enAdd = readU64LEUnsafe(baseRodata, off + 16);
    const ptAdd = readU64LEUnsafe(modRodata, off + 16);
    const rOff = readU64LEUnsafe(baseRodata, off);
    if (enAdd === null || ptAdd === null || rOff === null) continue;
    if (enAdd !== ptAdd) {
      changedRela++;
      const delta = ptAdd - enAdd;
      deltaCounts.set(delta, (deltaCounts.get(delta) ?? 0) + 1);
      if (samples.length < 4 || (!seenDeltasInSamples.has(delta) && samples.length < 8)) {
        samples.push({ relaOff: off, rOff, enAdd, ptAdd, delta });
        seenDeltasInSamples.add(delta);
      }
    }
  }

  if (totalRela === 0) return [];
  const topDeltas = Array.from(deltaCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([d, c]) => `${fmtSignedHex(d)}(${c})`);

  const lines: string[] = [
    `[RELA R_AARCH64_RELATIVE] total=${totalRela} | cambiados=${changedRela} | topDeltas: ${topDeltas.join(', ') || 'ninguno'}`,
  ];

  // Check first changed r_addend target dereferenced inside EN and PT segments
  for (const s of samples.slice(0, 6)) {
    const enTarget = resolveVaddr(baseSegs, s.enAdd);
    const ptTarget = resolveVaddr(modSegs, s.ptAdd);
    const enOffInfo = resolveVaddr(baseSegs, s.rOff);
    lines.push(
      `  rela@0x${s.relaOff.toString(16)} slot=0x${s.rOff.toString(16)}(${enOffInfo ? `${enOffInfo.seg}+0x${enOffInfo.localOff.toString(16)}` : 'fuera'}) addend EN=0x${s.enAdd.toString(16)} -> PT=0x${s.ptAdd.toString(16)} (${fmtSignedHex(s.delta)})`,
    );
    if (enTarget) {
      const ent = shannonEntropy(enTarget.buf, enTarget.localOff, 128).toFixed(2);
      lines.push(
        `    EN @${enTarget.seg}+0x${enTarget.localOff.toString(16)} (H=${ent}): ${safeAsciiPreview(enTarget.buf, enTarget.localOff, 48)}`,
      );
      lines.push(`      hex: ${hexPreview(enTarget.buf, enTarget.localOff, 32)}`);
    } else {
      lines.push(`    EN target 0x${s.enAdd.toString(16)} fuera de segmentos`);
    }
    if (ptTarget) {
      const ent = shannonEntropy(ptTarget.buf, ptTarget.localOff, 128).toFixed(2);
      lines.push(
        `    PT @${ptTarget.seg}+0x${ptTarget.localOff.toString(16)} (H=${ent}): ${safeAsciiPreview(ptTarget.buf, ptTarget.localOff, 48)}`,
      );
      lines.push(`      hex: ${hexPreview(ptTarget.buf, ptTarget.localOff, 32)}`);
    } else {
      lines.push(`    PT target 0x${s.ptAdd.toString(16)} fuera de segmentos`);
    }
  }

  return lines;
}

/**
 * Runs a fast, local diagnostic across .text, .rodata, and .data (or raw binary)
 * to locate where Mega Man Zero 3 dialogues, control tokens, RELA relocations, and EN/PT diffs live.
 */
export async function inspectSwitchMainDiagnostics(
  baseBytes: Uint8Array,
  modBytes?: Uint8Array | null,
): Promise<SwitchMainDiagnostics> {
  const hdr = parseNso0Header(baseBytes);
  const modHdr = modBytes ? parseNso0Header(modBytes) : null;
  const enc = new TextEncoder();

  const pats = {
    f3_04: new Uint8Array([0xf3, 0x04]),
    f3_00: new Uint8Array([0xf3, 0x00]),
    f0_04: new Uint8Array([0xf0, 0x04]),
    ciel: enc.encode('Ciel'),
    zero: enc.encode('Zero'),
    trailer: enc.encode('trailer'),
    disposal: enc.encode('Disposal'),
    resistance: enc.encode('Resistance'),
    cielUtf16: toUtf16LeBytes('Ciel'),
    zeroUtf16: toUtf16LeBytes('Zero'),
  };

  const segments: SwitchSegmentDiagnostic[] = [];
  const sampleDiffs: SwitchMainDiagnostics['sampleDiffs'] = [];
  const baseSegList: Array<{ name: 'text' | 'rodata' | 'data'; memOff: number; buf: Uint8Array }> = [];
  const modSegList: Array<{ name: 'text' | 'rodata' | 'data'; memOff: number; buf: Uint8Array }> = [];

  const analyzeBuf = (
    seg: SwitchSegmentName,
    buf: Uint8Array,
    compressed: boolean,
    fileOffset: number,
    modBuf?: Uint8Array | null,
  ) => {
    const rF304 = countPattern(buf, pats.f3_04);
    const rF300 = countPattern(buf, pats.f3_00);
    const rF004 = countPattern(buf, pats.f0_04);
    const rCiel = countPattern(buf, pats.ciel);
    const rZero = countPattern(buf, pats.zero);
    const rTrailer = countPattern(buf, pats.trailer);
    const rDisp = countPattern(buf, pats.disposal);
    const rRes = countPattern(buf, pats.resistance);
    const rCiel16 = countPattern(buf, pats.cielUtf16);
    const rZero16 = countPattern(buf, pats.zeroUtf16);

    const anchor =
      rTrailer.firstOffset >= 0
        ? rTrailer.firstOffset
        : rDisp.firstOffset >= 0
          ? rDisp.firstOffset
          : rRes.firstOffset >= 0
            ? rRes.firstOffset
            : rCiel.firstOffset >= 0
              ? rCiel.firstOffset
              : rF004.firstOffset >= 0
                ? rF004.firstOffset
                : rF304.firstOffset >= 0
                  ? rF304.firstOffset
                  : -1;

    let diffRanges: number | undefined;
    if (modBuf) {
      const common = Math.min(buf.length, modBuf.length);
      let ranges = 0;
      let inDiff = false;
      for (let i = 0; i < common; i++) {
        const diff = buf[i] !== modBuf[i];
        if (diff && !inDiff) {
          ranges++;
          inDiff = true;
          if (sampleDiffs.length < 4 && ranges > 0) {
            const s = Math.max(0, i - 8);
            sampleDiffs.push({
              segment: seg,
              offset: i,
              baseHex: hexPreview(buf, s, 32),
              modHex: hexPreview(modBuf, s, 32),
              basePreview: safeAsciiPreview(buf, s, 32),
              modPreview: safeAsciiPreview(modBuf, s, 32),
            });
          }
        } else if (!diff && inDiff) {
          inDiff = false;
        }
      }
      diffRanges = ranges;
    }

    segments.push({
      segment: seg,
      decompressedBytes: buf.length,
      compressed,
      fileOffset,
      counts: {
        f3_04: rF304.count,
        f3_00: rF300.count,
        f0_04: rF004.count,
        ciel: rCiel.count,
        zero: rZero.count,
        trailer: rTrailer.count,
        disposal: rDisp.count,
        resistance: rRes.count,
        cielUtf16: rCiel16.count,
        zeroUtf16: rZero16.count,
      },
      firstSampleOffset: anchor >= 0 ? anchor : null,
      firstSampleHex: anchor >= 0 ? hexPreview(buf, Math.max(0, anchor - 8), 44) : null,
      firstSampleAscii: anchor >= 0 ? safeAsciiPreview(buf, Math.max(0, anchor - 8), 44) : null,
      diffRanges,
    });
  };

  if (hdr) {
    const order: Array<'text' | 'rodata' | 'data'> = ['text', 'rodata', 'data'];
    for (const segName of order) {
      await yieldMacroTask();
      const s = hdr.segments[segName];
      const baseSeg = getSegmentDecompressed(baseBytes, s);
      baseSegList.push({ name: segName, memOff: s.memoryOffset, buf: baseSeg });
      const modSeg = modHdr ? getSegmentDecompressed(modBytes!, modHdr.segments[segName]) : null;
      if (modHdr && modSeg) {
        modSegList.push({ name: segName, memOff: modHdr.segments[segName].memoryOffset, buf: modSeg });
      }
      analyzeBuf(segName, baseSeg, s.compressed, s.fileOffset, modSeg);
    }
  } else {
    await yieldMacroTask();
    analyzeBuf('raw', baseBytes, false, 0, modBytes ?? null);
  }

  const textSeg = segments.find((s) => s.segment === 'text');
  const rodataSeg = segments.find((s) => s.segment === 'rodata');
  const dataSeg = segments.find((s) => s.segment === 'data');
  const rawSeg = segments.find((s) => s.segment === 'raw');

  let hint = '';
  const hasDialogueHits = (s?: SwitchSegmentDiagnostic) =>
    Boolean(s && (s.counts.trailer > 0 || s.counts.disposal > 0 || s.counts.resistance > 0 || s.counts.ciel > 2));

  if (hasDialogueHits(textSeg) && !hasDialogueHits(rodataSeg) && !hasDialogueHits(dataSeg)) {
    hint = 'Los diálogos parecen estar dentro del segmento .text. Activa "Incluir segmento .text" y vuelve a analizar.';
  } else if (hasDialogueHits(rodataSeg) || hasDialogueHits(dataSeg) || hasDialogueHits(rawSeg)) {
    hint = 'Se encontraron palabras clave de MMZ3 en el binario. Revisa la muestra hexadecimal de abajo si no salen en la tabla.';
  } else if (segments.some((s) => s.counts.cielUtf16 > 0 || s.counts.zeroUtf16 > 2)) {
    hint = 'Los textos parecen estar en UTF-16LE. Selecciona "Solo UTF-16LE" en Codificación.';
  } else {
    hint = 'No se detectaron "Ciel", "trailer", "Disposal" ni "Resistance" en texto plano. Revisa las secciones [RELA], [DIFERENCIAS .data], [CLAVE DESPLAZADA] y [CONTENEDORES] de abajo.';
  }

  const lines: string[] = [
    `Formato: ${hdr ? `NSO0 (${hdr.shortBuildId})` : 'Binario suelto'} | Tamaño EN: ${(baseBytes.length / (1024 * 1024)).toFixed(2)} MB${modBytes ? ` | Tamaño PT: ${(modBytes.length / (1024 * 1024)).toFixed(2)} MB` : ''}`,
  ];

  // 1) Exact NSO0 virtual memory map (EN vs PT)
  if (hdr) {
    lines.push(`[MEM MAP EN] bss=0x${hdr.bssSize.toString(16)}${modHdr ? ` | PT bss=0x${modHdr.bssSize.toString(16)}` : ''}`);
    for (const segName of ['text', 'rodata', 'data'] as const) {
      const es = hdr.segments[segName];
      const ps = modHdr?.segments[segName];
      const sizeDelta = ps ? ps.decompressedSize - es.decompressedSize : 0;
      const memDelta = ps ? ps.memoryOffset - es.memoryOffset : 0;
      lines.push(
        `  .${segName}: mem=0x${es.memoryOffset.toString(16)} decomp=0x${es.decompressedSize.toString(16)} file=0x${es.fileSize.toString(16)}${
          ps ? ` | PT mem=0x${ps.memoryOffset.toString(16)}(${fmtSignedHex(memDelta)}) decomp=0x${ps.decompressedSize.toString(16)}(${fmtSignedHex(sizeDelta)})` : ''
        }`,
      );
    }
  }

  for (const s of segments) {
    lines.push(
      `[${s.segment}] ${(s.decompressedBytes / (1024 * 1024)).toFixed(2)} MB (comp=${s.compressed ? 'si' : 'no'}, off=0x${s.fileOffset.toString(16)}) | Ciel=${s.counts.ciel} Zero=${s.counts.zero} trailer=${s.counts.trailer} Disposal=${s.counts.disposal} Res=${s.counts.resistance} | f304=${s.counts.f3_04} f300=${s.counts.f3_00} f004=${s.counts.f0_04} | u16(Ciel=${s.counts.cielUtf16},Zero=${s.counts.zeroUtf16})${s.diffRanges !== undefined ? ` | diffRanges=${s.diffRanges}` : ''}`,
    );
    if (s.firstSampleOffset !== null && s.firstSampleHex) {
      lines.push(`  muestra @0x${s.firstSampleOffset.toString(16)}: ${s.firstSampleAscii}`);
      lines.push(`  hex: ${s.firstSampleHex}`);
    }
  }

  // 2) ELF64 R_AARCH64_RELATIVE relocation analysis + dereferenced EN/PT targets
  if (hdr && modHdr && baseSegList.length > 0 && modSegList.length > 0) {
    await yieldMacroTask();
    lines.push(...inspectRelaDiffs(baseSegList, modSegList));
  }

  // 3) .data longest contiguous diffs + expanded tail inspection
  const enData = baseSegList.find((s) => s.name === 'data')?.buf;
  const ptData = modSegList.find((s) => s.name === 'data')?.buf;
  if (enData && ptData) {
    await yieldMacroTask();
    const dInfo = topPrintableDataDiffRanges(enData, ptData);
    lines.push(
      `[DIFERENCIAS .data] diffBytes=${dInfo.totalDiffBytes} | len EN=0x${dInfo.baseLen.toString(16)} PT=0x${dInfo.modLen.toString(16)} (${fmtSignedHex(dInfo.modLen - dInfo.baseLen)})`,
    );
    for (const r of dInfo.longest) {
      lines.push(`  .data@0x${r.offset.toString(16)} len=${r.len}B`);
      lines.push(`    EN: ${r.basePreview} | ${r.baseHex}`);
      lines.push(`    PT: ${r.modPreview} | ${r.modHex}`);
    }
    if (ptData.length > enData.length) {
      const tailLen = ptData.length - enData.length;
      lines.push(`[COLA .data PT] +0x${tailLen.toString(16)} (${tailLen} bytes)`);
      for (const frac of [0, 0.25, 0.5, 0.75]) {
        const off = enData.length + Math.floor(tailLen * frac);
        if (off + 48 <= ptData.length) {
          lines.push(`  cola@0x${off.toString(16)} (H=${shannonEntropy(ptData, off, 128).toFixed(2)}): ${safeAsciiPreview(ptData, off, 48)}`);
        }
      }
    }
  }

  // 4) Sample "Zero" hits in .rodata + container/magic probes + shift-invariant keyword scan
  const scanTargets: Array<{ name: string; buf: Uint8Array }> = [];
  if (hdr) {
    const r = baseSegList.find((s) => s.name === 'rodata')?.buf;
    const d = baseSegList.find((s) => s.name === 'data')?.buf;
    if (r) scanTargets.push({ name: 'rodata', buf: r });
    if (d) scanTargets.push({ name: 'data', buf: d });
    const pd = modSegList.find((s) => s.name === 'data')?.buf;
    if (pd) scanTargets.push({ name: 'PT.data', buf: pd });
  } else {
    scanTargets.push({ name: 'raw', buf: baseBytes });
  }

  // Sample "Zero" in .rodata
  const enRodata = baseSegList.find((s) => s.name === 'rodata')?.buf;
  if (enRodata) {
    const zeroHits = findAllOccurrences(enRodata, pats.zero, 4);
    if (zeroHits.length > 0) {
      lines.push(`[MUESTRAS "Zero" en .rodata]`);
      for (const off of zeroHits) {
        lines.push(`  @0x${off.toString(16)}: ${safeAsciiPreview(enRodata, Math.max(0, off - 8), 44)}`);
      }
    }
  }

  // Embedded container / GBA ROM / compression header probes
  const magics: Array<[string, Uint8Array]> = [
    ['GBA_BZ3E', enc.encode('BZ3E')],
    ['GBA_BZ3P', enc.encode('BZ3P')],
    ['GBA_BZ3J', enc.encode('BZ3J')],
    ['GBA_AZCE', enc.encode('AZCE')],
    ['ARC0', new Uint8Array([0x41, 0x52, 0x43, 0x00])],
    ['GMD0', new Uint8Array([0x47, 0x4d, 0x44, 0x00])],
    ['MSBT', enc.encode('MsgStdBn')],
    ['BMG', enc.encode('MESGbmg1')],
    ['SARC', enc.encode('SARC')],
    ['Yaz0', enc.encode('Yaz0')],
    ['zlib789C', new Uint8Array([0x78, 0x9c])],
    ['zlib78DA', new Uint8Array([0x78, 0xda])],
    ['gzip', new Uint8Array([0x1f, 0x8b, 0x08])],
  ];
  const containerHits: string[] = [];
  for (const t of scanTargets) {
    if (t.name === 'PT.data') continue;
    for (const [label, pat] of magics) {
      const hits = countPattern(t.buf, pat);
      if (hits.count > 0) {
        containerHits.push(`${t.name}:${label}=${hits.count}@0x${hits.firstOffset.toString(16)}`);
      }
    }
  }
  lines.push(`[CONTENEDORES] ${containerHits.length > 0 ? containerHits.join(' | ') : 'ninguno detectado'}`);

  // Shift-invariant text scan on EN/PT .data and EN .rodata
  const shiftKeywords = ['Ciel', 'Zero', 'ZERO', 'CIEL', 'Mission', 'RESISTANCE', 'the ', 'have', 'Neo Arcadia', 'Weil', 'Reploid'];
  const shiftHits: string[] = [];
  for (const t of scanTargets) {
    await yieldMacroTask();
    const hits = findShiftedKeywordHits(t.buf, shiftKeywords);
    for (const h of hits.slice(0, 4)) {
      shiftHits.push(`${t.name} "${h.keyword}" shift=${h.shift >= 0 ? '+' : ''}${h.shift} @0x${h.offset.toString(16)}: ${h.preview}`);
    }
  }
  lines.push(`[CLAVE DESPLAZADA] ${shiftHits.length > 0 ? '\n  ' + shiftHits.join('\n  ') : 'ninguna'}`);

  // Also check f3 04 occurrences in EN .data that are followed by readable ASCII or compact byte band
  if (enData) {
    const f304Hits = findAllOccurrences(enData, pats.f3_04, 400);
    let shown = 0;
    const f304Samples: string[] = [];
    for (const off of f304Hits) {
      if (off + 24 > enData.length) continue;
      let asciiCnt = 0;
      for (let k = off + 2; k < off + 24; k++) {
        const b = enData[k];
        if ((b >= 0x20 && b <= 0x7e) || b === 0x0a) asciiCnt++;
      }
      if (asciiCnt >= 10) {
        f304Samples.push(`  .data@0x${off.toString(16)} (ascii=${asciiCnt}/22): ${safeAsciiPreview(enData, off, 44)}`);
        shown++;
        if (shown >= 3) break;
      }
    }
    if (f304Samples.length > 0) {
      lines.push(`[MUESTRAS f3 04 + texto en .data]`);
      lines.push(...f304Samples);
    }
  }

  for (const d of sampleDiffs) {
    lines.push(`diff [${d.segment}] @0x${d.offset.toString(16)}:`);
    lines.push(`  EN: ${d.basePreview} | ${d.baseHex}`);
    lines.push(`  PT: ${d.modPreview} | ${d.modHex}`);
  }
  lines.push(`Pista: ${hint}`);

  return {
    format: hdr ? 'nso0' : 'raw-bin',
    fileSize: baseBytes.length,
    buildId: hdr?.shortBuildId ?? null,
    segments,
    sampleDiffs,
    hint,
    summaryText: lines.join('\n'),
  };
}

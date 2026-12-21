import { crc32 } from './checksums';
import type { LoadedFile } from './patchFormats';

export type TextEncoding = 'latin1' | 'utf16le';

export interface NdsHeaderInfo {
  title: string;
  gameCode: string;
  makerCode: string;
  arm9Offset: number;
  arm9Size: number;
  arm7Offset: number;
  arm7Size: number;
  fntOffset: number;
  fntSize: number;
  fatOffset: number;
  fatSize: number;
  iconOffset: number;
  totalUsedSize: number;
  headerCrcStored: number;
  headerCrcComputed: number;
  headerCrcValid: boolean;
}

export interface NitroFileEntry {
  id: number;
  path: string;
  startOffset: number;
  endOffset: number;
  size: number;
  changedFromBase?: boolean;
}

export type StringKind = 'dialogue' | 'menu' | 'technical' | 'noise';

export interface ExtractedString {
  id: string;
  filePath: string;
  offset: number;
  byteLength: number; // actual non-null text bytes
  maxBytes: number; // safe fixed slot capacity (including trailing nulls if any, minus 1 terminator)
  encoding: TextEncoding;
  english: string;
  spanish: string;
  kind: StringKind;
  compression?: 'lz10';
  containerStart?: number;
  containerEnd?: number;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function writeU16LE(bytes: Uint8Array, offset: number, val: number): void {
  bytes[offset] = val & 0xff;
  bytes[offset + 1] = (val >>> 8) & 0xff;
}

function writeU32LE(bytes: Uint8Array, offset: number, val: number): void {
  bytes[offset] = val & 0xff;
  bytes[offset + 1] = (val >>> 8) & 0xff;
  bytes[offset + 2] = (val >>> 16) & 0xff;
  bytes[offset + 3] = (val >>> 24) & 0xff;
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && offset + i < bytes.length; i++) {
    const c = bytes[offset + i];
    if (c === 0) break;
    out += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '.';
  }
  return out.trim();
}

export function crc16Modbus(bytes: Uint8Array, start = 0, end = 0x15e): number {
  let crc = 0xffff;
  const limit = Math.min(end, bytes.length);
  for (let i = start; i < limit; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      if ((crc & 1) !== 0) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc >>>= 1;
      }
    }
  }
  return crc & 0xffff;
}

export function parseNdsHeader(bytes: Uint8Array): NdsHeaderInfo | null {
  if (bytes.length < 0x160) return null;

  const fntOffset = readU32LE(bytes, 0x40);
  const fntSize = readU32LE(bytes, 0x44);
  const fatOffset = readU32LE(bytes, 0x48);
  const fatSize = readU32LE(bytes, 0x4c);
  const headerCrcStored = readU16LE(bytes, 0x15e);
  const headerCrcComputed = crc16Modbus(bytes, 0x000, 0x15e);

  return {
    title: readAscii(bytes, 0x00, 12) || 'Sin título',
    gameCode: readAscii(bytes, 0x0c, 4) || '----',
    makerCode: readAscii(bytes, 0x10, 2) || '--',
    arm9Offset: readU32LE(bytes, 0x20),
    arm9Size: readU32LE(bytes, 0x2c),
    arm7Offset: readU32LE(bytes, 0x30),
    arm7Size: readU32LE(bytes, 0x3c),
    fntOffset,
    fntSize,
    fatOffset,
    fatSize,
    iconOffset: readU32LE(bytes, 0x68),
    totalUsedSize: readU32LE(bytes, 0x80),
    headerCrcStored,
    headerCrcComputed,
    headerCrcValid: headerCrcStored === headerCrcComputed,
  };
}

export function isLikelyNdsRom(bytes: Uint8Array): boolean {
  const hdr = parseNdsHeader(bytes);
  if (!hdr) return false;
  if (hdr.headerCrcValid) return true;
  return (
    hdr.fntOffset > 0 &&
    hdr.fatOffset > 0 &&
    hdr.fntOffset + hdr.fntSize <= bytes.length &&
    hdr.fatOffset + hdr.fatSize <= bytes.length
  );
}

export function parseNitroFs(
  bytes: Uint8Array,
  header: NdsHeaderInfo,
  compareBase?: Uint8Array | null,
): NitroFileEntry[] {
  const { fntOffset, fntSize, fatOffset, fatSize } = header;
  if (
    fntSize < 8 ||
    fatSize < 8 ||
    fntOffset + fntSize > bytes.length ||
    fatOffset + fatSize > bytes.length
  ) {
    return [];
  }

  const maxFiles = Math.floor(fatSize / 8);
  const files: NitroFileEntry[] = [];
  const visitedDirs = new Set<number>();

  const decoder = new TextDecoder('latin1');

  const walkDir = (dirId: number, parentPath: string, depth: number): void => {
    if (depth > 20 || visitedDirs.has(dirId)) return;
    visitedDirs.add(dirId);

    const dirIndex = dirId - 0xf000;
    const entryPos = fntOffset + dirIndex * 8;
    if (entryPos + 8 > fntOffset + fntSize) return;

    const subTableOffset = readU32LE(bytes, entryPos);
    let fileId = readU16LE(bytes, entryPos + 4);
    let pos = fntOffset + subTableOffset;

    while (pos < fntOffset + fntSize) {
      const typeLen = bytes[pos++];
      if (typeLen === 0) break;

      const isDir = (typeLen & 0x80) !== 0;
      const nameLen = typeLen & 0x7f;
      if (pos + nameLen > fntOffset + fntSize) break;

      const name = decoder.decode(bytes.subarray(pos, pos + nameLen));
      pos += nameLen;

      if (isDir) {
        if (pos + 2 > fntOffset + fntSize) break;
        const subDirId = readU16LE(bytes, pos);
        pos += 2;
        if (subDirId >= 0xf000) {
          walkDir(subDirId, `${parentPath}/${name}`, depth + 1);
        }
      } else {
        if (fileId < maxFiles) {
          const fatEntry = fatOffset + fileId * 8;
          const startOffset = readU32LE(bytes, fatEntry);
          const endOffset = readU32LE(bytes, fatEntry + 4);
          if (endOffset >= startOffset && endOffset <= bytes.length) {
            let changedFromBase: boolean | undefined;
            if (compareBase && endOffset <= compareBase.length) {
              changedFromBase = false;
              for (let k = startOffset; k < endOffset; k++) {
                if (bytes[k] !== compareBase[k]) {
                  changedFromBase = true;
                  break;
                }
              }
            } else if (compareBase) {
              changedFromBase = true;
            }

            files.push({
              id: fileId,
              path: `${parentPath}/${name}`,
              startOffset,
              endOffset,
              size: endOffset - startOffset,
              changedFromBase,
            });
          }
        }
        fileId++;
      }
    }
  };

  walkDir(0xf000, '', 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function isReadableLatin1(b: number): boolean {
  return (
    (b >= 0x20 && b <= 0x7e) ||
    b === 0x0a ||
    b === 0x0d ||
    b === 0x09 ||
    b >= 0xc0
  );
}

function isReadableUtf16(code: number): boolean {
  return (
    (code >= 0x20 && code <= 0x7e) ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x00a1 && code <= 0x00ff) ||
    code === 0x2019 ||
    code === 0x201c ||
    code === 0x201d ||
    code === 0x2026
  );
}

function isLikelyHumanText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3) return false;

  let asciiLetters = 0;
  let asciiPrintable = 0;
  let weirdHighBytes = 0;
  let controlLikeSymbols = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
      asciiLetters++;
      asciiPrintable++;
    } else if ((c >= 0x20 && c <= 0x7e) || c === 0x0a || c === 0x0d || c === 0x09) {
      asciiPrintable++;
      if ('^~`|\\<>{}[]_$@#%'.includes(trimmed[i])) controlLikeSymbols++;
    } else if (c >= 0x2013 && c <= 0x2026) {
      asciiPrintable++;
    } else if (c >= 0x00c0 && c <= 0x00ff) {
      weirdHighBytes++;
    }
  }

  // Must be mostly standard ASCII characters (prevents random binary graphics/code)
  if (asciiPrintable / trimmed.length < 0.85) return false;
  // Reject strings heavily packed with weird Latin-1 extended noise
  if (weirdHighBytes > Math.max(2, Math.floor(trimmed.length * 0.15))) return false;
  // Reject symbol soup
  if (controlLikeSymbols > Math.max(2, Math.floor(trimmed.length * 0.2))) return false;
  // Require enough actual letters and at least one vowel
  if (asciiLetters < 3) return false;
  if (!/[AEIOUYaeiouy]/.test(trimmed)) return false;
  // Require a recognizable word (3+ consecutive letters)
  if (!/[A-Za-z]{3,}/.test(trimmed)) return false;

  return true;
}

const COMMON_ENGLISH_WORDS = new Set([
  'the', 'you', 'your', 'are', 'is', 'was', 'were', 'to', 'of', 'in', 'and', 'for', 'that', 'this',
  'it', 'on', 'with', 'be', 'have', 'has', 'had', 'can', 'will', 'would', 'could', 'should', 'not',
  'but', 'from', 'what', 'who', 'where', 'when', 'why', 'how', 'we', 'he', 'she', 'they', 'my',
  'me', 'our', 'his', 'her', 'their', 'go', 'get', 'press', 'use', 'found', 'welcome', 'hello',
  'sorry', 'please', 'thank', 'thanks', 'yes', 'no', 'here', 'there', 'must', 'want', 'need',
  'know', 'come', 'take', 'let', 'do', 'did', 'does', 'all', 'one', 'two', 'now', 'out', 'off',
  'back', 'more', 'some', 'very', 'just', 'well', 'good', 'bad', 'time', 'way', 'day', 'look',
  'see', 'talk', 'open', 'close', 'save', 'load', 'start', 'game', 'new', 'continue', 'quit',
  'exit', 'menu', 'options', 'settings', 'help', 'item', 'items', 'magic', 'attack', 'defend',
  'skill', 'skills', 'equip', 'equipment', 'status', 'level', 'gold', 'hp', 'mp', 'exp', 'battle',
  'fight', 'run', 'cancel', 'confirm', 'select', 'choose', 'next', 'skip', 'audio', 'sound',
  'music', 'volume', 'screen', 'data', 'slot', 'file', 'delete', 'copy', 'play', 'pause', 'retry',
  'over', 'win', 'lose', 'clear', 'stage', 'quest', 'map', 'world', 'town', 'village', 'castle',
  'forest', 'tower', 'cave', 'door', 'key', 'chest', 'treasure', 'potion', 'herb', 'sword',
  'shield', 'armor', 'bow', 'staff', 'ring', 'warrior', 'mage', 'archer', 'thief', 'hero', 'king',
  'queen', 'prince', 'princess', 'monster', 'enemy', 'boss', 'power', 'dark', 'light', 'fire',
  'ice', 'wind', 'earth', 'water', 'received', 'obtained', 'learned', 'unlocked', 'empty', 'full',
  'none', 'normal', 'hard', 'easy', 'fast', 'slow', 'auto', 'manual', 'voice', 'text', 'speed',
  'am', 'im', 'hey', 'wait', 'stop', 'oh', 'ah', 'ok', 'okay', 'really', 'maybe', 'sure', 'great',
  'fine', 'right', 'left', 'up', 'down', 'into', 'after', 'before', 'only', 'still', 'even',
  'much', 'many', 'life', 'death', 'guild', 'inn', 'shop', 'buy', 'sell', 'weapon', 'knight',
  'rogue', 'wizard', 'cleric', 'paladin', 'ranger', 'class', 'party', 'member', 'leader', 'floor',
  'dungeon', 'city', 'night', 'morning', 'speak', 'listen', 'tell', 'ask', 'give', 'find', 'seek',
  'chapter', 'episode', 'story', 'title', 'credits', 'money', 'coins', 'rest', 'heal', 'spell',
  'spells', 'guard', 'move', 'turn', 'wait', 'escape', 'flee', 'dead', 'alive', 'friend', 'again',
]);

export function classifyNitroFile(filePath: string): 'text' | 'asset' | 'other' {
  const lower = filePath.toLowerCase();
  if (
    /\.(ncgr|nscr|ncer|nanr|nclr|nsbmd|nsbtx|nsbca|nsbma|nsbtp|nsbta|sdat|strm|swav|sbnk|ssar|nftr|ntft|ntfp|tex|pal|wav|mp3|ogg|png|bmp|jpg|jpeg|tga|gif|mid|midi|mods|vx|avi|mp4)$/.test(lower) ||
    /\/(sound|audio|bgm|se|sfx|voice|graphic|graphics|gfx|sprite|sprites|model|models|movie|movies|video|font|fonts|texture|textures|bg|chr|chara|icon|icons|shader|effect|effects|efx|3d)\//.test(lower)
  ) {
    return 'asset';
  }
  if (
    /\.(bmg|msg|mes|txt|text|str|dlg|dialog|xml|csv|json|ini|scr|script|talk|lang|loc|sub|caption|en|eng|us)$/.test(lower) ||
    /(msg|mes|text|txt|dialog|dlg|talk|script|scr|story|menu|name|item|skill|quest|scenario|event|evt|ui|sys|lang|loc|dic|word|str|caption|help|shop|book|mail|letter|info|tutorial|hint|tip|en_|_en|\/en\/|\/eng\/|\/us\/|\/eu\/)/.test(lower)
  ) {
    return 'text';
  }
  return 'other';
}

export function classifyStringKind(text: string): StringKind {
  const trimmed = text.trim();
  if (!isLikelyHumanText(trimmed)) return 'noise';

  // Filter out file paths, extensions, URLs, and code identifiers
  if (
    /\.[a-z0-9]{2,4}$/i.test(trimmed) && !/[.!?]$/.test(trimmed) && !/\s/.test(trimmed)
  ) {
    return 'technical';
  }
  if (
    /^(https?:|www\.|\/|[a-z]:\\)/i.test(trimmed) ||
    /\/[A-Za-z0-9_.-]+\//.test(trimmed) ||
    /\.(bin|dat|arc|pac|pak|ncgr|nscr|ncer|nanr|nclr|nsbmd|nsbtx|sdat|nftr|bmg|png|bmp|wav|c|cpp|h|lua|xml|json)$/i.test(trimmed)
  ) {
    return 'technical';
  }
  // Underscore identifiers like NPC_TALK_01 or EVT_FLAG_02
  if (trimmed.includes('_') && !/\s/.test(trimmed)) return 'technical';
  if (/^[A-Z0-9_]{3,}$/.test(trimmed) && /[_0-9]/.test(trimmed)) return 'technical';
  // camelCase or PascalCase code tokens with digits or > 2 internal capitals (no spaces)
  if (!/\s/.test(trimmed)) {
    const digits = (trimmed.match(/[0-9]/g) ?? []).length;
    if (digits >= 2 && /[A-Za-z]/.test(trimmed)) return 'technical';
    if (/^[a-z]+[A-Z][A-Za-z]*[A-Z][A-Za-z]*$/.test(trimmed)) return 'technical';
    if (/^0x[0-9a-f]+$/i.test(trimmed)) return 'technical';
  }
  // High symbol density
  const symCount = (trimmed.match(/[~`^|\\<>{}[\]@#$%&=+*]/g) ?? []).length;
  if (symCount >= 2 && symCount / trimmed.length > 0.08) return 'technical';

  const words = trimmed
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return 'noise';

  const commonHits = words.filter((w) => COMMON_ENGLISH_WORDS.has(w)).length;
  const hasSpaces = /\s+/.test(trimmed);
  const endsSentence = /[.!?"\u201d\u2026:]$/.test(trimmed);
  const letterRatio = (trimmed.match(/[A-Za-z]/g) ?? []).length / trimmed.length;

  // Dialogue: multi-word prose sentences
  if (hasSpaces && words.length >= 4 && letterRatio >= 0.65 && (commonHits >= 1 || endsSentence)) {
    return 'dialogue';
  }
  if (hasSpaces && words.length >= 3 && (endsSentence || commonHits >= 2) && letterRatio >= 0.65) {
    return 'dialogue';
  }
  if (hasSpaces && words.length >= 2 && endsSentence && commonHits >= 1 && letterRatio >= 0.65) {
    return 'dialogue';
  }

  // Menu / UI / item / short label
  const isCleanLabel = /^[A-Za-z][A-Za-z0-9\s'&:\-+!?.\/()]*$/.test(trimmed);
  if (isCleanLabel && words.length <= 4 && trimmed.length <= 36 && letterRatio >= 0.68) {
    if (commonHits >= 1) return 'menu';
    // Accept clean Title Case / ALL CAPS menu entries or 2-word phrases without weird symbols
    if (hasSpaces && words.length >= 2 && !/[0-9]{2,}/.test(trimmed)) return 'menu';
    if (/^[A-Z][a-z]{3,18}$/.test(trimmed) || /^[A-Z]{3,14}$/.test(trimmed)) return 'menu';
  }

  return 'technical';
}

export function extractStrings(
  bytes: Uint8Array,
  startOffset: number,
  endOffset: number,
  filePath: string,
  encoding: TextEncoding,
  minLength = 4,
  maxResults = 150000,
  cleanFilter = true,
): ExtractedString[] {
  const results: ExtractedString[] = [];
  const limit = Math.min(endOffset, bytes.length);

  if (encoding === 'latin1') {
    const decoder = new TextDecoder('windows-1252');
    let i = startOffset;

    while (i < limit && results.length < maxResults) {
      if (!isReadableLatin1(bytes[i])) {
        i++;
        continue;
      }

      const strStart = i;
      while (i < limit && isReadableLatin1(bytes[i])) {
        i++;
      }
      const strEnd = i;
      const len = strEnd - strStart;

      // Measure trailing null padding so user knows safe fixed-slot size
      let nullEnd = i;
      while (nullEnd < limit && bytes[nullEnd] === 0x00) {
        nullEnd++;
      }

      if (len >= minLength) {
        const text = decoder.decode(bytes.subarray(strStart, strEnd));
        const valid = cleanFilter ? isLikelyHumanText(text) : /[A-Za-zÀ-ÿ]/.test(text);
        if (valid) {
          const padBytes = nullEnd - strEnd;
          // Reserve 1 byte for terminator when trailing nulls exist
          const maxBytes = padBytes > 1 ? len + padBytes - 1 : len;
          results.push({
            id: `${strStart}-${encoding}`,
            filePath,
            offset: strStart,
            byteLength: len,
            maxBytes,
            encoding,
            english: text,
            spanish: '',
            kind: classifyStringKind(text),
          });
        }
      }
      i = Math.max(nullEnd, i + 1);
    }
  } else {
    // UTF-16LE (common in Pokémon, Zelda, Layton, DQ, and many NDS titles)
    let i = startOffset;
    if ((i - startOffset) % 2 !== 0) i++;

    while (i + 1 < limit && results.length < maxResults) {
      const ch = readU16LE(bytes, i);
      if (!isReadableUtf16(ch)) {
        i += 2;
        continue;
      }

      const strStart = i;
      let text = '';
      while (i + 1 < limit) {
        const c = readU16LE(bytes, i);
        if (!isReadableUtf16(c)) break;
        text += String.fromCharCode(c);
        i += 2;
      }
      const strEnd = i;
      const byteLength = strEnd - strStart;

      let nullEnd = i;
      while (nullEnd + 1 < limit && readU16LE(bytes, nullEnd) === 0x0000) {
        nullEnd += 2;
      }

      if (
        text.length >= minLength &&
        (cleanFilter ? isLikelyHumanText(text) : /[A-Za-zÀ-ÿ]/.test(text))
      ) {
        const padBytes = nullEnd - strEnd;
        const maxBytes = padBytes > 2 ? byteLength + padBytes - 2 : byteLength;
        results.push({
          id: `${strStart}-${encoding}`,
          filePath,
          offset: strStart,
          byteLength,
          maxBytes,
          encoding,
          english: text,
          spanish: '',
          kind: classifyStringKind(text),
        });
      }

      i = Math.max(nullEnd, i + 2);
    }
  }

  return results;
}

/**
 * Nintendo DS BIOS LZ10 decompressor (magic byte 0x10 + 24-bit LE size).
 * Returns null if the byte range is not a valid LZ10 stream.
 */
export function tryDecompressLz10(
  bytes: Uint8Array,
  startOffset: number,
  endOffset: number,
  maxOutput = 16 * 1024 * 1024,
): Uint8Array | null {
  const limit = Math.min(endOffset, bytes.length);
  const avail = limit - startOffset;
  if (avail < 8 || bytes[startOffset] !== 0x10) return null;

  const outSize =
    bytes[startOffset + 1] |
    (bytes[startOffset + 2] << 8) |
    (bytes[startOffset + 3] << 16);

  if (outSize < 16 || outSize > maxOutput || outSize > Math.max(4096, avail * 32)) {
    return null;
  }

  const out = new Uint8Array(outSize);
  let inPos = startOffset + 4;
  let outPos = 0;

  while (outPos < outSize) {
    if (inPos >= limit) return null;
    const flags = bytes[inPos++];

    for (let bit = 7; bit >= 0; bit--) {
      if (outPos >= outSize) break;

      if ((flags & (1 << bit)) === 0) {
        if (inPos >= limit) return null;
        out[outPos++] = bytes[inPos++];
      } else {
        if (inPos + 1 >= limit) return null;
        const b1 = bytes[inPos++];
        const b2 = bytes[inPos++];
        const count = ((b1 >>> 4) & 0x0f) + 3;
        const disp = (((b1 & 0x0f) << 8) | b2) + 1;
        if (disp > outPos) return null;

        for (let k = 0; k < count && outPos < outSize; k++) {
          out[outPos] = out[outPos - disp];
          outPos++;
        }
      }
    }
  }

  // Reject random binary blocks that accidentally start with 0x10 and finish way too early
  if (limit - inPos > Math.max(64, Math.floor(avail * 0.2))) {
    return null;
  }
  return out;
}

/**
 * Nintendo DS BIOS LZ10 compressor using a fast 3-byte hash table.
 */
export function compressLz10(input: Uint8Array): Uint8Array {
  const n = input.length;
  const maxOut = 4 + n + Math.ceil(n / 8) + 16;
  const out = new Uint8Array(maxOut);

  out[0] = 0x10;
  out[1] = n & 0xff;
  out[2] = (n >>> 8) & 0xff;
  out[3] = (n >>> 16) & 0xff;

  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);

  const hash3 = (pos: number): number =>
    (((input[pos] << 5) ^ (input[pos + 1] << 2) ^ input[pos + 2]) & 0xffff);

  let inPos = 0;
  let outPos = 4;

  while (inPos < n) {
    const flagPos = outPos++;
    let flags = 0;

    for (let bit = 7; bit >= 0 && inPos < n; bit--) {
      let bestLen = 0;
      let bestDisp = 0;

      if (inPos + 3 <= n) {
        const h = hash3(inPos);
        let candidate = head[h];
        let chainSteps = 0;
        const minPos = Math.max(0, inPos - 4096);

        while (candidate >= minPos && chainSteps < 32) {
          let matchLen = 0;
          const maxMatch = Math.min(18, n - inPos);
          while (matchLen < maxMatch && input[candidate + matchLen] === input[inPos + matchLen]) {
            matchLen++;
          }
          if (matchLen >= 3 && matchLen > bestLen) {
            bestLen = matchLen;
            bestDisp = inPos - candidate;
            if (bestLen === 18) break;
          }
          candidate = prev[candidate];
          chainSteps++;
        }
      }

      if (bestLen >= 3) {
        flags |= 1 << bit;
        const rawDisp = bestDisp - 1;
        const rawLen = bestLen - 3;
        out[outPos++] = (rawLen << 4) | ((rawDisp >>> 8) & 0x0f);
        out[outPos++] = rawDisp & 0xff;

        for (let k = 0; k < bestLen; k++) {
          const p = inPos + k;
          if (p + 3 <= n) {
            const h = hash3(p);
            prev[p] = head[h];
            head[h] = p;
          }
        }
        inPos += bestLen;
      } else {
        out[outPos++] = input[inPos];
        if (inPos + 3 <= n) {
          const h = hash3(inPos);
          prev[inPos] = head[h];
          head[h] = inPos;
        }
        inPos++;
      }
    }

    out[flagPos] = flags;
  }

  return out.subarray(0, outPos);
}

/**
 * Parses subfile ranges inside an uncompressed Nintendo DS NARC archive.
 */
export function parseNarcSubfiles(
  bytes: Uint8Array,
  startOffset: number,
  endOffset: number,
): Array<{ index: number; startOffset: number; endOffset: number }> {
  const limit = Math.min(endOffset, bytes.length);
  if (limit - startOffset < 0x20) return [];
  // Magic 'NARC' (0x4352414E)
  if (readU32LE(bytes, startOffset) !== 0x4352414e) return [];

  const headerSize = readU16LE(bytes, startOffset + 0x0c);
  let pos = startOffset + (headerSize >= 0x10 ? headerSize : 0x10);
  const ranges: Array<{ relStart: number; relEnd: number }> = [];
  let gmifDataBase = -1;

  while (pos + 8 <= limit) {
    const chunkId = readU32LE(bytes, pos);
    const chunkSize = readU32LE(bytes, pos + 4);
    if (chunkSize < 8 || pos + chunkSize > limit) break;

    if (chunkId === 0x46415442 && chunkSize >= 12) {
      // 'BTAF'
      const count = readU16LE(bytes, pos + 8);
      const tableBase = pos + 12;
      for (let i = 0; i < count && tableBase + i * 8 + 8 <= pos + chunkSize; i++) {
        ranges.push({
          relStart: readU32LE(bytes, tableBase + i * 8),
          relEnd: readU32LE(bytes, tableBase + i * 8 + 4),
        });
      }
    } else if (chunkId === 0x46494d47) {
      // 'GMIF'
      gmifDataBase = pos + 8;
    }

    pos += chunkSize;
  }

  if (gmifDataBase < 0 || ranges.length === 0) return [];
  return ranges
    .map((r, index) => ({
      index,
      startOffset: gmifDataBase + r.relStart,
      endOffset: gmifDataBase + r.relEnd,
    }))
    .filter((r) => r.endOffset > r.startOffset && r.endOffset <= limit);
}

/**
 * Extracts readable strings using BOTH UTF-16LE and Latin-1/ASCII on the same buffer
 * without dropping dialogues when a file mixes menus (ASCII) and story text (UTF-16LE).
 * Automatically handles LZ10-compressed files and NARC archives.
 */
export function extractStringsSmart(
  romBytes: Uint8Array,
  startOffset: number,
  endOffset: number,
  filePath: string,
  minLength = 4,
  maxResults = 150000,
): { rows: ExtractedString[]; usedLz10: boolean; dominantEncoding: TextEncoding } {
  const limit = Math.min(endOffset, romBytes.length);
  if (limit <= startOffset) {
    return { rows: [], usedLz10: false, dominantEncoding: 'utf16le' };
  }

  const scanPlain = (
    buf: Uint8Array,
    sOff: number,
    eOff: number,
    pathLabel: string,
    compressionMeta?: { compression: 'lz10'; containerStart: number; containerEnd: number },
    budget = maxResults,
  ): ExtractedString[] => {
    const utf16Rows = extractStrings(buf, sOff, eOff, pathLabel, 'utf16le', minLength, budget);
    const latinRows = extractStrings(buf, sOff, eOff, pathLabel, 'latin1', minLength, budget);

    // Filter out overlapping Latin-1 hits when a UTF-16LE dialogue/menu occupies the same bytes
    const utf16Ranges = utf16Rows
      .filter((r) => r.kind === 'dialogue' || r.kind === 'menu')
      .map((r) => [r.offset, r.offset + r.byteLength] as const);

    const isOverlapping = (offset: number, len: number): boolean => {
      const end = offset + len;
      for (let i = 0; i < utf16Ranges.length; i++) {
        const [rs, re] = utf16Ranges[i];
        if (offset < re && end > rs) return true;
      }
      return false;
    };

    const merged: ExtractedString[] = [];
    const seenKeys = new Set<string>();

    const pushRow = (r: ExtractedString) => {
      if (merged.length >= budget) return;
      const key = compressionMeta
        ? `${compressionMeta.containerStart}:${r.offset}:${r.encoding}`
        : `${r.offset}:${r.encoding}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      merged.push(
        compressionMeta
          ? {
              ...r,
              id: `lz10-${compressionMeta.containerStart}-${r.offset}-${r.encoding}`,
              compression: compressionMeta.compression,
              containerStart: compressionMeta.containerStart,
              containerEnd: compressionMeta.containerEnd,
            }
          : r,
      );
    };

    for (const r of utf16Rows) pushRow(r);
    for (const r of latinRows) {
      if (!isOverlapping(r.offset, r.byteLength)) pushRow(r);
    }

    return merged;
  };

  // 1. Check NARC archive first
  const narcSubs = parseNarcSubfiles(romBytes, startOffset, limit);
  if (narcSubs.length > 0) {
    const collected: ExtractedString[] = [];
    let usedLz10 = false;
    let utf16Count = 0;
    let latinCount = 0;

    for (const sub of narcSubs) {
      if (collected.length >= maxResults) break;
      const subPath = `${filePath}#${sub.index}`;
      const lz = tryDecompressLz10(romBytes, sub.startOffset, sub.endOffset);
      const subRows = lz
        ? scanPlain(
            lz,
            0,
            lz.length,
            subPath,
            { compression: 'lz10', containerStart: sub.startOffset, containerEnd: sub.endOffset },
            maxResults - collected.length,
          )
        : scanPlain(romBytes, sub.startOffset, sub.endOffset, subPath, undefined, maxResults - collected.length);

      if (lz && subRows.length > 0) usedLz10 = true;
      for (const r of subRows) {
        if (r.kind === 'dialogue' || r.kind === 'menu') {
          if (r.encoding === 'utf16le') utf16Count++;
          else latinCount++;
        }
        collected.push(r);
      }
    }

    return {
      rows: collected,
      usedLz10,
      dominantEncoding: utf16Count >= latinCount ? 'utf16le' : 'latin1',
    };
  }

  // 2. Check standalone LZ10 compressed file
  const lz = tryDecompressLz10(romBytes, startOffset, limit);
  if (lz) {
    const lzRows = scanPlain(
      lz,
      0,
      lz.length,
      filePath,
      { compression: 'lz10', containerStart: startOffset, containerEnd: limit },
      maxResults,
    );
    const hasHuman = lzRows.some((r) => r.kind === 'dialogue' || r.kind === 'menu');
    if (hasHuman || lzRows.length > 0) {
      const u = lzRows.filter((r) => r.encoding === 'utf16le' && (r.kind === 'dialogue' || r.kind === 'menu')).length;
      const l = lzRows.filter((r) => r.encoding === 'latin1' && (r.kind === 'dialogue' || r.kind === 'menu')).length;
      return {
        rows: lzRows,
        usedLz10: true,
        dominantEncoding: u >= l ? 'utf16le' : 'latin1',
      };
    }
  }

  // 3. Plain uncompressed buffer (scan both UTF-16LE and ASCII/Latin-1)
  const plainRows = scanPlain(romBytes, startOffset, limit, filePath, undefined, maxResults);
  const u = plainRows.filter((r) => r.encoding === 'utf16le' && (r.kind === 'dialogue' || r.kind === 'menu')).length;
  const l = plainRows.filter((r) => r.encoding === 'latin1' && (r.kind === 'dialogue' || r.kind === 'menu')).length;
  return {
    rows: plainRows,
    usedLz10: false,
    dominantEncoding: u >= l ? 'utf16le' : 'latin1',
  };
}

/**
 * Computes ARM9 + overlay/unindexed gap ranges inside an NDS ROM so texts outside
 * NitroFS (very common in NDS RPGs for menus, classes, and system scripts) are scanned too.
 */
export function buildExtraRomRegions(
  bytes: Uint8Array,
  header: NdsHeaderInfo,
  nitroFiles: NitroFileEntry[],
): NitroFileEntry[] {
  const extras: NitroFileEntry[] = [];
  let syntheticId = -1;

  if (
    header.arm9Offset >= 0x200 &&
    header.arm9Size >= 256 &&
    header.arm9Offset + header.arm9Size <= bytes.length
  ) {
    extras.push({
      id: syntheticId--,
      path: '/arm9.bin',
      startOffset: header.arm9Offset,
      endOffset: header.arm9Offset + header.arm9Size,
      size: header.arm9Size,
    });
  }

  // Find significant unindexed gaps (overlays / raw tables) outside header, FNT, FAT, ARM9, and NitroFS files
  const occupied: Array<[number, number]> = [
    [0, 0x200],
    [header.fntOffset, header.fntOffset + header.fntSize],
    [header.fatOffset, header.fatOffset + header.fatSize],
  ];
  if (header.arm9Size > 0) {
    occupied.push([header.arm9Offset, header.arm9Offset + header.arm9Size]);
  }
  if (header.arm7Size > 0) {
    occupied.push([header.arm7Offset, header.arm7Offset + header.arm7Size]);
  }
  for (const f of nitroFiles) {
    if (f.size > 0) occupied.push([f.startOffset, f.endOffset]);
  }
  occupied.sort((a, b) => a[0] - b[0]);

  const maxScanEnd =
    header.totalUsedSize > 0x200 && header.totalUsedSize <= bytes.length
      ? header.totalUsedSize
      : bytes.length;

  let cursor = 0x200;
  let gapIndex = 0;
  for (const [s, e] of occupied) {
    if (s > cursor && s - cursor >= 512 && s <= maxScanEnd) {
      extras.push({
        id: syntheticId--,
        path: `/overlays/bloque_${gapIndex++}.bin`,
        startOffset: cursor,
        endOffset: Math.min(s, maxScanEnd),
        size: Math.min(s, maxScanEnd) - cursor,
      });
    }
    if (e > cursor) cursor = e;
    if (cursor >= maxScanEnd) break;
  }

  return extras;
}

export function encodeTextBytes(text: string, encoding: TextEncoding): Uint8Array {
  if (encoding === 'utf16le') {
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      writeU16LE(out, i * 2, text.charCodeAt(i));
    }
    return out;
  }

  // Windows-1252 / Latin-1 single-byte encoding
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[i] = code <= 0xff ? code : 0x3f; // '?'
  }
  return out;
}

export function stripSpanishAccents(text: string): string {
  const map: Record<string, string> = {
    á: 'a',
    é: 'e',
    í: 'i',
    ó: 'o',
    ú: 'u',
    ü: 'u',
    ñ: 'n',
    Á: 'A',
    É: 'E',
    Í: 'I',
    Ó: 'O',
    Ú: 'U',
    Ü: 'U',
    Ñ: 'N',
    '¿': '',
    '¡': '',
  };
  return text.replace(/[áéíóúüñÁÉÍÓÚÜÑ¿¡]/g, (c) => map[c] ?? c);
}

export function applyStringTranslations(
  source: Uint8Array,
  entries: ExtractedString[],
): { bytes: Uint8Array; appliedCount: number; skippedOverflow: number } {
  const next = new Uint8Array(source);
  let appliedCount = 0;
  let skippedOverflow = 0;

  const lzGroups = new Map<string, ExtractedString[]>();

  for (const entry of entries) {
    const trimmed = entry.spanish;
    if (!trimmed) continue;

    if (
      entry.compression === 'lz10' &&
      typeof entry.containerStart === 'number' &&
      typeof entry.containerEnd === 'number'
    ) {
      const key = `${entry.containerStart}:${entry.containerEnd}`;
      const list = lzGroups.get(key) ?? [];
      list.push(entry);
      lzGroups.set(key, list);
      continue;
    }

    const encoded = encodeTextBytes(trimmed, entry.encoding);
    if (encoded.length > entry.maxBytes) {
      skippedOverflow++;
      continue;
    }

    next.set(encoded, entry.offset);
    // Pad unused remainder inside the fixed slot with null bytes
    for (let k = encoded.length; k < entry.maxBytes; k++) {
      next[entry.offset + k] = 0x00;
    }
    appliedCount++;
  }

  // Safely apply translations inside LZ10-compressed containers and recompress
  for (const group of lzGroups.values()) {
    const start = group[0].containerStart!;
    const end = group[0].containerEnd!;
    const decompressed = tryDecompressLz10(source, start, end);
    if (!decompressed) {
      skippedOverflow += group.length;
      continue;
    }

    let groupApplied = 0;
    let groupSkipped = 0;
    for (const entry of group) {
      const encoded = encodeTextBytes(entry.spanish, entry.encoding);
      if (encoded.length > entry.maxBytes || entry.offset + entry.maxBytes > decompressed.length) {
        groupSkipped++;
        continue;
      }
      decompressed.set(encoded, entry.offset);
      for (let k = encoded.length; k < entry.maxBytes; k++) {
        decompressed[entry.offset + k] = 0x00;
      }
      groupApplied++;
    }

    if (groupApplied > 0) {
      const recompressed = compressLz10(decompressed);
      const slotSize = end - start;
      if (recompressed.length <= slotSize) {
        next.set(recompressed, start);
        for (let k = recompressed.length; k < slotSize; k++) {
          next[start + k] = 0x00;
        }
        appliedCount += groupApplied;
        skippedOverflow += groupSkipped;
      } else {
        skippedOverflow += group.length;
      }
    } else {
      skippedOverflow += groupSkipped;
    }
  }

  return { bytes: next, appliedCount, skippedOverflow };
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function exportStringsToCsv(entries: ExtractedString[]): string {
  const header = 'offset,archivo,encoding,max_bytes,ingles,espanol';
  const rows = entries.map((e) =>
    [
      `0x${e.offset.toString(16).toUpperCase().padStart(6, '0')}`,
      escapeCsvCell(e.filePath),
      e.encoding,
      String(e.maxBytes),
      escapeCsvCell(e.english),
      escapeCsvCell(e.spanish),
    ].join(','),
  );
  return [header, ...rows].join('\r\n');
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

export function importTranslationsFromCsv(
  csvText: string,
  entries: ExtractedString[],
): { updated: ExtractedString[]; matched: number } {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { updated: entries, matched: 0 };

  const byOffset = new Map<number, string>();
  const byEnglish = new Map<string, string>();

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length >= 6) {
      const off = parseInt(cols[0].replace(/^0x/i, ''), 16);
      const esp = cols[5];
      if (esp !== '') {
        if (!Number.isNaN(off)) byOffset.set(off, esp);
        if (cols[4]) byEnglish.set(cols[4], esp);
      }
    } else if (cols.length === 2 && cols[1] !== '') {
      byEnglish.set(cols[0], cols[1]);
    }
  }

  let matched = 0;
  const updated = entries.map((entry) => {
    const direct = byOffset.get(entry.offset) ?? byEnglish.get(entry.english);
    if (direct !== undefined) {
      matched++;
      return { ...entry, spanish: direct };
    }
    return entry;
  });

  return { updated, matched };
}

/**
 * Generates a real, structurally valid synthetic Nintendo DS (.nds) ROM pair
 * (original Japanese-placeholder base + English-patched version) with valid
 * CRC16 header, NitroFS FNT/FAT tables, ASCII menu file, and UTF-16LE dialogue file.
 */
export function createSampleNdsPair(): {
  baseRom: LoadedFile;
  englishRom: LoadedFile;
} {
  const buildRom = (menuLines: string[], dialogLines: string[]): Uint8Array => {
    const totalSize = 0x2000; // 8 KB synthetic NDS ROM
    const rom = new Uint8Array(totalSize);

    // Header (0x000..0x15F)
    const encAscii = new TextEncoder();
    rom.set(encAscii.encode('ISLA DS DEMO'), 0x000);
    rom.set(encAscii.encode('YILE'), 0x00c);
    rom.set(encAscii.encode('01'), 0x010);

    // ARM9 / ARM7 dummy pointers
    writeU32LE(rom, 0x20, 0x0200);
    writeU32LE(rom, 0x2c, 0x0100);
    writeU32LE(rom, 0x30, 0x0300);
    writeU32LE(rom, 0x3c, 0x0100);

    // FNT at 0x0400 (size 0x0100)
    const fntOffset = 0x0400;
    const fntSize = 0x0100;
    writeU32LE(rom, 0x40, fntOffset);
    writeU32LE(rom, 0x44, fntSize);

    // FAT at 0x0500 (2 files = 16 bytes)
    const fatOffset = 0x0500;
    const fatSize = 0x0010;
    writeU32LE(rom, 0x48, fatOffset);
    writeU32LE(rom, 0x4c, fatSize);

    // Build FNT root + folder "data" (dir 0xF001) + 2 files
    // Dir 0 (0xF000): subtable at 0x10, firstFileId = 0, totalDirs = 2
    writeU32LE(rom, fntOffset + 0, 0x10);
    writeU16LE(rom, fntOffset + 4, 0);
    writeU16LE(rom, fntOffset + 6, 2);

    // Dir 1 (0xF001, "data"): subtable at 0x18, firstFileId = 0, parent = 0xF000
    writeU32LE(rom, fntOffset + 8, 0x18);
    writeU16LE(rom, fntOffset + 12, 0);
    writeU16LE(rom, fntOffset + 14, 0xf000);

    // Subtable for root: directory entry "data" -> 0xF001
    let p = fntOffset + 0x10;
    rom[p++] = 0x80 | 4;
    rom.set(encAscii.encode('data'), p);
    p += 4;
    writeU16LE(rom, p, 0xf001);
    p += 2;
    rom[p++] = 0x00;

    // Subtable for "data": files "menu.bin" (id 0) and "dialogo.bin" (id 1)
    p = fntOffset + 0x18;
    const f0 = 'menu.bin';
    rom[p++] = f0.length;
    rom.set(encAscii.encode(f0), p);
    p += f0.length;
    const f1 = 'dialogo.bin';
    rom[p++] = f1.length;
    rom.set(encAscii.encode(f1), p);
    p += f1.length;
    rom[p++] = 0x00;

    // File 0: /data/menu.bin (ASCII/Latin-1 fixed 32-byte slots at 0x0600..0x0700)
    const f0Start = 0x0600;
    const f0End = 0x0700;
    writeU32LE(rom, fatOffset + 0, f0Start);
    writeU32LE(rom, fatOffset + 4, f0End);
    menuLines.forEach((line, idx) => {
      const slotOffset = f0Start + idx * 32;
      const bytes = encodeTextBytes(line, 'latin1');
      rom.set(bytes.subarray(0, 30), slotOffset);
    });

    // File 1: /data/dialogo.bin (UTF-16LE fixed 64-byte slots at 0x0800..0x0B00)
    const f1Start = 0x0800;
    const f1End = 0x0b00;
    writeU32LE(rom, fatOffset + 8, f1Start);
    writeU32LE(rom, fatOffset + 12, f1End);
    dialogLines.forEach((line, idx) => {
      const slotOffset = f1Start + idx * 64;
      const bytes = encodeTextBytes(line, 'utf16le');
      rom.set(bytes.subarray(0, 60), slotOffset);
    });

    writeU32LE(rom, 0x80, totalSize);
    const headerCrc = crc16Modbus(rom, 0x000, 0x15e);
    writeU16LE(rom, 0x15e, headerCrc);
    return rom;
  };

  const baseBytes = buildRom(
    ['START GAME', 'CONTINUE', 'OPTIONS', 'SOUND TEST', 'SAVE DATA'],
    [
      'Hajimemashite! Welcome traveler.',
      'The ancient tower lies north.',
      'Press A to inspect the chest.',
      'You received a healing herb!',
    ],
  );

  const engBytes = buildRom(
    ['NEW GAME', 'LOAD SAVE', 'SETTINGS', 'AUDIO MODE', 'QUIT GAME'],
    [
      'Hello there, brave explorer!',
      'The old tower stands to the north.',
      'Press A to open this treasure.',
      'You found a magic potion!',
    ],
  );

  return {
    baseRom: {
      name: 'isla_ds_original.nds',
      bytes: baseBytes,
      crc32: crc32(baseBytes),
    },
    englishRom: {
      name: 'isla_ds_english.nds',
      bytes: engBytes,
      crc32: crc32(engBytes),
    },
  };
}

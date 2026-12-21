import { classifyStringKind, type StringKind } from './nds';

export type WiiEncoding = 'utf16be' | 'utf16le' | 'latin1' | 'utf8';
export type WiiContainerKind = 'bmg' | 'msbt' | 'u8' | 'yaz0-u8' | 'yaz0-bmg' | 'yaz0-msbt' | 'yaz0-bin' | 'text' | 'binary';

export interface WiiStringEntry {
  id: string;
  fileKey: string;
  discPath: string;
  subPath?: string; // e.g. path inside U8 archive
  index?: number; // string index in BMG / MSBT / line index in text
  offset: number; // byte offset in raw binary (or 0 for structured)
  byteLength: number;
  maxBytes: number; // strict only when resizable === false
  resizable: boolean;
  encoding: WiiEncoding;
  english: string;
  spanish: string;
  kind: StringKind;
}

export interface WiiParsedFile {
  fileKey: string;
  fileName: string;
  discPath: string;
  format: WiiContainerKind;
  formatLabel: string;
  strings: WiiStringEntry[];
  size: number;
  dialogueCount: number;
  menuCount: number;
  resizable: boolean;
}

function readU16BE(b: Uint8Array, o: number): number {
  return ((b[o] << 8) | b[o + 1]) >>> 0;
}

function readU32BE(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function readU16LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

function readU32LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU16BE(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 8) & 0xff;
  b[o + 1] = v & 0xff;
}

function writeU32BE(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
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

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function isAsciiMagic(bytes: Uint8Array, offset: number, magic: string): boolean {
  if (offset + magic.length > bytes.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[offset + i] !== magic.charCodeAt(i)) return false;
  }
  return true;
}

export function encodeWiiText(text: string, encoding: WiiEncoding): Uint8Array {
  if (encoding === 'utf16be') {
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      writeU16BE(out, i * 2, text.charCodeAt(i));
    }
    return out;
  }
  if (encoding === 'utf16le') {
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      writeU16LE(out, i * 2, text.charCodeAt(i));
    }
    return out;
  }
  if (encoding === 'utf8') {
    return new TextEncoder().encode(text);
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out[i] = c <= 0xff ? c : 0x3f;
  }
  return out;
}

function decodeWiiText(bytes: Uint8Array, encoding: WiiEncoding): string {
  if (encoding === 'utf16be') {
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(readU16BE(bytes, i));
    }
    return out;
  }
  if (encoding === 'utf16le') {
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(readU16LE(bytes, i));
    }
    return out;
  }
  if (encoding === 'utf8') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

/**
 * Nintendo Yaz0 decompressor (magic "Yaz0", used in .szs / Wii archives).
 */
export function tryDecompressYaz0(bytes: Uint8Array, maxOutput = 64 * 1024 * 1024): Uint8Array | null {
  if (bytes.length < 16 || !isAsciiMagic(bytes, 0, 'Yaz0')) return null;
  const outSize = readU32BE(bytes, 4);
  if (outSize === 0 || outSize > maxOutput) return null;

  const out = new Uint8Array(outSize);
  let src = 16;
  let dst = 0;
  let validBits = 0;
  let currCode = 0;

  while (dst < outSize) {
    if (validBits === 0) {
      if (src >= bytes.length) return null;
      currCode = bytes[src++];
      validBits = 8;
    }

    if ((currCode & 0x80) !== 0) {
      if (src >= bytes.length) return null;
      out[dst++] = bytes[src++];
    } else {
      if (src + 1 >= bytes.length) return null;
      const b1 = bytes[src++];
      const b2 = bytes[src++];
      const dist = ((b1 & 0x0f) << 8) | b2;
      let copySrc = dst - (dist + 1);
      if (copySrc < 0) return null;

      let count = b1 >>> 4;
      if (count === 0) {
        if (src >= bytes.length) return null;
        count = bytes[src++] + 0x12;
      } else {
        count += 2;
      }

      for (let k = 0; k < count && dst < outSize; k++) {
        out[dst++] = out[copySrc++];
      }
    }

    currCode = (currCode << 1) & 0xff;
    validBits--;
  }

  return out;
}

/**
 * Fast Nintendo Yaz0 compressor (hash-chain matching) for repacking .szs files.
 */
export function compressYaz0(input: Uint8Array): Uint8Array {
  const n = input.length;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hash3 = (p: number) => (((input[p] << 5) ^ (input[p + 1] << 2) ^ input[p + 2]) & 0xffff);

  const maxOut = 16 + n + Math.ceil(n / 8) + 32;
  const out = new Uint8Array(maxOut);
  out[0] = 0x59; // Y
  out[1] = 0x61; // a
  out[2] = 0x7a; // z
  out[3] = 0x30; // 0
  writeU32BE(out, 4, n);

  let src = 0;
  let dst = 16;

  while (src < n) {
    const codePos = dst++;
    let code = 0;

    for (let bit = 7; bit >= 0 && src < n; bit--) {
      let bestLen = 0;
      let bestDist = 0;

      if (src + 3 <= n) {
        const h = hash3(src);
        let cand = head[h];
        let steps = 0;
        const minPos = Math.max(0, src - 4096);
        while (cand >= minPos && steps < 24) {
          let len = 0;
          const maxLen = Math.min(0x111, n - src);
          while (len < maxLen && input[cand + len] === input[src + len]) len++;
          if (len >= 3 && len > bestLen) {
            bestLen = len;
            bestDist = src - cand;
            if (bestLen === 0x111) break;
          }
          cand = prev[cand];
          steps++;
        }
      }

      if (bestLen >= 3) {
        const rawDist = bestDist - 1;
        if (bestLen >= 0x12) {
          out[dst++] = (rawDist >>> 8) & 0x0f;
          out[dst++] = rawDist & 0xff;
          out[dst++] = (bestLen - 0x12) & 0xff;
        } else {
          out[dst++] = (((bestLen - 2) & 0x0f) << 4) | ((rawDist >>> 8) & 0x0f);
          out[dst++] = rawDist & 0xff;
        }

        for (let k = 0; k < bestLen; k++) {
          const p = src + k;
          if (p + 3 <= n) {
            const h = hash3(p);
            prev[p] = head[h];
            head[h] = p;
          }
        }
        src += bestLen;
      } else {
        code |= 1 << bit;
        out[dst++] = input[src];
        if (src + 3 <= n) {
          const h = hash3(src);
          prev[src] = head[h];
          head[h] = src;
        }
        src++;
      }
    }

    out[codePos] = code;
  }

  return out.subarray(0, dst);
}

/**
 * Checks if buffer is a Nintendo U8 archive (0x55AA382D).
 */
export function isU8Archive(bytes: Uint8Array): boolean {
  return bytes.length >= 32 && readU32BE(bytes, 0) === 0x55aa382d;
}

interface U8NodeInfo {
  index: number;
  isDir: boolean;
  nameOffset: number;
  name: string;
  dataOffset: number;
  size: number;
  path: string;
}

function readCString(bytes: Uint8Array, offset: number): string {
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  return new TextDecoder('latin1').decode(bytes.subarray(offset, end));
}

export function parseU8Nodes(bytes: Uint8Array): {
  nodes: U8NodeInfo[];
  rootNodeOffset: number;
  dataOffset: number;
  stringTableStart: number;
  totalNodes: number;
} | null {
  if (!isU8Archive(bytes)) return null;
  const rootNodeOffset = readU32BE(bytes, 4);
  const headerSize = readU32BE(bytes, 8);
  const dataOffset = readU32BE(bytes, 12);
  if (rootNodeOffset + 12 > bytes.length || dataOffset > bytes.length) return null;

  const totalNodes = readU32BE(bytes, rootNodeOffset + 8);
  const nodesEnd = rootNodeOffset + totalNodes * 12;
  if (totalNodes === 0 || nodesEnd > rootNodeOffset + headerSize || nodesEnd > bytes.length) {
    return null;
  }

  const stringTableStart = nodesEnd;
  const nodes: U8NodeInfo[] = [];
  const dirStack: Array<{ endIndex: number; path: string }> = [];

  for (let i = 0; i < totalNodes; i++) {
    while (dirStack.length > 0 && i >= dirStack[dirStack.length - 1].endIndex) {
      dirStack.pop();
    }
    const pos = rootNodeOffset + i * 12;
    const typeAndName = readU32BE(bytes, pos);
    const isDir = (typeAndName >>> 24) === 1;
    const nameOffset = typeAndName & 0x00ffffff;
    const nodeDataOffset = readU32BE(bytes, pos + 4);
    const size = readU32BE(bytes, pos + 8);
    const name = i === 0 ? '' : readCString(bytes, stringTableStart + nameOffset);
    const parentPath = dirStack.length > 0 ? dirStack[dirStack.length - 1].path : '';
    const fullPath = i === 0 ? '/' : `${parentPath}/${name}`;

    nodes.push({
      index: i,
      isDir,
      nameOffset,
      name,
      dataOffset: nodeDataOffset,
      size,
      path: fullPath,
    });

    if (isDir) {
      dirStack.push({ endIndex: size, path: i === 0 ? '' : fullPath });
    }
  }

  return { nodes, rootNodeOffset, dataOffset, stringTableStart, totalNodes };
}

export function rebuildU8Archive(
  source: Uint8Array,
  replacements: Map<string, Uint8Array>,
): Uint8Array | null {
  const parsed = parseU8Nodes(source);
  if (!parsed) return null;

  const headerPrefix = new Uint8Array(source.subarray(0, parsed.dataOffset));
  const payloadChunks: Uint8Array[] = [];
  let cursor = parsed.dataOffset;

  for (const node of parsed.nodes) {
    if (node.isDir) continue;
    const replacement = replacements.get(node.path);
    const data =
      replacement ??
      source.subarray(node.dataOffset, Math.min(source.length, node.dataOffset + node.size));

    const paddedOffset = alignTo(cursor, 32);
    if (paddedOffset > cursor) {
      payloadChunks.push(new Uint8Array(paddedOffset - cursor));
      cursor = paddedOffset;
    }

    const nodePos = parsed.rootNodeOffset + node.index * 12;
    writeU32BE(headerPrefix, nodePos + 4, cursor);
    writeU32BE(headerPrefix, nodePos + 8, data.length);

    payloadChunks.push(data);
    cursor += data.length;
  }

  return concatBytes([headerPrefix, ...payloadChunks]);
}

/**
 * Checks if buffer is Nintendo MESGbmg1 (.bmg) used across Wii games.
 */
export function isBmg(bytes: Uint8Array): boolean {
  return bytes.length >= 32 && isAsciiMagic(bytes, 0, 'MESGbmg1');
}

interface BmgSection {
  tag: string;
  raw: Uint8Array;
}

function parseBmgSections(bytes: Uint8Array): {
  encoding: WiiEncoding;
  rawEncodingByte: number;
  header: Uint8Array;
  sections: BmgSection[];
} | null {
  if (!isBmg(bytes)) return null;
  const numSections = readU32BE(bytes, 12);
  const encByte = bytes[16];
  const encoding: WiiEncoding =
    encByte === 2 ? 'utf16be' : encByte === 4 ? 'utf8' : 'latin1';

  const sections: BmgSection[] = [];
  let pos = 32;
  for (let i = 0; i < numSections && pos + 8 <= bytes.length; i++) {
    const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = readU32BE(bytes, pos + 4);
    if (size < 8 || pos + size > bytes.length) break;
    sections.push({ tag, raw: bytes.subarray(pos, pos + size) });
    pos += size;
  }

  return {
    encoding,
    rawEncodingByte: encByte,
    header: new Uint8Array(bytes.subarray(0, 32)),
    sections,
  };
}

function extractBmgStrings(
  bytes: Uint8Array,
  fileKey: string,
  discPath: string,
  subPath?: string,
): WiiStringEntry[] {
  const parsed = parseBmgSections(bytes);
  if (!parsed) return [];
  const inf1 = parsed.sections.find((s) => s.tag === 'INF1')?.raw;
  const dat1 = parsed.sections.find((s) => s.tag === 'DAT1')?.raw;
  if (!inf1 || !dat1 || inf1.length < 16 || dat1.length < 8) return [];

  const count = readU16BE(inf1, 8);
  const entrySize = readU16BE(inf1, 10);
  if (entrySize < 4) return [];

  const isUtf16 = parsed.encoding === 'utf16be';
  const dataBody = dat1.subarray(8);
  const entries: WiiStringEntry[] = [];

  for (let i = 0; i < count; i++) {
    const entryPos = 16 + i * entrySize;
    if (entryPos + 4 > inf1.length) break;
    const strOffset = readU32BE(inf1, entryPos);
    if (strOffset >= dataBody.length) continue;

    let end = strOffset;
    let hasControlTag = false;
    if (isUtf16) {
      while (end + 1 < dataBody.length) {
        const ch = readU16BE(dataBody, end);
        if (ch === 0) break;
        if (ch === 0x001a) {
          hasControlTag = true;
          break;
        }
        end += 2;
      }
    } else {
      while (end < dataBody.length) {
        const b = dataBody[end];
        if (b === 0) break;
        if (b === 0x1a) {
          hasControlTag = true;
          break;
        }
        end++;
      }
    }

    if (hasControlTag || end <= strOffset) continue;
    const rawStr = dataBody.subarray(strOffset, end);
    const text = decodeWiiText(rawStr, parsed.encoding).trim();
    if (text.length < 2) continue;

    const kind = classifyStringKind(text);
    const normalizedKind: StringKind =
      kind === 'dialogue' || kind === 'menu'
        ? kind
        : /[A-Za-z]{2,}/.test(text) && !/[_\\]{2,}/.test(text)
          ? text.includes(' ') && text.split(/\s+/).length >= 3
            ? 'dialogue'
            : 'menu'
          : 'technical';

    entries.push({
      id: `${fileKey}:${subPath ?? ''}:bmg:${i}`,
      fileKey,
      discPath,
      subPath,
      index: i,
      offset: strOffset,
      byteLength: end - strOffset,
      maxBytes: Math.max(end - strOffset, 512),
      resizable: true,
      encoding: parsed.encoding,
      english: text,
      spanish: '',
      kind: normalizedKind,
    });
  }

  return entries;
}

function rebuildBmg(
  source: Uint8Array,
  translatedByIndex: Map<number, string>,
): { bytes: Uint8Array; appliedCount: number } | null {
  const parsed = parseBmgSections(source);
  if (!parsed) return null;
  const inf1Src = parsed.sections.find((s) => s.tag === 'INF1')?.raw;
  const dat1Src = parsed.sections.find((s) => s.tag === 'DAT1')?.raw;
  if (!inf1Src || !dat1Src) return null;

  const inf1 = new Uint8Array(inf1Src);
  const count = readU16BE(inf1, 8);
  const entrySize = readU16BE(inf1, 10);
  const isUtf16 = parsed.encoding === 'utf16be';
  const origData = dat1Src.subarray(8);
  const nullTerm = isUtf16 ? new Uint8Array([0, 0]) : new Uint8Array([0]);

  // Preserve leading padding/null at offset 0 (BMG convention: offset 0 is empty string)
  const newDataChunks: Uint8Array[] = [nullTerm];
  let dataCursor = nullTerm.length;
  let appliedCount = 0;

  for (let i = 0; i < count; i++) {
    const entryPos = 16 + i * entrySize;
    if (entryPos + 4 > inf1.length) break;
    const origOff = readU32BE(inf1, entryPos);
    if (origOff === 0 || origOff >= origData.length) {
      writeU32BE(inf1, entryPos, 0);
      continue;
    }

    let end = origOff;
    if (isUtf16) {
      while (end + 1 < origData.length) {
        const ch = readU16BE(origData, end);
        if (ch === 0) break;
        if (ch === 0x001a && end + 2 < origData.length) {
          const tagBytes = origData[end + 2];
          if (tagBytes >= 4 && end + tagBytes <= origData.length) {
            end += tagBytes;
            continue;
          }
        }
        end += 2;
      }
    } else {
      while (end < origData.length) {
        const b = origData[end];
        if (b === 0) break;
        if (b === 0x1a && end + 1 < origData.length) {
          const tagBytes = origData[end + 1];
          if (tagBytes >= 3 && end + tagBytes <= origData.length) {
            end += tagBytes;
            continue;
          }
        }
        end++;
      }
    }

    const replacement = translatedByIndex.get(i);
    let payload: Uint8Array;
    if (replacement && replacement.trim().length > 0) {
      payload = encodeWiiText(replacement, parsed.encoding);
      appliedCount++;
    } else {
      payload = origData.subarray(origOff, end);
    }

    writeU32BE(inf1, entryPos, dataCursor);
    newDataChunks.push(payload, nullTerm);
    dataCursor += payload.length + nullTerm.length;
  }

  const rawDatSize = 8 + dataCursor;
  const alignedDatSize = alignTo(rawDatSize, 32);
  const dat1 = new Uint8Array(alignedDatSize);
  dat1[0] = 0x44; // D
  dat1[1] = 0x41; // A
  dat1[2] = 0x54; // T
  dat1[3] = 0x31; // 1
  writeU32BE(dat1, 4, alignedDatSize);
  let p = 8;
  for (const chunk of newDataChunks) {
    dat1.set(chunk, p);
    p += chunk.length;
  }

  const rebuiltSections = parsed.sections.map((s) => {
    if (s.tag === 'INF1') return inf1;
    if (s.tag === 'DAT1') return dat1;
    return s.raw;
  });

  const totalSize = 32 + rebuiltSections.reduce((acc, s) => acc + s.length, 0);
  const header = new Uint8Array(parsed.header);
  writeU32BE(header, 8, totalSize);

  return { bytes: concatBytes([header, ...rebuiltSections]), appliedCount };
}

/**
 * Checks if buffer is Nintendo MsgStdBn (.msbt, Wii/3DS/Switch).
 */
export function isMsbt(bytes: Uint8Array): boolean {
  return bytes.length >= 32 && isAsciiMagic(bytes, 0, 'MsgStdBn');
}

function parseMsbtMeta(bytes: Uint8Array): {
  isBE: boolean;
  encoding: WiiEncoding;
  sections: Array<{ tag: string; raw: Uint8Array }>;
} | null {
  if (!isMsbt(bytes)) return null;
  const bom = readU16BE(bytes, 8);
  const isBE = bom === 0xfeff;
  const readU16 = isBE ? readU16BE : readU16LE;
  const readU32 = isBE ? readU32BE : readU32LE;
  const encByte = bytes[12];
  const encoding: WiiEncoding =
    encByte === 0 ? 'utf8' : isBE ? 'utf16be' : 'utf16le';
  const sectionCount = readU16(bytes, 14);

  const sections: Array<{ tag: string; raw: Uint8Array }> = [];
  let pos = 32;
  for (let i = 0; i < sectionCount && pos + 16 <= bytes.length; i++) {
    const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const bodySize = readU32(bytes, pos + 4);
    const totalChunkSize = alignTo(16 + bodySize, 16);
    if (pos + 16 + bodySize > bytes.length) break;
    sections.push({
      tag,
      raw: bytes.subarray(pos, Math.min(bytes.length, pos + totalChunkSize)),
    });
    pos += totalChunkSize;
  }

  return { isBE, encoding, sections };
}

function extractMsbtStrings(
  bytes: Uint8Array,
  fileKey: string,
  discPath: string,
  subPath?: string,
): WiiStringEntry[] {
  const meta = parseMsbtMeta(bytes);
  if (!meta) return [];
  const txt2 = meta.sections.find((s) => s.tag === 'TXT2')?.raw;
  if (!txt2 || txt2.length < 20) return [];
  const readU32 = meta.isBE ? readU32BE : readU32LE;
  const readU16 = meta.isBE ? readU16BE : readU16LE;

  const body = txt2.subarray(16);
  const count = readU32(body, 0);
  if (count === 0 || 4 + count * 4 > body.length) return [];

  const isUtf16 = meta.encoding !== 'utf8';
  const entries: WiiStringEntry[] = [];

  for (let i = 0; i < count; i++) {
    const relOff = readU32(body, 4 + i * 4);
    if (relOff >= body.length) continue;
    let end = relOff;
    let hasControlTag = false;
    if (isUtf16) {
      while (end + 1 < body.length) {
        const ch = readU16(body, end);
        if (ch === 0) break;
        if (ch === 0x000e) {
          hasControlTag = true;
          break;
        }
        end += 2;
      }
    } else {
      while (end < body.length) {
        const b = body[end];
        if (b === 0) break;
        if (b === 0x0e) {
          hasControlTag = true;
          break;
        }
        end++;
      }
    }
    if (hasControlTag || end <= relOff) continue;
    const text = decodeWiiText(body.subarray(relOff, end), meta.encoding).trim();
    if (text.length < 2) continue;

    const kind = classifyStringKind(text);
    const normalizedKind: StringKind =
      kind === 'dialogue' || kind === 'menu'
        ? kind
        : /[A-Za-z]{2,}/.test(text)
          ? text.includes(' ') && text.split(/\s+/).length >= 3
            ? 'dialogue'
            : 'menu'
          : 'technical';

    entries.push({
      id: `${fileKey}:${subPath ?? ''}:msbt:${i}`,
      fileKey,
      discPath,
      subPath,
      index: i,
      offset: relOff,
      byteLength: end - relOff,
      maxBytes: Math.max(end - relOff, 512),
      resizable: true,
      encoding: meta.encoding,
      english: text,
      spanish: '',
      kind: normalizedKind,
    });
  }

  return entries;
}

function rebuildMsbt(
  source: Uint8Array,
  translatedByIndex: Map<number, string>,
): { bytes: Uint8Array; appliedCount: number } | null {
  const meta = parseMsbtMeta(source);
  if (!meta) return null;
  const txt2Src = meta.sections.find((s) => s.tag === 'TXT2')?.raw;
  if (!txt2Src || txt2Src.length < 20) return null;
  const readU32 = meta.isBE ? readU32BE : readU32LE;
  const writeU32 = meta.isBE ? writeU32BE : writeU32LE;
  const readU16 = meta.isBE ? readU16BE : readU16LE;

  const srcBody = txt2Src.subarray(16);
  const count = readU32(srcBody, 0);
  const isUtf16 = meta.encoding !== 'utf8';
  const nullTerm = isUtf16 ? new Uint8Array([0, 0]) : new Uint8Array([0]);

  const offsetTableSize = 4 + count * 4;
  const tableBytes = new Uint8Array(offsetTableSize);
  writeU32(tableBytes, 0, count);

  const strChunks: Uint8Array[] = [];
  let strCursor = offsetTableSize;
  let appliedCount = 0;

  for (let i = 0; i < count; i++) {
    const origRel = readU32(srcBody, 4 + i * 4);
    let end = origRel;
    if (isUtf16) {
      while (end + 1 < srcBody.length) {
        const ch = readU16(srcBody, end);
        if (ch === 0) break;
        if (ch === 0x000e && end + 7 < srcBody.length) {
          const paramSize = readU16(srcBody, end + 6);
          const skip = 8 + paramSize;
          if (end + skip <= srcBody.length) {
            end += skip;
            continue;
          }
        }
        end += 2;
      }
    } else {
      while (end < srcBody.length) {
        const b = srcBody[end];
        if (b === 0) break;
        if (b === 0x0e && end + 6 < srcBody.length) {
          const paramSize = readU16(srcBody, end + 5);
          const skip = 7 + paramSize;
          if (end + skip <= srcBody.length) {
            end += skip;
            continue;
          }
        }
        end++;
      }
    }

    const rep = translatedByIndex.get(i);
    let payload: Uint8Array;
    if (rep && rep.trim().length > 0) {
      payload = encodeWiiText(rep, meta.encoding);
      appliedCount++;
    } else {
      payload = srcBody.subarray(origRel, end);
    }

    writeU32(tableBytes, 4 + i * 4, strCursor);
    strChunks.push(payload, nullTerm);
    strCursor += payload.length + nullTerm.length;
  }

  const bodySize = strCursor;
  const alignedTotal = alignTo(16 + bodySize, 16);
  const txt2 = new Uint8Array(alignedTotal);
  txt2.fill(0xab, 16 + bodySize); // official MSBT padding byte
  txt2[0] = 0x54; // T
  txt2[1] = 0x58; // X
  txt2[2] = 0x54; // T
  txt2[3] = 0x32; // 2
  writeU32(txt2, 4, bodySize);
  txt2.set(tableBytes, 16);
  let p = 16 + offsetTableSize;
  for (const c of strChunks) {
    txt2.set(c, p);
    p += c.length;
  }

  const rebuiltSections = meta.sections.map((s) => (s.tag === 'TXT2' ? txt2 : s.raw));
  const totalSize = 32 + rebuiltSections.reduce((acc, s) => acc + s.length, 0);
  const header = new Uint8Array(source.subarray(0, 32));
  writeU32(header, 18, totalSize);

  return { bytes: concatBytes([header, ...rebuiltSections]), appliedCount };
}

function isPlainTextFile(fileName: string): boolean {
  return /\.(txt|csv|tsv|json|xml|ini|cfg|srt|sub|po|lang|msg\.txt)$/i.test(fileName);
}

function extractPlainTextLines(
  bytes: Uint8Array,
  fileKey: string,
  discPath: string,
): WiiStringEntry[] {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/);
  const entries: WiiStringEntry[] = [];

  for (let i = 0; i < lines.length && entries.length < 15000; i++) {
    const raw = lines[i].trim();
    if (raw.length < 3 || raw.length > 2000) continue;
    // Skip pure XML/JSON structural lines
    if (/^([{}[\],;]+|<\/?[A-Za-z0-9_:-]+[^>]*>)$/.test(raw)) continue;
    const kind = classifyStringKind(raw);
    if (kind === 'noise') continue;
    entries.push({
      id: `${fileKey}:txt:${i}`,
      fileKey,
      discPath,
      index: i,
      offset: i,
      byteLength: raw.length,
      maxBytes: Math.max(raw.length, 512),
      resizable: true,
      encoding: 'utf8',
      english: raw,
      spanish: '',
      kind,
    });
  }
  return entries;
}

function rebuildPlainTextFile(
  source: Uint8Array,
  translatedByLine: Map<number, string>,
): { bytes: Uint8Array; appliedCount: number } {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(source);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let appliedCount = 0;

  const updated = lines.map((line, i) => {
    const rep = translatedByLine.get(i);
    if (!rep || rep.trim().length === 0) return line;
    const trimmed = line.trim();
    if (!trimmed) return line;
    const leadIdx = line.indexOf(trimmed);
    appliedCount++;
    return `${line.slice(0, leadIdx)}${rep}${line.slice(leadIdx + trimmed.length)}`;
  });

  return {
    bytes: new TextEncoder().encode(updated.join(eol)),
    appliedCount,
  };
}

function isReadableByte(b: number): boolean {
  return (b >= 0x20 && b <= 0x7e) || b === 0x0a || b === 0x0d || b === 0x09;
}

function isReadableUtf16Code(c: number): boolean {
  return (
    (c >= 0x20 && c <= 0x7e) ||
    c === 0x0a ||
    c === 0x0d ||
    (c >= 0x00a1 && c <= 0x00ff) ||
    (c >= 0x2013 && c <= 0x2026)
  );
}

function extractRawBinaryStrings(
  bytes: Uint8Array,
  fileKey: string,
  discPath: string,
  subPath?: string,
  maxResults = 30000,
): WiiStringEntry[] {
  const results: WiiStringEntry[] = [];

  // 1. UTF-16BE (native Wii PowerPC endianness)
  let i = 0;
  while (i + 1 < bytes.length && results.length < maxResults) {
    if (!isReadableUtf16Code(readU16BE(bytes, i))) {
      i += 2;
      continue;
    }
    const start = i;
    let text = '';
    while (i + 1 < bytes.length) {
      const c = readU16BE(bytes, i);
      if (!isReadableUtf16Code(c)) break;
      text += String.fromCharCode(c);
      i += 2;
    }
    const byteLength = i - start;
    let nullEnd = i;
    while (nullEnd + 1 < bytes.length && readU16BE(bytes, nullEnd) === 0) nullEnd += 2;

    if (text.length >= 4) {
      const kind = classifyStringKind(text);
      if (kind === 'dialogue' || kind === 'menu') {
        const pad = nullEnd - i;
        const maxBytes = pad > 2 ? byteLength + pad - 2 : byteLength;
        results.push({
          id: `${fileKey}:${subPath ?? ''}:${start}:utf16be`,
          fileKey,
          discPath,
          subPath,
          offset: start,
          byteLength,
          maxBytes,
          resizable: false,
          encoding: 'utf16be',
          english: text,
          spanish: '',
          kind,
        });
      }
    }
    i = Math.max(nullEnd, i + 2);
  }

  // 2. ASCII / Latin-1 (avoiding overlap with UTF-16BE dialogue/menu hits)
  const occupied = results.map((r) => [r.offset, r.offset + r.byteLength] as const);
  const overlaps = (s: number, e: number) => occupied.some(([os, oe]) => s < oe && e > os);

  i = 0;
  while (i < bytes.length && results.length < maxResults) {
    if (!isReadableByte(bytes[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < bytes.length && isReadableByte(bytes[i])) i++;
    const len = i - start;
    let nullEnd = i;
    while (nullEnd < bytes.length && bytes[nullEnd] === 0) nullEnd++;

    if (len >= 4 && !overlaps(start, i)) {
      const text = new TextDecoder('windows-1252').decode(bytes.subarray(start, i));
      const kind = classifyStringKind(text);
      if (kind === 'dialogue' || kind === 'menu') {
        const pad = nullEnd - i;
        const maxBytes = pad > 1 ? len + pad - 1 : len;
        results.push({
          id: `${fileKey}:${subPath ?? ''}:${start}:latin1`,
          fileKey,
          discPath,
          subPath,
          offset: start,
          byteLength: len,
          maxBytes,
          resizable: false,
          encoding: 'latin1',
          english: text,
          spanish: '',
          kind,
        });
      }
    }
    i = Math.max(nullEnd, i + 1);
  }

  return results;
}

export function normalizeDiscPath(inputPath: string): string {
  let clean = inputPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!clean.startsWith('/')) clean = `/${clean}`;
  return clean;
}

export function parseWiiFile(
  fileName: string,
  bytes: Uint8Array,
  discPath: string,
): WiiParsedFile {
  const normPath = normalizeDiscPath(discPath || fileName);
  const fileKey = `${normPath}::${bytes.length}`;

  let format: WiiContainerKind = 'binary';
  let formatLabel = 'Binario Wii';
  let strings: WiiStringEntry[] = [];
  let resizable = false;

  const yaz0Inner = tryDecompressYaz0(bytes);
  const payload = yaz0Inner ?? bytes;
  const isYaz0 = yaz0Inner !== null;

  if (isU8Archive(payload)) {
    format = isYaz0 ? 'yaz0-u8' : 'u8';
    formatLabel = isYaz0 ? 'SZS (Yaz0 + U8)' : 'Archivo U8';
    resizable = true;
    const u8 = parseU8Nodes(payload);
    if (u8) {
      for (const node of u8.nodes) {
        if (node.isDir || node.size === 0) continue;
        const subBytes = payload.subarray(node.dataOffset, node.dataOffset + node.size);
        if (isBmg(subBytes)) {
          strings.push(...extractBmgStrings(subBytes, fileKey, normPath, node.path));
        } else if (isMsbt(subBytes)) {
          strings.push(...extractMsbtStrings(subBytes, fileKey, normPath, node.path));
        }
      }
    }
  } else if (isBmg(payload)) {
    format = isYaz0 ? 'yaz0-bmg' : 'bmg';
    formatLabel = isYaz0 ? 'Yaz0 + BMG' : 'BMG (redimensionable)';
    resizable = true;
    strings = extractBmgStrings(payload, fileKey, normPath);
  } else if (isMsbt(payload)) {
    format = isYaz0 ? 'yaz0-msbt' : 'msbt';
    formatLabel = isYaz0 ? 'Yaz0 + MSBT' : 'MSBT (redimensionable)';
    resizable = true;
    strings = extractMsbtStrings(payload, fileKey, normPath);
  } else if (!isYaz0 && isPlainTextFile(fileName)) {
    format = 'text';
    formatLabel = 'Texto (redimensionable)';
    resizable = true;
    strings = extractPlainTextLines(bytes, fileKey, normPath);
  } else {
    format = isYaz0 ? 'yaz0-bin' : 'binary';
    formatLabel = isYaz0 ? 'Yaz0 + Binario' : 'Binario (tamaño fijo)';
    resizable = false;
    strings = extractRawBinaryStrings(payload, fileKey, normPath);
  }

  let dialogueCount = 0;
  let menuCount = 0;
  for (const s of strings) {
    if (s.kind === 'dialogue') dialogueCount++;
    else if (s.kind === 'menu') menuCount++;
  }

  return {
    fileKey,
    fileName,
    discPath: normPath,
    format,
    formatLabel,
    strings,
    size: bytes.length,
    dialogueCount,
    menuCount,
    resizable,
  };
}

export function rebuildWiiFile(
  parsed: WiiParsedFile,
  sourceBytes: Uint8Array,
  entries: WiiStringEntry[],
): { bytes: Uint8Array; appliedCount: number; skippedOverflow: number } {
  const isYaz0 = parsed.format.startsWith('yaz0-');
  const inner = isYaz0 ? tryDecompressYaz0(sourceBytes) ?? sourceBytes : sourceBytes;

  let rebuiltInner: Uint8Array | null = null;
  let appliedCount = 0;
  let skippedOverflow = 0;

  if (parsed.format === 'bmg' || parsed.format === 'yaz0-bmg') {
    const map = new Map<number, string>();
    for (const e of entries) {
      if (typeof e.index === 'number' && e.spanish.trim().length > 0) map.set(e.index, e.spanish);
    }
    const res = rebuildBmg(inner, map);
    if (res) {
      rebuiltInner = res.bytes;
      appliedCount = res.appliedCount;
    }
  } else if (parsed.format === 'msbt' || parsed.format === 'yaz0-msbt') {
    const map = new Map<number, string>();
    for (const e of entries) {
      if (typeof e.index === 'number' && e.spanish.trim().length > 0) map.set(e.index, e.spanish);
    }
    const res = rebuildMsbt(inner, map);
    if (res) {
      rebuiltInner = res.bytes;
      appliedCount = res.appliedCount;
    }
  } else if (parsed.format === 'u8' || parsed.format === 'yaz0-u8') {
    const u8 = parseU8Nodes(inner);
    if (u8) {
      const subReplacements = new Map<string, Uint8Array>();
      const bySub = new Map<string, WiiStringEntry[]>();
      for (const e of entries) {
        if (!e.subPath || e.spanish.trim().length === 0) continue;
        const list = bySub.get(e.subPath) ?? [];
        list.push(e);
        bySub.set(e.subPath, list);
      }

      for (const [subPath, subEntries] of bySub.entries()) {
        const node = u8.nodes.find((n) => n.path === subPath);
        if (!node) continue;
        const subBytes = inner.subarray(node.dataOffset, node.dataOffset + node.size);
        const map = new Map<number, string>();
        for (const e of subEntries) {
          if (typeof e.index === 'number') map.set(e.index, e.spanish);
        }
        if (isBmg(subBytes)) {
          const res = rebuildBmg(subBytes, map);
          if (res) {
            subReplacements.set(subPath, res.bytes);
            appliedCount += res.appliedCount;
          }
        } else if (isMsbt(subBytes)) {
          const res = rebuildMsbt(subBytes, map);
          if (res) {
            subReplacements.set(subPath, res.bytes);
            appliedCount += res.appliedCount;
          }
        }
      }

      if (subReplacements.size > 0) {
        rebuiltInner = rebuildU8Archive(inner, subReplacements);
      }
    }
  } else if (parsed.format === 'text') {
    const map = new Map<number, string>();
    for (const e of entries) {
      if (typeof e.index === 'number' && e.spanish.trim().length > 0) map.set(e.index, e.spanish);
    }
    const res = rebuildPlainTextFile(inner, map);
    rebuiltInner = res.bytes;
    appliedCount = res.appliedCount;
  } else {
    // Raw binary fixed-slot replacement
    const next = new Uint8Array(inner);
    for (const e of entries) {
      if (!e.spanish || e.spanish.trim().length === 0) continue;
      const encoded = encodeWiiText(e.spanish, e.encoding);
      if (encoded.length > e.maxBytes) {
        skippedOverflow++;
        continue;
      }
      next.set(encoded, e.offset);
      for (let k = encoded.length; k < e.maxBytes; k++) {
        next[e.offset + k] = 0x00;
      }
      appliedCount++;
    }
    rebuiltInner = next;
  }

  if (!rebuiltInner) {
    return { bytes: new Uint8Array(sourceBytes), appliedCount: 0, skippedOverflow };
  }

  const finalBytes = isYaz0 ? compressYaz0(rebuiltInner) : rebuiltInner;
  return { bytes: finalBytes, appliedCount, skippedOverflow };
}

/**
 * Builds a real, structurally valid Wii MESGbmg1 (Big-Endian UTF-16BE) sample file
 * so users can immediately test translation and Riivolution .zip export for Dolphin.
 */
export function createSampleWiiBmg(): { fileName: string; discPath: string; bytes: Uint8Array } {
  const lines = [
    'Welcome to the Star Observatory!',
    'Press A to begin your adventure.',
    'The ancient shrine awaits beyond the clouds.',
    'NEW GAME',
    'CONTINUE',
    'OPTIONS',
  ];

  const count = lines.length;
  const entrySize = 8;
  const inf1Size = alignTo(16 + count * entrySize, 32);
  const inf1 = new Uint8Array(inf1Size);
  inf1[0] = 0x49; inf1[1] = 0x4e; inf1[2] = 0x46; inf1[3] = 0x31; // INF1
  writeU32BE(inf1, 4, inf1Size);
  writeU16BE(inf1, 8, count);
  writeU16BE(inf1, 10, entrySize);

  const datChunks: Uint8Array[] = [new Uint8Array([0, 0])];
  let cursor = 2;
  for (let i = 0; i < count; i++) {
    writeU32BE(inf1, 16 + i * entrySize, cursor);
    const enc = encodeWiiText(lines[i], 'utf16be');
    datChunks.push(enc, new Uint8Array([0, 0]));
    cursor += enc.length + 2;
  }

  const dat1Size = alignTo(8 + cursor, 32);
  const dat1 = new Uint8Array(dat1Size);
  dat1[0] = 0x44; dat1[1] = 0x41; dat1[2] = 0x54; dat1[3] = 0x31; // DAT1
  writeU32BE(dat1, 4, dat1Size);
  let p = 8;
  for (const c of datChunks) {
    dat1.set(c, p);
    p += c.length;
  }

  const totalSize = 32 + inf1.length + dat1.length;
  const header = new Uint8Array(32);
  header.set(new TextEncoder().encode('MESGbmg1'), 0);
  writeU32BE(header, 8, totalSize);
  writeU32BE(header, 12, 2);
  header[16] = 2; // UTF-16BE

  return {
    fileName: 'es_sample_msg.bmg',
    discPath: '/UsEnglish/MessageData/es_sample_msg.bmg',
    bytes: concatBytes([header, inf1, dat1]),
  };
}

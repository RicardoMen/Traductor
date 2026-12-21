import JSZip from 'jszip';
import { crc32, formatOffset } from './checksums';
import { applyPatch, createPatch, detectPatchFormat } from './patchFormats';
import {
  computeSha256,
  compressLz4Literals,
  decodeMmzBytes,
  decompressLz4Block,
  detectUploadedContainer,
  encodeSwitchText,
  parseNso0Header,
  type Nso0Header,
  type Nso0SegmentHeader,
  type SwitchEncoding,
  type SwitchSegmentName,
} from './switchNso';
import { applyVcdiffPatch, createVcdiffPatch, verifyVcdiffRoundTrip } from './vcdiff';

export type ModFileRole =
  | 'exefs_main'
  | 'exefs_patch'
  | 'exefs_other'
  | 'romfs_text'
  | 'romfs_asset'
  | 'readme'
  | 'other';

export interface ModManifestEntry {
  path: string;
  fileName: string;
  size: number;
  role: ModFileRole;
  crc32?: number;
  modifiedHint: boolean;
  bytes?: Uint8Array;
}

export interface ModPackageAnalysis {
  sourceLabel: string;
  sourceKind: 'zip' | 'folder';
  detectedTitleId: string | null;
  totalFiles: number;
  manifest: ModManifestEntry[];
  mainEntry: ModManifestEntry | null;
  patchEntries: ModManifestEntry[];
  textEntries: ModManifestEntry[];
  assetCount: number;
  warnings: string[];
}

export interface PointerRef {
  segment: 'rodata' | 'data' | 'raw';
  offset: number;
  width: 32 | 64;
  targetAddr: number;
}

export type ModHunkKind =
  | 'text_dialogue'
  | 'text_menu'
  | 'expanded_text'
  | 'pointer_table'
  | 'code_or_structural'
  | 'binary_other';

export interface ModHunkSummary {
  segment: SwitchSegmentName;
  offset: number;
  length: number;
  kind: ModHunkKind;
  detail: string;
}

export interface ModTextEntry {
  id: string;
  segment: 'rodata' | 'data' | 'text' | 'raw';
  offset: number;
  memoryOffset: number;
  encoding: SwitchEncoding;
  english: string;
  portuguese: string;
  spanish: string;
  originalBytesLen: number;
  ptBytesLen: number;
  slotMaxBytes: number;
  pointerRefs: PointerRef[];
  fromExpandedBank: boolean;
  kind: 'dialogue' | 'menu';
  relocatedToOffset?: number;
  status?: 'pending' | 'in_place' | 'relocated' | 'skipped_overflow' | 'preserved_pt';
}

export interface ShiftedEncodingHint {
  segment: SwitchSegmentName;
  shift: number;
  keyword: string;
  offset: number;
}

export interface ModDeepAnalysis {
  origFileName: string;
  modFileName: string;
  origSize: number;
  modSize: number;
  origCrc32: number;
  modCrc32: number;
  origSha256: string;
  modSha256: string;
  origFormat: 'nso0' | 'raw-bin';
  modFormat: 'nso0' | 'raw-bin';
  origHeader: Nso0Header | null;
  modHeader: Nso0Header | null;
  buildIdMatch: boolean | null;
  detectedTitleId: string | null;
  appliedExefsPatchName: string | null;
  segmentStats: Array<{
    segment: SwitchSegmentName;
    origSize: number;
    modSize: number;
    origCompressed: boolean;
    modCompressed: boolean;
    changedBytes: number;
    textHunks: number;
    nonTextHunks: number;
  }>;
  entries: ModTextEntry[];
  hunks: ModHunkSummary[];
  shiftedHints: ShiftedEncodingHint[];
  preservedNonTextCount: number;
  pointerRefCount: number;
  warnings: string[];
  /** True when EN and PT main are valid and structured text entries were isolated */
  structureUnderstood: boolean;
}

export interface ModRebuildResult {
  modifiedMainBytes: Uint8Array;
  modifiedMainSha256: string;
  modifiedMainCrc32: number;
  modifiedSegments: SwitchSegmentName[];
  appliedInPlace: number;
  relocatedWithPointers: number;
  skippedOverflow: number;
  preservedPtUnchanged: number;
  updatedEntries: ModTextEntry[];
  relocationArenaAddedBytes: Record<string, number>;
  warnings: string[];
}

export interface ModVerificationReport {
  patchFormat: 'xdelta' | 'bps';
  patchBytes: Uint8Array;
  patchSha256: string;
  patchCrc32: number;
  origSha256: string;
  expectedModSha256: string;
  reconstructedSha256: string;
  roundTripExactMatch: boolean;
  mismatchOffset: number | null;
  verifiedEntriesReadBack: number;
  verifiedRelocatedPointers: number;
  failedVerifications: string[];
  reportText: string;
}

function readU32LE(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function writeU32LE(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function readU64LEAsSafeNumber(b: Uint8Array, o: number): number | null {
  const hi = readU32LE(b, o + 4);
  if (hi !== 0) return null;
  return readU32LE(b, o);
}

function alignTo(n: number, a: number): number {
  const r = n % a;
  return r === 0 ? n : n + (a - r);
}

function hexOf(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return s;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hexOf(await computeSha256(bytes));
}

function getSegRaw(bytes: Uint8Array, seg: Nso0SegmentHeader): Uint8Array {
  if (seg.fileOffset >= bytes.length || seg.fileSize === 0) return new Uint8Array(0);
  return bytes.subarray(seg.fileOffset, Math.min(bytes.length, seg.fileOffset + seg.fileSize));
}

function getSegDecomp(bytes: Uint8Array, seg: Nso0SegmentHeader): Uint8Array {
  const raw = getSegRaw(bytes, seg);
  if (raw.length === 0) return new Uint8Array(0);
  if (!seg.compressed) {
    return new Uint8Array(raw.subarray(0, Math.min(raw.length, seg.decompressedSize)));
  }
  return decompressLz4Block(raw, seg.decompressedSize);
}

function classifyModRole(entryPath: string): ModFileRole {
  const lower = entryPath.toLowerCase().replace(/\\/g, '/');
  const fileName = lower.split('/').pop() || lower;

  if (
    (lower.includes('exefs/') && (fileName === 'main' || fileName === 'main.nso')) ||
    fileName === 'main' ||
    fileName === 'main.nso'
  ) {
    return 'exefs_main';
  }
  if (/\.(ips|ips32|bps|ups|xdelta|xdelta3|vcdiff|pchtxt)$/i.test(fileName)) {
    return 'exefs_patch';
  }
  if (
    lower.includes('exefs/') ||
    fileName === 'main.npdm' ||
    fileName === 'rtld' ||
    /^subsdk\d*$/i.test(fileName)
  ) {
    return 'exefs_other';
  }
  if (/^(leeme|readme|changelog|credits)/i.test(fileName)) {
    return 'readme';
  }
  if (/\.(txt|json|csv|xml|ini|tbl|bmg|msbt|tpl|po|msg)$/i.test(fileName)) {
    return 'romfs_text';
  }
  if (
    /\.(mp4|webm|avi|mkv|ogg|wav|mp3|flac|hca|adx|acb|awb|usm|bfstm|bfwav|png|jpg|jpeg|dds|bntx|pak|cpk|arc|bfsar|bwav|opus|bnsh|bffnt|ttf|otf)$/i.test(
      fileName,
    )
  ) {
    return 'romfs_asset';
  }
  return 'other';
}

function detectTitleIdFromPaths(paths: string[]): string | null {
  for (const p of paths) {
    const m = p.match(/(?:contents|load|titles)[/\\]([0-9a-fA-F]{16})(?:[/\\]|$)/i);
    if (m) return m[1].toUpperCase();
  }
  return null;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Inspects a complete PT-BR mod .zip archive OR extracted folder without uploading
 * anything to a server. Builds a full manifest and reads relevant binaries safely.
 */
export async function analyzeModPackage(
  source: File | File[],
  onProgress?: (msg: string) => void,
): Promise<ModPackageAnalysis> {
  const warnings: string[] = [];
  const manifest: ModManifestEntry[] = [];
  let sourceLabel = '';
  let sourceKind: 'zip' | 'folder' = 'zip';

  if (Array.isArray(source)) {
    sourceKind = 'folder';
    const firstRel = (source[0] as File & { webkitRelativePath?: string })?.webkitRelativePath || '';
    sourceLabel = firstRel.split('/')[0] || 'Carpeta del mod';
    onProgress?.(`Analizando carpeta "${sourceLabel}" (${source.length} archivos)…`);

    for (const file of source) {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      if (/__MACOSX/i.test(rel)) continue;
      const role = classifyModRole(rel);
      const entry: ModManifestEntry = {
        path: rel,
        fileName: file.name,
        size: file.size,
        role,
        modifiedHint: role === 'exefs_main' || role === 'exefs_patch' || role === 'romfs_text',
      };
      if (
        (role === 'exefs_main' || role === 'exefs_patch' || role === 'romfs_text') &&
        file.size <= 512 * 1024 * 1024
      ) {
        if (role === 'romfs_text' && file.size > 20 * 1024 * 1024) {
          warnings.push(`Archivo de texto grande omitido de vista previa: ${rel}`);
        } else {
          entry.bytes = new Uint8Array(await file.arrayBuffer());
          entry.crc32 = crc32(entry.bytes);
        }
      }
      manifest.push(entry);
    }
  } else {
    sourceKind = 'zip';
    sourceLabel = source.name;
    onProgress?.(`Verificando cabecera de "${source.name}"…`);
    const container = await detectUploadedContainer(source);
    if (container === 'rar') {
      throw new Error(
        'El archivo es RAR (no ZIP). Descomprímelo en tu PC y súbelo como carpeta extraída o vuelve a comprimirlo como .zip.',
      );
    }
    if (container === '7z') {
      throw new Error(
        'El archivo es 7-Zip (.7z). Descomprímelo en tu PC y usa "Subir carpeta del mod" o sube el archivo main suelto.',
      );
    }
    if (container === 'nso0') {
      const bytes = new Uint8Array(await source.arrayBuffer());
      const entry: ModManifestEntry = {
        path: `exefs/${source.name}`,
        fileName: source.name,
        size: bytes.length,
        role: 'exefs_main',
        crc32: crc32(bytes),
        modifiedHint: true,
        bytes,
      };
      return {
        sourceLabel: source.name,
        sourceKind: 'zip',
        detectedTitleId: null,
        totalFiles: 1,
        manifest: [entry],
        mainEntry: entry,
        patchEntries: [],
        textEntries: [],
        assetCount: 0,
        warnings: ['Se cargó directamente un ejecutable NSO0 (sin archivo .zip contenedor).'],
      };
    }
    if (container !== 'zip') {
      throw new Error(
        'El archivo no tiene cabecera ZIP válida. Puedes descomprimirlo en tu PC y cargarlo con "Subir carpeta del mod".',
      );
    }

    onProgress?.(`Leyendo índice completo de "${source.name}"…`);
    let zip: JSZip;
    try {
      const input =
        source.size <= 350 * 1024 * 1024
          ? new Uint8Array(await source.arrayBuffer())
          : source;
      zip = await JSZip.loadAsync(input);
    } catch {
      throw new Error(
        'No se pudo leer el índice del .zip (puede ser ZIP64 o tener contraseña). Descomprímelo en tu PC y usa "Subir carpeta del mod".',
      );
    }

    const entries = Object.entries(zip.files).filter(
      ([p, z]) => !z.dir && !/__MACOSX/i.test(p),
    );
    for (const [entryPath, zipObj] of entries) {
      const fileName = entryPath.split('/').pop() || entryPath;
      if (!fileName || fileName.startsWith('.')) continue;
      const role = classifyModRole(entryPath);
      const item: ModManifestEntry = {
        path: entryPath,
        fileName,
        size: 0,
        role,
        modifiedHint: role === 'exefs_main' || role === 'exefs_patch' || role === 'romfs_text',
      };

      if (role === 'exefs_main' || role === 'exefs_patch') {
        onProgress?.(`Extrayendo ${entryPath}…`);
        await yieldTick();
        const bytes = await zipObj.async('uint8array');
        item.size = bytes.length;
        if (bytes.length <= 512 * 1024 * 1024) {
          item.bytes = bytes;
          item.crc32 = crc32(bytes);
        } else {
          warnings.push(`"${entryPath}" supera 512 MB y no se cargó en memoria.`);
        }
      } else if (role === 'romfs_text' || role === 'readme') {
        const bytes = await zipObj.async('uint8array');
        item.size = bytes.length;
        if (bytes.length <= 16 * 1024 * 1024) {
          item.bytes = bytes;
          item.crc32 = crc32(bytes);
        }
      } else if (role !== 'romfs_asset') {
        // Record size safely via metadata when present
        const meta = zipObj as unknown as { _data?: { uncompressedSize?: number } };
        item.size = meta._data?.uncompressedSize ?? 0;
      } else {
        const meta = zipObj as unknown as { _data?: { uncompressedSize?: number } };
        item.size = meta._data?.uncompressedSize ?? 0;
      }
      manifest.push(item);
    }
  }

  manifest.sort((a, b) => {
    const rank = (r: ModFileRole) =>
      r === 'exefs_main' ? 0 : r === 'exefs_patch' ? 1 : r === 'romfs_text' ? 2 : r === 'exefs_other' ? 3 : 4;
    return rank(a.role) - rank(b.role) || a.path.localeCompare(b.path);
  });

  const mainEntry =
    manifest.find((m) => m.role === 'exefs_main' && m.bytes && m.bytes.length > 0) ?? null;
  const patchEntries = manifest.filter((m) => m.role === 'exefs_patch');
  const textEntries = manifest.filter((m) => m.role === 'romfs_text');
  const assetCount = manifest.filter((m) => m.role === 'romfs_asset').length;
  const detectedTitleId = detectTitleIdFromPaths(manifest.map((m) => m.path));

  if (!mainEntry && patchEntries.length === 0 && textEntries.length === 0) {
    warnings.push(
      'No se encontró un archivo exefs/main, ni parches (.ips/.bps/.xdelta), ni scripts de texto dentro del mod.',
    );
  }

  return {
    sourceLabel,
    sourceKind,
    detectedTitleId,
    totalFiles: manifest.length,
    manifest,
    mainEntry,
    patchEntries,
    textEntries,
    assetCount,
    warnings,
  };
}

function isMmzControlByte(b: number): boolean {
  return b >= 0xd0 && b <= 0xfd;
}

function isInlineDigit(b: number): boolean {
  return b >= 0x01 && b <= 0x0f;
}

function isCleanTextSlice(
  slice: Uint8Array,
  allowCustomHighBytes: boolean,
): { ok: boolean; text: string; encoding: SwitchEncoding } | null {
  if (slice.length < 2) return null;

  // 1. Check MMZ inline-coded text (0xF3/0xF0 2-byte prefixes + 0xD0..0xFD tokens)
  let ascii = 0;
  let letters = 0;
  let hasMmzToken = false;
  let bad = false;
  let digitRun = 0;

  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    if (b === 0x00) {
      bad = true;
      break;
    }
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
    if ((b === 0xf3 || b === 0xf0) && i + 1 < slice.length) {
      hasMmzToken = true;
      digitRun = 0;
      i++;
      continue;
    }
    if (isMmzControlByte(b)) {
      hasMmzToken = true;
      digitRun = 0;
      continue;
    }
    if (isInlineDigit(b) && digitRun < 2 && ascii >= 2) {
      hasMmzToken = true;
      digitRun++;
      continue;
    }
    if (allowCustomHighBytes && b >= 0x80) {
      digitRun = 0;
      continue;
    }
    bad = true;
    break;
  }

  if (!bad && hasMmzToken && letters >= 3 && ascii / slice.length >= 0.35) {
    const text = decodeMmzBytes(slice);
    const vis = text.replace(/\{[0-9a-fA-F]{2}\}/g, '');
    if (/[A-Za-z]{2,}/.test(vis)) {
      return { ok: true, text, encoding: 'mmz' };
    }
  }

  // 2. Strict UTF-8 check (zero U+FFFD replacement chars, clean Portuguese/English letters)
  try {
    const strict = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/.test(strict)) {
      const lCount = (strict.match(/[A-Za-zÁÉÍÓÚÀÂÊÔÃÕÇáéíóúàâêôãõçÑñ]/g) ?? []).length;
      if (lCount >= 2 && lCount / strict.length >= 0.4 && /[A-Za-z]{2,}/.test(strict)) {
        return { ok: true, text: strict, encoding: 'utf8' };
      }
    }
  } catch {
    // Fall through to custom high-byte check
  }

  // 3. Custom single-byte Portuguese glyphs (when EN base already verified clean)
  if (allowCustomHighBytes && !bad && letters >= 2 && ascii / slice.length >= 0.35) {
    const text = decodeMmzBytes(slice);
    const vis = text.replace(/\{[0-9a-fA-F]{2}\}/g, '');
    if (/[A-Za-z]{2,}/.test(vis)) {
      return { ok: true, text, encoding: 'mmz' };
    }
  }

  return null;
}

function tryDetectShiftedKeywords(
  buf: Uint8Array,
  seg: SwitchSegmentName,
): ShiftedEncodingHint[] {
  const hints: ShiftedEncodingHint[] = [];
  const keywords = ['Ciel', 'Resistance', 'Neo Arcadia', 'Disposal', 'trailer'];
  const enc = new TextEncoder();

  // Only scan if normal ASCII has very few hits
  const checkLimit = Math.min(buf.length, 48 * 1024 * 1024);
  for (let shift = -0x40; shift <= 0x40; shift++) {
    if (shift === 0) continue;
    for (const kw of keywords) {
      const raw = enc.encode(kw);
      const shifted = new Uint8Array(raw.length);
      let valid = true;
      for (let i = 0; i < raw.length; i++) {
        const v = raw[i] + shift;
        if (v < 0 || v > 0xff) {
          valid = false;
          break;
        }
        shifted[i] = v;
      }
      if (!valid || shifted.length < 4) continue;
      // Search for exact shifted byte sequence
      const s0 = shifted[0];
      const maxI = checkLimit - shifted.length;
      for (let i = 0; i <= maxI; i++) {
        if (buf[i] !== s0) continue;
        let ok = true;
        for (let j = 1; j < shifted.length; j++) {
          if (buf[i + j] !== shifted[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          hints.push({ segment: seg, shift, keyword: kw, offset: i });
          return hints; // First solid match is enough to reveal table shift
        }
      }
    }
  }
  return hints;
}

/**
 * Indexes all 32-bit and 64-bit aligned virtual pointers inside .rodata/.data
 * so safe string relocation can rewrite every exact reference atomically.
 */
function buildPointerMap(
  segments: Array<{ name: 'rodata' | 'data' | 'raw'; buf: Uint8Array; memBase: number }>,
  ranges: Array<{ min: number; max: number }>,
): Map<number, PointerRef[]> {
  const map = new Map<number, PointerRef[]>();
  const inAnyRange = (val: number) => ranges.some((r) => val >= r.min && val < r.max);

  for (const seg of segments) {
    const buf = seg.buf;
    // 32-bit aligned pointers
    for (let o = 0; o + 4 <= buf.length; o += 4) {
      const v32 = readU32LE(buf, o);
      if (v32 > 0 && inAnyRange(v32)) {
        const list = map.get(v32);
        const ref: PointerRef = { segment: seg.name, offset: o, width: 32, targetAddr: v32 };
        if (list) {
          if (list.length < 16) list.push(ref);
        } else {
          map.set(v32, [ref]);
        }
      }
    }
    // 64-bit aligned pointers (non-overlapping virtual address check)
    for (let o = 0; o + 8 <= buf.length; o += 8) {
      const v64 = readU64LEAsSafeNumber(buf, o);
      if (v64 !== null && v64 > 0 && inAnyRange(v64)) {
        const list = map.get(v64);
        const ref: PointerRef = { segment: seg.name, offset: o, width: 64, targetAddr: v64 };
        if (list && !list.some((r) => r.segment === seg.name && r.offset === o)) {
          if (list.length < 16) list.push(ref);
        }
      }
    }
  }
  return map;
}

function isLikelyPointerBlock(
  slice: Uint8Array,
  ranges: Array<{ min: number; max: number }>,
): boolean {
  if (slice.length < 4 || slice.length % 4 !== 0) return false;
  let hits = 0;
  const total = slice.length / 4;
  for (let i = 0; i + 4 <= slice.length; i += 4) {
    const v = readU32LE(slice, i);
    if (ranges.some((r) => v >= r.min && v < r.max)) hits++;
  }
  return hits >= Math.max(1, Math.ceil(total * 0.5));
}

function scanExpandedBankStrings(
  buf: Uint8Array,
  startOffset: number,
  segName: 'rodata' | 'data' | 'raw',
  memBase: number,
  ptrMap: Map<number, PointerRef[]>,
): ModTextEntry[] {
  const out: ModTextEntry[] = [];
  let i = startOffset;
  while (i < buf.length && out.length < 20000) {
    const b = buf[i];
    if (b === 0x00 || b === 0xfe || b === 0xff) {
      i++;
      continue;
    }
    const start = i;
    while (i < buf.length && i - start < 2400) {
      const ch = buf[i];
      if ((ch === 0xf3 || ch === 0xf0) && i + 1 < buf.length) {
        i += 2;
        continue;
      }
      if (ch === 0x00 || ch === 0xfe || ch === 0xff) break;
      i++;
    }
    const end = i;
    if (end > start + 2) {
      const slice = buf.subarray(start, end);
      const dec = isCleanTextSlice(slice, true);
      if (dec) {
        let nullEnd = end;
        while (nullEnd < buf.length && buf[nullEnd] === 0x00) nullEnd++;
        const pad = nullEnd - end;
        const slotMaxBytes = pad > 1 ? slice.length + pad - 1 : slice.length;
        const memAddr = memBase + start;
        const refs = ptrMap.get(memAddr) ?? [];
        out.push({
          id: `${segName}:0x${start.toString(16)}:${dec.encoding}:exp`,
          segment: segName,
          offset: start,
          memoryOffset: memAddr,
          encoding: dec.encoding,
          english: dec.text,
          portuguese: dec.text,
          spanish: '',
          originalBytesLen: 0,
          ptBytesLen: slice.length,
          slotMaxBytes,
          pointerRefs: refs,
          fromExpandedBank: true,
          kind: dec.encoding === 'mmz' || dec.text.includes(' ') ? 'dialogue' : 'menu',
        });
      }
    }
    i++;
  }
  return out;
}

/**
 * Full structural comparison between the original EN `main` and the PT-BR mod `main`
 * (or patch file inside the mod ZIP). Distinguishes text from pointers/code/fonts.
 */
export async function analyzeMainAgainstMod(
  origFileName: string,
  origBytes: Uint8Array,
  modPkg: ModPackageAnalysis,
  onProgress?: (msg: string) => void,
): Promise<ModDeepAnalysis> {
  const warnings: string[] = [...modPkg.warnings];
  let modBytes: Uint8Array;
  let modFileName = 'main';
  let appliedExefsPatchName: string | null = null;

  if (modPkg.mainEntry?.bytes) {
    modBytes = modPkg.mainEntry.bytes;
    modFileName = modPkg.mainEntry.fileName;
  } else if (modPkg.patchEntries.length > 0 && modPkg.patchEntries[0].bytes) {
    const pEntry = modPkg.patchEntries[0];
    onProgress?.(`Aplicando parche "${pEntry.fileName}" al main original para analizar cambios…`);
    const pBytes = pEntry.bytes!;
    const fmt = detectPatchFormat(pBytes);
    if (!fmt) {
      throw new Error(
        `El parche "${pEntry.fileName}" no está en formato IPS/BPS/UPS/xdelta3 soportado directamente.`,
      );
    }
    const res = applyPatch(origBytes, pBytes);
    modBytes = res.bytes;
    modFileName = `${origFileName} + ${pEntry.fileName}`;
    appliedExefsPatchName = pEntry.fileName;
    warnings.push(...res.warnings);
  } else {
    throw new Error(
      'El mod portugués no contiene un archivo exefs/main ni un parche (.ips/.bps/.ups/.xdelta) aplicable al main original.',
    );
  }

  onProgress?.('Calculando hashes SHA-256 y CRC32 del original y del mod…');
  await yieldTick();
  const [origSha, modSha] = await Promise.all([sha256Hex(origBytes), sha256Hex(modBytes)]);
  const origCrc = crc32(origBytes);
  const modCrc = crc32(modBytes);

  const origHdr = parseNso0Header(origBytes);
  const modHdr = parseNso0Header(modBytes);
  const buildIdMatch =
    origHdr && modHdr ? origHdr.buildIdHex === modHdr.buildIdHex : null;

  if (buildIdMatch === false) {
    warnings.push(
      `El Build ID del original (${origHdr!.shortBuildId}) no coincide con el del mod PT (${modHdr!.shortBuildId}). Verifica que ambos correspondan a la misma versión/actualización del juego.`,
    );
  }

  const segmentStats: ModDeepAnalysis['segmentStats'] = [];
  const entries: ModTextEntry[] = [];
  const hunks: ModHunkSummary[] = [];
  const shiftedHints: ShiftedEncodingHint[] = [];
  let preservedNonTextCount = 0;

  // Decompress segments of both files
  const segPairs: Array<{
    name: 'text' | 'rodata' | 'data' | 'raw';
    orig: Uint8Array;
    mod: Uint8Array;
    origMemBase: number;
    modMemBase: number;
    origComp: boolean;
    modComp: boolean;
  }> = [];

  if (origHdr && modHdr) {
    for (const name of ['text', 'rodata', 'data'] as const) {
      onProgress?.(`Descomprimiendo segmento .${name} (EN y PT)…`);
      await yieldTick();
      const os = origHdr.segments[name];
      const ms = modHdr.segments[name];
      segPairs.push({
        name,
        orig: getSegDecomp(origBytes, os),
        mod: getSegDecomp(modBytes, ms),
        origMemBase: os.memoryOffset,
        modMemBase: ms.memoryOffset,
        origComp: os.compressed,
        modComp: ms.compressed,
      });
    }
  } else {
    segPairs.push({
      name: 'raw',
      orig: origBytes,
      mod: modBytes,
      origMemBase: 0,
      modMemBase: 0,
      origComp: false,
      modComp: false,
    });
  }

  // Build pointer lookup index over MOD .rodata / .data (or raw)
  onProgress?.('Indexando punteros y tablas de referencias del mod PT…');
  await yieldTick();
  const modAddressRanges = segPairs
    .filter((s) => s.mod.length > 0 && (origHdr ? s.name !== 'text' : true))
    .map((s) => ({ min: s.modMemBase, max: s.modMemBase + s.mod.length }));
  const ptrMap = buildPointerMap(
    segPairs
      .filter((s) => s.name !== 'text')
      .map((s) => ({
        name: s.name as 'rodata' | 'data' | 'raw',
        buf: s.mod,
        memBase: s.modMemBase,
      })),
    modAddressRanges,
  );

  for (const sp of segPairs) {
    onProgress?.(`Analizando diferencias estructurales y de texto en .${sp.name}…`);
    await yieldTick();
    const common = Math.min(sp.orig.length, sp.mod.length);
    let changedBytes = 0;
    let textHunks = 0;
    let nonTextHunks = 0;
    const seenStarts = new Set<number>();

    let i = 0;
    while (i < common) {
      if (sp.orig[i] === sp.mod[i]) {
        i++;
        continue;
      }

      // Measure raw diff byte count
      changedBytes++;

      // Code segment (.text) is NEVER blindly overwritten as text — record as preserved structural hunk
      if (sp.name === 'text') {
        const start = i;
        while (i < common && sp.orig[i] !== sp.mod[i]) {
          if (i > start) changedBytes++;
          i++;
        }
        nonTextHunks++;
        preservedNonTextCount++;
        if (hunks.length < 200) {
          hunks.push({
            segment: 'text',
            offset: start,
            length: i - start,
            kind: 'code_or_structural',
            detail: 'Cambio de código ARM64 o datos en .text (se conserva intacto del mod PT).',
          });
        }
        continue;
      }

      // Expand left safely to string boundary (0x00 except {f3}{00}/{f0}{00}, 0xFE, 0xFF)
      let start = i;
      let back = 0;
      while (start > 0 && back < 1024) {
        const pb = sp.orig[start - 1];
        const pm = sp.mod[start - 1];
        const p2b = start >= 2 ? sp.orig[start - 2] : 0;
        const p2m = start >= 2 ? sp.mod[start - 2] : 0;
        const isParamZero =
          (pb === 0 && (p2b === 0xf3 || p2b === 0xf0)) ||
          (pm === 0 && (p2m === 0xf3 || p2m === 0xf0));
        if ((pb === 0 && !isParamZero) || (pm === 0 && !isParamZero)) break;
        if (pb === 0xfe || pb === 0xff || pm === 0xfe || pm === 0xff) break;
        start--;
        back++;
      }

      const scanEnd = (buf: Uint8Array): number => {
        let p = start;
        while (p < buf.length && p - start < 2400) {
          const ch = buf[p];
          if ((ch === 0xf3 || ch === 0xf0) && p + 1 < buf.length) {
            p += 2;
            continue;
          }
          if (ch === 0 || ch === 0xfe || ch === 0xff) break;
          p++;
        }
        return p;
      };

      const endBase = scanEnd(sp.orig);
      const endMod = scanEnd(sp.mod);
      const contentEnd = Math.max(endBase, endMod);
      let nullEnd = contentEnd;
      while (nullEnd < common && sp.orig[nullEnd] === 0 && sp.mod[nullEnd] === 0) nullEnd++;

      // Count remaining changed bytes inside this window
      for (let k = i + 1; k < Math.min(common, contentEnd); k++) {
        if (sp.orig[k] !== sp.mod[k]) changedBytes++;
      }

      if (!seenStarts.has(start) && contentEnd > start) {
        seenStarts.add(start);
        const baseSlice = sp.orig.subarray(start, endBase);
        const modSlice = sp.mod.subarray(start, endMod);

        const decBase = isCleanTextSlice(baseSlice, false);
        const decMod = decBase ? isCleanTextSlice(modSlice, true) : isCleanTextSlice(modSlice, false);

        if (decBase && decMod && decBase.text !== decMod.text) {
          textHunks++;
          const pad = nullEnd - contentEnd;
          const baseSlot = Math.max(baseSlice.length, modSlice.length);
          const slotMaxBytes = pad > 1 ? baseSlot + pad - 1 : baseSlot;
          const memAddr = sp.modMemBase + start;
          const refs = ptrMap.get(memAddr) ?? [];
          const enc: SwitchEncoding =
            decBase.encoding === 'mmz' || decMod.encoding === 'mmz' ? 'mmz' : 'utf8';
          const vis = decMod.text.replace(/\{[0-9a-fA-F]{2}\}/g, '');
          const kind: 'dialogue' | 'menu' =
            enc === 'mmz' || vis.trim().includes(' ') ? 'dialogue' : 'menu';

          entries.push({
            id: `${sp.name}:0x${start.toString(16)}:${enc}`,
            segment: sp.name as 'rodata' | 'data' | 'raw',
            offset: start,
            memoryOffset: memAddr,
            encoding: enc,
            english: decBase.text,
            portuguese: decMod.text,
            spanish: '',
            originalBytesLen: baseSlice.length,
            ptBytesLen: modSlice.length,
            slotMaxBytes,
            pointerRefs: refs,
            fromExpandedBank: false,
            kind,
          });
          if (hunks.length < 200) {
            hunks.push({
              segment: sp.name,
              offset: start,
              length: contentEnd - start,
              kind: kind === 'dialogue' ? 'text_dialogue' : 'text_menu',
              detail: `${enc.toUpperCase()} · ${refs.length} ref(s) de puntero · máx ${slotMaxBytes} B`,
            });
          }
        } else {
          nonTextHunks++;
          preservedNonTextCount++;
          const ptrLike = isLikelyPointerBlock(
            sp.mod.subarray(start, Math.min(sp.mod.length, start + alignTo(contentEnd - start, 4))),
            modAddressRanges,
          );
          if (hunks.length < 200) {
            hunks.push({
              segment: sp.name,
              offset: start,
              length: Math.max(1, contentEnd - start),
              kind: ptrLike ? 'pointer_table' : 'binary_other',
              detail: ptrLike
                ? 'Tabla de punteros / direcciones virtuales (se conserva y actualiza solo si se reubica un texto).'
                : 'Datos no textuales del mod PT (fuente, tabla de anchos o metadatos — se conservan intactos).',
            });
          }
        }
      }

      i = Math.max(i + 1, nullEnd, contentEnd + 1);
    }

    // If the PT mod expanded this segment, scan the appended region for relocated PT text banks!
    if (sp.mod.length > sp.orig.length && sp.name !== 'text') {
      const expandedLen = sp.mod.length - sp.orig.length;
      changedBytes += expandedLen;
      const expandedEntries = scanExpandedBankStrings(
        sp.mod,
        sp.orig.length,
        sp.name as 'rodata' | 'data' | 'raw',
        sp.modMemBase,
        ptrMap,
      );
      if (expandedEntries.length > 0) {
        textHunks += expandedEntries.length;
        entries.push(...expandedEntries);
        hunks.push({
          segment: sp.name,
          offset: sp.orig.length,
          length: expandedLen,
          kind: 'expanded_text',
          detail: `Banco de textos expandido en el mod PT (${expandedEntries.length} cadenas detectadas).`,
        });
      } else {
        nonTextHunks++;
        preservedNonTextCount++;
        hunks.push({
          segment: sp.name,
          offset: sp.orig.length,
          length: expandedLen,
          kind: 'binary_other',
          detail: 'Región expandida del mod PT sin texto plano directo (se conserva intacta).',
        });
      }
    }

    segmentStats.push({
      segment: sp.name,
      origSize: sp.orig.length,
      modSize: sp.mod.length,
      origCompressed: sp.origComp,
      modCompressed: sp.modComp,
      changedBytes,
      textHunks,
      nonTextHunks,
    });
  }

  // If very few text entries found, check automatically for shifted single-byte alphabets
  if (entries.length < 10) {
    onProgress?.('Comprobando si el archivo usa una tabla de caracteres desplazada…');
    await yieldTick();
    for (const sp of segPairs) {
      if (sp.name === 'text') continue;
      const found = tryDetectShiftedKeywords(sp.mod, sp.name);
      shiftedHints.push(...found);
      if (shiftedHints.length > 0) break;
    }
    if (shiftedHints.length > 0) {
      const h = shiftedHints[0];
      warnings.push(
        `Posible tabla de caracteres desplazada detectada en .${h.segment} (desplazamiento ${h.shift >= 0 ? '+' : ''}${h.shift} / 0x${Math.abs(h.shift).toString(16)}, palabra "${h.keyword}" en ${formatOffset(h.offset)}).`,
      );
    } else if (entries.length === 0) {
      warnings.push(
        'No se aislaron textos legibles modificados entre el main original y el mod PT. Es posible que el mod use una tabla de fuentes personalizada, texto comprimido interno o punteros desplazados. Revisa las secciones binarias detectadas antes de generar un parche.',
      );
    }
  }

  const pointerRefCount = entries.reduce((sum, e) => sum + e.pointerRefs.length, 0);

  return {
    origFileName,
    modFileName,
    origSize: origBytes.length,
    modSize: modBytes.length,
    origCrc32: origCrc,
    modCrc32: modCrc,
    origSha256: origSha,
    modSha256: modSha,
    origFormat: origHdr ? 'nso0' : 'raw-bin',
    modFormat: modHdr ? 'nso0' : 'raw-bin',
    origHeader: origHdr,
    modHeader: modHdr,
    buildIdMatch,
    detectedTitleId: modPkg.detectedTitleId,
    appliedExefsPatchName,
    segmentStats,
    entries,
    hunks,
    shiftedHints,
    preservedNonTextCount,
    pointerRefCount,
    warnings,
    structureUnderstood: entries.length > 0,
  };
}

/**
 * Rebuilds the modified Switch `main` starting from a byte-exact copy of the PT mod
 * (preserving 100% of non-language changes), replacing ONLY verified text entries with
 * Spanish (in-place when it fits, or via safe pointer-updated relocation when verified
 * pointers exist). Never overwrites adjacent data.
 */
export async function rebuildModWithSpanish(
  analysis: ModDeepAnalysis,
  modBytes: Uint8Array,
  entries: ModTextEntry[],
  options?: { strictInPlaceOnly?: boolean; onProgress?: (msg: string) => void },
): Promise<ModRebuildResult> {
  const strictInPlaceOnly = Boolean(options?.strictInPlaceOnly);
  const warnings: string[] = [];
  let appliedInPlace = 0;
  let relocatedWithPointers = 0;
  let skippedOverflow = 0;
  let preservedPtUnchanged = 0;
  const relocationArenaAddedBytes: Record<string, number> = {};

  const updatedEntries: ModTextEntry[] = entries.map((e) => ({ ...e, status: 'pending' }));
  const modHdr = parseNso0Header(modBytes);

  // Decompress PT mod segments (we mutate copies, leaving all non-text PT edits intact)
  const segBuffers = new Map<'text' | 'rodata' | 'data' | 'raw', { buf: Uint8Array; memBase: number }>();
  if (modHdr) {
    for (const name of ['text', 'rodata', 'data'] as const) {
      segBuffers.set(name, {
        buf: getSegDecomp(modBytes, modHdr.segments[name]),
        memBase: modHdr.segments[name].memoryOffset,
      });
    }
  } else {
    segBuffers.set('raw', { buf: new Uint8Array(modBytes), memBase: 0 });
  }

  // Relocation arenas per segment (appended safely at 16-byte alignment)
  const arenas = new Map<'rodata' | 'data' | 'raw', { chunks: Uint8Array[]; cursor: number; baseLen: number }>();
  const getArena = (seg: 'rodata' | 'data' | 'raw') => {
    let a = arenas.get(seg);
    if (!a) {
      const baseLen = segBuffers.get(seg)?.buf.length ?? 0;
      const alignedStart = alignTo(baseLen, 16);
      const leadPad = alignedStart - baseLen;
      a = {
        chunks: leadPad > 0 ? [new Uint8Array(leadPad)] : [],
        cursor: alignedStart,
        baseLen,
      };
      arenas.set(seg, a);
    }
    return a;
  };

  const modifiedSegSet = new Set<SwitchSegmentName>();

  for (const e of updatedEntries) {
    if (!e.spanish || e.spanish.trim().length === 0) {
      e.status = 'preserved_pt';
      preservedPtUnchanged++;
      continue;
    }
    if (e.segment === 'text') {
      e.status = 'skipped_overflow';
      skippedOverflow++;
      warnings.push(`Omitido ${e.id}: no se modifican cadenas dentro de .text por seguridad.`);
      continue;
    }

    const segObj = segBuffers.get(e.segment);
    if (!segObj) continue;
    const encoded = encodeSwitchText(e.spanish, e.encoding);

    if (encoded.length <= e.slotMaxBytes && e.offset + e.slotMaxBytes <= segObj.buf.length) {
      // Safe in-place replacement (zero-fills remainder of original slot)
      segObj.buf.set(encoded, e.offset);
      segObj.buf.fill(0x00, e.offset + encoded.length, e.offset + e.slotMaxBytes);
      e.status = 'in_place';
      appliedInPlace++;
      modifiedSegSet.add(e.segment);
      continue;
    }

    // Overflow! Only relocate if we have verified pointer references AND user allows relocation
    if (!strictInPlaceOnly && e.pointerRefs.length > 0) {
      const arena = getArena(e.segment);
      const newOffset = arena.cursor;
      const paddedSize = alignTo(encoded.length + 1, 4); // null-terminated + 4-byte aligned
      const block = new Uint8Array(paddedSize);
      block.set(encoded, 0);
      arena.chunks.push(block);
      arena.cursor += paddedSize;

      const newVirtualAddr = segObj.memBase + newOffset;
      let refsUpdated = 0;
      for (const ref of e.pointerRefs) {
        const refSeg = segBuffers.get(ref.segment);
        if (!refSeg) continue;
        if (ref.width === 32 && ref.offset + 4 <= refSeg.buf.length) {
          writeU32LE(refSeg.buf, ref.offset, newVirtualAddr);
          refsUpdated++;
          modifiedSegSet.add(ref.segment);
        } else if (ref.width === 64 && ref.offset + 8 <= refSeg.buf.length) {
          writeU32LE(refSeg.buf, ref.offset, newVirtualAddr);
          writeU32LE(refSeg.buf, ref.offset + 4, 0);
          refsUpdated++;
          modifiedSegSet.add(ref.segment);
        }
      }

      if (refsUpdated > 0) {
        // Clear old slot cleanly so nothing stale remains
        if (e.offset + e.ptBytesLen <= segObj.buf.length) {
          segObj.buf.fill(0x00, e.offset, e.offset + e.ptBytesLen);
        }
        e.relocatedToOffset = newOffset;
        e.status = 'relocated';
        relocatedWithPointers++;
        modifiedSegSet.add(e.segment);
        continue;
      }
    }

    // Refuse to overwrite adjacent memory — keep PT text safe and report clearly
    e.status = 'skipped_overflow';
    skippedOverflow++;
  }

  // Commit relocation arenas to end of their segments
  for (const [segName, arena] of arenas.entries()) {
    const added = arena.cursor - arena.baseLen;
    if (added <= 0) continue;
    const segObj = segBuffers.get(segName)!;
    const grown = new Uint8Array(arena.cursor);
    grown.set(segObj.buf, 0);
    let pos = arena.baseLen;
    for (const c of arena.chunks) {
      grown.set(c, pos);
      pos += c.length;
    }
    segObj.buf = grown;
    relocationArenaAddedBytes[segName] = added;
    modifiedSegSet.add(segName);
  }

  if (skippedOverflow > 0) {
    warnings.push(
      `${skippedOverflow} traducción(es) excedieron su espacio original y no tenían punteros seguros para reubicar; se mantuvo el texto portugués intacto para evitar dañar datos adyacentes.`,
    );
  }

  // Assemble final file (NSO0 or raw)
  let output: Uint8Array;
  const modifiedSegments = Array.from(modifiedSegSet);

  if (!modHdr) {
    output = segBuffers.get('raw')!.buf;
  } else {
    options?.onProgress?.('Actualizando cabecera NSO0 y hashes SHA-256…');
    await yieldTick();
    const segList: Nso0SegmentHeader[] = [
      modHdr.segments.text,
      modHdr.segments.rodata,
      modHdr.segments.data,
    ];
    const ordered = [...segList].sort((a, b) => a.fileOffset - b.fileOffset);
    const firstOff = Math.max(0x100, ordered[0].fileOffset);
    const prefix = new Uint8Array(modBytes.subarray(0, firstOff));
    let nextFlags = modHdr.flags;

    const payloads: Array<{ seg: Nso0SegmentHeader; data: Uint8Array }> = [];
    for (const seg of ordered) {
      if (!modifiedSegSet.has(seg.name)) {
        payloads.push({ seg, data: getSegRaw(modBytes, seg) });
        continue;
      }
      const decomp = segBuffers.get(seg.name)!.buf;
      const bitIdx = seg.name === 'text' ? 0 : seg.name === 'rodata' ? 1 : 2;
      nextFlags &= ~(1 << bitIdx);
      const digest = await computeSha256(decomp);
      prefix.set(digest, seg.hashOffset);

      // Update decompressedSize in header (critical if relocation arena grew the segment!)
      const headerDecompOff = seg.name === 'text' ? 0x18 : seg.name === 'rodata' ? 0x28 : 0x38;
      writeU32LE(prefix, headerDecompOff, decomp.length);

      payloads.push({ seg, data: decomp });
    }

    const chunks: Uint8Array[] = [prefix];
    let cursor = prefix.length;
    for (const { seg, data } of payloads) {
      const aligned = alignTo(cursor, 0x10);
      if (aligned > cursor) {
        chunks.push(new Uint8Array(aligned - cursor));
        cursor = aligned;
      }
      const offField = seg.name === 'text' ? 0x10 : seg.name === 'rodata' ? 0x20 : 0x30;
      const sizeField = seg.name === 'text' ? 0x60 : seg.name === 'rodata' ? 0x64 : 0x68;
      writeU32LE(prefix, offField, cursor);
      writeU32LE(prefix, sizeField, data.length);
      chunks.push(data);
      cursor += data.length;
    }

    writeU32LE(prefix, 0x0c, nextFlags);
    output = new Uint8Array(cursor);
    let p = 0;
    for (const c of chunks) {
      output.set(c, p);
      p += c.length;
    }
  }

  return {
    modifiedMainBytes: output,
    modifiedMainSha256: await sha256Hex(output),
    modifiedMainCrc32: crc32(output),
    modifiedSegments,
    appliedInPlace,
    relocatedWithPointers,
    skippedOverflow,
    preservedPtUnchanged,
    updatedEntries,
    relocationArenaAddedBytes,
    warnings,
  };
}

/**
 * Generates an xdelta3 (RFC 3284) or BPS patch from original EN `main` -> rebuilt ES `main`,
 * immediately re-applies the patch to original EN `main`, checks SHA-256 byte-for-byte
 * equality, and verifies every translated Spanish entry & relocated pointer reads back cleanly.
 */
export async function buildAndVerifyModPatch(
  origMainBytes: Uint8Array,
  rebuild: ModRebuildResult,
  patchFormat: 'xdelta' | 'bps',
  onProgress?: (msg: string) => void,
): Promise<ModVerificationReport> {
  onProgress?.(`Generando parche ${patchFormat === 'xdelta' ? 'xdelta3 (VCDIFF)' : 'BPS1'}…`);
  await yieldTick();

  const patchBytes =
    patchFormat === 'xdelta'
      ? createVcdiffPatch(origMainBytes, rebuild.modifiedMainBytes, {
          appHeader: 'ForjaROM MMZ3 ES-419',
        })
      : createPatch('bps', origMainBytes, rebuild.modifiedMainBytes, 'ForjaROM MMZ3 ES-419');

  onProgress?.('Verificando parche: re-aplicando al main original y comparando SHA-256…');
  await yieldTick();

  let reconstructed: Uint8Array;
  let roundTripExactMatch = false;
  let mismatchOffset: number | null = null;

  if (patchFormat === 'xdelta') {
    const rt = verifyVcdiffRoundTrip(origMainBytes, rebuild.modifiedMainBytes, patchBytes);
    roundTripExactMatch = rt.ok;
    mismatchOffset = rt.mismatchOffset;
    reconstructed = applyVcdiffPatch(origMainBytes, patchBytes);
  } else {
    const res = applyPatch(origMainBytes, patchBytes);
    reconstructed = res.bytes;
    roundTripExactMatch = reconstructed.length === rebuild.modifiedMainBytes.length;
    if (roundTripExactMatch) {
      for (let i = 0; i < reconstructed.length; i++) {
        if (reconstructed[i] !== rebuild.modifiedMainBytes[i]) {
          roundTripExactMatch = false;
          mismatchOffset = i;
          break;
        }
      }
    } else {
      mismatchOffset = Math.min(reconstructed.length, rebuild.modifiedMainBytes.length);
    }
  }

  const [origSha, reconstructedSha, patchSha] = await Promise.all([
    sha256Hex(origMainBytes),
    sha256Hex(reconstructed),
    sha256Hex(patchBytes),
  ]);

  // Verify every applied/relocated Spanish entry reads back cleanly from reconstructed bytes
  const failedVerifications: string[] = [];
  let verifiedEntriesReadBack = 0;
  let verifiedRelocatedPointers = 0;
  const recHdr = parseNso0Header(reconstructed);
  const segMap = new Map<string, { buf: Uint8Array; memBase: number }>();
  if (recHdr) {
    for (const name of ['text', 'rodata', 'data'] as const) {
      segMap.set(name, { buf: getSegDecomp(reconstructed, recHdr.segments[name]), memBase: recHdr.segments[name].memoryOffset });
    }
  } else {
    segMap.set('raw', { buf: reconstructed, memBase: 0 });
  }

  for (const e of rebuild.updatedEntries) {
    if (e.status !== 'in_place' && e.status !== 'relocated') continue;
    const segObj = segMap.get(e.segment);
    if (!segObj) {
      failedVerifications.push(`${e.id}: segmento ausente en archivo reconstruido.`);
      continue;
    }
    const readOffset = e.status === 'relocated' && e.relocatedToOffset !== undefined ? e.relocatedToOffset : e.offset;
    const expected = encodeSwitchText(e.spanish, e.encoding);
    const actual = segObj.buf.subarray(readOffset, readOffset + expected.length);
    let matches = actual.length === expected.length;
    if (matches) {
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) {
          matches = false;
          break;
        }
      }
    }
    if (!matches) {
      failedVerifications.push(`${e.id}: el texto español leído no coincide en ${formatOffset(readOffset)}.`);
      continue;
    }
    verifiedEntriesReadBack++;

    if (e.status === 'relocated' && e.relocatedToOffset !== undefined) {
      const expectedAddr = segObj.memBase + e.relocatedToOffset;
      let ptrsOk = true;
      for (const ref of e.pointerRefs) {
        const refSeg = segMap.get(ref.segment);
        if (!refSeg || readU32LE(refSeg.buf, ref.offset) !== expectedAddr) {
          ptrsOk = false;
          failedVerifications.push(`${e.id}: puntero en .${ref.segment}@${formatOffset(ref.offset)} no apunta a ${formatOffset(expectedAddr)}.`);
        }
      }
      if (ptrsOk) verifiedRelocatedPointers += e.pointerRefs.length;
    }
  }

  const reportLines = [
    '=== INFORME DE VERIFICACIÓN — FORJAROM MMZ3 PT → ES ===',
    `Formato de parche:     ${patchFormat === 'xdelta' ? 'xdelta3 (RFC 3284 VCDIFF)' : 'BPS1'}`,
    `Tamaño del parche:     ${patchBytes.length.toLocaleString('es-ES')} bytes`,
    `SHA-256 original (EN): ${origSha}`,
    `SHA-256 esperado (ES): ${rebuild.modifiedMainSha256}`,
    `SHA-256 reconstruido:  ${reconstructedSha}`,
    `SHA-256 del parche:    ${patchSha}`,
    `Reconstrucción exacta: ${roundTripExactMatch ? 'SÍ (byte a byte idéntico)' : `NO (primera diferencia en ${mismatchOffset})`}`,
    `Segmentos modificados: ${rebuild.modifiedSegments.join(', ') || 'ninguno'}`,
    `Textos en su sitio:    ${rebuild.appliedInPlace}`,
    `Textos reubicados:     ${rebuild.relocatedWithPointers} (${verifiedRelocatedPointers} punteros verificados)`,
    `Omitidos (exceso):     ${rebuild.skippedOverflow}`,
    `Conservados en PT:     ${rebuild.preservedPtUnchanged}`,
    `Lecturas verificadas:  ${verifiedEntriesReadBack}`,
    `Errores detectados:    ${failedVerifications.length}`,
  ];
  if (failedVerifications.length > 0) {
    reportLines.push('', 'DETALLE DE ERRORES:', ...failedVerifications.map((x) => `- ${x}`));
  }

  return {
    patchFormat,
    patchBytes,
    patchSha256: patchSha,
    patchCrc32: crc32(patchBytes),
    origSha256: origSha,
    expectedModSha256: rebuild.modifiedMainSha256,
    reconstructedSha256: reconstructedSha,
    roundTripExactMatch,
    mismatchOffset,
    verifiedEntriesReadBack,
    verifiedRelocatedPointers,
    failedVerifications,
    reportText: reportLines.join('\n'),
  };
}

/**
 * Generates a realistic synthetic pair (EN NSO0 `main` + PT-BR mod `.zip`) with
 * MMZ3 control-coded dialogues, a real pointer table in `.data`, AND a non-language
 * binary font-width tweak in `.data` so users can test all 8 pipeline stages immediately.
 */
export async function createSampleMmz3ModPackage(): Promise<{
  origMainBytes: Uint8Array;
  origMainName: string;
  modZipFile: File;
}> {
  const buildNso = async (rodata: Uint8Array, data: Uint8Array, buildIdByte: number) => {
    const textRaw = new Uint8Array([0xc0, 0x03, 0x5f, 0xd6, 0x1f, 0x20, 0x03, 0xd5]);
    const tc = compressLz4Literals(textRaw);
    const rc = compressLz4Literals(rodata);
    const dc = compressLz4Literals(data);
    const [th, rh, dh] = await Promise.all([
      computeSha256(textRaw),
      computeSha256(rodata),
      computeSha256(data),
    ]);
    const to = 0x100;
    const ro = alignTo(to + tc.length, 0x10);
    const doff = alignTo(ro + rc.length, 0x10);
    const out = new Uint8Array(doff + dc.length);
    out.set(new TextEncoder().encode('NSO0'), 0);
    writeU32LE(out, 0x0c, 0x3f);
    writeU32LE(out, 0x10, to);
    writeU32LE(out, 0x14, 0x00000);
    writeU32LE(out, 0x18, textRaw.length);
    writeU32LE(out, 0x20, ro);
    writeU32LE(out, 0x24, 0x10000);
    writeU32LE(out, 0x28, rodata.length);
    writeU32LE(out, 0x30, doff);
    writeU32LE(out, 0x34, 0x20000);
    writeU32LE(out, 0x38, data.length);
    out.set([0x01, 0x00, 0x25, 0xc0, 0x0d, 0x41, 0x00, buildIdByte], 0x40);
    writeU32LE(out, 0x60, tc.length);
    writeU32LE(out, 0x64, rc.length);
    writeU32LE(out, 0x68, dc.length);
    out.set(th, 0xa0);
    out.set(rh, 0xc0);
    out.set(dh, 0xe0);
    out.set(tc, to);
    out.set(rc, ro);
    out.set(dc, doff);
    return out;
  };

  const makeSlot = (bytes: number[], size: number) => {
    const out = new Uint8Array(size);
    out.set(bytes.slice(0, size), 0);
    return out;
  };

  const enc = (s: string) => Array.from(new TextEncoder().encode(s));
  const en1 = makeSlot([0xf3, 0x04, ...enc('Ciel,\nI'), 0xd0, ...enc('ll need help\nwith the trailer.')], 48);
  const pt1 = makeSlot([0xf3, 0x04, ...enc('Ciel,\nvou precisar de\najuda com o trailer.')], 48);

  const en2 = makeSlot([...enc('CIEL'), 0xf0, 0x04, ...enc('Danger'), 0xfd, ...enc('CIEL'), 0xf0, 0x04, ...enc('ahead!')], 32);
  const pt2 = makeSlot([...enc('CIEL'), 0xf0, 0x04, ...enc('Perigo'), 0xfd, ...enc('CIEL'), 0xf0, 0x04, ...enc('adiante')], 32);

  const en3 = makeSlot([0xf2, ...enc('Disposal'), 0xf1, 0x20, 0xf2, ...enc('Center'), 0xf1], 24);
  const pt3 = makeSlot([0xf2, ...enc('Centro'), 0xf1, 0x20, 0xf2, ...enc('de'), 0xf1, 0x20, 0xf2, ...enc('Lixo'), 0xf1], 24);

  const origRo = new Uint8Array(en1.length + en2.length + en3.length);
  origRo.set(en1, 0);
  origRo.set(en2, en1.length);
  origRo.set(en3, en1.length + en2.length);

  const modRo = new Uint8Array(pt1.length + pt2.length + pt3.length);
  modRo.set(pt1, 0);
  modRo.set(pt2, pt1.length);
  modRo.set(pt3, pt1.length + pt2.length);

  // .data holds a real 32-bit pointer table pointing to the 3 strings in .rodata (0x10000 base)
  // plus a fake non-language font-width table at offset 0x10 that MUST stay preserved from the PT mod!
  const origData = new Uint8Array(32);
  writeU32LE(origData, 0, 0x10000 + 0);
  writeU32LE(origData, 4, 0x10000 + en1.length);
  writeU32LE(origData, 8, 0x10000 + en1.length + en2.length);
  origData.set([0x06, 0x06, 0x06, 0x06, 0x08, 0x08, 0x08, 0x08], 16); // font width table EN

  const modData = new Uint8Array(origData);
  modData.set([0x05, 0x06, 0x05, 0x07, 0x07, 0x08, 0x07, 0x08], 16); // font width table tweaked by PT mod

  const origMainBytes = await buildNso(origRo, origData, 0x33);
  const modMainBytes = await buildNso(modRo, modData, 0x33);

  const zip = new JSZip();
  zip.file('atmosphere/contents/010025C00D410000/exefs/main', modMainBytes);
  zip.file('LEEME_PT.txt', 'Tradução PT-BR de exemplo para Mega Man Zero 3 (Switch).\n');
  const zipArr = await zip.generateAsync({ type: 'uint8array' });
  const copyBuf = new ArrayBuffer(zipArr.byteLength);
  new Uint8Array(copyBuf).set(zipArr);
  const modZipFile = new File([copyBuf], 'MMZ3_Mod_PT_Ejemplo.zip', {
    type: 'application/zip',
  });

  return { origMainBytes, origMainName: 'main', modZipFile };
}

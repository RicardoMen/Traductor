/**
 * RFC 3284 (VCDIFF / xdelta3) decoder for Nintendo DS and modern ROM patches.
 * Supports standard VCDIFF streams without secondary compressors (DJW/FGK/LZMA).
 */

interface Instruction {
  type: number; // 0 = NOOP, 1 = ADD, 2 = RUN, 3 = COPY
  size: number;
  mode: number;
}

type CodeEntry = [Instruction, Instruction];

const VCD_SECOND = 0x01;
const VCD_CODETABLE = 0x02;
const VCD_APPHEADER = 0x04;

const VCD_SOURCE = 0x01;
const VCD_TARGET = 0x02;
const VCD_ADLER32 = 0x04;

const VCD_DATACOMP = 0x01;
const VCD_INSTCOMP = 0x02;
const VCD_ADDRCOMP = 0x04;

const NOOP = 0;
const ADD = 1;
const RUN = 2;
const COPY = 3;

// Standard RFC 3284 default code table (256 entries)
function buildDefaultCodeTable(): CodeEntry[] {
  const table: CodeEntry[] = new Array(256);
  const inst = (type: number, size: number, mode: number): Instruction => ({ type, size, mode });
  const noop = inst(NOOP, 0, 0);

  let idx = 0;
  // 0: RUN 0
  table[idx++] = [inst(RUN, 0, 0), noop];
  // 1..18: ADD 0..17
  for (let s = 0; s <= 17; s++) {
    table[idx++] = [inst(ADD, s, 0), noop];
  }
  // 19..162: COPY size 0, 4..18 for modes 0..8
  for (let m = 0; m < 9; m++) {
    table[idx++] = [inst(COPY, 0, m), noop];
    for (let s = 4; s <= 18; s++) {
      table[idx++] = [inst(COPY, s, m), noop];
    }
  }
  // 163..234: ADD 1..4 + COPY 4..6 for modes 0..5
  for (let m = 0; m < 6; m++) {
    for (let a = 1; a <= 4; a++) {
      for (let c = 4; c <= 6; c++) {
        table[idx++] = [inst(ADD, a, 0), inst(COPY, c, m)];
      }
    }
  }
  // 235..246: ADD 1..4 + COPY 4 for modes 6..8
  for (let m = 6; m < 9; m++) {
    for (let a = 1; a <= 4; a++) {
      table[idx++] = [inst(ADD, a, 0), inst(COPY, 4, m)];
    }
  }
  // 247..255: COPY 4 (modes 0..8) + ADD 1
  for (let m = 0; m < 9; m++) {
    table[idx++] = [inst(COPY, 4, m), inst(ADD, 1, 0)];
  }
  return table;
}

const DEFAULT_CODE_TABLE = buildDefaultCodeTable();

class AddressCache {
  private near: number[];
  private nearSize: number;
  private nextSlot = 0;
  private same: number[];
  private sameSize: number;

  constructor(nearSize = 4, sameSize = 3) {
    this.nearSize = nearSize;
    this.sameSize = sameSize;
    this.near = new Array(nearSize).fill(0);
    this.same = new Array(sameSize * 256).fill(0);
  }

  reset(): void {
    this.nextSlot = 0;
    this.near.fill(0);
    this.same.fill(0);
  }

  private update(addr: number): void {
    if (this.nearSize > 0) {
      this.near[this.nextSlot] = addr;
      this.nextSlot = (this.nextSlot + 1) % this.nearSize;
    }
    if (this.sameSize > 0) {
      this.same[addr % (this.sameSize * 256)] = addr;
    }
  }

  decode(
    mode: number,
    here: number,
    readVarint: () => number,
    readByte: () => number,
  ): number {
    let addr: number;
    if (mode === 0) {
      // VCD_SELF
      addr = readVarint();
    } else if (mode === 1) {
      // VCD_HERE
      addr = here - readVarint();
    } else if (mode >= 2 && mode < 2 + this.nearSize) {
      addr = this.near[mode - 2] + readVarint();
    } else {
      const m = mode - (2 + this.nearSize);
      addr = this.same[m * 256 + readByte()];
    }
    this.update(addr);
    return addr;
  }
}

export function isVcdiffMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0xd6 &&
    bytes[1] === 0xc3 &&
    bytes[2] === 0xc4 &&
    bytes[3] === 0x00
  );
}

export function applyVcdiffPatch(source: Uint8Array, patch: Uint8Array): Uint8Array {
  if (!isVcdiffMagic(patch)) {
    throw new Error('Cabecera xdelta/VCDIFF inválida (se esperaba D6 C3 C4 00).');
  }

  let pos = 4;
  const readByteAt = (idxRef: { p: number }, limit = patch.length): number => {
    if (idxRef.p >= limit) {
      throw new Error('Archivo xdelta/VCDIFF incompleto.');
    }
    return patch[idxRef.p++];
  };

  const readVarintAt = (idxRef: { p: number }, limit = patch.length): number => {
    let val = 0;
    while (true) {
      const b = readByteAt(idxRef, limit);
      val = val * 128 + (b & 0x7f);
      if ((b & 0x80) === 0) return val;
    }
  };

  const cursor = { p: pos };
  const hdrIndicator = readByteAt(cursor);

  if ((hdrIndicator & VCD_SECOND) !== 0) {
    const compId = readByteAt(cursor);
    const compNames: Record<number, string> = {
      1: 'DJW',
      2: 'LZMA',
      16: 'FGK',
    };
    const label = compNames[compId] ?? `ID ${compId}`;
    throw new Error(
      `Este parche .xdelta usa compresión secundaria (${label}). Aplícalo primero con Delta Patcher o xdelta3 y carga la ROM .nds resultante en el Traductor NDS.`,
    );
  }

  if ((hdrIndicator & VCD_CODETABLE) !== 0) {
    throw new Error(
      'Este parche .xdelta usa una tabla de códigos personalizada no soportada. Aplícalo con Delta Patcher y carga la ROM .nds resultante.',
    );
  }

  if ((hdrIndicator & VCD_APPHEADER) !== 0) {
    const appHeaderLen = readVarintAt(cursor);
    cursor.p += appHeaderLen;
  }

  const outChunks: Uint8Array[] = [];
  let totalTargetLen = 0;
  const cache = new AddressCache(4, 3);

  // Track cumulative target for VCD_TARGET windows across chunks if needed
  const getTargetSlice = (addr: number, length: number): Uint8Array => {
    const result = new Uint8Array(length);
    let copied = 0;
    let remainingStart = addr;
    for (const chunk of outChunks) {
      if (remainingStart >= chunk.length) {
        remainingStart -= chunk.length;
        continue;
      }
      const take = Math.min(length - copied, chunk.length - remainingStart);
      result.set(chunk.subarray(remainingStart, remainingStart + take), copied);
      copied += take;
      remainingStart = 0;
      if (copied >= length) break;
    }
    return result;
  };

  while (cursor.p < patch.length) {
    const winIndicator = readByteAt(cursor);
    const hasSource = (winIndicator & VCD_SOURCE) !== 0;
    const hasTarget = (winIndicator & VCD_TARGET) !== 0;
    const hasAdler = (winIndicator & VCD_ADLER32) !== 0;

    let copyWinLen = 0;
    let copyWinPos = 0;
    if (hasSource || hasTarget) {
      copyWinLen = readVarintAt(cursor);
      copyWinPos = readVarintAt(cursor);
    }

    const deltaEncLen = readVarintAt(cursor);
    const deltaStart = cursor.p;
    const deltaEnd = deltaStart + deltaEncLen;
    if (deltaEnd > patch.length) {
      throw new Error('Ventana delta xdelta truncada.');
    }

    const targetWinLen = readVarintAt(cursor, deltaEnd);
    const deltaIndicator = readByteAt(cursor, deltaEnd);
    if (
      (deltaIndicator & (VCD_DATACOMP | VCD_INSTCOMP | VCD_ADDRCOMP)) !== 0
    ) {
      throw new Error(
        'Esta ventana .xdelta usa compresión secundaria interna. Aplícalo con Delta Patcher o xdelta3 y carga la ROM .nds resultante.',
      );
    }

    const dataLen = readVarintAt(cursor, deltaEnd);
    const instLen = readVarintAt(cursor, deltaEnd);
    const addrLen = readVarintAt(cursor, deltaEnd);

    if (hasAdler) {
      cursor.p += 4;
    }

    const dataStart = cursor.p;
    const instStart = dataStart + dataLen;
    const addrStart = instStart + instLen;
    if (addrStart + addrLen > deltaEnd) {
      throw new Error('Secciones internas de ventana xdelta inválidas.');
    }

    const dataCursor = { p: dataStart };
    const instCursor = { p: instStart };
    const addrCursor = { p: addrStart };

    const targetWin = new Uint8Array(targetWinLen);
    let outPos = 0;
    cache.reset();

    const copySrcBytes = hasSource
      ? source.subarray(copyWinPos, copyWinPos + copyWinLen)
      : hasTarget
        ? getTargetSlice(copyWinPos, copyWinLen)
        : new Uint8Array(0);

    const execInst = (op: Instruction): void => {
      if (op.type === NOOP) return;
      const size = op.size === 0 ? readVarintAt(instCursor, instStart + instLen) : op.size;
      if (outPos + size > targetWinLen) {
        throw new Error('Instrucción xdelta escribe fuera de la ventana destino.');
      }

      if (op.type === ADD) {
        targetWin.set(patch.subarray(dataCursor.p, dataCursor.p + size), outPos);
        dataCursor.p += size;
        outPos += size;
      } else if (op.type === RUN) {
        const b = readByteAt(dataCursor, dataStart + dataLen);
        targetWin.fill(b, outPos, outPos + size);
        outPos += size;
      } else if (op.type === COPY) {
        const addr = cache.decode(
          op.mode,
          copyWinLen + outPos,
          () => readVarintAt(addrCursor, addrStart + addrLen),
          () => readByteAt(addrCursor, addrStart + addrLen),
        );
        for (let i = 0; i < size; i++) {
          const srcIdx = addr + i;
          if (srcIdx < copyWinLen) {
            targetWin[outPos++] = copySrcBytes[srcIdx];
          } else {
            targetWin[outPos++] = targetWin[srcIdx - copyWinLen];
          }
        }
      }
    };

    while (instCursor.p < instStart + instLen) {
      const code = readByteAt(instCursor, instStart + instLen);
      const [first, second] = DEFAULT_CODE_TABLE[code];
      execInst(first);
      execInst(second);
    }

    outChunks.push(targetWin);
    totalTargetLen += targetWin.length;
    cursor.p = deltaEnd;
  }

  const finalOut = new Uint8Array(totalTargetLen);
  let writeAt = 0;
  for (const chunk of outChunks) {
    finalOut.set(chunk, writeAt);
    writeAt += chunk.length;
  }
  return finalOut;
}

function writeVarint(out: number[], value: number): void {
  let v = value >>> 0;
  // Build big-endian base-128 bytes
  const tmp: number[] = [v & 0x7f];
  v = Math.floor(v / 128);
  while (v > 0) {
    tmp.push(0x80 | (v & 0x7f));
    v = Math.floor(v / 128);
  }
  for (let i = tmp.length - 1; i >= 0; i--) {
    out.push(tmp[i]);
  }
}

function hashChunk16(buf: Uint8Array, pos: number): number {
  let h = 2166136261 >>> 0;
  for (let k = 0; k < 16; k++) {
    h ^= buf[pos + k];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function findBestSourceWindowStart(
  source: Uint8Array,
  target: Uint8Array,
  tStart: number,
  winLen: number,
  coarseIndex: Map<number, number>,
): number {
  // Fast path: check identical offset first (covers unmodified .text and aligned blocks)
  const sampleLen = Math.min(32, winLen);
  if (tStart + sampleLen <= source.length) {
    let exact = true;
    for (let k = 0; k < sampleLen; k++) {
      if (source[tStart + k] !== target[tStart + k]) {
        exact = false;
        break;
      }
    }
    if (exact) return tStart;
  }

  // Fallback: probe up to 8 offsets inside the target window to locate shifted NSO0 segments
  const probes = Math.min(8, Math.max(1, Math.floor(winLen / 16384)));
  const stride = Math.max(16384, Math.floor(winLen / probes));
  for (let p = 0; p < winLen - 16; p += stride) {
    const h = hashChunk16(target, tStart + p);
    const srcPos = coarseIndex.get(h);
    if (srcPos !== undefined) {
      let ok = true;
      for (let k = 0; k < 16; k++) {
        if (source[srcPos + k] !== target[tStart + p + k]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return Math.max(0, srcPos - p);
      }
    }
  }

  return Math.min(Math.max(0, tStart), Math.max(0, source.length - winLen));
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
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

/**
 * Generates a standard RFC 3284 (VCDIFF / xdelta3) binary patch using default
 * code table, VCD_SELF copy mode, and shift-aware 2 MB source windows.
 * Compatible with xdelta3, Delta Patcher, UniPatcher, and applyVcdiffPatch.
 */
export function createVcdiffPatch(
  source: Uint8Array,
  target: Uint8Array,
  options?: { windowSize?: number; appHeader?: string },
): Uint8Array {
  const windowSize = options?.windowSize ?? 2 * 1024 * 1024;
  const chunks: Uint8Array[] = [];

  // VCDIFF Header
  const header: number[] = [0xd6, 0xc3, 0xc4, 0x00];
  if (options?.appHeader) {
    const appBytes = new TextEncoder().encode(options.appHeader);
    header.push(VCD_APPHEADER);
    writeVarint(header, appBytes.length);
    for (let i = 0; i < appBytes.length; i++) header.push(appBytes[i]);
  } else {
    header.push(0x00);
  }
  chunks.push(new Uint8Array(header));

  // Build coarse anchor index (every 256 bytes, capped at ~262k entries) for shifted segments
  const coarseIndex = new Map<number, number>();
  const indexStep = source.length > 32 * 1024 * 1024 ? 1024 : 256;
  for (let sp = 0; sp + 16 <= source.length; sp += indexStep) {
    const h = hashChunk16(source, sp);
    if (!coarseIndex.has(h)) coarseIndex.set(h, sp);
  }

  for (let tStart = 0; tStart < target.length || target.length === 0; tStart += windowSize) {
    const tEnd = Math.min(target.length, tStart + windowSize);
    const tLen = tEnd - tStart;

    const data: number[] = [];
    const inst: number[] = [];
    const addr: number[] = [];

    const emitAdd = (start: number, length: number): void => {
      if (length <= 0) return;
      if (length <= 17) {
        inst.push(1 + length); // Default table: 2..18 = ADD size 1..17
      } else {
        inst.push(1); // ADD size=0 + varint
        writeVarint(inst, length);
      }
      for (let k = 0; k < length; k++) data.push(target[start + k]);
    };

    const emitRun = (byteVal: number, length: number): void => {
      inst.push(0); // RUN size=0 + varint
      writeVarint(inst, length);
      data.push(byteVal);
    };

    const emitCopy = (srcRelPos: number, length: number): void => {
      if (length >= 4 && length <= 18) {
        inst.push(19 + (length - 3)); // Default table: 20..34 = COPY mode 0 size 4..18
      } else {
        inst.push(19); // COPY mode 0 size=0 + varint
        writeVarint(inst, length);
      }
      writeVarint(addr, srcRelPos);
    };

    const useSource = source.length >= 16 && tLen > 0;
    let srcWinStart = 0;
    let srcWinLen = 0;

    if (useSource) {
      srcWinStart = findBestSourceWindowStart(source, target, tStart, tLen, coarseIndex);
      // Include generous tail margin so minor insertions/expansions still match via COPY
      srcWinLen = Math.min(source.length - srcWinStart, tLen + 0x10000);
      if (srcWinLen <= 0) {
        srcWinStart = 0;
        srcWinLen = 0;
      }
    }

    if (srcWinLen > 0) {
      // Build 16-byte hash lookup inside this source window for fast resync after edits
      const localStep = 16;
      const localMap = new Map<number, number>();
      for (let sp = 0; sp + 16 <= srcWinLen; sp += localStep) {
        const h = hashChunk16(source, srcWinStart + sp);
        if (!localMap.has(h)) localMap.set(h, sp);
      }

      let cur = 0;
      let pendingAddStart = -1;
      let lastSrcDelta = 0; // tracks expected alignment (srcRel = cur + lastSrcDelta)

      const flushPendingAdd = (endRel: number): void => {
        if (pendingAddStart >= 0) {
          emitAdd(tStart + pendingAddStart, endRel - pendingAddStart);
          pendingAddStart = -1;
        }
      };

      while (cur < tLen) {
        // 1. Check direct aligned match first (O(1) per byte, huge single COPY on unchanged text)
        const expectedSrc = cur + lastSrcDelta;
        let matchSrc = -1;
        let matchLen = 0;

        if (expectedSrc >= 0 && expectedSrc + 8 <= srcWinLen) {
          let m = 0;
          while (
            cur + m < tLen &&
            expectedSrc + m < srcWinLen &&
            target[tStart + cur + m] === source[srcWinStart + expectedSrc + m]
          ) {
            m++;
          }
          if (m >= 8) {
            matchSrc = expectedSrc;
            matchLen = m;
          }
        }

        // 2. Otherwise check local hash index to resync after shifted bytes/insertions
        if (matchLen === 0 && cur + 16 <= tLen) {
          const h = hashChunk16(target, tStart + cur);
          const cand = localMap.get(h);
          if (cand !== undefined) {
            let m = 0;
            while (
              cur + m < tLen &&
              cand + m < srcWinLen &&
              target[tStart + cur + m] === source[srcWinStart + cand + m]
            ) {
              m++;
            }
            if (m >= 16) {
              matchSrc = cand;
              matchLen = m;
              lastSrcDelta = cand - cur;
            }
          }
        }

        if (matchLen >= 8) {
          flushPendingAdd(cur);
          emitCopy(matchSrc, matchLen);
          cur += matchLen;
          continue;
        }

        // 3. Check RLE RUN of identical bytes (saves space on zero-padded arenas)
        const byteVal = target[tStart + cur];
        let runLen = 1;
        while (cur + runLen < tLen && target[tStart + cur + runLen] === byteVal) {
          runLen++;
        }
        if (runLen >= 16) {
          flushPendingAdd(cur);
          emitRun(byteVal, runLen);
          cur += runLen;
          continue;
        }

        if (pendingAddStart < 0) pendingAddStart = cur;
        cur++;
      }
      flushPendingAdd(tLen);
    } else if (tLen > 0) {
      let cur = 0;
      let pendingStart = -1;
      while (cur < tLen) {
        const b = target[tStart + cur];
        let runLen = 1;
        while (cur + runLen < tLen && target[tStart + cur + runLen] === b) runLen++;
        if (runLen >= 16) {
          if (pendingStart >= 0) {
            emitAdd(tStart + pendingStart, cur - pendingStart);
            pendingStart = -1;
          }
          emitRun(b, runLen);
          cur += runLen;
        } else {
          if (pendingStart < 0) pendingStart = cur;
          cur++;
        }
      }
      if (pendingStart >= 0) emitAdd(tStart + pendingStart, tLen - pendingStart);
    }

    const winHead: number[] = [];
    if (srcWinLen > 0) {
      winHead.push(VCD_SOURCE);
      writeVarint(winHead, srcWinLen);
      writeVarint(winHead, srcWinStart);
    } else {
      winHead.push(0x00);
    }

    const deltaHead: number[] = [];
    writeVarint(deltaHead, tLen);
    deltaHead.push(0x00); // deltaIndicator: no secondary compression
    writeVarint(deltaHead, data.length);
    writeVarint(deltaHead, inst.length);
    writeVarint(deltaHead, addr.length);

    const deltaLen = deltaHead.length + data.length + inst.length + addr.length;
    writeVarint(winHead, deltaLen);

    chunks.push(
      new Uint8Array(winHead),
      new Uint8Array(deltaHead),
      new Uint8Array(data),
      new Uint8Array(inst),
      new Uint8Array(addr),
    );

    if (target.length === 0) break;
  }

  return concatChunks(chunks);
}

/**
 * Verifies a generated VCDIFF/xdelta3 patch by re-applying it to source and
 * checking exact byte-for-byte equality against expected target.
 */
export function verifyVcdiffRoundTrip(
  source: Uint8Array,
  target: Uint8Array,
  patch: Uint8Array,
): { ok: boolean; mismatchOffset: number | null; reconstructedLength: number } {
  const reconstructed = applyVcdiffPatch(source, patch);
  if (reconstructed.length !== target.length) {
    return { ok: false, mismatchOffset: Math.min(reconstructed.length, target.length), reconstructedLength: reconstructed.length };
  }
  for (let i = 0; i < target.length; i++) {
    if (reconstructed[i] !== target[i]) {
      return { ok: false, mismatchOffset: i, reconstructedLength: reconstructed.length };
    }
  }
  return { ok: true, mismatchOffset: null, reconstructedLength: reconstructed.length };
}


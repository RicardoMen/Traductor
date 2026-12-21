import { useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  Download,
  RotateCcw,
  Search,
  Send,
} from 'lucide-react';
import {
  crc32,
  crc32Hex,
  downloadBytes,
  formatByteHex,
  formatOffset,
  replaceExtension,
  toAsciiChar,
} from '../lib/checksums';
import {
  createPatch,
  type LoadedFile,
  type PatchFormat,
} from '../lib/patchFormats';
import { FileDropZone } from './FileDropZone';

interface HexEditorViewProps {
  sourceFile: LoadedFile | null;
  onSetSourceFile: (file: LoadedFile | null) => void;
  onLoadSample: () => void;
  onSendModifiedToCreate: (original: LoadedFile, modified: LoadedFile) => void;
}

const BYTES_PER_ROW = 16;
const ROWS_PER_PAGE = 16;
const BYTES_PER_PAGE = BYTES_PER_ROW * ROWS_PER_PAGE;

export function HexEditorView({
  sourceFile,
  onSetSourceFile,
  onLoadSample,
  onSendModifiedToCreate,
}: HexEditorViewProps) {
  const [edits, setEdits] = useState<Map<number, number>>(() => new Map());
  const [page, setPage] = useState(0);
  const [selectedOffset, setSelectedOffset] = useState<number | null>(0);
  const [jumpInput, setJumpInput] = useState('');
  const [searchMode, setSearchMode] = useState<'ascii' | 'hex'>('ascii');
  const [searchInput, setSearchInput] = useState('');
  const [searchStatus, setSearchStatus] = useState<string | null>(null);
  const [matchRange, setMatchRange] = useState<{ start: number; length: number } | null>(null);
  const [byteHexInput, setByteHexInput] = useState('');
  const [asciiWriteInput, setAsciiWriteInput] = useState('');
  const [exportFormat, setExportFormat] = useState<PatchFormat>('bps');
  const [copied, setCopied] = useState(false);

  const resetEditsForFile = (file: LoadedFile | null) => {
    setEdits(new Map());
    setPage(0);
    setSelectedOffset(file && file.bytes.length > 0 ? 0 : null);
    setMatchRange(null);
    setSearchStatus(null);
    setByteHexInput(file && file.bytes.length > 0 ? formatByteHex(file.bytes[0]) : '');
    setAsciiWriteInput('');
  };

  const totalPages = sourceFile
    ? Math.max(1, Math.ceil(sourceFile.bytes.length / BYTES_PER_PAGE))
    : 1;

  const getByte = (offset: number): number => {
    if (!sourceFile) return 0;
    const edited = edits.get(offset);
    return edited !== undefined ? edited : sourceFile.bytes[offset];
  };

  const buildModifiedBytes = (): Uint8Array | null => {
    if (!sourceFile) return null;
    const next = new Uint8Array(sourceFile.bytes);
    edits.forEach((value, offset) => {
      if (offset < next.length) next[offset] = value;
    });
    return next;
  };

  const sortedEdits = useMemo(() => {
    return Array.from(edits.entries()).sort((a, b) => a[0] - b[0]);
  }, [edits]);

  const handleSelectOffset = (offset: number) => {
    if (!sourceFile || offset < 0 || offset >= sourceFile.bytes.length) return;
    setSelectedOffset(offset);
    setByteHexInput(formatByteHex(getByte(offset)));
    setPage(Math.floor(offset / BYTES_PER_PAGE));
  };

  const handleApplyByte = (offset: number, value: number) => {
    if (!sourceFile) return;
    const clamped = value & 0xff;
    setEdits((prev) => {
      const next = new Map(prev);
      if (clamped === sourceFile.bytes[offset]) {
        next.delete(offset);
      } else {
        next.set(offset, clamped);
      }
      return next;
    });
    setByteHexInput(formatByteHex(clamped));
  };

  const handleByteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedOffset === null || !sourceFile) return;
    const cleaned = byteHexInput.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{1,2}$/.test(cleaned)) return;
    const parsed = parseInt(cleaned, 16);
    handleApplyByte(selectedOffset, parsed);
    if (selectedOffset + 1 < sourceFile.bytes.length) {
      handleSelectOffset(selectedOffset + 1);
    }
  };

  const handleWriteAsciiAtCursor = (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedOffset === null || !sourceFile || !asciiWriteInput) return;
    const encoded = new TextEncoder().encode(asciiWriteInput);
    setEdits((prev) => {
      const next = new Map(prev);
      for (let i = 0; i < encoded.length; i++) {
        const targetOffset = selectedOffset + i;
        if (targetOffset >= sourceFile.bytes.length) break;
        if (encoded[i] === sourceFile.bytes[targetOffset]) {
          next.delete(targetOffset);
        } else {
          next.set(targetOffset, encoded[i]);
        }
      }
      return next;
    });
    setAsciiWriteInput('');
    const nextCursor = Math.min(sourceFile.bytes.length - 1, selectedOffset + encoded.length);
    const updatedByte =
      nextCursor >= selectedOffset && nextCursor < selectedOffset + encoded.length
        ? encoded[nextCursor - selectedOffset]
        : (edits.get(nextCursor) ?? sourceFile.bytes[nextCursor]);
    setSelectedOffset(nextCursor);
    setPage(Math.floor(nextCursor / BYTES_PER_PAGE));
    setByteHexInput(formatByteHex(updatedByte));
  };

  const handleJump = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceFile) return;
    const cleaned = jumpInput.trim().replace(/^(0x|\$)/i, '');
    if (!cleaned) return;
    const offset = parseInt(cleaned, 16);
    if (Number.isNaN(offset) || offset < 0 || offset >= sourceFile.bytes.length) {
      setSearchStatus(
        `Offset fuera de rango (máx. ${formatOffset(sourceFile.bytes.length - 1)}).`,
      );
      return;
    }
    setSearchStatus(null);
    handleSelectOffset(offset);
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceFile) return;
    const raw = searchInput.trim();
    if (!raw) return;

    let needle: Uint8Array;
    if (searchMode === 'ascii') {
      needle = new TextEncoder().encode(raw);
    } else {
      const parts = raw
        .replace(/0x/gi, '')
        .replace(/[^0-9a-fA-F]/g, ' ')
        .trim()
        .split(/\s+/)
        .flatMap((token) => (token.length > 2 ? token.match(/.{1,2}/g) ?? [] : [token]));
      if (parts.length === 0 || parts.some((p) => !/^[0-9a-fA-F]{1,2}$/.test(p))) {
        setSearchStatus('Introduce bytes hexadecimales válidos (ej. 4E 45 53).');
        return;
      }
      needle = new Uint8Array(parts.map((p) => parseInt(p, 16)));
    }

    const total = sourceFile.bytes.length;
    const startAt = selectedOffset !== null ? (selectedOffset + 1) % total : 0;

    const findFrom = (from: number, to: number): number => {
      for (let i = from; i <= to - needle.length; i++) {
        let ok = true;
        for (let j = 0; j < needle.length; j++) {
          if (getByte(i + j) !== needle[j]) {
            ok = false;
            break;
          }
        }
        if (ok) return i;
      }
      return -1;
    };

    let found = findFrom(startAt, total);
    if (found === -1 && startAt > 0) {
      found = findFrom(0, Math.min(total, startAt + needle.length));
    }

    if (found === -1) {
      setMatchRange(null);
      setSearchStatus(`No se encontraron coincidencias para "${raw}".`);
    } else {
      setMatchRange({ start: found, length: needle.length });
      setSearchStatus(`Coincidencia en ${formatOffset(found)} (${needle.length} B).`);
      handleSelectOffset(found);
    }
  };

  const handleExportPatch = () => {
    if (!sourceFile || edits.size === 0) return;
    const modified = buildModifiedBytes();
    if (!modified) return;
    const patch = createPatch(exportFormat, sourceFile.bytes, modified);
    downloadBytes(patch, replaceExtension(sourceFile.name, `.${exportFormat}`));
  };

  const handleDownloadModified = () => {
    if (!sourceFile || edits.size === 0) return;
    const modified = buildModifiedBytes();
    if (!modified) return;
    downloadBytes(modified, replaceExtension(sourceFile.name, '_editado.bin'));
  };

  const handleCopyEdits = async () => {
    if (!sourceFile || sortedEdits.length === 0) return;
    const lines = sortedEdits.map(
      ([off, val]) => `${formatOffset(off)}: ${formatByteHex(sourceFile.bytes[off])} -> ${formatByteHex(val)}`,
    );
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable in some sandbox contexts
    }
  };

  const handleSendToCreate = () => {
    if (!sourceFile || edits.size === 0) return;
    const modified = buildModifiedBytes();
    if (!modified) return;
    onSendModifiedToCreate(sourceFile, {
      name: replaceExtension(sourceFile.name, '_editado.bin'),
      bytes: modified,
      crc32: crc32(modified),
    });
  };

  const pageStart = page * BYTES_PER_PAGE;
  const rows: number[] = [];
  if (sourceFile) {
    for (let r = 0; r < ROWS_PER_PAGE; r++) {
      const rowOffset = pageStart + r * BYTES_PER_ROW;
      if (rowOffset < sourceFile.bytes.length) rows.push(rowOffset);
    }
  }

  const selectedOriginal =
    sourceFile && selectedOffset !== null ? sourceFile.bytes[selectedOffset] : null;
  const selectedCurrent =
    sourceFile && selectedOffset !== null ? getByte(selectedOffset) : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Editor hex y parche rápido
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Busca textos o bytes concretos dentro de una ROM, edita valores y exporta tus cambios como parche .bps, .ips o .ups.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            onLoadSample();
            setEdits(new Map());
            setPage(0);
            setSelectedOffset(0);
            setMatchRange(null);
            setSearchStatus(null);
          }}
          className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
        >
          Cargar ejemplo
        </button>
      </div>

      <FileDropZone
        label="Archivo ROM a editar"
        helper="Arrastra la ROM que quieras inspeccionar o modificar byte a byte"
        file={sourceFile}
        onSelect={(f) => {
          onSetSourceFile(f);
          resetEditsForFile(f);
        }}
        onClear={() => {
          onSetSourceFile(null);
          resetEditsForFile(null);
        }}
        extraMeta={
          edits.size > 0
            ? `${edits.size} ${edits.size === 1 ? 'cambio pendiente' : 'cambios pendientes'}`
            : undefined
        }
      />

      {!sourceFile ? (
        <div className="rounded-lg border border-slate-200 bg-white px-5 py-14 text-center">
          <p className="text-sm font-medium text-slate-700">
            Carga una ROM para abrir el inspector hexadecimal
          </p>
          <p className="mt-1 text-xs text-slate-500">
            También puedes cargar el ejemplo de prueba (2 KB) con textos y estadísticas editables.
          </p>
          <button
            type="button"
            onClick={onLoadSample}
            className="mt-4 whitespace-nowrap rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800"
          >
            Abrir ROM de ejemplo
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Main Hex Panel */}
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white xl:col-span-8">
            {/* Search & Jump Toolbar */}
            <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3.5 lg:flex-row lg:items-center lg:justify-between">
              <form onSubmit={handleSearch} className="flex flex-1 flex-wrap items-center gap-2">
                <div className="inline-flex rounded-md bg-slate-100 p-0.5">
                  {(['ascii', 'hex'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSearchMode(m)}
                      className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                        searchMode === m
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {m === 'ascii' ? 'Texto' : 'Hex'}
                    </button>
                  ))}
                </div>
                <div className="relative min-w-[180px] flex-1 max-w-xs">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={
                      searchMode === 'ascii' ? 'Ej. Welcome o PRESS' : 'Ej. 03 64 00 05'
                    }
                    className="w-full rounded-md border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
                  />
                </div>
                <button
                  type="submit"
                  className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Buscar
                </button>
              </form>

              <form onSubmit={handleJump} className="flex items-center gap-2">
                <input
                  type="text"
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                  placeholder="Ir a 0x100"
                  className="w-28 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
                />
                <button
                  type="submit"
                  className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Ir
                </button>
              </form>
            </div>

            {searchStatus ? (
              <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-600">
                {searchStatus}
              </div>
            ) : null}

            {/* Selected Byte Editor Bar */}
            {selectedOffset !== null && selectedOriginal !== null && selectedCurrent !== null ? (
              <div className="flex flex-col gap-3 border-b border-slate-200 bg-slate-50/70 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs tabular-nums">
                  <span className="font-semibold text-slate-900">
                    {formatOffset(selectedOffset)}
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span className="text-slate-600">
                    Orig {formatByteHex(selectedOriginal)} ({selectedOriginal})
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span className="text-slate-600">
                    Dec {selectedCurrent}
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span className="text-slate-600">
                    ASCII '{toAsciiChar(selectedCurrent)}'
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <form onSubmit={handleByteSubmit} className="flex items-center gap-1.5">
                    <label className="sr-only" htmlFor="hex-byte-edit">
                      Valor hexadecimal del byte
                    </label>
                    <input
                      id="hex-byte-edit"
                      type="text"
                      maxLength={4}
                      value={byteHexInput}
                      onChange={(e) => setByteHexInput(e.target.value)}
                      className="w-16 rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs font-semibold text-slate-900 uppercase"
                    />
                    <button
                      type="submit"
                      className="whitespace-nowrap rounded-md bg-blue-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-800"
                    >
                      Fijar byte
                    </button>
                  </form>

                  <form onSubmit={handleWriteAsciiAtCursor} className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={asciiWriteInput}
                      onChange={(e) => setAsciiWriteInput(e.target.value)}
                      placeholder="Escribir texto aquí"
                      className="w-36 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 placeholder:text-slate-400"
                    />
                    <button
                      type="submit"
                      disabled={!asciiWriteInput}
                      className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Sobrescribir
                    </button>
                  </form>
                </div>
              </div>
            ) : null}

            {/* Hex Dump Grid */}
            <div className="overflow-x-auto px-4 py-3">
              <div className="min-w-[680px] font-mono text-xs tabular-nums">
                <div className="mb-1.5 flex items-center border-b border-slate-100 pb-1.5 text-[11px] font-medium text-slate-400">
                  <div className="w-20 shrink-0">Offset</div>
                  <div className="grid flex-1 grid-cols-16 gap-1 pr-4">
                    {Array.from({ length: 16 }).map((_, col) => (
                      <div key={col} className="text-center">
                        {col.toString(16).toUpperCase().padStart(2, '0')}
                      </div>
                    ))}
                  </div>
                  <div className="w-36 shrink-0 pl-2">ASCII</div>
                </div>

                <div className="space-y-0.5">
                  {rows.map((rowOffset) => (
                    <div key={rowOffset} className="flex items-center leading-6">
                      <div className="w-20 shrink-0 text-slate-400">
                        {rowOffset.toString(16).toUpperCase().padStart(6, '0')}
                      </div>
                      <div className="grid flex-1 grid-cols-16 gap-1 pr-4">
                        {Array.from({ length: BYTES_PER_ROW }).map((_, col) => {
                          const off = rowOffset + col;
                          if (off >= sourceFile.bytes.length) {
                            return <div key={col} className="text-center text-slate-200" />;
                          }
                          const val = getByte(off);
                          const isEdited = edits.has(off);
                          const isSelected = selectedOffset === off;
                          const inMatch =
                            matchRange !== null &&
                            off >= matchRange.start &&
                            off < matchRange.start + matchRange.length;

                          return (
                            <button
                              key={col}
                              type="button"
                              onClick={() => handleSelectOffset(off)}
                              className={`rounded text-center transition-colors ${
                                isSelected
                                  ? 'bg-blue-700 font-semibold text-white'
                                  : isEdited
                                    ? 'bg-amber-100 font-semibold text-amber-900 hover:bg-amber-200'
                                    : inMatch
                                      ? 'bg-blue-100 text-blue-900 hover:bg-blue-200'
                                      : val === 0x00 || val === 0xff
                                        ? 'text-slate-400 hover:bg-slate-100 hover:text-slate-900'
                                        : 'text-slate-800 hover:bg-slate-100'
                              }`}
                            >
                              {formatByteHex(val)}
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex w-36 shrink-0 items-center border-l border-slate-100 pl-2 tracking-tight">
                        {Array.from({ length: BYTES_PER_ROW }).map((_, col) => {
                          const off = rowOffset + col;
                          if (off >= sourceFile.bytes.length) return null;
                          const val = getByte(off);
                          const isEdited = edits.has(off);
                          const isSelected = selectedOffset === off;
                          return (
                            <button
                              key={col}
                              type="button"
                              onClick={() => handleSelectOffset(off)}
                              className={`w-2 text-center ${
                                isSelected
                                  ? 'bg-blue-700 text-white'
                                  : isEdited
                                    ? 'bg-amber-100 font-semibold text-amber-900'
                                    : 'text-slate-600 hover:bg-slate-100'
                              }`}
                            >
                              {toAsciiChar(val)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Pagination Footer */}
            <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-xs text-slate-600">
              <div className="font-mono tabular-nums">
                {formatOffset(pageStart)} –{' '}
                {formatOffset(Math.min(sourceFile.bytes.length - 1, pageStart + BYTES_PER_PAGE - 1))}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  aria-label="Página anterior"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span className="font-mono tabular-nums">
                  {page + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages - 1}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  aria-label="Página siguiente"
                >
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>

          {/* Pending Edits & Export Side Panel */}
          <section className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white xl:col-span-4">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3.5">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Cambios pendientes</h2>
                <p className="mt-0.5 font-mono text-xs text-slate-500 tabular-nums">
                  {edits.size} {edits.size === 1 ? 'byte' : 'bytes'} · Base {crc32Hex(sourceFile.crc32)}
                </p>
              </div>

              {edits.size > 0 ? (
                <button
                  type="button"
                  onClick={() => setEdits(new Map())}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Deshacer todo
                </button>
              ) : null}
            </div>

            <div className="max-h-72 flex-1 overflow-y-auto divide-y divide-slate-100">
              {sortedEdits.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-slate-500">
                  Haz clic en cualquier byte del editor para modificarlo. Los cambios aparecerán listados aquí.
                </div>
              ) : (
                sortedEdits.slice(0, 120).map(([off, val]) => (
                  <div
                    key={off}
                    className="flex items-center justify-between px-4 py-2 text-xs hover:bg-slate-50"
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectOffset(off)}
                      className="flex items-center gap-2 font-mono tabular-nums"
                    >
                      <span className="font-medium text-slate-900">{formatOffset(off)}</span>
                      <span className="text-slate-400">{formatByteHex(sourceFile.bytes[off])}</span>
                      <span className="text-slate-400">→</span>
                      <span className="font-semibold text-amber-800">{formatByteHex(val)}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setEdits((prev) => {
                          const next = new Map(prev);
                          next.delete(off);
                          return next;
                        })
                      }
                      className="text-xs text-slate-500 hover:text-slate-900"
                    >
                      Revertir
                    </button>
                  </div>
                ))
              )}
              {sortedEdits.length > 120 ? (
                <div className="px-4 py-2 text-xs text-slate-500">
                  Y {sortedEdits.length - 120} bytes más…
                </div>
              ) : null}
            </div>

            <div className="space-y-3 border-t border-slate-200 bg-slate-50 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-600">Exportar como</span>
                <div className="inline-flex rounded-md bg-slate-200/70 p-0.5">
                  {(['bps', 'ips', 'ups'] as PatchFormat[]).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => setExportFormat(fmt)}
                      className={`rounded px-2.5 py-1 text-xs font-semibold transition-colors ${
                        exportFormat === fmt
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {fmt.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                disabled={edits.size === 0}
                onClick={handleExportPatch}
                className="flex w-full items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Descargar parche .{exportFormat}
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={edits.size === 0}
                  onClick={handleDownloadModified}
                  className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Guardar ROM
                </button>
                <button
                  type="button"
                  disabled={edits.size === 0}
                  onClick={handleCopyEdits}
                  className="inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                      Copiado
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      Copiar lista
                    </>
                  )}
                </button>
              </div>

              <button
                type="button"
                disabled={edits.size === 0}
                onClick={handleSendToCreate}
                className="flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Inspeccionar diferencias en Crear parche
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

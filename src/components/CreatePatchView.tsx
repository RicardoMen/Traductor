import { useMemo, useState } from 'react';
import { AlertCircle, ArrowRightLeft, Download, FilePlus2, Search } from 'lucide-react';
import {
  bytesToAsciiPreview,
  bytesToHexPreview,
  crc32Hex,
  downloadBytes,
  formatBytes,
  formatOffset,
  replaceExtension,
} from '../lib/checksums';
import {
  computeDiffHunks,
  computeDiffStats,
  createPatch,
  type LoadedFile,
  type PatchFormat,
} from '../lib/patchFormats';
import { FileDropZone } from './FileDropZone';

interface CreatePatchViewProps {
  originalFile: LoadedFile | null;
  modifiedFile: LoadedFile | null;
  onSetOriginal: (file: LoadedFile | null) => void;
  onSetModified: (file: LoadedFile | null) => void;
  onLoadSample: () => void;
  onSendToApply: (patchFile: LoadedFile) => void;
}

const FORMAT_INFO: Record<PatchFormat, { label: string; desc: string }> = {
  bps: {
    label: 'BPS',
    desc: 'Recomendado. Verifica CRC32 y soporta archivos grandes.',
  },
  ips: {
    label: 'IPS',
    desc: 'Clásico y compatible con casi todo emulador (máx. 16 MB).',
  },
  ups: {
    label: 'UPS',
    desc: 'Reversible mediante XOR y con verificación CRC32.',
  },
};

export function CreatePatchView({
  originalFile,
  modifiedFile,
  onSetOriginal,
  onSetModified,
  onLoadSample,
  onSendToApply,
}: CreatePatchViewProps) {
  const [format, setFormat] = useState<PatchFormat>('bps');
  const [bpsNote, setBpsNote] = useState('');
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);

  const stats = useMemo(() => {
    if (!originalFile || !modifiedFile) return null;
    return computeDiffStats(originalFile.bytes, modifiedFile.bytes);
  }, [originalFile, modifiedFile]);

  const diffPreview = useMemo(() => {
    if (!originalFile || !modifiedFile) return { hunks: [], truncated: false };
    return computeDiffHunks(originalFile.bytes, modifiedFile.bytes, 400);
  }, [originalFile, modifiedFile]);

  const filteredHunks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return diffPreview.hunks;
    return diffPreview.hunks.filter((h) => {
      const off = formatOffset(h.offset).toLowerCase();
      const origHex = bytesToHexPreview(h.originalBytes, 12).toLowerCase();
      const modHex = bytesToHexPreview(h.modifiedBytes, 12).toLowerCase();
      const origAscii = bytesToAsciiPreview(h.originalBytes, 20).toLowerCase();
      const modAscii = bytesToAsciiPreview(h.modifiedBytes, 20).toLowerCase();
      return (
        off.includes(q) ||
        origHex.includes(q) ||
        modHex.includes(q) ||
        origAscii.includes(q) ||
        modAscii.includes(q)
      );
    });
  }, [diffPreview.hunks, query]);

  const generatedPatch = useMemo(() => {
    if (!originalFile || !modifiedFile) return null;
    if (stats && stats.changedBytes === 0 && originalFile.bytes.length === modifiedFile.bytes.length) {
      return { bytes: null, err: null };
    }
    try {
      const bytes = createPatch(
        format,
        originalFile.bytes,
        modifiedFile.bytes,
        format === 'bps' ? bpsNote.trim() : undefined,
      );
      return { bytes, err: null };
    } catch (e) {
      return {
        bytes: null,
        err: e instanceof Error ? e.message : 'No se pudo generar el parche.',
      };
    }
  }, [originalFile, modifiedFile, format, bpsNote, stats]);

  const patchFilename = modifiedFile
    ? replaceExtension(modifiedFile.name, `.${format}`)
    : `parche.${format}`;

  const handleDownload = () => {
    setError(null);
    if (!generatedPatch?.bytes) {
      setError(generatedPatch?.err ?? 'No hay diferencias para exportar.');
      return;
    }
    downloadBytes(generatedPatch.bytes, patchFilename);
  };

  const handleTestInApplier = () => {
    if (!generatedPatch?.bytes) return;
    onSendToApply({
      name: patchFilename,
      bytes: generatedPatch.bytes,
      crc32: 0,
    });
  };

  const activeError = error ?? generatedPatch?.err ?? null;
  const sizeDelta =
    originalFile && modifiedFile ? modifiedFile.bytes.length - originalFile.bytes.length : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Crear parche
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Compara una ROM original con tu versión modificada para generar un archivo de parche listo para emuladores. Todo ocurre en tu navegador.
          </p>
        </div>

        <button
          type="button"
          onClick={onLoadSample}
          className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
        >
          <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
          Cargar ejemplo
        </button>
      </div>

      {/* File selectors */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <FileDropZone
          label="ROM original (base)"
          helper="Arrastra el archivo sin modificar o haz clic para seleccionarlo"
          file={originalFile}
          onSelect={(f) => {
            setError(null);
            onSetOriginal(f);
          }}
          onClear={() => onSetOriginal(null)}
        />
        <FileDropZone
          label="ROM modificada (destino)"
          helper="Arrastra tu ROM traducida, editada o con mejoras"
          file={modifiedFile}
          onSelect={(f) => {
            setError(null);
            onSetModified(f);
          }}
          onClear={() => onSetModified(null)}
        />
      </div>

      {/* Configuration & Export Bar */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-col gap-5 p-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-500">Formato del parche</div>
            <div className="flex flex-wrap items-center gap-3">
              <div
                role="tablist"
                aria-label="Formato de salida"
                className="inline-flex rounded-md bg-slate-100 p-1"
              >
                {(['bps', 'ips', 'ups'] as PatchFormat[]).map((fmt) => (
                  <button
                    key={fmt}
                    role="tab"
                    type="button"
                    aria-selected={format === fmt}
                    onClick={() => {
                      setFormat(fmt);
                      setError(null);
                    }}
                    className={`whitespace-nowrap rounded px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                      format === fmt
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {FORMAT_INFO[fmt].label}
                  </button>
                ))}
              </div>
              <span className="text-xs text-slate-600">{FORMAT_INFO[format].desc}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {originalFile && modifiedFile ? (
              <button
                type="button"
                onClick={() => {
                  const prevOrig = originalFile;
                  onSetOriginal(modifiedFile);
                  onSetModified(prevOrig);
                }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
              >
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Invertir archivos
              </button>
            ) : null}

            <button
              type="button"
              onClick={handleTestInApplier}
              disabled={!generatedPatch?.bytes}
              className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Probar parche
            </button>

            <button
              type="button"
              onClick={handleDownload}
              disabled={!generatedPatch?.bytes}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Descargar {format.toUpperCase()}
            </button>
          </div>
        </div>

        {format === 'bps' ? (
          <div className="border-t border-slate-200 px-5 py-3.5">
            <label className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-4">
              <span className="shrink-0 text-xs font-medium text-slate-600">
                Nota de metadatos BPS (opcional)
              </span>
              <input
                type="text"
                value={bpsNote}
                onChange={(e) => setBpsNote(e.target.value)}
                placeholder="Ej. Traducción al español v1.0"
                className="w-full max-w-md rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
              />
            </label>
          </div>
        ) : null}

        {activeError ? (
          <div className="flex items-center gap-2 border-t border-red-200 bg-red-50 px-5 py-3 text-xs font-medium text-red-700">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{activeError}</span>
          </div>
        ) : null}

        {/* Summary metrics row */}
        {originalFile && modifiedFile && stats ? (
          <div className="grid grid-cols-2 divide-y divide-slate-200 border-t border-slate-200 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Bytes modificados</div>
              <div className="mt-1 font-mono text-base font-semibold text-slate-900 tabular-nums">
                {stats.changedBytes.toLocaleString('es-ES')}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Bloques de diferencia</div>
              <div className="mt-1 font-mono text-base font-semibold text-slate-900 tabular-nums">
                {stats.hunkCount.toLocaleString('es-ES')}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Tamaño del parche</div>
              <div className="mt-1 font-mono text-base font-semibold text-slate-900 tabular-nums">
                {generatedPatch?.bytes ? formatBytes(generatedPatch.bytes.length) : '—'}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Delta de tamaño</div>
              <div className="mt-1 font-mono text-base font-semibold text-slate-900 tabular-nums">
                {sizeDelta === 0
                  ? '0 B'
                  : `${sizeDelta > 0 ? '+' : ''}${sizeDelta.toLocaleString('es-ES')} B`}
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {/* Diff Inspector Table */}
      <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Inspección de diferencias
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {originalFile && modifiedFile
                ? `CRC32 original ${crc32Hex(originalFile.crc32)} · CRC32 destino ${crc32Hex(modifiedFile.crc32)}`
                : 'Carga ambos archivos para revisar exactamente qué bytes cambiará el parche.'}
            </p>
          </div>

          {originalFile && modifiedFile && diffPreview.hunks.length > 0 ? (
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filtrar offset, hex o texto"
                className="w-full rounded-md border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
              />
            </div>
          ) : null}
        </div>

        {!originalFile || !modifiedFile ? (
          <div className="px-5 py-12 text-center">
            <p className="text-sm font-medium text-slate-700">
              Todavía no hay archivos comparados
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Sube la ROM original y la ROM modificada, o prueba con el ejemplo integrado.
            </p>
            <button
              type="button"
              onClick={onLoadSample}
              className="mt-4 whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              Cargar ejemplo de prueba
            </button>
          </div>
        ) : stats && stats.changedBytes === 0 && sizeDelta === 0 ? (
          <div className="px-5 py-10 text-center">
            <p className="text-sm font-medium text-slate-700">
              Los dos archivos son idénticos
            </p>
            <p className="mt-1 text-xs text-slate-500">
              No se detectaron bytes distintos ni cambios de tamaño. Modifica algún byte o sube otra versión.
            </p>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                    <th className="whitespace-nowrap px-5 py-2.5 font-medium">Offset</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">Tipo</th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right font-medium">Bytes</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">Original</th>
                    <th className="whitespace-nowrap px-4 py-2.5 font-medium">Nuevo</th>
                    <th className="whitespace-nowrap px-5 py-2.5 font-medium">ASCII nuevo</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {filteredHunks.slice(0, 100).map((hunk) => (
                    <tr key={`${hunk.kind}-${hunk.offset}`} className="hover:bg-slate-50">
                      <td className="whitespace-nowrap px-5 py-2.5 font-medium text-slate-900">
                        {formatOffset(hunk.offset)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 font-sans text-slate-600">
                        {hunk.kind === 'modify'
                          ? 'Cambio'
                          : hunk.kind === 'append'
                            ? 'Añadido'
                            : 'Recorte'}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right text-slate-700">
                        {hunk.length}
                      </td>
                      <td className="max-w-[200px] truncate px-4 py-2.5 text-slate-500">
                        {hunk.originalBytes.length > 0
                          ? bytesToHexPreview(hunk.originalBytes, 8)
                          : '—'}
                      </td>
                      <td className="max-w-[200px] truncate px-4 py-2.5 font-medium text-blue-700">
                        {hunk.modifiedBytes.length > 0
                          ? bytesToHexPreview(hunk.modifiedBytes, 8)
                          : '—'}
                      </td>
                      <td className="max-w-[180px] truncate px-5 py-2.5 text-slate-600">
                        {hunk.modifiedBytes.length > 0
                          ? bytesToAsciiPreview(hunk.modifiedBytes, 16)
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {(filteredHunks.length > 100 || diffPreview.truncated) && (
              <div className="border-t border-slate-200 bg-slate-50 px-5 py-2.5 text-xs text-slate-500">
                Mostrando los primeros {Math.min(100, filteredHunks.length)} bloques de diferencia. El archivo de parche descargado sí incluye todos los cambios.
              </div>
            )}

            {filteredHunks.length === 0 && query.trim() !== '' && (
              <div className="px-5 py-8 text-center text-xs text-slate-500">
                Ningún bloque coincide con "{query}".
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}

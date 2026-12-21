import { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Download, Play } from 'lucide-react';
import {
  appendSuffixBeforeExt,
  crc32Hex,
  downloadBytes,
  formatBytes,
} from '../lib/checksums';
import {
  applyPatch,
  detectPatchFormat,
  type LoadedFile,
  type PatchApplyResult,
} from '../lib/patchFormats';
import { FileDropZone } from './FileDropZone';

interface ApplyPatchViewProps {
  baseFile: LoadedFile | null;
  patchFile: LoadedFile | null;
  onSetBaseFile: (file: LoadedFile | null) => void;
  onSetPatchFile: (file: LoadedFile | null) => void;
  onLoadSamplePatch: () => void;
}

export function ApplyPatchView({
  baseFile,
  patchFile,
  onSetBaseFile,
  onSetPatchFile,
  onLoadSamplePatch,
}: ApplyPatchViewProps) {
  const [ignoreChecksum, setIgnoreChecksum] = useState(false);
  const [result, setResult] = useState<PatchApplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const detectedFormat = useMemo(() => {
    if (!patchFile) return null;
    return detectPatchFormat(patchFile.bytes);
  }, [patchFile]);

  const handleApply = () => {
    setError(null);
    setResult(null);
    if (!baseFile || !patchFile) {
      setError('Carga la ROM base y el archivo de parche para continuar.');
      return;
    }
    try {
      const applied = applyPatch(baseFile.bytes, patchFile.bytes, ignoreChecksum);
      setResult(applied);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Error al aplicar el parche.');
    }
  };

  const outputName = baseFile ? appendSuffixBeforeExt(baseFile.name, '_parcheado') : 'rom_parcheada.bin';

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Aplicar parche
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Aplica un parche .xdelta, .bps, .ups o .ips sobre tu ROM original (incluyendo Nintendo DS) con verificación automática de sumas CRC32.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setResult(null);
            setError(null);
            onLoadSamplePatch();
          }}
          className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
        >
          Cargar parche de prueba
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <FileDropZone
          label="ROM original (base)"
          helper="Selecciona el archivo exacto que pide el creador del parche"
          file={baseFile}
          onSelect={(f) => {
            onSetBaseFile(f);
            setResult(null);
            setError(null);
          }}
          onClear={() => {
            onSetBaseFile(null);
            setResult(null);
            setError(null);
          }}
        />
        <FileDropZone
          label="Archivo de parche (.xdelta, .bps, .ups, .ips)"
          helper="El formato se detecta automáticamente al cargar el archivo"
          accept=".ips,.bps,.ups,.xdelta,.xdelta3,.vcdiff"
          file={patchFile}
          extraMeta={
            detectedFormat
              ? `Formato ${detectedFormat.toUpperCase()}`
              : patchFile
                ? 'Formato desconocido'
                : undefined
          }
          onSelect={(f) => {
            onSetPatchFile(f);
            setResult(null);
            setError(null);
          }}
          onClear={() => {
            onSetPatchFile(null);
            setResult(null);
            setError(null);
          }}
        />
      </div>

      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <label className="flex cursor-pointer items-center gap-2.5 text-xs text-slate-700">
            <input
              type="checkbox"
              checked={ignoreChecksum}
              onChange={(e) => setIgnoreChecksum(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            <span>Omitir validación CRC32 si la ROM base no coincide</span>
          </label>

          <button
            type="button"
            onClick={handleApply}
            disabled={!baseFile || !patchFile}
            className="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            Aplicar parche
          </button>
        </div>

        {error ? (
          <div className="flex items-start gap-2.5 border-t border-red-200 bg-red-50 px-5 py-3.5 text-xs text-red-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}

        {result ? (
          <div className="border-t border-slate-200">
            <div className="flex flex-col gap-4 bg-emerald-50/60 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" aria-hidden="true" />
                <div>
                  <div className="text-sm font-semibold text-slate-900">
                    Parche {result.format.toUpperCase()} aplicado correctamente
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-slate-600 tabular-nums">
                    {outputName} · {formatBytes(result.bytes.length)} · CRC32{' '}
                    {crc32Hex(result.targetCrcActual)}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => downloadBytes(result.bytes, outputName)}
                className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-800"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Descargar ROM parcheada
              </button>
            </div>

            <div className="grid grid-cols-1 divide-y divide-slate-200 border-t border-slate-200 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">CRC32 ROM base</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {crc32Hex(result.sourceCrcActual)}
                </div>
                <div className="mt-0.5 text-xs text-slate-600">
                  {result.sourceCrcValid === true
                    ? 'Verificado con el parche'
                    : result.sourceCrcValid === false
                      ? 'No coincide con el esperado'
                      : 'Sin checksum en IPS'}
                </div>
              </div>

              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">CRC32 ROM resultante</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {crc32Hex(result.targetCrcActual)}
                </div>
                <div className="mt-0.5 text-xs text-slate-600">
                  {result.targetCrcValid === true
                    ? 'Verificado con el parche'
                    : result.targetCrcValid === false
                      ? 'No coincide con el esperado'
                      : 'Generado correctamente'}
                </div>
              </div>

              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">Tamaño final</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {result.bytes.length.toLocaleString('es-ES')} B
                </div>
                <div className="mt-0.5 text-xs text-slate-600">
                  {result.metadata ? `Nota: ${result.metadata}` : 'Listo para abrir en tu emulador'}
                </div>
              </div>
            </div>

            {result.warnings.length > 0 ? (
              <div className="space-y-1.5 border-t border-amber-200 bg-amber-50/70 px-5 py-3">
                {result.warnings.map((w) => (
                  <div key={w} className="flex items-start gap-2 text-xs text-amber-900">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}

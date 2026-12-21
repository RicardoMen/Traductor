import { useRef, useState } from 'react';
import { CheckCircle2, FileCode2, Upload, X } from 'lucide-react';
import { crc32, crc32Hex, formatBytes } from '../lib/checksums';
import type { LoadedFile } from '../lib/patchFormats';

interface FileDropZoneProps {
  label: string;
  helper: string;
  accept?: string;
  file: LoadedFile | null;
  onSelect: (file: LoadedFile) => void;
  onClear: () => void;
  extraMeta?: string;
  stepLabel?: string;
  buttonText?: string;
  prominent?: boolean;
}

export function FileDropZone({
  label,
  helper,
  accept,
  file,
  onSelect,
  onClear,
  extraMeta,
  stepLabel,
  buttonText = 'Seleccionar archivo',
  prominent = false,
}: FileDropZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handleRawFile = async (raw: File | undefined) => {
    if (!raw) return;
    const buffer = await raw.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    onSelect({
      name: raw.name,
      bytes,
      crc32: crc32(bytes),
    });
  };

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const dropped = e.dataTransfer.files?.[0];
        void handleRawFile(dropped);
      }}
      className={`rounded-lg border transition-colors ${
        dragging
          ? 'border-blue-600 bg-blue-50/70'
          : file
            ? 'border-emerald-300 bg-emerald-50/30'
            : prominent
              ? 'border-2 border-dashed border-blue-300 bg-blue-50/30 hover:border-blue-500 hover:bg-blue-50/60'
              : 'border-dashed border-slate-300 bg-white hover:border-slate-400'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="sr-only"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          void handleRawFile(picked);
          e.target.value = '';
        }}
      />

      {file ? (
        <div className="flex items-start justify-between gap-4 p-5">
          <div className="flex min-w-0 items-start gap-3.5">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-emerald-100 text-emerald-800">
              {prominent ? (
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
              ) : (
                <FileCode2 className="h-4 w-4" aria-hidden="true" />
              )}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium text-emerald-800">
                {stepLabel ? `${stepLabel} · ` : ''}
                {label} (cargado)
              </div>
              <div className="mt-0.5 truncate text-sm font-semibold text-slate-900">
                {file.name}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-slate-600 tabular-nums">
                <span>{formatBytes(file.bytes.length)}</span>
                <span aria-hidden="true" className="text-slate-300">
                  ·
                </span>
                <span>CRC32 {crc32Hex(file.crc32)}</span>
                {extraMeta ? (
                  <>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span className="font-sans font-medium text-blue-700">{extraMeta}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              Cambiar
            </button>
            <button
              type="button"
              onClick={onClear}
              aria-label={`Quitar ${label}`}
              className="flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : prominent ? (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center justify-center px-6 py-8 text-center"
        >
          <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-blue-100 text-blue-700">
            <Upload className="h-5 w-5" aria-hidden="true" />
          </div>
          {stepLabel ? (
            <div className="mt-3 text-xs font-semibold text-blue-700">{stepLabel}</div>
          ) : null}
          <div className="mt-1 text-base font-semibold text-slate-900">{label}</div>
          <div className="mt-1 max-w-xs text-xs leading-relaxed text-slate-600">{helper}</div>
          <span className="mt-4 inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800">
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            {buttonText}
          </span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex w-full items-center gap-4 p-5 text-left"
        >
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-slate-100 text-slate-600">
            <Upload className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-slate-900">{label}</div>
            <div className="mt-0.5 text-xs text-slate-500">{helper}</div>
          </div>
          <span className="hidden shrink-0 whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 sm:inline-flex">
            Seleccionar
          </span>
        </button>
      )}
    </div>
  );
}

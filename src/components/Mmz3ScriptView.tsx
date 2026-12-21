import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  Languages,
  Loader2,
  Save,
  Search,
  Sparkles,
  Square,
  Upload,
  Wand2,
} from 'lucide-react';
import { downloadBytes } from '../lib/checksums';
import {
  autoFixMmz3Entry,
  createSampleMmz3Script,
  exportMmz3Script,
  parseMmz3Script,
  stripControlCodes,
  validateMmz3Entry,
  type Mmz3Entry,
  type Mmz3Issue,
} from '../lib/mmz3Script';
import { extractSwitchInputsFromZip } from '../lib/switchNso';

const PAGE_SIZE = 40;
const BATCH_SIZE = 35;

export function Mmz3ScriptView() {
  const [sourceFileName, setSourceFileName] = useState('parte_01_de_06.txt');
  const [entries, setEntries] = useState<Mmz3Entry[]>([]);
  const [savedById, setSavedById] = useState<Record<string, string>>({});
  const [pasteText, setPasteText] = useState('');
  const [showPasteBox, setShowPasteBox] = useState(false);

  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'translated' | 'issues'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(0);
  const [includeUntranslatedOnExport, setIncludeUntranslatedOnExport] = useState(true);
  const [copiedOutput, setCopiedOutput] = useState(false);

  const [translating, setTranslating] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [notice, setNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const storageKey = useMemo(() => {
    const clean = sourceFileName.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48) || 'mmz3';
    return `forjarom_mmz3_script_${clean}`;
  }, [sourceFileName]);

  // Union of savedById and active entries so counts and exports are never stale
  const mergedSavedMap = useMemo(() => {
    const out: Record<string, string> = { ...savedById };
    for (const row of entries) {
      if (row.spanish.trim().length > 0) {
        out[row.id] = row.spanish;
      }
    }
    return out;
  }, [savedById, entries]);

  const totalSavedCount = useMemo(() => Object.keys(mergedSavedMap).length, [mergedSavedMap]);

  useEffect(() => {
    if (totalSavedCount === 0) return;
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          fileName: sourceFileName,
          translations: mergedSavedMap,
        }),
      );
    } catch {
      // Ignore storage quota overflow; user can export .json
    }
  }, [mergedSavedMap, totalSavedCount, storageKey, sourceFileName]);

  const loadScriptText = (name: string, content: string) => {
    const parsed = parseMmz3Script(content);
    if (parsed.length === 0) {
      setNotice({
        kind: 'error',
        text: 'No se encontraron bloques con formato [[ID]] en el texto. Ejemplo: [[0x287dd4a:2]] seguido del diálogo.',
      });
      return;
    }

    const key = `forjarom_mmz3_script_${name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 48) || 'mmz3'}`;
    let restored: Record<string, string> = {};
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const obj = JSON.parse(raw) as { translations?: Record<string, string> };
        if (obj.translations && typeof obj.translations === 'object') {
          restored = obj.translations;
        }
      }
    } catch {
      restored = {};
    }

    const merged = parsed.map((e) => (restored[e.id] ? { ...e, spanish: restored[e.id] } : e));
    const restoredCount = merged.filter((e) => e.spanish.trim().length > 0).length;

    setSourceFileName(name);
    setEntries(merged);
    setSavedById(restored);
    setPage(0);
    setShowPasteBox(false);
    setNotice({
      kind: 'success',
      text: `"${name}" cargado: ${parsed.length.toLocaleString('es-ES')} mensajes [[ID]] listos${restoredCount > 0 ? ` (${restoredCount} traducciones restauradas)` : ''}.`,
    });
  };

  const handleUploadTxt = async (file: File | undefined) => {
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.zip')) {
      try {
        const items = await extractSwitchInputsFromZip(file, { onlyMainOrScripts: true });
        const scripts = items
          .filter((i) => i.kind === 'script')
          .sort((a, b) => a.path.localeCompare(b.path));
        if (scripts.length === 0) {
          setNotice({
            kind: 'error',
            text: `El archivo "${file.name}" no contiene guiones .txt con bloques [[ID]]. Si trae el ejecutable "main", cambia a la pestaña "Archivo binario main (NSO0)".`,
          });
          return;
        }
        const decoder = new TextDecoder('utf-8', { fatal: false });
        const combined = scripts.map((s) => decoder.decode(s.bytes)).join('\n\n');
        const label = scripts.length === 1 ? scripts[0].fileName : `${file.name.replace(/\.zip$/i, '')} (${scripts.length} partes)`;
        loadScriptText(label, combined);
      } catch (e) {
        setNotice({
          kind: 'error',
          text:
            e instanceof Error
              ? e.message
              : 'No se pudo descomprimir el archivo .zip.',
        });
      }
      return;
    }
    const text = await file.text();
    loadScriptText(file.name, text);
  };

  const handleLoadSample = () => {
    const sample = createSampleMmz3Script();
    loadScriptText(sample.fileName, sample.content);
  };

  const updateRowSpanish = (id: string, spanish: string) => {
    setEntries((prev) => prev.map((r) => (r.id === id ? { ...r, spanish } : r)));
    setSavedById((prev) => {
      const next = { ...prev };
      if (spanish.trim().length > 0) next[id] = spanish;
      else delete next[id];
      return next;
    });
  };

  const issuesById = useMemo(() => {
    const map = new Map<string, Mmz3Issue[]>();
    for (const row of entries) {
      if (row.spanish.trim().length > 0) {
        const issues = validateMmz3Entry(row);
        if (issues.length > 0) map.set(row.id, issues);
      }
    }
    return map;
  }, [entries]);

  const counts = useMemo(() => {
    let translated = 0;
    let pending = 0;
    for (const row of entries) {
      if (row.spanish.trim().length > 0) translated++;
      else pending++;
    }
    return { translated, pending, issues: issuesById.size };
  }, [entries, issuesById]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((row) => {
      if (statusFilter === 'pending' && row.spanish.trim().length > 0) return false;
      if (statusFilter === 'translated' && row.spanish.trim().length === 0) return false;
      if (statusFilter === 'issues' && !issuesById.has(row.id)) return false;
      if (!q) return true;
      return (
        row.id.toLowerCase().includes(q) ||
        row.english.toLowerCase().includes(q) ||
        row.spanish.toLowerCase().includes(q) ||
        row.refPt.toLowerCase().includes(q)
      );
    });
  }, [entries, statusFilter, searchQuery, issuesById]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = filteredEntries.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleAutoFixAll = () => {
    const updates: Record<string, string> = {};
    let fixedCount = 0;
    const next = entries.map((row) => {
      if (!row.spanish.trim()) return row;
      const fixed = autoFixMmz3Entry(row);
      if (fixed !== row.spanish) {
        fixedCount++;
        updates[row.id] = fixed;
        return { ...row, spanish: fixed };
      }
      return row;
    });
    setEntries(next);
    if (Object.keys(updates).length > 0) {
      setSavedById((prev) => ({ ...prev, ...updates }));
    }
    setNotice({
      kind: 'info',
      text:
        fixedCount > 0
          ? `Se ajustaron líneas y caracteres permitidos en ${fixedCount} mensaje(s).`
          : 'No había saltos de línea ni caracteres prohibidos que ajustar automáticamente.',
    });
  };

  const handleAutoFixSingle = (row: Mmz3Entry) => {
    const fixed = autoFixMmz3Entry(row);
    updateRowSpanish(row.id, fixed);
  };

  const handleStopTranslate = () => {
    abortControllerRef.current?.abort();
  };

  const runTranslation = async (targets: Mmz3Entry[], mode: 'translate' | 'fix') => {
    if (targets.length === 0) {
      setNotice({
        kind: 'info',
        text:
          mode === 'fix'
            ? 'No hay mensajes con avisos técnicos pendientes.'
            : 'Todos los mensajes [[ID]] ya están traducidos.',
      });
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setTranslating(true);
    setProgress({ done: 0, total: targets.length });
    setNotice(null);

    let done = 0;

    const sleepWithAbort = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve(false);
          return;
        }
        const onAbort = () => {
          window.clearTimeout(timer);
          resolve(false);
        };
        const timer = window.setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(true);
        }, ms);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });

    const waitWithCountdown = async (seconds: number): Promise<boolean> => {
      for (let rem = seconds; rem > 0; rem--) {
        if (controller.signal.aborted) return false;
        setNotice({
          kind: 'info',
          text: `Límite temporal de peticiones alcanzado. Esperando ${rem}s antes de reintentar automáticamente (tu avance está guardado)…`,
        });
        const ok = await sleepWithAbort(1000);
        if (!ok) return false;
      }
      setNotice(null);
      return true;
    };

    const sendBatch = async (batch: Mmz3Entry[]) => {
      const payload = {
        mode,
        items: batch.map((row) => ({
          id: row.id,
          english: row.english,
          refPt: row.refPt || undefined,
          maxLineLen: row.maxLineLen,
          maxBoxLines: row.maxBoxLines,
          ...(mode === 'fix'
            ? {
                currentSpanish: row.spanish,
                issues: (issuesById.get(row.id) ?? []).map((i) => i.detail),
              }
            : {}),
        })),
      };

      const maxAttempts = 3;
      const waits = [12, 25];

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (controller.signal.aborted) return null;
        const timeoutCtrl = new AbortController();
        const onAbort = () => timeoutCtrl.abort();
        controller.signal.addEventListener('abort', onAbort, { once: true });
        const timer = window.setTimeout(() => timeoutCtrl.abort(), 50000);

        let fatal: Error | null = null;
        let retryMs = 0;

        try {
          const res = await fetch('/api/translate-mmz3-script', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: timeoutCtrl.signal,
          });
          const text = await res.text();
          let data: { translations?: Array<{ id: string; spanish: string }>; error?: string } = {};
          try {
            data = JSON.parse(text);
          } catch {
            fatal = new Error(`Respuesta no válida del servidor (HTTP ${res.status}).`);
          }

          if (!fatal && (!res.ok || !Array.isArray(data.translations))) {
            if (res.status === 429 && attempt < waits.length) {
              const ok = await waitWithCountdown(waits[attempt]);
              if (!ok) return null;
              continue;
            }
            if (res.status >= 500 && attempt < maxAttempts - 1) {
              retryMs = 2000;
            } else {
              fatal = new Error(data.error ?? 'Error al traducir el guion MMZ3.');
            }
          } else if (!fatal && Array.isArray(data.translations)) {
            return data.translations;
          }
        } catch (err) {
          if (controller.signal.aborted) return null;
          if (attempt < maxAttempts - 1) retryMs = 2000;
          else fatal = err instanceof Error ? err : new Error('Error de red al traducir.');
        } finally {
          window.clearTimeout(timer);
          controller.signal.removeEventListener('abort', onAbort);
        }

        if (fatal) throw fatal;
        if (retryMs > 0) {
          const ok = await sleepWithAbort(retryMs);
          if (!ok) return null;
        }
      }
      return null;
    };

    try {
      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        if (controller.signal.aborted) break;
        if (i > 0) {
          const ok = await sleepWithAbort(1800);
          if (!ok) break;
        }
        const batch = targets.slice(i, i + BATCH_SIZE);
        const translations = await sendBatch(batch);
        if (!translations) break;

        const map = new Map<string, string>();
        for (const item of translations) map.set(item.id, item.spanish);

        // Build saved map synchronously (no React 19 deferred updater race)
        const newlySaved: Record<string, string> = {};
        for (const row of batch) {
          const tr = map.get(row.id);
          if (tr !== undefined && tr.trim().length > 0) {
            newlySaved[row.id] = tr;
          }
        }

        setEntries((prev) =>
          prev.map((row) => {
            const tr = map.get(row.id);
            return tr !== undefined ? { ...row, spanish: tr } : row;
          }),
        );
        if (Object.keys(newlySaved).length > 0) {
          setSavedById((prev) => ({ ...prev, ...newlySaved }));
        }

        done += batch.length;
        setProgress({ done, total: targets.length });
      }

      if (controller.signal.aborted) {
        setNotice({
          kind: 'info',
          text: `${mode === 'fix' ? 'Corrección detenida' : 'Traducción detenida'} tras ${done} mensajes. Tu progreso se guardó.`,
        });
      } else {
        setNotice({
          kind: 'success',
          text:
            mode === 'fix'
              ? `Se revisaron y corrigieron ${done} mensajes.`
              : `Listo: se tradujeron ${done} mensajes respetando códigos {xx}, glosario MMZ3 y límites de línea.`,
        });
      }
    } catch (e) {
      setNotice({
        kind: 'error',
        text: e instanceof Error ? e.message : 'Error durante la traducción.',
      });
    } finally {
      abortControllerRef.current = null;
      setTranslating(false);
    }
  };

  const handleSaveProjectJson = () => {
    const payload = {
      format: 'forjarom-mmz3-script-v1',
      updatedAt: new Date().toISOString(),
      fileName: sourceFileName,
      translations: mergedSavedMap,
    };
    downloadBytes(
      new TextEncoder().encode(JSON.stringify(payload, null, 2)),
      `${sourceFileName.replace(/\.txt$/i, '')}_progreso.json`,
    );
    setNotice({
      kind: 'success',
      text: `Progreso guardado (${totalSavedCount} mensajes) en .json.`,
    });
  };

  const handleLoadProjectJson = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { translations?: Record<string, string> };
      if (!parsed.translations || typeof parsed.translations !== 'object') {
        throw new Error('Formato inválido.');
      }
      const loaded = parsed.translations;
      setSavedById((prev) => ({ ...prev, ...loaded }));
      setEntries((prev) =>
        prev.map((r) => (loaded[r.id] !== undefined ? { ...r, spanish: loaded[r.id] } : r)),
      );
      setNotice({
        kind: 'success',
        text: `Progreso cargado: ${Object.keys(loaded).length} traducciones restauradas.`,
      });
    } catch {
      setNotice({ kind: 'error', text: 'No se pudo cargar el archivo .json.' });
    }
  };

  const exportOutput = useMemo(
    () => exportMmz3Script(entries, includeUntranslatedOnExport),
    [entries, includeUntranslatedOnExport],
  );

  const handleDownloadTxt = () => {
    const outName = sourceFileName.toLowerCase().endsWith('.txt')
      ? sourceFileName.replace(/\.txt$/i, '_es.txt')
      : `${sourceFileName}_es.txt`;
    downloadBytes(new TextEncoder().encode(exportOutput), outName);
  };

  const handleCopyOutput = async () => {
    try {
      await navigator.clipboard.writeText(exportOutput);
      setCopiedOutput(true);
      window.setTimeout(() => setCopiedOutput(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  return (
    <div className="space-y-6">
      {/* Step 1: Load script */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              1. Cargar guion <span className="font-mono">[[ID]]</span> de Mega Man Zero 3
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Sube un archivo como <span className="font-mono">parte_01_de_06.txt</span> o pega los bloques directamente. Respeta todos los códigos <span className="font-mono">{'{..}'}</span>, glosario, prefijos <span className="font-mono">CIEL{'{f0}{04}'}</span> y límites de 20/26/28 caracteres para <span className="font-mono">build_main.py</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={handleLoadSample}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FilePlus2 className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            <span>Cargar ejemplo MMZ3</span>
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-md border border-dashed border-slate-300 bg-slate-50 p-4">
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.zip,text/plain,application/zip"
            className="hidden"
            onChange={(e) => {
              void handleUploadTxt(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Subir .txt o .zip</span>
          </button>
          <button
            type="button"
            onClick={() => setShowPasteBox((v) => !v)}
            className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            <span>{showPasteBox ? 'Ocultar pegado' : 'Pegar texto [[ID]]'}</span>
          </button>
          {entries.length > 0 && (
            <span className="text-xs text-slate-600">
              Archivo: <span className="font-mono font-medium text-slate-800">{sourceFileName}</span> ·{' '}
              <span className="font-mono tabular-nums">{entries.length}</span> mensajes ·{' '}
              <span className="font-mono tabular-nums">{counts.translated}</span> traducidos ·{' '}
              <span className={counts.issues > 0 ? 'font-mono font-semibold text-amber-800' : 'font-mono text-emerald-700'}>
                {counts.issues} avisos
              </span>
            </span>
          )}
        </div>

        {showPasteBox && (
          <div className="mt-3 space-y-2">
            <textarea
              rows={8}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={'[[0x287dd4a:2]]\n{f3}{04}Ciel,\nI{d0}ll need some help\nwith the trailer.'}
              className="w-full rounded-md border border-slate-200 bg-white p-3 font-mono text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => loadScriptText('pegado_mmz3.txt', pasteText)}
              disabled={!pasteText.trim()}
              className="rounded-md bg-blue-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50"
            >
              Analizar bloques [[ID]]
            </button>
          </div>
        )}
      </section>

      {/* Step 2: Translate & validate */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              2. Traducir y validar reglas técnicas
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Progreso local: <span className="font-mono font-medium tabular-nums text-slate-700">{totalSavedCount}</span> mensajes guardados automáticamente en este navegador.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={projectInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                void handleLoadProjectJson(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={handleSaveProjectJson}
              disabled={totalSavedCount === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Guardar .json</span>
            </button>
            <button
              type="button"
              onClick={() => projectInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cargar .json</span>
            </button>
          </div>
        </div>

        <div className="mt-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            {translating ? (
              <button
                type="button"
                onClick={handleStopTranslate}
                className="inline-flex items-center gap-2 rounded-md border border-red-300 bg-red-50 px-3.5 py-2 text-sm font-medium text-red-700 hover:bg-red-100"
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span>Detener</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={counts.pending === 0}
                onClick={() =>
                  void runTranslation(
                    entries.filter((r) => !r.spanish.trim()),
                    'translate',
                  )
                }
                className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
              >
                <Languages className="h-4 w-4" aria-hidden="true" />
                <span>Traducir al español ({counts.pending})</span>
              </button>
            )}

            {counts.issues > 0 && !translating && (
              <>
                <button
                  type="button"
                  onClick={handleAutoFixAll}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Auto-ajustar líneas y signos</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void runTranslation(
                      entries.filter((r) => issuesById.has(r.id)),
                      'fix',
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 hover:bg-amber-100"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Corregir avisos con IA ({counts.issues})</span>
                </button>
              </>
            )}
          </div>

          {translating && progress && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" aria-hidden="true" />
                  <span>Traduciendo con glosario y reglas de Mega Man Zero 3…</span>
                </span>
                <span className="font-mono tabular-nums">
                  {progress.done} / {progress.total}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full bg-blue-700 transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.round((progress.done / Math.max(1, progress.total)) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {notice && (
            <div
              className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                notice.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800'
                  : notice.kind === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              {notice.kind === 'error' ? (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{notice.text}</span>
            </div>
          )}
        </div>

        {/* Filters */}
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
            {(
              [
                ['all', `Todos (${entries.length})`],
                ['pending', `Pendientes (${counts.pending})`],
                ['translated', `Traducidos (${counts.translated})`],
                ['issues', `Avisos (${counts.issues})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setStatusFilter(id);
                  setPage(0);
                }}
                className={`rounded px-2.5 py-1 font-medium transition-colors ${
                  statusFilter === id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(0);
              }}
              placeholder="Buscar [[ID]] o texto…"
              className="w-full rounded-md border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>

        {/* Table */}
        <div className="mt-4 overflow-x-auto rounded-md border border-slate-200">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="w-36 px-3 py-2.5">[[ID]]</th>
                <th className="px-3 py-2.5">Original (EN)</th>
                <th className="px-3 py-2.5">Traducción (ES)</th>
                <th className="w-36 px-3 py-2.5">Validación</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {pageRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-10 text-center text-sm text-slate-500">
                    {entries.length === 0
                      ? 'Sube tu parte_XX_de_06.txt o pulsa "Cargar ejemplo MMZ3" para probar.'
                      : 'No hay mensajes que coincidan con este filtro.'}
                  </td>
                </tr>
              ) : (
                pageRows.map((row) => {
                  const rowIssues = issuesById.get(row.id) ?? [];
                  const maxVis = row.spanish
                    ? Math.max(
                        0,
                        ...row.spanish.split(/\{fd\}/i).flatMap((box) =>
                          box.split('\n').map((line) => {
                            const noPrefix = row.isOperator
                              ? line.replace(/^(CIEL|SOLDIER|SOLDADO)\{f0\}\{04\}/i, '')
                              : line;
                            return stripControlCodes(noPrefix).length;
                          }),
                        ),
                      )
                    : 0;

                  return (
                    <tr key={row.id} className={rowIssues.length > 0 ? 'bg-amber-50/40' : 'bg-white'}>
                      <td className="px-3 py-2.5 align-top font-mono text-[11px] tabular-nums text-slate-600">
                        <div className="font-semibold text-slate-800">[[{row.id}]]</div>
                        <div className="mt-1 text-slate-400">
                          máx {row.maxLineLen} car/lín · {row.maxBoxLines} lín
                        </div>
                        {row.expectedCodes.length > 0 && (
                          <div className="text-slate-400">{row.expectedCodes.length} cód. {'{..}'}</div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top text-xs">
                        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-800">
                          {row.english}
                        </pre>
                        {row.refPt && (
                          <p className="mt-1.5 text-[11px] italic text-slate-400">
                            REF (PT): {row.refPt}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <textarea
                          rows={Math.max(2, Math.min(6, (row.spanish || row.english).split('\n').length + 1))}
                          value={row.spanish}
                          onChange={(e) => updateRowSpanish(row.id, e.target.value)}
                          placeholder="Traducción conservando códigos {..} y saltos de línea…"
                          className={`w-full rounded border px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-slate-900 focus:outline-none ${
                            rowIssues.length > 0
                              ? 'border-amber-400 bg-amber-50/60 focus:border-amber-600'
                              : 'border-slate-200 bg-white focus:border-blue-600'
                          }`}
                        />
                      </td>
                      <td className="px-3 py-2.5 align-top text-[11px]">
                        {!row.spanish.trim() ? (
                          <span className="text-slate-400">Pendiente</span>
                        ) : rowIssues.length === 0 ? (
                          <div className="space-y-0.5 text-emerald-700">
                            <div className="font-medium">OK</div>
                            <div className="font-mono tabular-nums text-slate-500">
                              línea máx {maxVis}/{row.maxLineLen}
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {rowIssues.map((iss, idx) => (
                              <div key={idx} className="flex items-start gap-1 text-amber-800">
                                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>{iss.detail}</span>
                              </div>
                            ))}
                            <button
                              type="button"
                              onClick={() => handleAutoFixSingle(row)}
                              className="mt-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-800 hover:bg-amber-50"
                            >
                              Auto-ajustar
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {filteredEntries.length > PAGE_SIZE && (
          <div className="mt-3 flex items-center justify-between text-xs text-slate-600">
            <span className="font-mono tabular-nums">
              Mostrando {safePage * PAGE_SIZE + 1}–{Math.min(filteredEntries.length, (safePage + 1) * PAGE_SIZE)} de {filteredEntries.length}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 hover:bg-slate-50 disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Anterior</span>
              </button>
              <span className="px-2 font-mono tabular-nums">
                {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage + 1 >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 hover:bg-slate-50 disabled:opacity-40"
              >
                <span>Siguiente</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Step 3: Export exact [[ID]] txt for build_main.py */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              3. Descargar <span className="font-mono">.txt</span> listo para <span className="font-mono">build_main.py</span>
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Formato exacto <span className="font-mono">[[ID]]</span> + traducción sin <span className="font-mono">REF:</span>, sin comentarios, sin markdown ni numeración.
            </p>
            <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={includeUntranslatedOnExport}
                onChange={(e) => setIncludeUntranslatedOnExport(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
              />
              <span>Incluir textos sin traducir en inglés (mantiene todos los [[ID]])</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={entries.length === 0}
              onClick={handleCopyOutput}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {copiedOutput ? (
                <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copiedOutput ? 'Copiado' : 'Copiar salida'}</span>
            </button>
            <button
              type="button"
              disabled={entries.length === 0}
              onClick={handleDownloadTxt}
              className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>Descargar .txt traducido</span>
            </button>
          </div>
        </div>

        {entries.length > 0 && (
          <pre className="mt-4 max-h-60 overflow-auto rounded-md border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-800">
            {exportOutput.slice(0, 2500)}
            {exportOutput.length > 2500 ? '\n… (vista previa recortada; descarga el .txt completo)' : ''}
          </pre>
        )}
      </section>
    </div>
  );
}

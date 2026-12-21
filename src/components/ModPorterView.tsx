import { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Languages,
  Loader2,
  PackageCheck,
  Search,
  ShieldCheck,
  Square,
  Upload,
} from 'lucide-react';
import { downloadBytes, formatBytes, formatOffset } from '../lib/checksums';
import {
  analyzeMainAgainstMod,
  analyzeModPackage,
  buildAndVerifyModPatch,
  createSampleMmz3ModPackage,
  rebuildModWithSpanish,
  type ModDeepAnalysis,
  type ModRebuildResult,
  type ModTextEntry,
  type ModVerificationReport,
} from '../lib/mmz3ModAnalyzer';
import { getMmz3LineLimit, getMmz3MaxBoxLines } from '../lib/mmz3Script';
import {
  inspectRecursiveModPackage,
  type RecursiveModReport,
} from '../lib/switchFormats';
import { buildSwitchModZip, inspectSwitchMainDiagnostics } from '../lib/switchNso';

type StageStatus = 'pending' | 'active' | 'done' | 'warning' | 'error';

interface PipelineStage {
  id: string;
  label: string;
  status: StageStatus;
  detail?: string;
}

const INITIAL_STAGES: PipelineStage[] = [
  { id: 'load', label: 'Carga de archivos', status: 'pending' },
  { id: 'zip', label: 'Análisis recursivo del ZIP', status: 'pending' },
  { id: 'detect', label: 'Identificación de formatos', status: 'pending' },
  { id: 'extract', label: 'Extracción de textos', status: 'pending' },
  { id: 'translate', label: 'Traducción PT → ES', status: 'pending' },
  { id: 'rebuild', label: 'Reconstrucción segura', status: 'pending' },
  { id: 'patch', label: 'Generación del parche', status: 'pending' },
  { id: 'verify', label: 'Verificación final', status: 'pending' },
];

type DiagFilter = 'all' | 'texts' | 'decompressed' | 'patches' | 'uninterpreted';

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function ModPorterView() {
  const [modSource, setModSource] = useState<File | File[] | null>(null);
  const [modSourceLabel, setModSourceLabel] = useState('');
  const [origMainFile, setOrigMainFile] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [origRomfsFiles, setOrigRomfsFiles] = useState<File[] | null>(null);
  const [origRomfsLabel, setOrigRomfsLabel] = useState('');

  const [titleId, setTitleId] = useState('010025C00D410000');
  const [modName, setModName] = useState('MMZ3_ES_419');
  const [patchFormat, setPatchFormat] = useState<'xdelta' | 'bps'>('xdelta');
  const [strictInPlaceOnly, setStrictInPlaceOnly] = useState(false);

  const [stages, setStages] = useState<PipelineStage[]>(INITIAL_STAGES);
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState('');
  const [banner, setBanner] = useState<{ kind: 'info' | 'success' | 'warning' | 'error'; text: string } | null>(null);

  const [recursiveReport, setRecursiveReport] = useState<RecursiveModReport | null>(null);
  const [deepAnalysis, setDeepAnalysis] = useState<ModDeepAnalysis | null>(null);
  const [modMainBytesRef, setModMainBytesRef] = useState<Uint8Array | null>(null);
  const [entries, setEntries] = useState<ModTextEntry[]>([]);
  const [rebuildResult, setRebuildResult] = useState<ModRebuildResult | null>(null);
  const [verifyReport, setVerifyReport] = useState<ModVerificationReport | null>(null);

  const [diagFilter, setDiagFilter] = useState<DiagFilter>('all');
  const [diagCopied, setDiagCopied] = useState(false);
  const [showDiagText, setShowDiagText] = useState(false);
  const [nsoDiagText, setNsoDiagText] = useState<string>('');
  const [translating, setTranslating] = useState(false);
  const [trProgress, setTrProgress] = useState<{ done: number; total: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const origMainInputRef = useRef<HTMLInputElement>(null);
  const romfsInputRef = useRef<HTMLInputElement>(null);

  const setStage = (id: string, status: StageStatus, detail?: string) => {
    setStages((prev) => prev.map((s) => (s.id === id ? { ...s, status, detail } : s)));
  };

  const resetDownstream = () => {
    setRecursiveReport(null);
    setDeepAnalysis(null);
    setModMainBytesRef(null);
    setEntries([]);
    setRebuildResult(null);
    setVerifyReport(null);
    setNsoDiagText('');
    setBanner(null);
  };

  const handleSelectZip = (file: File | undefined) => {
    if (!file) return;
    resetDownstream();
    setModSource(file);
    setModSourceLabel(`${file.name} (${formatBytes(file.size)})`);
    setStage('load', 'done', `Mod PT: ${file.name}`);
  };

  const handleSelectModFolder = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    const root = (arr[0] as File & { webkitRelativePath?: string }).webkitRelativePath?.split('/')[0] || 'Carpeta mod';
    resetDownstream();
    setModSource(arr);
    setModSourceLabel(`${root}/ (${arr.length} archivos)`);
    setStage('load', 'done', `Carpeta PT: ${arr.length} archivos`);
  };

  const handleSelectOrigMain = async (file: File | undefined) => {
    if (!file) return;
    resetDownstream();
    const bytes = new Uint8Array(await file.arrayBuffer());
    setOrigMainFile({ name: file.name, bytes });
    setStage('load', 'done', `main EN: ${formatBytes(bytes.length)}`);
  };

  const handleSelectOrigRomfs = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    const root = (arr[0] as File & { webkitRelativePath?: string }).webkitRelativePath?.split('/')[0] || 'romfs';
    setOrigRomfsFiles(arr);
    setOrigRomfsLabel(`${root}/ (${arr.length} archivos)`);
  };

  const handleRunFullAnalysis = async (
    overrideModSource?: File | File[],
    overrideOrigMain?: { name: string; bytes: Uint8Array },
  ) => {
    const activeMod = overrideModSource ?? modSource;
    const activeOrig = overrideOrigMain ?? origMainFile;
    if (!activeMod) {
      setBanner({
        kind: 'warning',
        text: 'Primero carga el ZIP o la carpeta extraída del mod portugués.',
      });
      return;
    }

    setBusy(true);
    setBusyText('Iniciando inspección recursiva local…');
    setBanner(null);
    setStages(INITIAL_STAGES.map((s) => (s.id === 'load' ? { ...s, status: 'done' } : s)));
    setRecursiveReport(null);
    setDeepAnalysis(null);
    setEntries([]);
    setRebuildResult(null);
    setVerifyReport(null);

    try {
      setStage('zip', 'active', 'Recorriendo todos los archivos y cabeceras…');
      const rec = await inspectRecursiveModPackage(
        activeMod,
        activeOrig?.bytes ?? null,
        origRomfsFiles,
        (msg) => setBusyText(msg),
      );
      setRecursiveReport(rec);
      if (rec.detectedTitleId) setTitleId(rec.detectedTitleId);

      setStage('zip', 'done', `${rec.totalFiles} archivos escaneados`);
      setStage(
        'detect',
        rec.formatsSummary.length > 0 ? 'done' : 'warning',
        `${rec.formatsSummary.length} formatos · ${rec.decompressedList.length} descomprimidos`,
      );

      // Run deep EN vs PT structural comparison whenever original `main` is provided
      let deep: ModDeepAnalysis | null = null;
      if (activeOrig) {
        setStage('extract', 'active', 'Comparando main original (EN) vs mod portugués…');
        try {
          const pkg = await analyzeModPackage(activeMod, (m) => setBusyText(m));
          if (pkg.mainEntry?.bytes) {
            setModMainBytesRef(pkg.mainEntry.bytes);
            setBusyText('Ejecutando diagnóstico profundo NSO0 / RELA / .data…');
            try {
              const nsoDiag = await inspectSwitchMainDiagnostics(activeOrig.bytes, pkg.mainEntry.bytes);
              setNsoDiagText(nsoDiag.summaryText);
            } catch {
              setNsoDiagText('');
            }
            deep = await analyzeMainAgainstMod(activeOrig.name, activeOrig.bytes, pkg, (m) =>
              setBusyText(m),
            );
            setDeepAnalysis(deep);
            setEntries(deep.entries);
          } else if (pkg.patchEntries.length > 0) {
            deep = await analyzeMainAgainstMod(activeOrig.name, activeOrig.bytes, pkg, (m) =>
              setBusyText(m),
            );
            setDeepAnalysis(deep);
            setEntries(deep.entries);
          } else {
            try {
              const nsoDiag = await inspectSwitchMainDiagnostics(activeOrig.bytes, null);
              setNsoDiagText(nsoDiag.summaryText);
            } catch {
              setNsoDiagText('');
            }
          }
        } catch (e) {
          setBanner({
            kind: 'warning',
            text: `Inspección recursiva completa, pero la comparación con main falló: ${e instanceof Error ? e.message : 'Error desconocido'}`,
          });
        }
      }

      const foundCount = deep?.entries.length ?? 0;
      const anyRealTexts = foundCount > 0 || rec.hasRealTexts;

      if (anyRealTexts) {
        setStage(
          'extract',
          'done',
          foundCount > 0
            ? `${foundCount.toLocaleString('es-ES')} textos EN/PT aislados`
            : `${rec.filesWithTexts.length} archivo(s) con texto`,
        );
        setBanner({
          kind: 'success',
          text:
            foundCount > 0
              ? `Análisis completado: se aislaron ${foundCount.toLocaleString('es-ES')} textos reales del mod portugués (${deep?.pointerRefCount ?? 0} punteros indexados, ${deep?.preservedNonTextCount ?? 0} bloques no textuales conservados). Ya puedes traducirlos al español y generar el parche.`
              : `${rec.concreteDiagnosis} Carga también el archivo main original (EN) para comparar y aislar exactamente los cambios de idioma.`,
        });
      } else {
        // Strict rule: DO NOT mark extraction as done when 0 real PT texts were identified!
        setStage('extract', 'error', 'Sin textos reales identificados');
        setBanner({
          kind: 'warning',
          text: `${rec.concreteDiagnosis} Revisa el diagnóstico inferior y pulsa "Copiar diagnóstico completo" para enviarme las cabeceras exactas.`,
        });
      }
    } catch (e) {
      setStage('zip', 'error', 'Error leyendo paquete');
      setBanner({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo analizar el mod portugués.',
      });
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const handleLoadSample = async () => {
    setBusy(true);
    setBusyText('Generando ejemplo realista (NSO0 EN + mod PT con punteros y tabla de fuentes)…');
    try {
      const sample = await createSampleMmz3ModPackage();
      setModSource(sample.modZipFile);
      setModSourceLabel(`${sample.modZipFile.name} (${formatBytes(sample.modZipFile.size)})`);
      setOrigMainFile({ name: sample.origMainName, bytes: sample.origMainBytes });
      setTitleId('010025C00D410000');
      setModName('MMZ3_ES_EJEMPLO');
      await handleRunFullAnalysis(sample.modZipFile, {
        name: sample.origMainName,
        bytes: sample.origMainBytes,
      });
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const handleTranslateAll = async () => {
    const targets = entries.filter((e) => !e.spanish.trim());
    if (targets.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setTranslating(true);
    setTrProgress({ done: 0, total: targets.length });
    setStage('translate', 'active', `0 / ${targets.length}`);
    setBanner(null);

    const BATCH = 30;
    let done = 0;

    try {
      for (let i = 0; i < targets.length; i += BATCH) {
        if (controller.signal.aborted) break;
        const batch = targets.slice(i, i + BATCH);
        const payload = {
          mode: 'translate',
          items: batch.map((row) => ({
            id: row.id,
            english: row.english,
            refPt: row.portuguese,
            maxLineLen: getMmz3LineLimit(row.english),
            maxBoxLines: getMmz3MaxBoxLines(row.english),
          })),
        };

        const res = await fetch('/api/translate-mmz3-script', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const data = (await res.json()) as {
          translations?: Array<{ id: string; spanish: string }>;
          error?: string;
        };
        if (!res.ok || !Array.isArray(data.translations)) {
          throw new Error(data.error ?? `Error HTTP ${res.status} traduciendo lote.`);
        }
        const map = new Map(data.translations.map((t) => [t.id, t.spanish]));
        setEntries((prev) =>
          prev.map((row) => {
            const tr = map.get(row.id);
            return tr !== undefined ? { ...row, spanish: tr } : row;
          }),
        );
        done += batch.length;
        setTrProgress({ done, total: targets.length });
        setStage('translate', 'active', `${done} / ${targets.length}`);
      }

      if (controller.signal.aborted) {
        setStage('translate', 'warning', `Pausado en ${done} / ${targets.length}`);
      } else {
        setStage('translate', 'done', `${done} textos traducidos`);
        setBanner({
          kind: 'success',
          text: `Traducción lista (${done.toLocaleString('es-ES')} textos). Ahora pulsa "Reconstruir y generar parche".`,
        });
      }
    } catch (e) {
      setStage('translate', 'error', 'Error de traducción');
      setBanner({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo completar la traducción.',
      });
    } finally {
      setTranslating(false);
      abortRef.current = null;
    }
  };

  const handleRebuildAndPatch = async () => {
    if (!deepAnalysis || !origMainFile || !modMainBytesRef) return;
    setBusy(true);
    setBusyText('Reconstruyendo archivo modificado preservando cambios no textuales…');
    setBanner(null);

    try {
      setStage('rebuild', 'active', 'Aplicando solo traducciones españolas…');
      const rebuild = await rebuildModWithSpanish(deepAnalysis, modMainBytesRef, entries, {
        strictInPlaceOnly,
        onProgress: (m) => setBusyText(m),
      });
      setRebuildResult(rebuild);
      setEntries(rebuild.updatedEntries);
      setStage(
        'rebuild',
        rebuild.skippedOverflow > 0 ? 'warning' : 'done',
        `${rebuild.appliedInPlace} en sitio · ${rebuild.relocatedWithPointers} reubicados · ${rebuild.skippedOverflow} omitidos`,
      );

      setStage('patch', 'active', `Creando parche ${patchFormat === 'xdelta' ? 'xdelta3' : 'BPS1'}…`);
      setStage('verify', 'active', 'Re-aplicando parche y verificando SHA-256…');
      const report = await buildAndVerifyModPatch(origMainFile.bytes, rebuild, patchFormat, (m) =>
        setBusyText(m),
      );
      setVerifyReport(report);
      setStage('patch', 'done', `${patchFormat === 'xdelta' ? '.xdelta' : '.bps'} (${formatBytes(report.patchBytes.length)})`);

      if (report.roundTripExactMatch && report.failedVerifications.length === 0) {
        setStage('verify', 'done', `SHA-256 idéntico · ${report.verifiedEntriesReadBack} leídos`);
        setBanner({
          kind: 'success',
          text: `Parche ${patchFormat === 'xdelta' ? 'xdelta3 (.xdelta)' : 'BPS1 (.bps)'} generado y VERIFICADO byte a byte contra el main original (${report.verifiedEntriesReadBack} textos confirmados, ${report.verifiedRelocatedPointers} punteros reubicados verificados).`,
        });
      } else {
        setStage('verify', 'error', `${report.failedVerifications.length} errores`);
        setBanner({
          kind: 'error',
          text: `La verificación detectó discrepancias (${report.roundTripExactMatch ? 'lectura de textos' : `diferencia en offset ${report.mismatchOffset}`}). Revisa el informe antes de usar el parche.`,
        });
      }
    } catch (e) {
      setStage('patch', 'error', 'Error');
      setStage('verify', 'error', 'No verificado');
      setBanner({
        kind: 'error',
        text: e instanceof Error ? e.message : 'Error reconstruyendo o generando el parche.',
      });
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const filteredDiagFiles = useMemo(() => {
    if (!recursiveReport) return [];
    return recursiveReport.files.filter((f) => {
      if (diagFilter === 'texts') return f.status === 'texts_found';
      if (diagFilter === 'decompressed') return Boolean(f.decompressedNote);
      if (diagFilter === 'patches') return f.status === 'patch_detected';
      if (diagFilter === 'uninterpreted') return f.status === 'uninterpreted' || f.status === 'error';
      return true;
    });
  }, [recursiveReport, diagFilter]);

  const buildFullDiagnosticText = () => {
    const parts: string[] = [];
    if (recursiveReport) parts.push(recursiveReport.reportText);
    if (deepAnalysis && deepAnalysis.shiftedHints.length > 0) {
      parts.push(
        '',
        'PISTAS DE TABLA DESPLAZADA:',
        ...deepAnalysis.shiftedHints.map(
          (h) => `- .${h.segment} shift=${h.shift >= 0 ? '+' : ''}${h.shift} "${h.keyword}" @${formatOffset(h.offset)}`,
        ),
      );
    }
    if (nsoDiagText) {
      parts.push('', '=== DIAGNÓSTICO PROFUNDO NSO0 / RELA / .data ===', nsoDiagText);
    }
    return parts.join('\n');
  };

  const handleCopyDiagnostic = async () => {
    const text = buildFullDiagnosticText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setDiagCopied(true);
      window.setTimeout(() => setDiagCopied(false), 2500);
    } catch {
      // Fallback for sandboxed iframes where clipboard API is blocked
      setShowDiagText(true);
      setDiagCopied(false);
    }
  };

  const handleDownloadDiagnostic = () => {
    const text = buildFullDiagnosticText();
    if (!text) return;
    downloadBytes(new TextEncoder().encode(text), 'diagnostico_mod_mmz3.txt');
  };

  const handleExportExtracted = () => {
    if (entries.length === 0) return;
    const blocks = entries.map((e) => {
      const lines = [`[[${e.segment}:0x${e.offset.toString(16)}]]`, e.english];
      if (e.portuguese && e.portuguese !== e.english) {
        lines.push(`REF: ${e.portuguese.replace(/\r?\n/g, ' ')}`);
      }
      return lines.join('\n');
    });
    downloadBytes(new TextEncoder().encode(`${blocks.join('\n\n')}\n`), `${modName}_extraidos_EN_PT.txt`);
  };

  const handleExportTranslationsCsv = () => {
    if (entries.length === 0) return;
    const lines = ['id,segment,offset,encoding,slotMaxBytes,pointerRefs,status,english,portuguese,spanish'];
    for (const e of entries) {
      lines.push(
        [
          e.id,
          e.segment,
          formatOffset(e.offset),
          e.encoding,
          String(e.slotMaxBytes),
          String(e.pointerRefs.length),
          e.status ?? 'pending',
          e.english,
          e.portuguese,
          e.spanish,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }
    downloadBytes(new TextEncoder().encode(`\uFEFF${lines.join('\r\n')}`), `${modName}_traducciones_ES.csv`);
  };

  const handleExportReport = () => {
    const sections: string[] = [];
    if (recursiveReport) sections.push(recursiveReport.reportText);
    if (verifyReport) sections.push('', verifyReport.reportText);
    if (sections.length === 0) return;
    downloadBytes(new TextEncoder().encode(sections.join('\n')), `${modName}_informe_verificacion.txt`);
  };

  const handleExportModifiedMain = () => {
    if (!rebuildResult) return;
    downloadBytes(rebuildResult.modifiedMainBytes, 'main');
  };

  const handleExportLayeredZip = async () => {
    if (!rebuildResult) return;
    const zipBytes = await buildSwitchModZip({
      titleId,
      modName,
      fileName: 'main',
      patchedBytes: rebuildResult.modifiedMainBytes,
      isNso0: Boolean(deepAnalysis?.modHeader),
      buildId: deepAnalysis?.modHeader?.shortBuildId,
    });
    downloadBytes(zipBytes, `${modName}_Switch_LayeredFS.zip`);
  };

  const handleExportPatch = () => {
    if (!verifyReport) return;
    downloadBytes(
      verifyReport.patchBytes,
      `${modName}.${verifyReport.patchFormat === 'xdelta' ? 'xdelta' : 'bps'}`,
    );
  };

  const translatedCount = entries.filter((e) => e.spanish.trim().length > 0).length;

  return (
    <div className="space-y-6">
      {/* Stage progress bar */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Portar mod portugués al español (análisis + parche xdelta3)
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Inspección recursiva de ZIP/carpeta, detección de formatos Switch/Capcom (`NSO0`, `ARC`, `GMD`, `Yaz0`, `zlib`, `IPS`/`BPS`/`xdelta3`), extracción y verificación 100% local.
            </p>
          </div>
          <button
            type="button"
            disabled={busy || translating}
            onClick={() => void handleLoadSample()}
            className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            Probar con ejemplo realista
          </button>
        </div>

        <ol className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {stages.map((st, idx) => (
            <li
              key={st.id}
              className={`rounded-md border px-3 py-2 text-xs ${
                st.status === 'done'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : st.status === 'active'
                    ? 'border-blue-300 bg-blue-50 text-blue-900'
                    : st.status === 'warning'
                      ? 'border-amber-300 bg-amber-50 text-amber-900'
                      : st.status === 'error'
                        ? 'border-red-300 bg-red-50 text-red-900'
                        : 'border-slate-200 bg-slate-50 text-slate-500'
              }`}
            >
              <div className="flex items-center gap-1.5 font-medium">
                <span className="font-mono tabular-nums">{idx + 1}.</span>
                {st.status === 'active' && <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />}
                {st.status === 'done' && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />}
                {st.status === 'warning' && <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />}
                {st.status === 'error' && <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-700" aria-hidden="true" />}
                <span className="truncate">{st.label}</span>
              </div>
              {st.detail && <p className="mt-0.5 truncate text-[11px] opacity-85">{st.detail}</p>}
            </li>
          ))}
        </ol>
      </section>

      {/* Uploads */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <h3 className="text-sm font-semibold text-slate-900">1. Archivos de entrada (locales en tu navegador)</h3>
        <div className="mt-3 grid gap-3 md:grid-cols-2 lg:grid-cols-4">
          <input ref={zipInputRef} type="file" accept=".zip,.nso,.bin,*" className="hidden" onChange={(e) => { handleSelectZip(e.target.files?.[0]); e.target.value = ''; }} />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
            className="hidden"
            onChange={(e) => { handleSelectModFolder(e.target.files); e.target.value = ''; }}
          />
          <input ref={origMainInputRef} type="file" className="hidden" onChange={(e) => { void handleSelectOrigMain(e.target.files?.[0]); e.target.value = ''; }} />
          <input
            ref={romfsInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
            className="hidden"
            onChange={(e) => { handleSelectOrigRomfs(e.target.files); e.target.value = ''; }}
          />

          <button type="button" onClick={() => zipInputRef.current?.click()} className="flex flex-col items-start gap-1 rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-left hover:bg-slate-100">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <Upload className="h-3.5 w-3.5 text-blue-700" aria-hidden="true" />
              ZIP del mod portugués
            </span>
            <span className="truncate w-full text-[11px] text-slate-500">{modSourceLabel || 'Incluye subcarpetas y sin extensión'}</span>
          </button>

          <button type="button" onClick={() => folderInputRef.current?.click()} className="flex flex-col items-start gap-1 rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-left hover:bg-slate-100">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <FolderOpen className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
              O carpeta extraída del mod
            </span>
            <span className="truncate w-full text-[11px] text-slate-500">Útil para mods RAR, 7z o &gt; 350 MB</span>
          </button>

          <button type="button" onClick={() => origMainInputRef.current?.click()} className="flex flex-col items-start gap-1 rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-left hover:bg-slate-100">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <Upload className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
              main original (EN)
            </span>
            <span className="truncate w-full text-[11px] text-slate-500">
              {origMainFile ? `${origMainFile.name} (${formatBytes(origMainFile.bytes.length)})` : 'exefs/main de Nintendo Switch'}
            </span>
          </button>

          <button type="button" onClick={() => romfsInputRef.current?.click()} className="flex flex-col items-start gap-1 rounded-md border border-dashed border-slate-300 bg-slate-50 p-3 text-left hover:bg-slate-100">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <FolderOpen className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
              RomFS original Eden (opcional)
            </span>
            <span className="truncate w-full text-[11px] text-slate-500">{origRomfsLabel || 'Modo Completo (Full) para comparar'}</span>
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy || !modSource}
            onClick={() => void handleRunFullAnalysis()}
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
            <span>{busy ? busyText || 'Analizando…' : 'Analizar mod recursivamente'}</span>
          </button>

          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
            <label className="inline-flex items-center gap-1.5">
              <span>Title ID</span>
              <input
                type="text"
                value={titleId}
                onChange={(e) => setTitleId(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16))}
                className="w-36 rounded border border-slate-200 px-2 py-1 font-mono text-[11px] text-slate-900"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <span>Nombre</span>
              <input
                type="text"
                value={modName}
                onChange={(e) => setModName(e.target.value)}
                className="w-32 rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-900"
              />
            </label>
          </div>
        </div>

        {banner && (
          <div
            className={`mt-4 flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
              banner.kind === 'error'
                ? 'border-red-200 bg-red-50 text-red-800'
                : banner.kind === 'warning'
                  ? 'border-amber-200 bg-amber-50 text-amber-900'
                  : banner.kind === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    : 'border-slate-200 bg-slate-50 text-slate-700'
            }`}
          >
            {banner.kind === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : banner.kind === 'warning' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{banner.text}</span>
          </div>
        )}
      </section>

      {/* Recursive Format & Diagnostic Report (ALWAYS visible so user always finds it) */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              2. Diagnóstico recursivo del mod
              {recursiveReport ? ` (${recursiveReport.totalFiles} archivos)` : ''}
            </h3>
            <p className="mt-0.5 text-xs text-slate-600">
              {recursiveReport
                ? recursiveReport.concreteDiagnosis
                : 'Carga el ZIP o carpeta del mod portugués arriba y pulsa "Analizar mod recursivamente". Aquí aparecerá el diagnóstico completo con cabeceras y botón para copiarlo.'}
            </p>
          </div>
          {recursiveReport && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowDiagText((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{showDiagText ? 'Ocultar texto' : 'Ver texto para copiar'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadDiagnostic}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Descargar .txt</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyDiagnostic()}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800"
              >
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{diagCopied ? 'Copiado' : 'Copiar diagnóstico completo'}</span>
              </button>
            </div>
          )}
        </div>

        {recursiveReport && showDiagText && (
          <textarea
            readOnly
            rows={10}
            value={[
              recursiveReport.reportText,
              ...(deepAnalysis && deepAnalysis.shiftedHints.length > 0
                ? [
                    '',
                    'PISTAS DE TABLA DESPLAZADA:',
                    ...deepAnalysis.shiftedHints.map(
                      (h) => `- .${h.segment} shift=${h.shift >= 0 ? '+' : ''}${h.shift} "${h.keyword}" @${formatOffset(h.offset)}`,
                    ),
                  ]
                : []),
              ...(nsoDiagText
                ? ['', '=== DIAGNÓSTICO PROFUNDO NSO0 / RELA / .data ===', nsoDiagText]
                : []),
            ].join('\n')}
            onFocus={(e) => e.currentTarget.select()}
            className="mt-3 w-full rounded-md border border-slate-300 bg-slate-50 p-3 font-mono text-[11px] leading-relaxed text-slate-800"
          />
        )}

        {recursiveReport && (
          <>
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
            <span>Formatos: <strong className="font-mono text-slate-900">{recursiveReport.formatsSummary.map((f) => `${f.label} (${f.count})`).join(' · ')}</strong></span>
          </div>

          {recursiveReport.embeddedGbaHits.length > 0 && (
            <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <strong>Cabeceras GBA detectadas dentro del paquete:</strong>{' '}
              {recursiveReport.embeddedGbaHits
                .map((h) => `${h.gameCode} (${h.gameTitle}) en .${h.segment} @${formatOffset(h.offset)}`)
                .join(' · ')}
            </div>
          )}

          {deepAnalysis && deepAnalysis.shiftedHints.length > 0 && (
            <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <strong>Posible tabla de caracteres desplazada:</strong>{' '}
              {deepAnalysis.shiftedHints
                .map((h) => `.${h.segment} desplazamiento ${h.shift >= 0 ? '+' : ''}${h.shift} ("${h.keyword}" @${formatOffset(h.offset)})`)
                .join(' · ')}
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-1 border-b border-slate-200 pb-2 text-xs">
            {(
              [
                ['all', `Todos (${recursiveReport.files.length})`],
                ['texts', `Con texto (${recursiveReport.filesWithTexts.length})`],
                ['decompressed', `Descomprimidos (${recursiveReport.decompressedList.length})`],
                ['patches', `Parches (${recursiveReport.patchFiles.length})`],
                ['uninterpreted', `Sin interpretar (${recursiveReport.uninterpretedFiles.length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setDiagFilter(id)}
                className={`rounded px-2.5 py-1 font-medium ${
                  diagFilter === id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="mt-3 max-h-80 overflow-auto rounded-md border border-slate-200">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2">Archivo / ruta</th>
                  <th className="px-3 py-2">Ext.</th>
                  <th className="px-3 py-2">Formato / cabecera</th>
                  <th className="px-3 py-2 text-right">Tamaño</th>
                  <th className="px-3 py-2">Resultado / motivo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredDiagFiles.slice(0, 200).map((f) => (
                  <tr key={f.path} className="align-top hover:bg-slate-50">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-800 break-all">
                      {f.path}
                      {f.matchedOrigPath && (
                        <div className="text-[10px] text-slate-500">
                          RomFS: {f.differsFromOrig ? 'modificado vs original' : 'idéntico al original'}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">{f.extension}</td>
                    <td className="px-3 py-2 text-[11px] text-slate-700">
                      <div className="font-medium">{f.format.label}</div>
                      {f.format.headerHex && (
                        <div className="font-mono text-[10px] text-slate-400">{f.format.headerHex.slice(0, 23)}</div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {formatBytes(f.size)}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-slate-700">
                      {f.status === 'texts_found' && (
                        <span className="font-medium text-emerald-700">{f.textCount.toLocaleString('es-ES')} textos</span>
                      )}
                      {f.status === 'patch_detected' && (
                        <span className="font-medium text-blue-700">Parche detectado</span>
                      )}
                      {f.status === 'decompressed' && (
                        <span className="font-medium text-slate-700">Descomprimido</span>
                      )}
                      {f.status === 'uninterpreted' && (
                        <span className="font-medium text-amber-700">Sin interpretar</span>
                      )}
                      {f.status === 'error' && (
                        <span className="font-medium text-red-700">Error</span>
                      )}
                      {f.status === 'media_skipped' && (
                        <span className="text-slate-400">Recurso/media</span>
                      )}
                      {f.decompressedNote && <div className="text-[10px] text-slate-500">{f.decompressedNote}</div>}
                      {f.reason && <div className="text-[10px] text-slate-500">{f.reason}</div>}
                      {f.textSamples.length > 0 && (
                        <div className="mt-0.5 font-mono text-[10px] text-slate-500 truncate max-w-xs">
                          “{f.textSamples[0]}”
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </section>

      {/* Translation + Safe Rebuild + xdelta3 Verification */}
      {deepAnalysis && entries.length > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                3. Textos extraídos, traducción y reconstrucción ({entries.length.toLocaleString('es-ES')} cadenas)
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                {deepAnalysis.pointerRefCount} referencias de puntero indexadas · {deepAnalysis.preservedNonTextCount} bloques no textuales conservados del mod PT · Traducidas: {translatedCount}/{entries.length}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {translating ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700"
                >
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Detener ({trProgress?.done ?? 0}/{trProgress?.total ?? 0})</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleTranslateAll()}
                  disabled={translatedCount >= entries.length}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50"
                >
                  <Languages className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Traducir PT → ES ({entries.length - translatedCount})</span>
                </button>
              )}
            </div>
          </div>

          <div className="max-h-96 overflow-auto rounded-md border border-slate-200">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2">Offset / Ref.</th>
                  <th className="px-3 py-2">Original (EN)</th>
                  <th className="px-3 py-2">Portugués (mod)</th>
                  <th className="px-3 py-2">Español (ES-419)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {entries.slice(0, 100).map((row) => (
                  <tr key={row.id} className="align-top">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                      <div>.{row.segment} {formatOffset(row.offset)}</div>
                      <div className="text-[10px] text-slate-400">
                        {row.encoding.toUpperCase()} · máx {row.slotMaxBytes} B · {row.pointerRefs.length} ptr
                      </div>
                      {row.status && row.status !== 'pending' && (
                        <div className={`text-[10px] font-medium ${row.status === 'skipped_overflow' ? 'text-amber-700' : 'text-emerald-700'}`}>
                          {row.status === 'relocated'
                            ? `Reubicado → ${formatOffset(row.relocatedToOffset ?? 0)}`
                            : row.status === 'in_place'
                              ? 'En su sitio'
                              : row.status === 'skipped_overflow'
                                ? 'Excede (PT seguro)'
                                : 'PT intacto'}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-600 whitespace-pre-wrap break-words max-w-[200px]">
                      {row.english}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-pre-wrap break-words max-w-[200px]">
                      {row.portuguese}
                    </td>
                    <td className="px-3 py-2 min-w-[240px]">
                      <textarea
                        rows={2}
                        value={row.spanish}
                        onChange={(e) => {
                          const v = e.target.value;
                          setEntries((prev) => prev.map((r) => (r.id === row.id ? { ...r, spanish: v } : r)));
                        }}
                        placeholder="Traducción al español…"
                        className="w-full rounded border border-slate-200 px-2 py-1 font-mono text-[11px] text-slate-900 focus:border-blue-600 focus:outline-none"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Rebuild & Patch bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-200 bg-slate-50 p-3.5">
            <div className="flex flex-wrap items-center gap-3 text-xs text-slate-700">
              <label className="inline-flex items-center gap-1.5">
                <span className="font-medium">Formato de parche:</span>
                <select
                  value={patchFormat}
                  onChange={(e) => setPatchFormat(e.target.value as 'xdelta' | 'bps')}
                  className="rounded border border-slate-200 bg-white px-2 py-1 text-xs"
                >
                  <option value="xdelta">xdelta3 (.xdelta / VCDIFF)</option>
                  <option value="bps">BPS1 (.bps)</option>
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={strictInPlaceOnly}
                  onChange={(e) => setStrictInPlaceOnly(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
                />
                <span>Solo en su sitio (no reubicar punteros)</span>
              </label>
            </div>
            <button
              type="button"
              disabled={busy || translatedCount === 0}
              onClick={() => void handleRebuildAndPatch()}
              className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              <span>Reconstruir y verificar parche</span>
            </button>
          </div>

          {/* Verification panel */}
          {verifyReport && (
            <div className="rounded-md border border-slate-200 bg-white p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-slate-900">
                  Verificación final del parche ({verifyReport.patchFormat === 'xdelta' ? 'xdelta3' : 'BPS1'})
                </h4>
                <span className={`text-xs font-semibold ${verifyReport.roundTripExactMatch ? 'text-emerald-700' : 'text-red-700'}`}>
                  {verifyReport.roundTripExactMatch ? 'VERIFICADO BYTE A BYTE' : 'CON DISCREPANCIAS'}
                </span>
              </div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-700">
                {verifyReport.reportText}
              </pre>
            </div>
          )}

          {/* All 5 requested exports */}
          <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" onClick={handleExportExtracted} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Textos extraídos (.txt)</span>
            </button>
            <button type="button" onClick={handleExportTranslationsCsv} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
              <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Traducciones (.csv)</span>
            </button>
            <button type="button" disabled={!recursiveReport && !verifyReport} onClick={handleExportReport} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Informe (.txt)</span>
            </button>
            <button type="button" disabled={!rebuildResult} onClick={handleExportModifiedMain} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>main modificado</span>
            </button>
            <button type="button" disabled={!rebuildResult} onClick={() => void handleExportLayeredZip()} className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              <PackageCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Mod Switch (.zip)</span>
            </button>
            <button type="button" disabled={!verifyReport} onClick={handleExportPatch} className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Parche final (.{patchFormat === 'xdelta' ? 'xdelta' : 'bps'})</span>
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

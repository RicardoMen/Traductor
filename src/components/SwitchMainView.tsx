import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crosshair,
  Download,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Languages,
  Loader2,
  PackageCheck,
  Save,
  Search,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { downloadBytes, formatBytes, formatOffset } from '../lib/checksums';
import { getMmz3LineLimit, getMmz3MaxBoxLines } from '../lib/mmz3Script';
import { stripSpanishAccents, type StringKind } from '../lib/nds';
import {
  buildSwitchModZip,
  createSampleSwitchNso,
  detectUploadedContainer,
  diffSwitchNsoFiles,
  extractSwitchInputsFromZip,
  findMmz3Clusters,
  getSwitchEncodedByteLength,
  inspectSwitchMainDiagnostics,
  parseSwitchFile,
  rebuildSwitchFile,
  type SwitchCluster,
  type SwitchEncoding,
  type SwitchMainDiagnostics,
  type SwitchParsedFile,
  type SwitchSegmentName,
  type SwitchStringEntry,
} from '../lib/switchNso';
import { Mmz3ScriptView } from './Mmz3ScriptView';
import { ModPorterView } from './ModPorterView';
import {
  GLYPH_PROBE_PRESETS,
  buildGlyphProbeText,
  inspectZeroGlyphCodes,
  type ZeroGlyphInspection,
} from '../lib/zeroGlyphProbe';
import { compareTwoMainFiles, type NsoBinaryDiffReport } from '../lib/nsoBinaryDiff';

type SwitchMode = 'porter' | 'script' | 'binary';
type KindFilter = 'dialogue_menu' | 'dialogue' | 'menu' | 'mmz3' | 'all';
type StatusFilter = 'all' | 'pending' | 'translated' | 'overflow';
type EncodingChoice = 'auto' | SwitchEncoding;

const PAGE_SIZE = 50;

const KIND_LABELS: Record<StringKind, string> = {
  dialogue: 'Diálogo',
  menu: 'Menú',
  technical: 'Técnico',
  noise: 'Otros',
};

function parseHexOffset(raw: string): number | null {
  const clean = raw.trim().replace(/^0x/i, '');
  if (!clean) return null;
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  const val = Number.parseInt(clean, 16);
  return Number.isFinite(val) ? val : null;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function SwitchMainView() {
  const [switchMode, setSwitchMode] = useState<SwitchMode>('binary');
  const [titleId, setTitleId] = useState('010025C00D410000');
  const [modName, setModName] = useState('MMZ3_ES');
  const [encodingChoice, setEncodingChoice] = useState<EncodingChoice>('auto');
  const [includeTextSeg, setIncludeTextSeg] = useState(false);
  const [strictOriginalLength, setStrictOriginalLength] = useState(false);
  const [avoidAccents, setAvoidAccents] = useState(false);

  const [rawBytes, setRawBytes] = useState<Uint8Array | null>(null);
  const [baseFileName, setBaseFileName] = useState<string>('main');
  const [modRawBytes, setModRawBytes] = useState<Uint8Array | null>(null);
  const [modFileName, setModFileName] = useState<string>('');
  const [parsedFile, setParsedFile] = useState<SwitchParsedFile | null>(null);
  const [entries, setEntries] = useState<SwitchStringEntry[]>([]);
  const [savedByKey, setSavedByKey] = useState<Record<string, string>>({});

  const [segmentFilter, setSegmentFilter] = useState<'all' | SwitchSegmentName>('all');
  const [kindFilter, setKindFilter] = useState<KindFilter>('dialogue_menu');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [rangeStartHex, setRangeStartHex] = useState('');
  const [rangeEndHex, setRangeEndHex] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(0);

  const [loading, setLoading] = useState(false);
  const [loadingText, setLoadingText] = useState('');
  const [translating, setTranslating] = useState(false);
  const [translateProgress, setTranslateProgress] = useState<{ done: number; total: number } | null>(null);
  const [translateNotice, setTranslateNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [diagnostics, setDiagnostics] = useState<SwitchMainDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagCopied, setDiagCopied] = useState(false);
  const [glyphInspection, setGlyphInspection] = useState<ZeroGlyphInspection | null>(null);
  const [glyphLoading, setGlyphLoading] = useState(false);
  const [glyphCopied, setGlyphCopied] = useState(false);
  const [glyphPresetId, setGlyphPresetId] = useState<string>('f0-10');
  const [binaryDiff, setBinaryDiff] = useState<NsoBinaryDiffReport | null>(null);
  const [binaryDiffLoading, setBinaryDiffLoading] = useState(false);
  const [binaryDiffCopied, setBinaryDiffCopied] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const modFileInputRef = useRef<HTMLInputElement>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const storageKey = useMemo(() => {
    const id = parsedFile?.nsoHeader?.shortBuildId || titleId.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16) || 'MAIN';
    return `forjarom_switch_${id}`;
  }, [parsedFile, titleId]);

  const entryStableKey = (row: Pick<SwitchStringEntry, 'segment' | 'offset' | 'encoding'>) =>
    `${row.segment}:${row.offset}:${row.encoding}`;

  // Union of savedByKey and active entries so counts and JSON export are never stale
  const mergedSavedMap = useMemo(() => {
    const out: Record<string, string> = { ...savedByKey };
    for (const row of entries) {
      if (row.spanish.trim().length > 0) {
        out[entryStableKey(row)] = row.spanish;
      }
    }
    return out;
  }, [savedByKey, entries]);

  const totalSavedCount = useMemo(() => Object.keys(mergedSavedMap).length, [mergedSavedMap]);

  // Auto-save to localStorage
  useEffect(() => {
    if (!parsedFile || totalSavedCount === 0) return;
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          titleId,
          buildId: parsedFile.nsoHeader?.buildIdHex ?? null,
          translations: mergedSavedMap,
        }),
      );
    } catch {
      // Ignore localStorage quota exceeded; user can save .json
    }
  }, [mergedSavedMap, totalSavedCount, storageKey, parsedFile, titleId]);

  const getRowLimit = (row: SwitchStringEntry): number =>
    strictOriginalLength ? row.originalSlotBytes : row.maxBytes;

  const isRowOverflow = (row: SwitchStringEntry): boolean => {
    if (!row.spanish.trim()) return false;
    return getSwitchEncodedByteLength(row.spanish, row.encoding) > getRowLimit(row);
  };

  const loadAndParseBytes = async (
    fileName: string,
    bytes: Uint8Array,
    forcedEncoding?: EncodingChoice,
    forcedIncludeText?: boolean,
  ) => {
    setLoading(true);
    setLoadingText('Leyendo cabecera de Switch (NSO0)…');
    setStatusMessage(null);
    setTranslateNotice(null);

    try {
      const parsed = await parseSwitchFile(fileName, bytes, {
        encodingMode: forcedEncoding ?? encodingChoice,
        minLength: 4,
        includeTextSegment: forcedIncludeText ?? includeTextSeg,
        onProgress: (msg) => setLoadingText(msg),
      });

      const keyForRestore = `forjarom_switch_${
        parsed.nsoHeader?.shortBuildId || titleId.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16) || 'MAIN'
      }`;
      let restored: Record<string, string> = {};
      try {
        const rawSaved = localStorage.getItem(keyForRestore);
        if (rawSaved) {
          const obj = JSON.parse(rawSaved) as { translations?: Record<string, string> };
          if (obj.translations && typeof obj.translations === 'object') {
            restored = obj.translations;
          }
        }
      } catch {
        restored = {};
      }

      const mergedEntries = parsed.strings.map((s) => {
        const sp = restored[entryStableKey(s)];
        return sp ? { ...s, spanish: sp } : s;
      });

      setRawBytes(bytes);
      setParsedFile(parsed);
      setEntries(mergedEntries);
      setSavedByKey(restored);
      setSegmentFilter('all');
      setRangeStartHex('');
      setRangeEndHex('');
      setPage(0);
      setDiagnostics(null);

      const restoredCount = Object.keys(restored).length;
      const hintNote =
        parsed.mmz3HintCount > 0
          ? ` · ${parsed.mmz3HintCount} líneas con pistas de Mega Man Zero 3`
          : '';
      const restoredNote =
        restoredCount > 0 ? ` · ${restoredCount} traducciones restauradas de este navegador` : '';

      if (parsed.strings.length > 0) {
        setStatusMessage({
          kind: 'success',
          text: `"${fileName}" leído (${parsed.formatLabel}): ${parsed.dialogueCount.toLocaleString('es-ES')} diálogos y ${parsed.menuCount.toLocaleString('es-ES')} menús detectados${hintNote}${restoredNote}.`,
        });
      } else {
        setStatusMessage({
          kind: 'info',
          text: `"${fileName}" (${parsed.formatLabel}) se descomprimió correctamente, pero no aparecieron diálogos en inglés en UTF-8/UTF-16LE. Revisa el diagnóstico de abajo o prueba activar .text.`,
        });
      }
      if (parsed.dialogueCount < 20) {
        void inspectSwitchMainDiagnostics(bytes, modRawBytes)
          .then((d) => setDiagnostics(d))
          .catch(() => {});
      }
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo analizar el archivo de Switch.',
      });
    } finally {
      setLoading(false);
      setLoadingText('');
    }
  };

  const runEnVsPtDiff = async (
    enName: string,
    enBytes: Uint8Array,
    ptBytes: Uint8Array,
    ptName: string,
  ) => {
    setLoading(true);
    setLoadingText('Comparando main original (EN) vs mod en portugués (PT)…');
    setStatusMessage(null);
    setTranslateNotice(null);

    try {
      const diffed = await diffSwitchNsoFiles(enName, enBytes, ptBytes, (m) => setLoadingText(m));
      const keyForRestore = `forjarom_switch_${
        diffed.nsoHeader?.shortBuildId || titleId.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16) || 'MAIN'
      }`;
      let restored: Record<string, string> = {};
      try {
        const rawSaved = localStorage.getItem(keyForRestore);
        if (rawSaved) {
          const obj = JSON.parse(rawSaved) as { translations?: Record<string, string> };
          if (obj.translations && typeof obj.translations === 'object') restored = obj.translations;
        }
      } catch {
        restored = {};
      }

      const merged = diffed.strings.map((s) => {
        const sp = restored[entryStableKey(s)];
        return sp ? { ...s, spanish: sp } : s;
      });

      setRawBytes(enBytes);
      setBaseFileName(enName);
      setModRawBytes(ptBytes);
      setModFileName(ptName);
      setParsedFile(diffed);
      setEntries(merged);
      setSavedByKey(restored);
      setSegmentFilter('all');
      setRangeStartHex('');
      setRangeEndHex('');
      setPage(0);

      if (diffed.strings.length > 0) {
        const isZero = diffed.strings.some((e) => e.encoding === 'zero');
        setStatusMessage({
          kind: diffed.sizeMismatchWarning ? 'info' : 'success',
          text: isZero
            ? `Diálogos del main original cargados: ${diffed.strings.length.toLocaleString('es-ES')} mensajes detectados.`
            : `Comparación EN vs PT lista: se aislaron ${diffed.strings.length.toLocaleString('es-ES')} textos modificados por "${ptName}" (sin música, shaders ni código)${diffed.sizeMismatchWarning ? ` · Aviso: ${diffed.sizeMismatchWarning}` : ''}.`,
        });
      } else {
        setStatusMessage({
          kind: 'info',
          text: 'No se detectaron textos legibles distintos entre ambos archivos main. Revisa el diagnóstico de abajo para ver en qué segmento y formato están los diálogos.',
        });
      }
      if (diffed.dialogueCount < 20) {
        void inspectSwitchMainDiagnostics(enBytes, ptBytes)
          .then((d) => setDiagnostics(d))
          .catch(() => {});
      }
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo comparar ambos archivos main.',
      });
    } finally {
      setLoading(false);
      setLoadingText('');
    }
  };

  const resolveMainFromUpload = async (
    file: File,
  ): Promise<{ fileName: string; bytes: Uint8Array } | null> => {
    const container = await detectUploadedContainer(file);
    if (container === 'rar') {
      throw new Error(
        'Este archivo es un RAR (no ZIP). Descomprímelo en tu PC con WinRAR o 7-Zip y sube solo el archivo exefs/main.',
      );
    }
    if (container === '7z') {
      throw new Error(
        'Este archivo es un 7-Zip (.7z). Descomprímelo en tu PC y sube solo el archivo exefs/main.',
      );
    }

    // Load NSO0 or loose non-ZIP binary directly (even if filename has an unexpected extension)
    if (container === 'nso0' || (container !== 'zip' && !file.name.toLowerCase().endsWith('.zip'))) {
      if (file.size > 512 * 1024 * 1024) {
        setStatusMessage({
          kind: 'error',
          text: 'El binario suelto supera el límite de 512 MB en navegador.',
        });
        return null;
      }
      const raw = new Uint8Array(await file.arrayBuffer());
      return { fileName: file.name, bytes: raw };
    }

    setLoading(true);
    setLoadingText(`Buscando "main" dentro de "${file.name}" sin extraer archivos pesados…`);
    const items = await extractSwitchInputsFromZip(file, { onlyMainOrScripts: true });
    const mains = items.filter((i) => i.kind === 'main');
    if (mains.length > 0) {
      return { fileName: mains[0].fileName, bytes: mains[0].bytes };
    }
    const scripts = items.filter((i) => i.kind === 'script');
    if (scripts.length > 0) {
      setSwitchMode('script');
      setStatusMessage({
        kind: 'info',
        text: `El .zip contiene ${scripts.length} archivo(s) de guion (.txt). Cambié a "Guion [[ID]]" — súbelo ahí para traducirlo.`,
      });
      return null;
    }
    setStatusMessage({
      kind: 'error',
      text: `No se encontró un archivo "main" (NSO0) dentro de "${file.name}". Si el .zip contiene una carpeta anidada o pesa más de 2 GB, extrae solo el archivo exefs/main y súbelo suelto.`,
    });
    return null;
  };

  const handleUploadFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const resolved = await resolveMainFromUpload(file);
      if (!resolved) {
        setLoading(false);
        setLoadingText('');
        return;
      }
      setBaseFileName(resolved.fileName);
      if (modRawBytes) {
        await runEnVsPtDiff(resolved.fileName, resolved.bytes, modRawBytes, modFileName || 'mod_pt');
      } else {
        await loadAndParseBytes(resolved.fileName, resolved.bytes);
      }
    } catch (e) {
      setLoading(false);
      setLoadingText('');
      setStatusMessage({
        kind: 'error',
        text:
          e instanceof Error
            ? `${e.message} (si el .zip es muy grande, descomprime solo el archivo exefs/main y súbelo suelto)`
            : 'No se pudo leer el archivo subido. Descomprime solo exefs/main y súbelo suelto.',
      });
    }
  };

  const handleUploadModFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const resolved = await resolveMainFromUpload(file);
      if (!resolved) {
        setLoading(false);
        setLoadingText('');
        return;
      }
      setModRawBytes(resolved.bytes);
      setModFileName(resolved.fileName);
      if (rawBytes) {
        await runEnVsPtDiff(baseFileName, rawBytes, resolved.bytes, resolved.fileName);
      } else {
        await loadAndParseBytes(resolved.fileName, resolved.bytes);
        setStatusMessage({
          kind: 'info',
          text: `Mod en portugués "${resolved.fileName}" cargado. Ahora sube el "main" original en inglés para filtrar solo los textos cambiados.`,
        });
      }
    } catch (e) {
      setLoading(false);
      setLoadingText('');
      setStatusMessage({
        kind: 'error',
        text:
          e instanceof Error
            ? `${e.message} (si el .zip es muy grande, descomprime solo el archivo exefs/main y súbelo suelto)`
            : 'No se pudo leer el mod .zip/main. Descomprime solo exefs/main y súbelo suelto.',
      });
    }
  };

  const handleLoadSample = async () => {
    const sample = await createSampleSwitchNso();
    setTitleId('010025C00D410000');
    setModName('MMZ3_ES');
    await loadAndParseBytes(sample.fileName, sample.bytes, 'auto', false);
  };

  const handleRescan = async (nextEnc: EncodingChoice, nextText: boolean) => {
    setEncodingChoice(nextEnc);
    setIncludeTextSeg(nextText);
    if (rawBytes && parsedFile) {
      await loadAndParseBytes(parsedFile.fileName, rawBytes, nextEnc, nextText);
    }
  };

  const handleRunDiagnostics = async () => {
    if (!rawBytes) return;
    setDiagLoading(true);
    setDiagCopied(false);
    try {
      const diag = await inspectSwitchMainDiagnostics(rawBytes, modRawBytes);
      setDiagnostics(diag);
    } finally {
      setDiagLoading(false);
    }
  };

  const handleCopyDiagnostics = async () => {
    if (!diagnostics) return;
    try {
      await navigator.clipboard.writeText(diagnostics.summaryText);
      setDiagCopied(true);
      window.setTimeout(() => setDiagCopied(false), 2000);
    } catch {
      setDiagCopied(false);
    }
  };

  const handleDownloadDiagnostics = () => {
    if (!diagnostics) return;
    downloadBytes(new TextEncoder().encode(diagnostics.summaryText), 'diagnostico_main_mmz3.txt');
  };

  const handleInspectGlyphs = async () => {
    if (!rawBytes) return;
    setGlyphLoading(true);
    setGlyphCopied(false);
    try {
      await new Promise((r) => setTimeout(r, 0));
      const report = inspectZeroGlyphCodes(rawBytes, modRawBytes);
      setGlyphInspection(report);
    } finally {
      setGlyphLoading(false);
    }
  };

  const handleCopyGlyphReport = async () => {
    if (!glyphInspection) return;
    try {
      await navigator.clipboard.writeText(glyphInspection.summaryText);
      setGlyphCopied(true);
      window.setTimeout(() => setGlyphCopied(false), 2000);
    } catch {
      setGlyphCopied(false);
    }
  };

  const handleDownloadGlyphReport = () => {
    if (!glyphInspection) return;
    downloadBytes(new TextEncoder().encode(glyphInspection.summaryText), 'glifos_zero_f0.txt');
  };

  const handleCompareBinaryMains = async () => {
    if (!rawBytes || !modRawBytes) return;
    setBinaryDiffLoading(true);
    setBinaryDiffCopied(false);
    try {
      await new Promise((r) => setTimeout(r, 0));
      const report = compareTwoMainFiles(rawBytes, modRawBytes);
      setBinaryDiff(report);
    } finally {
      setBinaryDiffLoading(false);
    }
  };

  const handleCopyBinaryDiff = async () => {
    if (!binaryDiff) return;
    try {
      await navigator.clipboard.writeText(binaryDiff.summaryText);
      setBinaryDiffCopied(true);
      window.setTimeout(() => setBinaryDiffCopied(false), 2000);
    } catch {
      setBinaryDiffCopied(false);
    }
  };

  const handleDownloadBinaryDiff = () => {
    if (!binaryDiff) return;
    downloadBytes(new TextEncoder().encode(binaryDiff.summaryText), 'diff_main_claude.txt');
  };

  const handleInjectGlyphProbe = (row: SwitchStringEntry) => {
    const preset = GLYPH_PROBE_PRESETS.find((p) => p.id === glyphPresetId) ?? GLYPH_PROBE_PRESETS[1];
    const limit = getRowLimit(row);
    const probe = buildGlyphProbeText({
      mode: preset.mode,
      start: preset.start,
      end: preset.end,
      maxBytes: limit,
      originalEnglish: row.english,
    });
    updateRowSpanish(row.id, probe.text);
    setTranslateNotice({
      kind: probe.includedCount > 0 ? 'info' : 'error',
      text:
        probe.includedCount > 0
          ? `Prueba "${preset.label}" insertada en ${formatOffset(row.offset)} (${probe.includedCount}/${probe.totalRequested} códigos, ${probe.byteLength}/${limit} B). Exporta "Descargar solo main" y revisa esa caja en Eden.`
          : `Esta fila (${limit} B) es demasiado corta para la prueba de glifos. Elige un diálogo más largo.`,
    });
  };

  const mmz3Clusters = useMemo(() => findMmz3Clusters(entries), [entries]);

  const applyClusterFilter = (cluster: SwitchCluster) => {
    setSegmentFilter(cluster.segment);
    setRangeStartHex(`0x${cluster.startOffset.toString(16).toUpperCase()}`);
    setRangeEndHex(`0x${cluster.endOffset.toString(16).toUpperCase()}`);
    setKindFilter('dialogue_menu');
    setPage(0);
  };

  const clearRangeFilter = () => {
    setSegmentFilter('all');
    setRangeStartHex('');
    setRangeEndHex('');
    setPage(0);
  };

  const updateRowSpanish = (id: string, spanish: string) => {
    const target = entries.find((r) => r.id === id);
    setEntries((prev) => prev.map((r) => (r.id === id ? { ...r, spanish } : r)));
    if (target) {
      const k = entryStableKey(target);
      setSavedByKey((prev) => {
        const next = { ...prev };
        if (spanish.trim().length > 0) next[k] = spanish;
        else delete next[k];
        return next;
      });
    }
  };

  const handleStripAllAccents = () => {
    const updates: Record<string, string> = {};
    const next = entries.map((row) => {
      if (!row.spanish) return row;
      const stripped = stripSpanishAccents(row.spanish);
      if (stripped.trim().length > 0) updates[entryStableKey(row)] = stripped;
      return { ...row, spanish: stripped };
    });
    setEntries(next);
    if (Object.keys(updates).length > 0) {
      setSavedByKey((prev) => ({ ...prev, ...updates }));
    }
  };

  const scopedEntries = useMemo(() => {
    const startOff = parseHexOffset(rangeStartHex);
    const endOff = parseHexOffset(rangeEndHex);
    return entries.filter((row) => {
      if (segmentFilter !== 'all' && row.segment !== segmentFilter) return false;
      if (startOff !== null && row.offset < startOff) return false;
      if (endOff !== null && row.offset > endOff) return false;
      if (kindFilter === 'dialogue_menu' && row.kind !== 'dialogue' && row.kind !== 'menu') {
        return false;
      }
      if (kindFilter === 'dialogue' && row.kind !== 'dialogue') return false;
      if (kindFilter === 'menu' && row.kind !== 'menu') return false;
      if (kindFilter === 'mmz3' && !row.isMmz3Hint) return false;
      return true;
    });
  }, [entries, segmentFilter, rangeStartHex, rangeEndHex, kindFilter]);

  const counts = useMemo(() => {
    let translated = 0;
    let pending = 0;
    let overflow = 0;
    for (const row of scopedEntries) {
      if (row.spanish.trim().length > 0) translated++;
      else pending++;
      if (isRowOverflow(row)) overflow++;
    }
    return { translated, pending, overflow };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedEntries, strictOriginalLength]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedEntries.filter((row) => {
      if (statusFilter === 'pending' && row.spanish.trim().length > 0) return false;
      if (statusFilter === 'translated' && row.spanish.trim().length === 0) return false;
      if (statusFilter === 'overflow' && !isRowOverflow(row)) return false;
      if (!q) return true;
      return (
        row.english.toLowerCase().includes(q) ||
        row.spanish.toLowerCase().includes(q) ||
        formatOffset(row.offset).toLowerCase().includes(q)
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedEntries, statusFilter, searchQuery, strictOriginalLength]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = filteredEntries.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleStopTranslate = () => {
    abortControllerRef.current?.abort();
  };

  const runBatchTranslation = async (
    rawTargets: SwitchStringEntry[],
    mode: 'translate' | 'shorten',
  ) => {
    const targets = rawTargets.filter((s) => s.english.length <= 2800);
    if (targets.length === 0) {
      setTranslateNotice({
        kind: 'info',
        text:
          mode === 'shorten'
            ? 'No hay frases que excedan el límite de bytes.'
            : 'Todos los textos de este filtro ya están traducidos.',
      });
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setTranslating(true);
    setTranslateProgress({ done: 0, total: targets.length });
    setTranslateNotice(null);

    const BATCH_SIZE = 45;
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
      for (let remaining = seconds; remaining > 0; remaining--) {
        if (controller.signal.aborted) return false;
        setTranslateNotice({
          kind: 'info',
          text: `Límite temporal de peticiones alcanzado. Esperando ${remaining}s antes de reintentar automáticamente (tu progreso está guardado)…`,
        });
        const ok = await sleepWithAbort(1000);
        if (!ok) return false;
      }
      setTranslateNotice(null);
      return true;
    };

    const postWithRetry = async (
      endpoint: string,
      payload: Record<string, unknown>,
    ): Promise<Array<{ id: string; spanish: string }> | null> => {
      const maxAttempts = 3;
      const rateLimitWaits = [12, 25];

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (controller.signal.aborted) return null;
        const timeoutController = new AbortController();
        const onParentAbort = () => timeoutController.abort();
        controller.signal.addEventListener('abort', onParentAbort, { once: true });
        const timer = window.setTimeout(() => timeoutController.abort(), 45000);

        let retryWaitMs = 0;
        let fatalError: Error | null = null;

        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: timeoutController.signal,
          });

          const rawText = await response.text();
          let data: { translations?: Array<{ id: string; spanish: string }>; error?: string } = {};
          try {
            data = JSON.parse(rawText);
          } catch {
            fatalError = new Error(
              !response.ok
                ? `El servidor respondió con error HTTP ${response.status}.`
                : 'Respuesta no válida del servidor de traducción.',
            );
          }

          if (!fatalError && (!response.ok || !Array.isArray(data.translations))) {
            if (response.status === 429 && attempt < rateLimitWaits.length) {
              const waited = await waitWithCountdown(rateLimitWaits[attempt]);
              if (!waited) return null;
              continue;
            }
            if (response.status >= 500 && attempt < maxAttempts - 1) {
              retryWaitMs = 2000;
            } else {
              fatalError = new Error(data.error ?? 'No se pudo completar la traducción automática.');
            }
          } else if (!fatalError && Array.isArray(data.translations)) {
            return data.translations;
          }
        } catch (err) {
          if (controller.signal.aborted) return null;
          if (attempt < maxAttempts - 1) {
            retryWaitMs = 2000;
          } else if (err instanceof DOMException && err.name === 'AbortError') {
            fatalError = new Error('El lote tardó demasiado en responder. Pulsa de nuevo para continuar.');
          } else {
            fatalError = err instanceof Error ? err : new Error('Error de red al traducir.');
          }
        } finally {
          window.clearTimeout(timer);
          controller.signal.removeEventListener('abort', onParentAbort);
        }

        if (fatalError) throw fatalError;
        if (retryWaitMs > 0) {
          const waited = await sleepWithAbort(retryWaitMs);
          if (!waited) return null;
        }
      }
      return null;
    };

    const sendBatchWithRetry = async (batch: SwitchStringEntry[]) => {
      const mmzRows = batch.filter((b) => b.encoding === 'mmz' || b.encoding === 'zero');
      const otherRows = batch.filter((b) => b.encoding !== 'mmz' && b.encoding !== 'zero');
      const merged: Array<{ id: string; spanish: string }> = [];

      if (mmzRows.length > 0) {
        const mmzPayload = {
          mode: mode === 'shorten' ? 'fix' : 'translate',
          items: mmzRows.map((row) => ({
            id: row.id,
            english: row.english,
            ...(row.portuguese ? { refPt: row.portuguese } : {}),
            maxLineLen: getMmz3LineLimit(row.english),
            maxBoxLines: getMmz3MaxBoxLines(row.english),
            ...(row.encoding === 'zero' ? { maxBytes: getRowLimit(row) } : {}),
            ...(mode === 'shorten'
              ? {
                  currentSpanish: row.spanish,
                  issues: [`Acorta o ajusta el texto para caber en ${getRowLimit(row)} bytes manteniendo intactos {n}, {p} y todo código entre llaves.`],
                }
              : row.encoding === 'zero'
                ? {
                    currentSpanish: row.spanish || undefined,
                    issues: [`Conserva intactos {n}, {p} y todos los códigos entre llaves; el resultado codificado no debe superar ${getRowLimit(row)} bytes.`],
                  }
                : {}),
          })),
        };
        const mmzRes = await postWithRetry('/api/translate-mmz3-script', mmzPayload);
        if (!mmzRes) return null;
        merged.push(...mmzRes);
      }

      if (otherRows.length > 0) {
        const hasUtf8 = otherRows.some((b) => b.encoding === 'utf8');
        const payload = {
          mode,
          avoidAccents,
          platform: 'switch',
          ...(hasUtf8 ? { byteEncoding: 'utf8' } : {}),
          items: otherRows.map((row) => {
            const limitBytes = getRowLimit(row);
            return {
              id: row.id,
              english: row.english,
              maxChars:
                row.encoding === 'utf16le'
                  ? Math.max(1, Math.floor(limitBytes / 2))
                  : limitBytes,
              ...(mode === 'shorten' ? { currentSpanish: row.spanish } : {}),
            };
          }),
        };
        const stdRes = await postWithRetry('/api/translate-strings', payload);
        if (!stdRes) return null;
        merged.push(...stdRes);
      }

      return merged;
    };

    try {
      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        if (controller.signal.aborted) break;
        if (i > 0) {
          const paced = await sleepWithAbort(1800);
          if (!paced) break;
        }

        const batch = targets.slice(i, i + BATCH_SIZE);
        const translations = await sendBatchWithRetry(batch);
        if (!translations) break;

        const map = new Map<string, string>();
        for (const item of translations) {
          map.set(item.id, item.spanish);
        }

        // Synchronous update avoids React 19 deferred updater race
        const newlySaved: Record<string, string> = {};
        for (const row of batch) {
          const tr = map.get(row.id);
          if (tr !== undefined && tr.trim().length > 0) {
            newlySaved[entryStableKey(row)] = tr;
          }
        }

        setEntries((prev) =>
          prev.map((row) => {
            const tr = map.get(row.id);
            return tr !== undefined ? { ...row, spanish: tr } : row;
          }),
        );
        if (Object.keys(newlySaved).length > 0) {
          setSavedByKey((prev) => ({ ...prev, ...newlySaved }));
        }

        done += batch.length;
        setTranslateProgress({ done, total: targets.length });
      }

      if (controller.signal.aborted) {
        setTranslateNotice({
          kind: 'info',
          text: `${mode === 'shorten' ? 'Ajuste detenido' : 'Traducción detenida'} tras ${done.toLocaleString('es-ES')} textos. Tu progreso se guardó.`,
        });
      } else {
        setTranslateNotice({
          kind: 'success',
          text:
            mode === 'shorten'
              ? `Listo: se ajustaron ${done.toLocaleString('es-ES')} frases para caber en su espacio exacto.`
              : `Listo: se tradujeron ${done.toLocaleString('es-ES')} textos respetando el espacio exacto en bytes.`,
        });
      }
    } catch (e) {
      setTranslateNotice({
        kind: 'error',
        text: e instanceof Error ? e.message : 'Error durante la traducción automática.',
      });
    } finally {
      abortControllerRef.current = null;
      setTranslating(false);
    }
  };

  const handleSaveProjectJson = () => {
    const payload = {
      format: 'forjarom-switch-project-v1',
      updatedAt: new Date().toISOString(),
      titleId,
      modName,
      buildId: parsedFile?.nsoHeader?.buildIdHex ?? null,
      translations: mergedSavedMap,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    downloadBytes(bytes, `${modName || 'MMZ3_ES'}_${parsedFile?.nsoHeader?.shortBuildId || 'switch'}.json`);
    setTranslateNotice({
      kind: 'success',
      text: `Progreso guardado (${totalSavedCount.toLocaleString('es-ES')} textos) en .json.`,
    });
  };

  const handleLoadProjectJson = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as {
        titleId?: string;
        modName?: string;
        translations?: Record<string, string>;
      };
      if (!parsed.translations || typeof parsed.translations !== 'object') {
        throw new Error('Archivo inválido.');
      }
      if (parsed.titleId) setTitleId(parsed.titleId);
      if (parsed.modName) setModName(parsed.modName);
      const loaded = parsed.translations;
      setSavedByKey((prev) => ({ ...prev, ...loaded }));
      setEntries((prev) =>
        prev.map((row) => {
          const k = entryStableKey(row);
          return loaded[k] !== undefined ? { ...row, spanish: loaded[k] } : row;
        }),
      );
      setTranslateNotice({
        kind: 'success',
        text: `Proyecto cargado: ${Object.keys(loaded).length.toLocaleString('es-ES')} traducciones restauradas.`,
      });
    } catch {
      setTranslateNotice({
        kind: 'error',
        text: 'No se pudo cargar el archivo de proyecto (.json).',
      });
    }
  };

  const handleExportCsv = () => {
    if (scopedEntries.length === 0) return;
    const header = ['key', 'segment', 'offset', 'encoding', 'maxBytes', 'english', 'spanish'];
    const lines = [header.join(',')];
    for (const row of scopedEntries) {
      lines.push(
        [
          entryStableKey(row),
          row.segment,
          formatOffset(row.offset),
          row.encoding,
          String(getRowLimit(row)),
          row.english,
          row.spanish,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }
    const bytes = new TextEncoder().encode(`\uFEFF${lines.join('\r\n')}`);
    downloadBytes(bytes, `${modName || 'MMZ3_ES'}_textos.csv`);
  };

  const handleExportMmz3Script = () => {
    if (scopedEntries.length === 0) return;
    const blocks = scopedEntries.map((row) => {
      const hexId = `0x${row.offset.toString(16)}`;
      const body = row.spanish.trim() ? row.spanish : row.english;
      const lines = [`[[${hexId}]]`, body];
      if (!row.spanish.trim() && row.portuguese && row.portuguese.trim()) {
        lines.push(`REF: ${row.portuguese.replace(/\r?\n/g, ' ')}`);
      }
      return lines.join('\n');
    });
    const bytes = new TextEncoder().encode(`${blocks.join('\n\n')}\n`);
    downloadBytes(bytes, `${modName || 'MMZ3_ES'}_guion_ids.txt`);
  };

  const handleImportCsv = async (file: File | undefined) => {
    if (!file) return;
    try {
      const raw = (await file.text()).replace(/^\uFEFF/, '');
      const rows = parseCsvRows(raw);
      if (rows.length < 2) return;
      const head = rows[0].map((h) => h.trim().toLowerCase());
      const keyIdx = head.indexOf('key');
      const spIdx = head.indexOf('spanish');
      if (keyIdx < 0 || spIdx < 0) {
        setTranslateNotice({
          kind: 'error',
          text: 'El CSV debe contener las columnas "key" y "spanish".',
        });
        return;
      }
      const updates: Record<string, string> = {};
      for (let i = 1; i < rows.length; i++) {
        const k = rows[i][keyIdx]?.trim();
        const sp = rows[i][spIdx] ?? '';
        if (k && sp.trim().length > 0) updates[k] = sp;
      }
      const count = Object.keys(updates).length;
      if (count === 0) {
        setTranslateNotice({ kind: 'info', text: 'No se encontraron traducciones en el CSV.' });
        return;
      }
      setSavedByKey((prev) => ({ ...prev, ...updates }));
      setEntries((prev) =>
        prev.map((row) => {
          const k = entryStableKey(row);
          return updates[k] !== undefined ? { ...row, spanish: updates[k] } : row;
        }),
      );
      setTranslateNotice({
        kind: 'success',
        text: `Se importaron ${count.toLocaleString('es-ES')} traducciones desde el CSV.`,
      });
    } catch {
      setTranslateNotice({ kind: 'error', text: 'No se pudo leer el archivo CSV.' });
    }
  };

  const handleExportRebuilt = async (asZip: boolean) => {
    if (!parsedFile || !rawBytes) return;
    setExporting(true);
    try {
      const rebuilt = await rebuildSwitchFile(parsedFile, rawBytes, entries, {
        strictOriginalLength,
      });

      if (asZip) {
        const zipBytes = await buildSwitchModZip({
          titleId,
          modName,
          fileName: parsedFile.fileName,
          patchedBytes: rebuilt.bytes,
          isNso0: parsedFile.format === 'nso0',
          buildId: parsedFile.nsoHeader?.buildIdHex,
        });
        const zipName = `${modName || 'MMZ3_ES'}_Switch_${titleId.slice(0, 16) || 'mod'}.zip`;
        downloadBytes(zipBytes, zipName);
        setStatusMessage({
          kind: 'success',
          text: `Mod Switch "${zipName}" descargado (${rebuilt.appliedCount.toLocaleString('es-ES')} textos aplicados${rebuilt.modifiedSegments.length > 0 ? `, segmentos actualizados: ${rebuilt.modifiedSegments.map((s) => `.${s}`).join(', ')}` : ''}${rebuilt.skippedOverflow > 0 ? `, ${rebuilt.skippedOverflow} omitidos por exceder bytes` : ''}).`,
        });
      } else {
        downloadBytes(rebuilt.bytes, parsedFile.fileName);
        setStatusMessage({
          kind: 'success',
          text: `Archivo "${parsedFile.fileName}" reconstruido (${rebuilt.appliedCount.toLocaleString('es-ES')} textos aplicados${rebuilt.skippedOverflow > 0 ? `, ${rebuilt.skippedOverflow} omitidos por exceder bytes` : ''}) con hash SHA-256 actualizado.`,
        });
      }
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo reconstruir el archivo de Switch.',
      });
    } finally {
      setExporting(false);
    }
  };

  const totalTranslatedAll = useMemo(
    () => entries.filter((e) => e.spanish.trim().length > 0).length,
    [entries],
  );

  const hasRangeActive = Boolean(rangeStartHex.trim() || rangeEndHex.trim() || segmentFilter !== 'all');

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Nintendo Switch — Mega Man Zero 3 / <span className="font-mono">main</span>
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Traduce el guion <span className="font-mono text-slate-800">[[ID]]</span> para <span className="font-mono text-slate-800">build_main.py</span> con todas las reglas de códigos y líneas, o sube tu <span className="font-mono text-slate-800">exefs/main</span> (omite música, efectos y archivos sin sentido).
          </p>
        </div>
        {switchMode === 'binary' && (
          <button
            type="button"
            onClick={() => void handleLoadSample()}
            disabled={loading}
            className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
          >
            <FilePlus2 className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <span>Cargar ejemplo main (MMZ3)</span>
          </button>
        )}
      </div>

      {/* Mode Switcher */}
      <div className="inline-flex flex-wrap rounded-md border border-slate-200 bg-white p-1 text-sm">
        <button
          type="button"
          onClick={() => setSwitchMode('porter')}
          className={`rounded px-3.5 py-1.5 text-xs font-medium transition-colors ${
            switchMode === 'porter'
              ? 'bg-slate-100 text-blue-700'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Mod PT → ES (Diagnóstico + xdelta3)
        </button>
        <button
          type="button"
          onClick={() => setSwitchMode('script')}
          className={`rounded px-3.5 py-1.5 text-xs font-medium transition-colors ${
            switchMode === 'script'
              ? 'bg-slate-100 text-blue-700'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Guion [[ID]] (build_main.py)
        </button>
        <button
          type="button"
          onClick={() => setSwitchMode('binary')}
          className={`rounded px-3.5 py-1.5 text-xs font-medium transition-colors ${
            switchMode === 'binary'
              ? 'bg-slate-100 text-blue-700'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Archivo binario main (NSO0)
        </button>
      </div>

      {switchMode === 'porter' ? (
        <ModPorterView />
      ) : switchMode === 'script' ? (
        <Mmz3ScriptView />
      ) : (
      <>
      {statusMessage && (
        <div
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2.5 rounded-md border px-4 py-3 text-sm ${
            statusMessage.kind === 'error'
              ? 'border-red-200 bg-red-50 text-red-800'
              : statusMessage.kind === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-slate-200 bg-white text-slate-700'
          }`}
        >
          {statusMessage.kind === 'error' ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Step 1: Upload Switch main */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <h2 className="text-base font-semibold text-slate-900">
          1. Sube el archivo <span className="font-mono">main</span> (o binario) de Switch
        </h2>
        <p className="mt-0.5 text-sm text-slate-500">
          Compatible con ejecutables NSO0 comprimidos con LZ4 (<span className="font-mono">exefs/main</span>) y archivos ya descomprimidos.
        </p>

        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          <label className="block text-sm">
            <span className="font-medium text-slate-700">Title ID</span>
            <input
              type="text"
              value={titleId}
              onChange={(e) => setTitleId(e.target.value.toUpperCase().replace(/[^0-9A-F]/g, '').slice(0, 16))}
              placeholder="010025C00D410000"
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 font-mono text-sm uppercase text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Mega Man Zero/ZX Legacy Collection
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-slate-700">Nombre del mod</span>
            <input
              type="text"
              value={modName}
              onChange={(e) => setModName(e.target.value)}
              placeholder="MMZ3_ES"
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Carpeta en Ryujinx / Yuzu / Eden
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-slate-700">Codificación de texto</span>
            <select
              value={encodingChoice}
              onChange={(e) => void handleRescan(e.target.value as EncodingChoice, includeTextSeg)}
              disabled={loading}
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            >
              <option value="auto">Auto (MMZ + UTF-8 + UTF-16LE)</option>
              <option value="zero">Mega Man Zero (tabla propia)</option>
              <option value="mmz">Solo diálogos MMZ ({'{f3}'}/{'{fd}'})</option>
              <option value="utf8">Solo UTF-8 / ASCII</option>
              <option value="utf16le">Solo UTF-16LE</option>
              <option value="latin1">Solo Latin-1</option>
            </select>
            <label className="mt-1.5 inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={includeTextSeg}
                onChange={(e) => void handleRescan(encodingChoice, e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
              />
              <span>Incluir segmento .text (más lento)</span>
            </label>
          </label>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3 rounded-md border border-dashed border-slate-300 bg-slate-50 p-4">
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              void handleUploadFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <input
            ref={modFileInputRef}
            type="file"
            className="hidden"
            onChange={(e) => {
              void handleUploadModFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            disabled={loading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-60"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{loading ? 'Analizando…' : '1. Subir main original (EN) o .zip'}</span>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => modFileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-60"
          >
            <Upload className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <span>
              {modFileName
                ? `Mod / 2º main: ${modFileName}`
                : '2. Subir main modificado / mod PT (.zip o main)'}
            </span>
          </button>

          <button
            type="button"
            disabled={!rawBytes || !modRawBytes || binaryDiffLoading || loading}
            onClick={() => void handleCompareBinaryMains()}
            className="inline-flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3.5 py-2 text-sm font-medium text-blue-800 transition-colors hover:bg-blue-100 disabled:opacity-50"
          >
            {binaryDiffLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Search className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{binaryDiffLoading ? 'Comparando…' : 'Comparar 2 main (qué cambió)'}</span>
          </button>

          {modRawBytes && (
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setModRawBytes(null);
                setModFileName('');
                setBinaryDiff(null);
                if (rawBytes) {
                  void loadAndParseBytes(baseFileName || modFileName, rawBytes);
                }
              }}
              className="inline-flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-60"
            >
              <span>Quitar mod</span>
            </button>
          )}

          <span className="text-xs text-slate-500">
            {loadingText || 'Carga el main original en (1) y el main de Claude / mod PT en (2) para compararlos. Todo ocurre localmente en tu navegador.'}
          </span>
        </div>

        {binaryDiff && (
          <div className="mt-4 space-y-2 rounded-md border border-blue-200 bg-blue-50/40 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-900">
                Diferencias exactas entre ambos main: {binaryDiff.totalChangedBytes.toLocaleString('es-ES')} bytes en {binaryDiff.totalHunks.toLocaleString('es-ES')} bloques.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadBinaryDiff}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-800"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Descargar diff .txt</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyBinaryDiff()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                  <span>{binaryDiffCopied ? 'Copiado' : 'Copiar diff'}</span>
                </button>
              </div>
            </div>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-200 bg-white p-3 font-mono text-[11px] leading-relaxed text-slate-700">
              {binaryDiff.summaryText}
            </pre>
          </div>
        )}

        {/* Parsed NSO0 summary */}
        {parsedFile && (
          <div className="mt-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-sm font-semibold text-slate-900">{parsedFile.fileName}</span>
                <span>{parsedFile.formatLabel}</span>
                <span>· <span className="font-mono tabular-nums">{formatBytes(parsedFile.size)}</span></span>
                <span>· <span className="font-mono tabular-nums">{parsedFile.dialogueCount.toLocaleString('es-ES')}</span> diálogos</span>
                <span>· <span className="font-mono tabular-nums">{parsedFile.menuCount.toLocaleString('es-ES')}</span> menús</span>
              </div>
              {parsedFile.nsoHeader && (
                <span className="font-mono tabular-nums text-slate-500">
                  .rodata {formatBytes(parsedFile.segmentSizes.rodata)}{parsedFile.nsoHeader.segments.rodata.compressed ? ' (LZ4)' : ''} ·{' '}
                  .data {formatBytes(parsedFile.segmentSizes.data)}{parsedFile.nsoHeader.segments.data.compressed ? ' (LZ4)' : ''}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={diagLoading || !rawBytes}
                onClick={() => void handleRunDiagnostics()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                {diagLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                )}
                <span>{diagLoading ? 'Diagnosticando…' : 'Diagnosticar main'}</span>
              </button>
              {diagnostics && diagnostics.segments.some((s) => s.segment === 'text' && (s.counts.trailer > 0 || s.counts.ciel > 2 || s.counts.disposal > 0)) && !includeTextSeg && (
                <button
                  type="button"
                  onClick={() => void handleRescan('auto', true)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-blue-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-800"
                >
                  <span>Escanear .text ahora</span>
                </button>
              )}
              {diagnostics && (
                <>
                  <button
                    type="button"
                    onClick={handleDownloadDiagnostics}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <Download className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    <span>Descargar .txt</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyDiagnostics()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    <span>{diagCopied ? 'Copiado' : 'Copiar diagnóstico'}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={glyphLoading || !rawBytes}
                onClick={() => void handleInspectGlyphs()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                {glyphLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                )}
                <span>{glyphLoading ? 'Analizando F0…' : 'Analizar glifos F0'}</span>
              </button>
              {glyphInspection && (
                <>
                  <button
                    type="button"
                    onClick={handleDownloadGlyphReport}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <Download className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    <span>Descargar glifos .txt</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyGlyphReport()}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    <span>{glyphCopied ? 'Copiado' : 'Copiar glifos'}</span>
                  </button>
                </>
              )}
            </div>

            {glyphInspection && (
              <div className="space-y-2 rounded-md border border-slate-200 bg-white p-3">
                <p className="text-xs font-medium text-slate-800">
                  Códigos 0xF0 y bytes sueltos realmente usados en diálogos Zero ({glyphInspection.f0Codes.length} códigos F0 · {glyphInspection.unknownSingleCodes.length} bytes sueltos).
                </p>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-slate-600">
                  {glyphInspection.summaryText}
                </pre>
              </div>
            )}

            {diagnostics && (
              <div className="space-y-2 rounded-md border border-slate-200 bg-white p-3">
                <p className="text-xs font-medium text-slate-800">{diagnostics.hint}</p>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-slate-600">
                  {diagnostics.summaryText}
                </pre>
              </div>
            )}

            {mmz3Clusters.length > 0 && (
              <div className="border-t border-slate-200 pt-3">
                <p className="font-medium text-slate-800">
                  Bloques detectados con texto de Mega Man Zero 3:
                </p>
                <div className="mt-2 space-y-1.5">
                  {mmz3Clusters.map((cluster, idx) => (
                    <div
                      key={`${cluster.segment}-${cluster.startOffset}-${idx}`}
                      className="flex flex-col justify-between gap-2 rounded border border-slate-200 bg-white px-3 py-2 sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-mono text-[11px] tabular-nums text-slate-700">
                          .{cluster.segment} · {formatOffset(cluster.startOffset)} – {formatOffset(cluster.endOffset)} ·{' '}
                          <span className="font-semibold text-blue-700">{cluster.matchCount} pistas MMZ3</span> ({cluster.totalInRange} cadenas en rango)
                        </div>
                        <p className="mt-0.5 truncate text-[11px] text-slate-500">{cluster.preview}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => applyClusterFilter(cluster)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Crosshair className="h-3 w-3" aria-hidden="true" />
                        <span>Filtrar este bloque</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Step 2: Translate strings */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              2. Traducir diálogos al español
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Sesión local: <span className="font-mono font-medium tabular-nums text-slate-700">{totalSavedCount.toLocaleString('es-ES')}</span> textos guardados ·{' '}
              <span className="font-mono tabular-nums">{totalTranslatedAll.toLocaleString('es-ES')}</span> /{' '}
              <span className="font-mono tabular-nums">{entries.length.toLocaleString('es-ES')}</span> traducidos en este archivo.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={csvInputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                void handleImportCsv(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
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
              <span>Guardar progreso (.json)</span>
            </button>
            <button
              type="button"
              onClick={() => projectInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cargar .json</span>
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={scopedEntries.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Exportar CSV</span>
            </button>
            <button
              type="button"
              onClick={handleExportMmz3Script}
              disabled={scopedEntries.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Exportar guion [[ID]] (.txt)</span>
            </button>
            <button
              type="button"
              onClick={() => csvInputRef.current?.click()}
              disabled={entries.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Importar CSV</span>
            </button>
          </div>
        </div>

        {/* Translation action bar */}
        <div className="mt-4 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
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
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void runBatchTranslation(
                        scopedEntries.filter((r) => !r.spanish.trim()).slice(0, 10),
                        'translate',
                      )
                    }
                    disabled={counts.pending === 0}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
                  >
                    <Languages className="h-4 w-4 text-slate-500" aria-hidden="true" />
                    <span>Probar 10</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void runBatchTranslation(
                        scopedEntries.filter((r) => !r.spanish.trim()),
                        'translate',
                      )
                    }
                    disabled={counts.pending === 0}
                    className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
                  >
                    <Languages className="h-4 w-4" aria-hidden="true" />
                    <span>Traducir al español ({counts.pending.toLocaleString('es-ES')})</span>
                  </button>
                </>
              )}

              {counts.overflow > 0 && !translating && (
                <button
                  type="button"
                  onClick={() =>
                    void runBatchTranslation(
                      scopedEntries.filter((r) => isRowOverflow(r)),
                      'shorten',
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100"
                >
                  <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                  <span>Ajustar excedidas ({counts.overflow})</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleStripAllAccents}
                disabled={totalTranslatedAll === 0}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                <span>Quitar tildes/ñ</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-700">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={avoidAccents}
                  onChange={(e) => setAvoidAccents(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                <span>Adaptar sin tildes ni ñ (ahorra bytes UTF-8)</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={strictOriginalLength}
                  onChange={(e) => setStrictOriginalLength(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                <span>Solo largo original</span>
              </label>
              {entries.some((r) => r.encoding === 'zero') && (
                <label className="inline-flex items-center gap-1.5">
                  <span className="text-slate-600">Prueba glifos:</span>
                  <select
                    value={glyphPresetId}
                    onChange={(e) => setGlyphPresetId(e.target.value)}
                    className="rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-800"
                  >
                    {GLYPH_PROBE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          {translating && translateProgress && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" aria-hidden="true" />
                  <span>Traduciendo respetando límite exacto de bytes…</span>
                </span>
                <span className="font-mono tabular-nums">
                  {translateProgress.done.toLocaleString('es-ES')} / {translateProgress.total.toLocaleString('es-ES')}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full bg-blue-700 transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.round((translateProgress.done / Math.max(1, translateProgress.total)) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {translateNotice && (
            <div
              className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                translateNotice.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800'
                  : translateNotice.kind === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-slate-200 bg-white text-slate-700'
              }`}
            >
              {translateNotice.kind === 'error' ? (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{translateNotice.text}</span>
            </div>
          )}
        </div>

        {/* Filters */}
        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
                {(
                  [
                    ['dialogue_menu', 'Diálogos y menús'],
                    ['dialogue', 'Diálogos'],
                    ['menu', 'Menús'],
                    ['mmz3', 'Pistas MMZ3'],
                    ['all', 'Todo'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setKindFilter(id);
                      setPage(0);
                    }}
                    className={`rounded px-2.5 py-1 font-medium transition-colors ${
                      kindFilter === id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
                {(
                  [
                    ['all', 'Todas'],
                    ['pending', 'Pendientes'],
                    ['translated', 'Traducidas'],
                    ['overflow', `Exceden (${counts.overflow})`],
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
            </div>

            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(0);
                }}
                placeholder="Buscar Ciel, Weil, Omega, offset…"
                className="w-full rounded-md border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <select
              value={segmentFilter}
              onChange={(e) => {
                setSegmentFilter(e.target.value as 'all' | SwitchSegmentName);
                setPage(0);
              }}
              aria-label="Segmento"
              className="rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700"
            >
              <option value="all">Todos los segmentos</option>
              <option value="rodata">.rodata</option>
              <option value="data">.data</option>
              <option value="text">.text</option>
              <option value="raw">Binario</option>
            </select>

            <span className="text-slate-400">Rango hex:</span>
            <input
              type="text"
              value={rangeStartHex}
              onChange={(e) => {
                setRangeStartHex(e.target.value);
                setPage(0);
              }}
              placeholder="Desde 0x0"
              className="w-28 rounded border border-slate-200 bg-white px-2 py-1 font-mono text-xs text-slate-800"
            />
            <span className="text-slate-400">–</span>
            <input
              type="text"
              value={rangeEndHex}
              onChange={(e) => {
                setRangeEndHex(e.target.value);
                setPage(0);
              }}
              placeholder="Hasta 0xFFF…"
              className="w-28 rounded border border-slate-200 bg-white px-2 py-1 font-mono text-xs text-slate-800"
            />
            {hasRangeActive && (
              <button
                type="button"
                onClick={clearRangeFilter}
                className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
              >
                <X className="h-3 w-3" aria-hidden="true" />
                <span>Limpiar</span>
              </button>
            )}
          </div>
        </div>

        {/* Table */}
        <div className="mt-4 overflow-x-auto rounded-md border border-slate-200">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="w-36 px-3 py-2.5">Segmento</th>
                <th className="px-3 py-2.5">Texto original (EN)</th>
                <th className="px-3 py-2.5">Traducción (ES)</th>
                <th className="w-28 px-3 py-2.5 text-right">Bytes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {pageRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-10 text-center text-sm text-slate-500">
                    {entries.length === 0
                      ? 'Sube tu archivo "main" arriba o pulsa "Cargar ejemplo main (MMZ3)" para probar.'
                      : 'No hay cadenas que coincidan con este filtro.'}
                  </td>
                </tr>
              ) : (
                pageRows.map((row) => {
                  const limit = getRowLimit(row);
                  const used = getSwitchEncodedByteLength(row.spanish, row.encoding);
                  const overflow = row.spanish.trim().length > 0 && used > limit;
                  return (
                    <tr key={row.id} className={overflow ? 'bg-amber-50/40' : 'bg-white'}>
                      <td className="px-3 py-2.5 align-top text-xs">
                        <div className="font-medium text-slate-700">{KIND_LABELS[row.kind]}</div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                          {row.segment === 'raw' ? 'raw' : `.${row.segment}`}
                        </div>
                        <div className="font-mono text-[11px] tabular-nums text-slate-400">
                          {formatOffset(row.offset)}
                        </div>
                      </td>
                      <td className="whitespace-pre-wrap break-words px-3 py-2.5 align-top text-xs leading-relaxed text-slate-800">
                        <div>{row.english}</div>
                        {row.portuguese && (
                          <div className="mt-1 text-[11px] italic text-slate-500">
                            PT: {row.portuguese}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <textarea
                          rows={row.english.length > 70 ? 3 : 2}
                          value={row.spanish}
                          onChange={(e) => updateRowSpanish(row.id, e.target.value)}
                          placeholder="Escribe o traduce al español…"
                          className={`w-full rounded border px-2.5 py-1.5 text-xs leading-relaxed text-slate-900 focus:outline-none ${
                            overflow
                              ? 'border-amber-400 bg-amber-50/60 focus:border-amber-600'
                              : 'border-slate-200 bg-white focus:border-blue-600'
                          }`}
                        />
                      </td>
                      <td className="px-3 py-2.5 text-right align-top font-mono text-[11px] tabular-nums">
                        <span className={overflow ? 'font-semibold text-amber-800' : 'text-slate-600'}>
                          {used} / {limit} B
                        </span>
                        <div className="mt-0.5 text-slate-400">{row.encoding.toUpperCase()}</div>
                        <div className="mt-1.5 flex flex-col items-end gap-1 font-sans">
                          <button
                            type="button"
                            onClick={() => updateRowSpanish(row.id, row.english)}
                            className="text-[11px] font-medium text-slate-600 hover:text-blue-700"
                          >
                            Copiar EN
                          </button>
                          <button
                            type="button"
                            disabled={translating}
                            onClick={() => void runBatchTranslation([row], 'translate')}
                            className="text-[11px] font-medium text-blue-700 hover:text-blue-800 disabled:opacity-50"
                          >
                            Traducir
                          </button>
                          {row.encoding === 'zero' && (
                            <button
                              type="button"
                              onClick={() => handleInjectGlyphProbe(row)}
                              className="text-[11px] font-medium text-amber-700 hover:text-amber-800"
                            >
                              Probar glifos
                            </button>
                          )}
                        </div>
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
              Mostrando {safePage * PAGE_SIZE + 1}–{Math.min(filteredEntries.length, (safePage + 1) * PAGE_SIZE)} de{' '}
              {filteredEntries.length.toLocaleString('es-ES')}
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

      {/* Step 3: Export */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              3. Descargar <span className="font-mono">main</span> traducido o mod Switch (.zip)
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Se reemplazan solo las <span className="font-semibold text-slate-700">{totalTranslatedAll.toLocaleString('es-ES')}</span> filas que tengan texto en español (el resto queda intacto) y se recalcula el hash SHA-256 de cada segmento modificado del NSO0.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!parsedFile || exporting}
              onClick={() => void handleExportRebuilt(false)}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>Descargar solo main</span>
            </button>
            <button
              type="button"
              disabled={!parsedFile || exporting}
              onClick={() => void handleExportRebuilt(true)}
              className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <PackageCheck className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Descargar mod Switch (.zip)</span>
            </button>
          </div>
        </div>

        <div className="mt-4 grid gap-3 border-t border-slate-200 pt-4 text-xs text-slate-600 sm:grid-cols-3">
          <div>
            <p className="font-semibold text-slate-800">Ryujinx</p>
            <p className="mt-1 leading-relaxed">
              Clic derecho en el juego → <span className="font-medium text-slate-800">Open Mods Directory</span> y coloca <span className="font-mono">{modName || 'MMZ3_ES'}/exefs/main</span>.
            </p>
          </div>
          <div>
            <p className="font-semibold text-slate-800">Yuzu / Eden / Citron / Sudachi</p>
            <p className="mt-1 leading-relaxed">
              Coloca en <span className="font-mono">load/{titleId || '010025C00D410000'}/{modName || 'MMZ3_ES'}/exefs/main</span> y actívalo en propiedades.
            </p>
          </div>
          <div>
            <p className="font-semibold text-slate-800">Switch real (Atmosphère)</p>
            <p className="mt-1 leading-relaxed">
              Descomprime el <span className="font-mono">.zip</span> en la raíz de la microSD (<span className="font-mono">atmosphere/contents/…/exefs/main</span>).
            </p>
          </div>
        </div>
      </section>
      </>
      )}
    </div>
  );
}

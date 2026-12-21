import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  FilePlus2,
  FileSpreadsheet,
  FolderOpen,
  Languages,
  Loader2,
  Save,
  Search,
  Square,
  Upload,
} from 'lucide-react';
import {
  appendSuffixBeforeExt,
  crc32,
  crc32Hex,
  downloadBytes,
  formatBytes,
  formatOffset,
  replaceExtension,
} from '../lib/checksums';
import {
  applyStringTranslations,
  buildExtraRomRegions,
  classifyNitroFile,
  classifyStringKind,
  createSampleNdsPair,
  encodeTextBytes,
  exportStringsToCsv,
  extractStrings,
  extractStringsSmart,
  importTranslationsFromCsv,
  parseNdsHeader,
  parseNitroFs,
  stripSpanishAccents,
  type ExtractedString,
  type NitroFileEntry,
  type StringKind,
  type TextEncoding,
} from '../lib/nds';
import {
  applyPatch,
  createPatch,
  type LoadedFile,
  type PatchFormat,
} from '../lib/patchFormats';
import { FileDropZone } from './FileDropZone';

type InputMode = 'patch' | 'direct';
type KindFilter = 'dialogue_menu' | 'dialogue' | 'menu' | 'all';
const MAX_STRINGS = 150000;

const KIND_RANK: Record<StringKind, number> = {
  dialogue: 0,
  menu: 1,
  technical: 2,
  noise: 3,
};

function getEntryKey(
  row: Pick<ExtractedString, 'offset' | 'compression' | 'containerStart'>,
): string {
  return row.compression === 'lz10' && typeof row.containerStart === 'number'
    ? `lz10:${row.containerStart}:${row.offset}`
    : String(row.offset);
}

function sortStringsForDisplay(list: ExtractedString[]): ExtractedString[] {
  return [...list].sort((a, b) => {
    const rankDiff = (KIND_RANK[a.kind] ?? 3) - (KIND_RANK[b.kind] ?? 3);
    if (rankDiff !== 0) return rankDiff;
    return a.offset - b.offset;
  });
}

function countDialogueAndMenu(list: ExtractedString[]): {
  dialogue: number;
  menu: number;
  total: number;
  lz10: number;
} {
  let dialogue = 0;
  let menu = 0;
  let lz10 = 0;
  for (const row of list) {
    if (row.kind === 'dialogue') dialogue++;
    else if (row.kind === 'menu') menu++;
    if (row.compression === 'lz10') lz10++;
  }
  return { dialogue, menu, total: dialogue + menu, lz10 };
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

export function NdsTranslatorView() {
  const [inputMode, setInputMode] = useState<InputMode>('patch');
  const [baseRom, setBaseRom] = useState<LoadedFile | null>(null);
  const [englishPatch, setEnglishPatch] = useState<LoadedFile | null>(null);
  const [englishRom, setEnglishRom] = useState<LoadedFile | null>(null);

  const [workingBytes, setWorkingBytes] = useState<Uint8Array | null>(null);
  const [activeRomName, setActiveRomName] = useState<string>('juego_en.nds');
  const [replacedFiles, setReplacedFiles] = useState<Record<string, { size: number }>>({});

  const [fileFilter, setFileFilter] = useState('');
  const [onlyChangedFiles, setOnlyChangedFiles] = useState(true);
  const [onlyTextFiles, setOnlyTextFiles] = useState(true);
  const [selectedFile, setSelectedFile] = useState<NitroFileEntry | null>(null);

  const [encoding, setEncoding] = useState<TextEncoding>('utf16le');
  const [minLength, setMinLength] = useState(4);
  const [strings, setStrings] = useState<ExtractedString[]>([]);
  const [savedByOffset, setSavedByOffset] = useState<Record<string, ExtractedString>>({});
  const [allFilesMode, setAllFilesMode] = useState(false);
  const [stringPage, setStringPage] = useState(0);
  const [stringFilter, setStringFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('dialogue_menu');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'translated' | 'overflow'>('all');
  const [patchFormat, setPatchFormat] = useState<PatchFormat>('bps');
  const [sessionKey, setSessionKey] = useState<string | null>(null);

  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    done: number;
    total: number;
    dialogues: number;
    menus: number;
    lz10Files: number;
  } | null>(null);

  const [statusMessage, setStatusMessage] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const [translating, setTranslating] = useState(false);
  const [translateProgress, setTranslateProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [translateNotice, setTranslateNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [avoidAccentsOnTranslate, setAvoidAccentsOnTranslate] = useState(true);

  const csvInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const replaceFileInputRef = useRef<HTMLInputElement>(null);
  const pendingReplaceTargetRef = useRef<NitroFileEntry | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const scanRunIdRef = useRef(0);

  // Auto-save translations locally for this ROM (handles quota gracefully)
  useEffect(() => {
    if (!sessionKey) return;
    const count = Object.keys(savedByOffset).length;
    if (count === 0) return;
    try {
      const payload = JSON.stringify({
        updatedAt: new Date().toISOString(),
        entries: Object.values(savedByOffset).map((r) => ({
          offset: r.offset,
          encoding: r.encoding,
          filePath: r.filePath,
          english: r.english,
          spanish: r.spanish,
          maxBytes: r.maxBytes,
          byteLength: r.byteLength,
          id: r.id,
          kind: r.kind,
          compression: r.compression,
          containerStart: r.containerStart,
          containerEnd: r.containerEnd,
        })),
      });
      localStorage.setItem(sessionKey, payload);
    } catch {
      // If ROM project exceeds localStorage ~5MB quota, user can export .json project file
    }
  }, [savedByOffset, sessionKey]);

  const header = useMemo(() => {
    if (!workingBytes) return null;
    return parseNdsHeader(workingBytes);
  }, [workingBytes]);

  const nitroFiles = useMemo(() => {
    if (!workingBytes || !header) return [];
    return parseNitroFs(workingBytes, header, baseRom?.bytes ?? null);
  }, [workingBytes, header, baseRom]);

  const hasChangedFlags = useMemo(
    () => nitroFiles.some((f) => f.changedFromBase === true),
    [nitroFiles],
  );

  const visibleFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    const classRank = { text: 0, other: 1, asset: 2 };
    return nitroFiles
      .filter((f) => {
        if (onlyChangedFiles && hasChangedFlags && !f.changedFromBase) return false;
        if (onlyTextFiles && classifyNitroFile(f.path) === 'asset') return false;
        if (q && !f.path.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        const ra = classRank[classifyNitroFile(a.path)];
        const rb = classRank[classifyNitroFile(b.path)];
        if (ra !== rb) return ra - rb;
        return a.path.localeCompare(b.path);
      });
  }, [nitroFiles, fileFilter, onlyChangedFiles, onlyTextFiles, hasChangedFlags]);

  const hiddenAssetCount = useMemo(
    () => nitroFiles.filter((f) => classifyNitroFile(f.path) === 'asset').length,
    [nitroFiles],
  );

  const mergeSavedTranslations = (
    extracted: ExtractedString[],
    savedMap: Record<string, ExtractedString>,
  ): ExtractedString[] => {
    return extracted.map((row) => {
      const normalizedKind = row.kind ?? classifyStringKind(row.english);
      const saved = savedMap[getEntryKey(row)] ?? savedMap[String(row.offset)];
      if (saved && saved.spanish && saved.encoding === row.encoding) {
        return { ...row, kind: normalizedKind, spanish: saved.spanish };
      }
      return row.kind === normalizedKind ? row : { ...row, kind: normalizedKind };
    });
  };

  const handleStopScan = () => {
    scanRunIdRef.current++;
    setScanning(false);
  };

  const runTargetsScan = async (
    romBytes: Uint8Array,
    targets: NitroFileEntry[],
    savedMap: Record<string, ExtractedString>,
    romTitle: string,
    restoredCount: number,
    scopeLabel: string,
    lenOverride?: number,
  ) => {
    const runId = ++scanRunIdRef.current;
    const len = lenOverride ?? minLength;

    setScanning(true);
    setSelectedFile(null);
    setAllFilesMode(true);
    setStringPage(0);
    setScanProgress({
      done: 0,
      total: targets.length,
      dialogues: 0,
      menus: 0,
      lz10Files: 0,
    });

    const collected: ExtractedString[] = [];
    let dialogues = 0;
    let menus = 0;
    let lz10Files = 0;
    let bytesSinceYield = 0;
    let filesSinceYield = 0;

    for (let i = 0; i < targets.length; i++) {
      if (scanRunIdRef.current !== runId) return;
      if (collected.length >= MAX_STRINGS) break;

      const file = targets[i];
      if (file.size > 0) {
        const res = extractStringsSmart(
          romBytes,
          file.startOffset,
          file.endOffset,
          file.path,
          len,
          MAX_STRINGS - collected.length,
        );
        if (res.usedLz10) lz10Files++;
        for (const row of res.rows) {
          if (row.kind === 'dialogue') dialogues++;
          else if (row.kind === 'menu') menus++;
          collected.push(row);
          if (collected.length >= MAX_STRINGS) break;
        }
        bytesSinceYield += file.size;
      }

      filesSinceYield++;
      if (bytesSinceYield >= 2 * 1024 * 1024 || filesSinceYield >= 20 || i === targets.length - 1) {
        setScanProgress({
          done: i + 1,
          total: targets.length,
          dialogues,
          menus,
          lz10Files,
        });
        bytesSinceYield = 0;
        filesSinceYield = 0;
        await yieldToUi();
      }
    }

    if (scanRunIdRef.current !== runId) return;

    const sorted = sortStringsForDisplay(mergeSavedTranslations(collected, savedMap));
    const foundCounts = countDialogueAndMenu(sorted);

    setStrings(sorted);
    setStringPage(0);
    setScanning(false);
    setScanProgress(null);

    const restoredSuffix =
      restoredCount > 0
        ? ` · ${restoredCount.toLocaleString('es-ES')} traducciones restauradas.`
        : '';
    const lzSuffix =
      lz10Files > 0 ? ` · ${lz10Files} archivo(s) LZ10 descomprimidos automáticamente` : '';

    if (foundCounts.total > 0) {
      setStatusMessage({
        kind: 'success',
        text: `ROM "${romTitle}" (${scopeLabel}): ${foundCounts.dialogue.toLocaleString('es-ES')} diálogos y ${foundCounts.menu.toLocaleString('es-ES')} menús encontrados en ${targets.length} bloque(s)${lzSuffix}${restoredSuffix}`,
      });
    } else {
      setStatusMessage({
        kind: 'info',
        text: `ROM "${romTitle}" revisada en ${targets.length} bloque(s) (${scopeLabel}, incluyendo LZ10/NARC/ARM9), pero no se encontraron diálogos en inglés en codificación estándar (UTF-16LE / ASCII). Puede que el juego use compresión LZ11/Huffman o una tabla de caracteres propia.`,
      });
    }
  };

  const loadRomIntoWorkspace = (
    targetBytes: Uint8Array,
    name: string,
    compareWith: Uint8Array | null,
  ) => {
    scanRunIdRef.current++;
    setScanning(false);
    setScanProgress(null);
    setWorkingBytes(targetBytes);
    setActiveRomName(name);
    setReplacedFiles({});
    setStrings([]);
    setSavedByOffset({});
    setAllFilesMode(false);
    setStringPage(0);
    setSelectedFile(null);
    setKindFilter('dialogue_menu');

    const parsedHeader = parseNdsHeader(targetBytes);
    if (!parsedHeader) {
      setSessionKey(null);
      setStatusMessage({
        kind: 'error',
        text: 'El archivo cargado no tiene una cabecera válida de Nintendo DS (.nds).',
      });
      return;
    }

    const romStorageKey = `forjarom_nds_${parsedHeader.gameCode}_${crc32Hex(crc32(targetBytes))}`;
    setSessionKey(romStorageKey);
    let restoredMap: Record<string, ExtractedString> = {};
    let restoredCount = 0;
    try {
      const rawSaved = localStorage.getItem(romStorageKey);
      if (rawSaved) {
        const parsed = JSON.parse(rawSaved) as { entries?: ExtractedString[] };
        if (Array.isArray(parsed.entries)) {
          for (const entry of parsed.entries) {
            if (typeof entry.offset === 'number' && entry.spanish) {
              const normalized: ExtractedString = {
                ...entry,
                kind: entry.kind ?? classifyStringKind(entry.english ?? ''),
              };
              restoredMap[getEntryKey(normalized)] = normalized;
              restoredCount++;
            }
          }
        }
      }
    } catch {
      restoredMap = {};
    }
    setSavedByOffset(restoredMap);

    const fs = parseNitroFs(targetBytes, parsedHeader, compareWith);
    const hasChanged = fs.some((f) => f.changedFromBase === true);
    const hasNonAsset = fs.some((f) => classifyNitroFile(f.path) !== 'asset');
    setOnlyChangedFiles(hasChanged);
    setOnlyTextFiles(hasNonAsset);

    // Build prioritized list: changed text -> text -> changed other -> other -> ARM9 & overlays
    const nonAssetFiles = fs.filter((f) => classifyNitroFile(f.path) !== 'asset');
    const extras = buildExtraRomRegions(targetBytes, parsedHeader, fs);

    const scoreFile = (f: NitroFileEntry): number => {
      const kind = classifyNitroFile(f.path);
      if (f.changedFromBase && kind === 'text') return 0;
      if (kind === 'text') return 1;
      if (f.changedFromBase) return 2;
      return 3;
    };

    const prioritizedTargets = [
      ...nonAssetFiles.sort((a, b) => scoreFile(a) - scoreFile(b) || a.path.localeCompare(b.path)),
      ...extras,
    ];

    if (prioritizedTargets.length > 0) {
      setStatusMessage({
        kind: 'info',
        text: `Analizando "${parsedHeader.title}" (${prioritizedTargets.length} bloques de texto, LZ10, NARC y ARM9)…`,
      });
      void runTargetsScan(
        targetBytes,
        prioritizedTargets,
        restoredMap,
        parsedHeader.title,
        restoredCount,
        'revisión completa sin multimedia',
        minLength,
      );
    } else {
      setStatusMessage({
        kind: 'info',
        text: `Cabecera NDS leída (${parsedHeader.title}), pero no se encontraron bloques legibles en la ROM.`,
      });
    }
  };

  const inspectFileStrings = (
    romBytes: Uint8Array,
    file: NitroFileEntry,
    forcedEncoding?: TextEncoding,
    forcedMinLen?: number,
    savedOverride?: Record<string, ExtractedString>,
  ) => {
    scanRunIdRef.current++;
    setScanning(false);
    setScanProgress(null);
    setSelectedFile(file);
    setAllFilesMode(false);
    setStringPage(0);
    const len = forcedMinLen ?? minLength;
    const savedMap = savedOverride ?? savedByOffset;

    if (!forcedEncoding) {
      const smart = extractStringsSmart(romBytes, file.startOffset, file.endOffset, file.path, len, MAX_STRINGS);
      setEncoding(smart.dominantEncoding);
      setStrings(sortStringsForDisplay(mergeSavedTranslations(smart.rows, savedMap)));
      return;
    }

    setEncoding(forcedEncoding);
    const extracted = extractStrings(
      romBytes,
      file.startOffset,
      file.endOffset,
      file.path,
      forcedEncoding,
      len,
      MAX_STRINGS,
    );
    setStrings(sortStringsForDisplay(mergeSavedTranslations(extracted, savedMap)));
  };

  const handleScanAllVisibleFiles = () => {
    if (!workingBytes || !header || visibleFiles.length === 0) return;
    setStatusMessage(null);
    void runTargetsScan(
      workingBytes,
      visibleFiles,
      savedByOffset,
      header.title,
      0,
      'archivos visibles',
      minLength,
    );
  };

  const handleScanWholeRom = () => {
    if (!workingBytes || !header) return;
    const nonAssetFiles = nitroFiles.filter((f) => classifyNitroFile(f.path) !== 'asset');
    const extras = buildExtraRomRegions(workingBytes, header, nitroFiles);
    const allTargets = [...nonAssetFiles, ...extras];
    if (allTargets.length === 0) return;
    setStatusMessage(null);
    void runTargetsScan(
      workingBytes,
      allTargets,
      savedByOffset,
      header.title,
      0,
      'ROM completa + ARM9 + overlays',
      minLength,
    );
  };

  const handleApplyEnglishPatch = () => {
    setStatusMessage(null);
    if (!baseRom || !englishPatch) {
      setStatusMessage({
        kind: 'error',
        text: 'Carga la ROM original (.nds) y el archivo de parche en inglés.',
      });
      return;
    }

    try {
      const applied = applyPatch(baseRom.bytes, englishPatch.bytes, true);
      const outName = appendSuffixBeforeExt(baseRom.name, '_en');
      setEnglishRom({
        name: outName,
        bytes: applied.bytes,
        crc32: crc32(applied.bytes),
      });
      loadRomIntoWorkspace(applied.bytes, outName, baseRom.bytes);
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo aplicar el parche inglés.',
      });
    }
  };

  const handleAnalyzeDirectRom = (file: LoadedFile) => {
    setEnglishRom(file);
    loadRomIntoWorkspace(file.bytes, file.name, baseRom?.bytes ?? null);
  };

  const handleLoadSampleNds = () => {
    const sample = createSampleNdsPair();
    const bpsBytes = createPatch(
      'bps',
      sample.baseRom.bytes,
      sample.englishRom.bytes,
      'English demo patch',
    );
    setBaseRom(sample.baseRom);
    setEnglishPatch({
      name: 'isla_ds_english.bps',
      bytes: bpsBytes,
      crc32: crc32(bpsBytes),
    });
    setEnglishRom(sample.englishRom);
    loadRomIntoWorkspace(sample.englishRom.bytes, sample.englishRom.name, sample.baseRom.bytes);
  };

  const handleReplaceFile = async (raw: File | undefined) => {
    const target = pendingReplaceTargetRef.current;
    pendingReplaceTargetRef.current = null;
    if (!raw || !target || !workingBytes) return;

    const newBytes = new Uint8Array(await raw.arrayBuffer());
    if (newBytes.length > target.size) {
      setStatusMessage({
        kind: 'error',
        text: `El archivo "${raw.name}" (${formatBytes(newBytes.length)}) excede el espacio de "${target.path}" (${formatBytes(target.size)}). Para archivos más grandes reconstruye la ROM con Tinke o NitroFS.`,
      });
      return;
    }

    const updated = new Uint8Array(workingBytes);
    updated.set(newBytes, target.startOffset);
    updated.fill(0x00, target.startOffset + newBytes.length, target.endOffset);
    setWorkingBytes(updated);
    setReplacedFiles((prev) => ({ ...prev, [target.path]: { size: newBytes.length } }));
    setStatusMessage({
      kind: 'success',
      text: `Se reemplazó "${target.path}" en memoria (${formatBytes(newBytes.length)} / ${formatBytes(target.size)}).`,
    });
    if (selectedFile?.id === target.id) {
      inspectFileStrings(updated, target, encoding, minLength);
    }
  };

  const handleExportCsv = () => {
    if (scopedStrings.length === 0) return;
    const csv = exportStringsToCsv(scopedStrings);
    const bytes = new TextEncoder().encode(`\uFEFF${csv}`);
    const suffix =
      kindFilter === 'dialogue'
        ? '_dialogos_es.csv'
        : kindFilter === 'menu'
          ? '_menus_es.csv'
          : kindFilter === 'dialogue_menu'
            ? '_dialogos_menus_es.csv'
            : '_es.csv';
    const baseName = selectedFile
      ? replaceExtension(selectedFile.path.split('/').pop() ?? 'textos', suffix)
      : `textos_nds${suffix}`;
    downloadBytes(bytes, baseName);
  };

  const handleImportCsv = async (raw: File | undefined) => {
    if (!raw) return;
    const text = await raw.text();
    const { updated, matched } = importTranslationsFromCsv(text, strings);
    setStrings(updated);
    const newlySaved: Record<string, ExtractedString> = {};
    for (const row of updated) {
      if (row.spanish.trim().length > 0) newlySaved[getEntryKey(row)] = row;
    }
    if (Object.keys(newlySaved).length > 0) {
      setSavedByOffset((prev) => ({ ...prev, ...newlySaved }));
    }
    setStatusMessage({
      kind: matched > 0 ? 'success' : 'info',
      text:
        matched > 0
          ? `Se importaron ${matched} traducciones desde "${raw.name}".`
          : 'No se encontraron coincidencias por offset o texto inglés en ese CSV.',
    });
  };

  const handleSaveProjectJson = () => {
    const merged = new Map<string, ExtractedString>();
    for (const r of Object.values(savedByOffset)) {
      if (r.spanish.trim().length > 0) merged.set(getEntryKey(r), r);
    }
    for (const r of strings) {
      if (r.spanish.trim().length > 0) merged.set(getEntryKey(r), r);
    }
    const entries = Array.from(merged.values());
    if (entries.length === 0) return;
    const payload = {
      version: 1,
      romName: activeRomName,
      gameCode: header?.gameCode ?? '----',
      savedAt: new Date().toISOString(),
      entries,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    const filename = replaceExtension(activeRomName.replace(/_en(?=\.|$)/i, ''), '_progreso_es.json');
    downloadBytes(bytes, filename);
    setStatusMessage({
      kind: 'success',
      text: `Progreso guardado en "${filename}" (${entries.length.toLocaleString('es-ES')} traducciones). Podrás cargarlo en tu próxima sesión.`,
    });
  };

  const handleLoadProjectJson = async (raw: File | undefined) => {
    if (!raw) return;
    try {
      const text = await raw.text();
      const parsed = JSON.parse(text) as { entries?: ExtractedString[] };
      if (!Array.isArray(parsed.entries)) {
        throw new Error('Formato de archivo de progreso inválido.');
      }
      const nextMap: Record<string, ExtractedString> = { ...savedByOffset };
      let count = 0;
      for (const entry of parsed.entries) {
        if (typeof entry.offset === 'number' && typeof entry.spanish === 'string' && entry.spanish.trim().length > 0) {
          const normalized: ExtractedString = {
            ...entry,
            kind: entry.kind ?? classifyStringKind(entry.english ?? ''),
          };
          nextMap[getEntryKey(normalized)] = normalized;
          count++;
        }
      }
      setSavedByOffset(nextMap);
      setStrings((prev) => mergeSavedTranslations(prev, nextMap));
      setStatusMessage({
        kind: 'success',
        text: `Se cargaron ${count.toLocaleString('es-ES')} traducciones desde "${raw.name}".`,
      });
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo leer el archivo .json de progreso.',
      });
    }
  };

  const updateRowSpanish = (id: string, spanish: string) => {
    const target = strings.find((item) => item.id === id);
    setStrings((prev) => prev.map((item) => (item.id === id ? { ...item, spanish } : item)));
    if (target) {
      const updated = { ...target, spanish };
      const key = getEntryKey(updated);
      setSavedByOffset((saved) => {
        const copy = { ...saved };
        if (spanish.trim().length > 0) {
          copy[key] = updated;
        } else {
          delete copy[key];
        }
        return copy;
      });
    }
  };

  const handleStripAllAccents = () => {
    const next = strings.map((row) => ({
      ...row,
      spanish: row.spanish ? stripSpanishAccents(row.spanish) : row.spanish,
    }));
    const updates: Record<string, ExtractedString> = {};
    for (const row of next) {
      if (row.spanish.trim().length > 0) updates[getEntryKey(row)] = row;
    }
    setStrings(next);
    if (Object.keys(updates).length > 0) {
      setSavedByOffset((saved) => ({ ...saved, ...updates }));
    }
  };

  const handleStopTranslate = () => {
    abortControllerRef.current?.abort();
  };

  const runBatchTranslation = async (
    rawTargets: ExtractedString[],
    mode: 'translate' | 'shorten',
  ) => {
    const MAX_ITEM_CHARS = 2800;
    const targets = rawTargets.filter((s) => s.english.length <= MAX_ITEM_CHARS);
    const skippedTooLong = rawTargets.length - targets.length;

    if (targets.length === 0) {
      const msg = {
        kind: 'info' as const,
        text:
          skippedTooLong > 0
            ? `Los ${skippedTooLong} textos pendientes exceden el límite de ${MAX_ITEM_CHARS} caracteres por bloque y se deben editar manualmente.`
            : mode === 'shorten'
              ? 'No hay frases que excedan la capacidad fija.'
              : kindFilter === 'dialogue_menu'
                ? 'Todos los diálogos y textos de menú visibles ya tienen traducción en español.'
                : 'Todas las cadenas de este filtro ya tienen traducción en español.',
      };
      setTranslateNotice(msg);
      setStatusMessage(msg);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setTranslating(true);
    setTranslateProgress({ done: 0, total: targets.length });
    setTranslateNotice(
      skippedTooLong > 0
        ? {
            kind: 'info',
            text: `${mode === 'shorten' ? 'Ajustando' : 'Traduciendo'} ${targets.length.toLocaleString('es-ES')} textos (se omitieron ${skippedTooLong} bloques > ${MAX_ITEM_CHARS} car.).`,
          }
        : null,
    );
    setStatusMessage(null);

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

    const sendBatchWithRetry = async (batch: ExtractedString[]) => {
      const payload = {
        mode,
        avoidAccents: avoidAccentsOnTranslate,
        items: batch.map((row) => ({
          id: row.id,
          english: row.english,
          maxChars:
            row.encoding === 'utf16le'
              ? Math.max(1, Math.floor(row.maxBytes / 2))
              : row.maxBytes,
          ...(mode === 'shorten' ? { currentSpanish: row.spanish } : {}),
        })),
      };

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
          const response = await fetch('/api/translate-strings', {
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
            if (!response.ok) {
              fatalError = new Error(`El servidor respondió con error HTTP ${response.status}.`);
            } else {
              fatalError = new Error('Respuesta no válida del servidor de traducción.');
            }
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
            fatalError = new Error('El lote tardó demasiado en responder (tiempo agotado). Intenta pulsar de nuevo para continuar.');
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

        const newlySaved: Record<string, ExtractedString> = {};
        for (const row of batch) {
          const tr = map.get(row.id);
          if (tr !== undefined && tr.trim().length > 0) {
            const updated = { ...row, spanish: tr };
            newlySaved[getEntryKey(updated)] = updated;
          }
        }

        setStrings((prev) =>
          prev.map((row) => {
            const tr = map.get(row.id);
            return tr !== undefined ? { ...row, spanish: tr } : row;
          }),
        );
        if (Object.keys(newlySaved).length > 0) {
          setSavedByOffset((prev) => ({ ...prev, ...newlySaved }));
        }

        done += batch.length;
        setTranslateProgress({ done, total: targets.length });
      }

      if (controller.signal.aborted) {
        const msg = {
          kind: 'info' as const,
          text: `${mode === 'shorten' ? 'Ajuste detenido' : 'Traducción detenida'} tras ${done.toLocaleString('es-ES')} cadenas. Todo lo guardado hasta ahora se conservó.`,
        };
        setTranslateNotice(msg);
        setStatusMessage(msg);
      } else {
        const msg = {
          kind: 'success' as const,
          text:
            mode === 'shorten'
              ? `Listo: se ajustaron ${done.toLocaleString('es-ES')} frases para que quepan exactamente en su límite de bytes (0 excedidas).`
              : `Listo: se tradujeron ${done.toLocaleString('es-ES')} cadenas al español respetando los límites de bytes${skippedTooLong > 0 ? ` (${skippedTooLong} bloques > ${MAX_ITEM_CHARS} car. omitidos)` : ''}.`,
        };
        setTranslateNotice(msg);
        setStatusMessage(msg);
      }
    } catch (e) {
      if (controller.signal.aborted) {
        const msg = {
          kind: 'info' as const,
          text: `${mode === 'shorten' ? 'Ajuste detenido' : 'Traducción detenida'} tras ${done.toLocaleString('es-ES')} cadenas. Todo lo guardado hasta ahora se conservó.`,
        };
        setTranslateNotice(msg);
        setStatusMessage(msg);
      } else {
        const msg = {
          kind: 'error' as const,
          text: e instanceof Error ? e.message : 'Error durante la traducción automática.',
        };
        setTranslateNotice(msg);
        setStatusMessage(msg);
      }
    } finally {
      abortControllerRef.current = null;
      setTranslating(false);
    }
  };

  const handleAutoTranslate = async () => {
    const untranslated = scopedStrings.filter((s) => s.spanish.trim().length === 0);
    await runBatchTranslation(untranslated, 'translate');
  };

  const handleFixOverflows = async () => {
    const overflowing = scopedStrings.filter(
      (s) => s.spanish.length > 0 && encodeTextBytes(s.spanish, s.encoding).length > s.maxBytes,
    );
    await runBatchTranslation(overflowing, 'shorten');
  };

  const buildTranslatedRomBytes = (): {
    bytes: Uint8Array;
    appliedCount: number;
    skippedOverflow: number;
  } | null => {
    if (!workingBytes) return null;
    const allMap = new Map<string, ExtractedString>();
    for (const row of Object.values(savedByOffset)) {
      allMap.set(getEntryKey(row), row);
    }
    for (const row of strings) {
      if (row.spanish.trim().length > 0) allMap.set(getEntryKey(row), row);
    }
    return applyStringTranslations(workingBytes, Array.from(allMap.values()));
  };

  const handleDownloadSpanishRom = () => {
    const res = buildTranslatedRomBytes();
    if (!res) return;
    const outName = replaceExtension(activeRomName.replace(/_en(?=\.|$)/i, ''), '_es.nds');
    downloadBytes(res.bytes, outName);
    setStatusMessage({
      kind: res.skippedOverflow > 0 ? 'info' : 'success',
      text:
        res.skippedOverflow > 0
          ? `ROM descargada con ${res.appliedCount} textos traducidos. Se omitieron ${res.skippedOverflow} líneas que excedían la capacidad fija.`
          : `ROM en español descargada (${res.appliedCount} textos aplicados).`,
    });
  };

  const handleDownloadSpanishPatch = () => {
    if (!baseRom) {
      setStatusMessage({
        kind: 'error',
        text: 'Para exportar un archivo de parche (.bps / .ups / .ips) carga también la ROM original base.',
      });
      return;
    }
    const res = buildTranslatedRomBytes();
    if (!res) return;
    try {
      const patchBytes = createPatch(
        patchFormat,
        baseRom.bytes,
        res.bytes,
        patchFormat === 'bps' ? 'Traducción al español' : undefined,
      );
      const outName = replaceExtension(baseRom.name, `_es.${patchFormat}`);
      downloadBytes(patchBytes, outName);
      setStatusMessage({
        kind: 'success',
        text: `Parche español ${outName} generado (${formatBytes(patchBytes.length)}) con ${res.appliedCount} textos editados.`,
      });
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo generar el parche.',
      });
    }
  };

  const kindCounts = useMemo(() => {
    let dialogue = 0;
    let menu = 0;
    let other = 0;
    for (const s of strings) {
      if (s.kind === 'dialogue') dialogue++;
      else if (s.kind === 'menu') menu++;
      else other++;
    }
    return { dialogue, menu, other, dialogueAndMenu: dialogue + menu };
  }, [strings]);

  const scopedStrings = useMemo(() => {
    if (kindFilter === 'dialogue_menu') {
      return strings.filter((s) => s.kind === 'dialogue' || s.kind === 'menu');
    }
    if (kindFilter === 'dialogue') {
      return strings.filter((s) => s.kind === 'dialogue');
    }
    if (kindFilter === 'menu') {
      return strings.filter((s) => s.kind === 'menu');
    }
    return strings;
  }, [strings, kindFilter]);

  const totalChars = useMemo(
    () => scopedStrings.reduce((acc, s) => acc + s.english.length, 0),
    [scopedStrings],
  );

  const translatedCount = useMemo(
    () => scopedStrings.filter((s) => s.spanish.trim().length > 0).length,
    [scopedStrings],
  );

  const overflowCount = useMemo(
    () =>
      scopedStrings.filter(
        (s) => s.spanish.length > 0 && encodeTextBytes(s.spanish, s.encoding).length > s.maxBytes,
      ).length,
    [scopedStrings],
  );

  const filteredStrings = useMemo(() => {
    const q = stringFilter.trim().toLowerCase();
    return scopedStrings.filter((s) => {
      if (statusFilter === 'pending' && s.spanish.trim().length > 0) return false;
      if (statusFilter === 'translated' && s.spanish.trim().length === 0) return false;
      if (
        statusFilter === 'overflow' &&
        !(s.spanish.length > 0 && encodeTextBytes(s.spanish, s.encoding).length > s.maxBytes)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        s.english.toLowerCase().includes(q) ||
        s.spanish.toLowerCase().includes(q) ||
        formatOffset(s.offset).toLowerCase().includes(q)
      );
    });
  }, [scopedStrings, stringFilter, statusFilter]);

  const totalSavedCount = useMemo(() => {
    const keys = new Set<string>();
    for (const k of Object.keys(savedByOffset)) {
      if (savedByOffset[k]?.spanish?.trim().length > 0) keys.add(k);
    }
    for (const r of strings) {
      if (r.spanish.trim().length > 0) keys.add(getEntryKey(r));
    }
    return keys.size;
  }, [savedByOffset, strings]);

  const canExportPatch = Boolean(
    baseRom &&
      workingBytes &&
      (translatedCount > 0 || totalSavedCount > 0 || Object.keys(replacedFiles).length > 0 || englishRom),
  );

  const STRINGS_PER_PAGE = 100;
  const totalStringPages = Math.max(1, Math.ceil(filteredStrings.length / STRINGS_PER_PAGE));
  const safePage = Math.min(stringPage, totalStringPages - 1);
  const pagedStrings = filteredStrings.slice(
    safePage * STRINGS_PER_PAGE,
    (safePage + 1) * STRINGS_PER_PAGE,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Traductor de parches NDS
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Convierte un parche en inglés de Nintendo DS (.nds) en un parche en español: inspecciona los archivos NitroFS modificados, extrae textos ASCII o UTF-16LE, tradúcelos con CSV o directamente aquí y exporta tu nuevo parche.
          </p>
        </div>

        <button
          type="button"
          onClick={handleLoadSampleNds}
          className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
        >
          <FilePlus2 className="h-3.5 w-3.5" aria-hidden="true" />
          Cargar NDS de ejemplo
        </button>
      </div>

      {/* Clear 3-step visual summary */}
      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[
          {
            step: '1. Sube tus archivos',
            detail: 'El juego .nds y el parche en inglés',
            done: Boolean(workingBytes) || (inputMode === 'patch' ? Boolean(baseRom && englishPatch) : Boolean(englishRom)),
          },
          {
            step: '2. Traduce al español',
            detail: 'Pulsa “Traducir al español” en la tabla',
            done: translatedCount > 0,
          },
          {
            step: '3. Descarga tu parche',
            detail: 'Exporta el nuevo .bps o la ROM .nds',
            done: false,
          },
        ].map((item) => (
          <li
            key={item.step}
            className={`rounded-lg border px-4 py-3 ${
              item.done
                ? 'border-emerald-200 bg-emerald-50/60'
                : 'border-slate-200 bg-white'
            }`}
          >
            <div
              className={`text-xs font-semibold ${
                item.done ? 'text-emerald-800' : 'text-slate-900'
              }`}
            >
              {item.step}
            </div>
            <div className="mt-0.5 text-xs text-slate-500">{item.detail}</div>
          </li>
        ))}
      </ol>

      {/* Step 1: Load ROM & English patch */}
      <section className="rounded-lg border border-slate-200 bg-white">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              ¿Dónde subo mis archivos? Aquí abajo
            </h2>
            <p className="mt-0.5 text-xs text-slate-600">
              {inputMode === 'patch'
                ? 'Sube tu juego en el recuadro izquierdo y tu parche en inglés en el recuadro derecho.'
                : 'Sube directamente tu ROM .nds ya parcheada en inglés.'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => setInputMode(inputMode === 'patch' ? 'direct' : 'patch')}
            className="shrink-0 whitespace-nowrap rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50"
          >
            {inputMode === 'patch'
              ? 'Ya tengo la ROM en inglés'
              : 'Subir ROM + parche inglés'}
          </button>
        </div>

        <div className="space-y-5 p-5">
          {inputMode === 'patch' ? (
            <>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <FileDropZone
                  prominent
                  stepLabel="Archivo 1 de 2"
                  label="Juego original (.nds)"
                  helper="Haz clic en el botón o arrastra aquí tu archivo .nds original sin modificar."
                  buttonText="Subir juego (.nds)"
                  accept=".nds"
                  file={baseRom}
                  onSelect={(f) => {
                    setBaseRom(f);
                    setStatusMessage(null);
                  }}
                  onClear={() => setBaseRom(null)}
                />
                <FileDropZone
                  prominent
                  stepLabel="Archivo 2 de 2"
                  label="Parche en inglés (.xdelta, .bps, .ups, .ips)"
                  helper="Haz clic en el botón o arrastra aquí el archivo del parche que está en inglés."
                  buttonText="Subir parche inglés"
                  accept=".xdelta,.xdelta3,.vcdiff,.bps,.ups,.ips"
                  file={englishPatch}
                  onSelect={(f) => {
                    setEnglishPatch(f);
                    setStatusMessage(null);
                  }}
                  onClear={() => setEnglishPatch(null)}
                />
              </div>

              <div className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs text-slate-600">
                  {baseRom && englishPatch
                    ? 'Ambos archivos están listos. Pulsa el botón azul para abrir los textos del juego y traducirlos.'
                    : !baseRom && !englishPatch
                      ? 'Cuando cargues ambos archivos se activará el botón azul de la derecha.'
                      : !baseRom
                        ? 'Falta subir el Archivo 1 (tu juego .nds original).'
                        : 'Falta subir el Archivo 2 (tu parche en inglés).'}
                </p>
                <button
                  type="button"
                  disabled={!baseRom || !englishPatch}
                  onClick={handleApplyEnglishPatch}
                  className="shrink-0 whitespace-nowrap rounded-md bg-blue-700 px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
                >
                  Aplicar parche inglés y abrir textos
                </button>
              </div>
            </>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <FileDropZone
                prominent
                stepLabel="Obligatorio"
                label="ROM ya parcheada en inglés (.nds)"
                helper="Haz clic o arrastra aquí tu juego .nds que ya tiene el parche en inglés aplicado."
                buttonText="Subir ROM en inglés (.nds)"
                accept=".nds"
                file={englishRom}
                onSelect={handleAnalyzeDirectRom}
                onClear={() => {
                  setEnglishRom(null);
                  setWorkingBytes(null);
                  setStrings([]);
                  setSelectedFile(null);
                }}
              />
              <FileDropZone
                prominent
                stepLabel="Opcional"
                label="ROM original sin parchear (.nds)"
                helper="Necesaria solo si al final quieres descargar un archivo de parche (.bps / .ups)."
                buttonText="Subir ROM original (.nds)"
                accept=".nds"
                file={baseRom}
                onSelect={(f) => setBaseRom(f)}
                onClear={() => setBaseRom(null)}
              />
            </div>
          )}

          {statusMessage ? (
            <div
              className={`flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
                statusMessage.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800'
                  : statusMessage.kind === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    : 'border-slate-200 bg-slate-50 text-slate-700'
              }`}
            >
              {statusMessage.kind === 'error' ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          ) : null}
        </div>
      </section>

      {/* NDS Header Summary & NitroFS Explorer */}
      {header && workingBytes ? (
        <>
          <section className="overflow-hidden rounded-lg border border-slate-200 bg-white">
            <div className="grid grid-cols-2 divide-y divide-slate-200 sm:grid-cols-5 sm:divide-x sm:divide-y-0">
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">Título NDS</div>
                <div className="mt-1 truncate text-sm font-semibold text-slate-900">
                  {header.title}
                </div>
              </div>
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">Código</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900">
                  {header.gameCode}
                </div>
              </div>
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">Tamaño ROM</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {formatBytes(workingBytes.length)}
                </div>
              </div>
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">Archivos NitroFS</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                  {nitroFiles.length}
                </div>
              </div>
              <div className="px-5 py-3.5">
                <div className="text-xs text-slate-500">CRC16 cabecera</div>
                <div className="mt-1 font-mono text-sm font-semibold text-slate-900">
                  {header.headerCrcStored.toString(16).toUpperCase().padStart(4, '0')}{' '}
                  <span className="font-sans text-xs font-normal text-slate-500">
                    {header.headerCrcValid ? 'Válido' : 'Revisar'}
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* Hidden inputs for CSV import & NitroFS binary replace */}
          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            onChange={(e) => {
              void handleImportCsv(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <input
            ref={replaceFileInputRef}
            type="file"
            className="sr-only"
            onChange={(e) => {
              void handleReplaceFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />

          <input
            ref={projectInputRef}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            onChange={(e) => {
              void handleLoadProjectJson(e.target.files?.[0]);
              e.target.value = '';
            }}
          />

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-5 py-3">
            <div className="text-xs text-slate-600 tabular-nums">
              <span className="font-semibold text-slate-900">
                Sesión de traducción: {totalSavedCount.toLocaleString('es-ES')}
              </span>{' '}
              {totalSavedCount === 1 ? 'texto guardado' : 'textos guardados'} (autoguardado en este navegador).
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={totalSavedCount === 0}
                onClick={handleSaveProjectJson}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                Guardar progreso (.json)
              </button>
              <button
                type="button"
                onClick={() => projectInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                Cargar progreso (.json)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* NitroFS Files Panel */}
            <section className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white xl:col-span-4">
              <div className="space-y-3 border-b border-slate-200 px-4 py-3.5">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">
                    2. Archivos NitroFS
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Elige el archivo interno con diálogos o menús.
                  </p>
                </div>

                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={fileFilter}
                    onChange={(e) => setFileFilter(e.target.value)}
                    placeholder="Filtrar ruta (ej. msg, script)"
                    className="w-full rounded-md border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
                  />
                </div>

                {hasChangedFlags ? (
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                    <input
                      type="checkbox"
                      checked={onlyChangedFiles}
                      onChange={(e) => setOnlyChangedFiles(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
                    />
                    <span>Mostrar solo modificados por el parche inglés</span>
                  </label>
                ) : null}

                {hiddenAssetCount > 0 ? (
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                    <input
                      type="checkbox"
                      checked={onlyTextFiles}
                      onChange={(e) => setOnlyTextFiles(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
                    />
                    <span>
                      Ocultar gráficos, audio y fuentes ({hiddenAssetCount})
                    </span>
                  </label>
                ) : null}

                <div className="space-y-2">
                  {visibleFiles.length > 0 ? (
                    <button
                      type="button"
                      disabled={scanning}
                      onClick={handleScanAllVisibleFiles}
                      className="w-full whitespace-nowrap rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 transition-colors hover:bg-blue-100 disabled:opacity-50"
                    >
                      Buscar en visibles ({visibleFiles.length}{' '}
                      {visibleFiles.length === 1 ? 'archivo' : 'archivos'})
                    </button>
                  ) : null}

                  <button
                    type="button"
                    disabled={scanning}
                    onClick={handleScanWholeRom}
                    className="w-full whitespace-nowrap rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50 disabled:opacity-50"
                  >
                    Escanear ROM completa (LZ10 / NARC / ARM9)
                  </button>
                </div>
              </div>

              <div className="max-h-[420px] flex-1 divide-y divide-slate-100 overflow-y-auto">
                {visibleFiles.length === 0 ? (
                  <div className="px-4 py-8 text-center text-xs text-slate-500">
                    No hay archivos NitroFS que coincidan con el filtro actual.
                  </div>
                ) : (
                  visibleFiles.slice(0, 200).map((f) => {
                    const isActive = selectedFile?.id === f.id;
                    const replaced = replacedFiles[f.path];
                    const fileKind = classifyNitroFile(f.path);
                    const looksLz10 = f.size > 4 && workingBytes[f.startOffset] === 0x10;
                    return (
                      <div
                        key={f.id}
                        className={`px-4 py-3 transition-colors ${
                          isActive ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => inspectFileStrings(workingBytes, f)}
                          className="w-full text-left"
                        >
                          <div className="truncate font-mono text-xs font-semibold text-slate-900">
                            {f.path}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-slate-500 tabular-nums">
                            <span>{formatOffset(f.startOffset)}</span>
                            <span aria-hidden="true">·</span>
                            <span>{formatBytes(f.size)}</span>
                            {fileKind === 'text' ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans font-medium text-emerald-700">
                                  Texto
                                </span>
                              </>
                            ) : fileKind === 'asset' ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans text-slate-400">
                                  Gráfico/audio
                                </span>
                              </>
                            ) : null}
                            {looksLz10 ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans font-medium text-amber-700">
                                  Posible LZ10
                                </span>
                              </>
                            ) : null}
                            {f.changedFromBase ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans font-medium text-blue-700">
                                  Modificado
                                </span>
                              </>
                            ) : null}
                            {replaced ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-sans font-medium text-emerald-700">
                                  Reemplazado
                                </span>
                              </>
                            ) : null}
                          </div>
                        </button>

                        <div className="mt-2 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              downloadBytes(
                                workingBytes.subarray(f.startOffset, f.endOffset),
                                f.path.split('/').pop() ?? `file_${f.id}.bin`,
                              )
                            }
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Download className="h-3 w-3" aria-hidden="true" />
                            Extraer .bin
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              pendingReplaceTargetRef.current = f;
                              replaceFileInputRef.current?.click();
                            }}
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Upload className="h-3 w-3" aria-hidden="true" />
                            Reemplazar
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* String Translator Panel */}
            <section className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white xl:col-span-8">
              <div className="space-y-3 border-b border-slate-200 px-5 py-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <h2 className="truncate text-sm font-semibold text-slate-900">
                      3. Traducción Inglés → Español
                      {allFilesMode
                        ? ' · Todos los archivos filtrados'
                        : selectedFile
                          ? ` · ${selectedFile.path}`
                          : ''}
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                      {scopedStrings.length.toLocaleString('es-ES')} textos visibles
                      {kindFilter !== 'all' && kindCounts.other > 0
                        ? ` (${kindCounts.other.toLocaleString('es-ES')} técnicos/ruido ocultos)`
                        : ''}{' '}
                      · {totalChars.toLocaleString('es-ES')} caracteres ·{' '}
                      {translatedCount.toLocaleString('es-ES')} traducidos
                      {totalSavedCount > translatedCount
                        ? ` (${totalSavedCount.toLocaleString('es-ES')} guardados en la ROM)`
                        : ''}
                      {overflowCount > 0 ? ` · ${overflowCount} exceden la capacidad fija` : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={scopedStrings.length === 0 || translating}
                      onClick={() => void handleAutoTranslate()}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
                    >
                      {translating ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          {translateProgress
                            ? `Traduciendo ${translateProgress.done}/${translateProgress.total}`
                            : 'Traduciendo…'}
                        </>
                      ) : (
                        <>
                          <Languages className="h-3.5 w-3.5" aria-hidden="true" />
                          Traducir al español
                        </>
                      )}
                    </button>
                    {overflowCount > 0 && !translating ? (
                      <button
                        type="button"
                        onClick={() => void handleFixOverflows()}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100"
                      >
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                        Ajustar excedidas ({overflowCount})
                      </button>
                    ) : null}
                    {translating ? (
                      <button
                        type="button"
                        onClick={handleStopTranslate}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100"
                      >
                        <Square className="h-3 w-3" aria-hidden="true" />
                        Detener
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={scopedStrings.length === 0}
                      onClick={handleExportCsv}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
                      Exportar CSV
                    </button>
                    <button
                      type="button"
                      disabled={strings.length === 0}
                      onClick={() => csvInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      Importar CSV
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={avoidAccentsOnTranslate}
                      onChange={(e) => setAvoidAccentsOnTranslate(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700"
                    />
                    <span>Adaptar texto sin tildes ni ñ (reformula con sinónimos naturales para conservar el sentido)</span>
                  </label>
                  <span className="text-[11px] text-slate-400">
                    La ROM permanece en tu navegador; solo se envían los textos al pulsar Traducir.
                  </span>
                </div>

                {translating && translateProgress ? (
                  <div className="space-y-1.5 rounded-md border border-blue-200 bg-blue-50/60 px-3.5 py-2.5">
                    <div className="flex items-center justify-between text-xs text-blue-900 tabular-nums">
                      <span className="font-semibold">
                        Traduciendo {translateProgress.done.toLocaleString('es-ES')} de{' '}
                        {translateProgress.total.toLocaleString('es-ES')} textos…
                      </span>
                      <span className="font-mono font-semibold">
                        {Math.round(
                          (translateProgress.done / Math.max(1, translateProgress.total)) * 100,
                        )}
                        %
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100">
                      <div
                        className="h-full bg-blue-700 transition-all duration-300"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round(
                              (translateProgress.done / Math.max(1, translateProgress.total)) * 100,
                            ),
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                ) : null}

                {translateNotice ? (
                  <div
                    className={`flex items-start gap-2 rounded-md border px-3.5 py-2 text-xs ${
                      translateNotice.kind === 'error'
                        ? 'border-red-200 bg-red-50 text-red-800'
                        : translateNotice.kind === 'success'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                          : 'border-slate-200 bg-slate-50 text-slate-700'
                    }`}
                  >
                    {translateNotice.kind === 'error' ? (
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span>{translateNotice.text}</span>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="inline-flex rounded-md bg-slate-100 p-0.5">
                    {(['utf16le', 'latin1'] as TextEncoding[]).map((enc) => (
                      <button
                        key={enc}
                        type="button"
                        onClick={() => {
                          if (selectedFile) {
                            inspectFileStrings(workingBytes, selectedFile, enc, minLength);
                          } else {
                            setEncoding(enc);
                          }
                        }}
                        className={`whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                          encoding === enc
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {enc === 'utf16le' ? 'UTF-16LE' : 'ASCII / Latin-1'}
                      </button>
                    ))}
                  </div>

                  <select
                    aria-label="Longitud mínima"
                    value={minLength}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setMinLength(next);
                      if (selectedFile) {
                        inspectFileStrings(workingBytes, selectedFile, encoding, next);
                      }
                    }}
                    className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700"
                  >
                    <option value={4}>Mín. 4 caracteres</option>
                    <option value={6}>Mín. 6 caracteres</option>
                    <option value={8}>Mín. 8 caracteres</option>
                  </select>

                  <div className="relative min-w-[180px] flex-1">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={stringFilter}
                      onChange={(e) => {
                        setStringFilter(e.target.value);
                        setStringPage(0);
                      }}
                      placeholder="Buscar texto inglés o español"
                      className="w-full rounded-md border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white"
                    />
                  </div>

                  <button
                    type="button"
                    disabled={translatedCount === 0}
                    onClick={handleStripAllAccents}
                    className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Quitar acentos
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex flex-wrap rounded-md bg-blue-50 p-0.5 ring-1 ring-blue-100">
                    {(
                      [
                        {
                          id: 'dialogue_menu',
                          label: `Diálogos y menús (${kindCounts.dialogueAndMenu.toLocaleString('es-ES')})`,
                        },
                        {
                          id: 'dialogue',
                          label: `Solo diálogos (${kindCounts.dialogue.toLocaleString('es-ES')})`,
                        },
                        {
                          id: 'menu',
                          label: `Solo menús (${kindCounts.menu.toLocaleString('es-ES')})`,
                        },
                        {
                          id: 'all',
                          label: `Todo (${strings.length.toLocaleString('es-ES')})`,
                        },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setKindFilter(opt.id);
                          setStringPage(0);
                        }}
                        className={`whitespace-nowrap rounded px-2.5 py-1 text-xs font-semibold transition-colors tabular-nums ${
                          kindFilter === opt.id
                            ? 'bg-blue-700 text-white shadow-xs'
                            : 'text-blue-900/75 hover:text-blue-900'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'all', label: 'Todas' },
                        { id: 'pending', label: 'Pendientes' },
                        { id: 'translated', label: 'Traducidas' },
                        { id: 'overflow', label: `Exceden (${overflowCount})` },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => {
                          setStatusFilter(tab.id);
                          setStringPage(0);
                        }}
                        className={`whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                          statusFilter === tab.id
                            ? 'bg-slate-900 text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="max-h-[420px] flex-1 overflow-auto">
                {scanning && scanProgress ? (
                  <div className="flex flex-col items-center justify-center gap-3 px-5 py-12 text-center">
                    <Loader2 className="h-5 w-5 animate-spin text-blue-700" aria-hidden="true" />
                    <div className="text-xs font-semibold text-slate-900 tabular-nums">
                      Analizando bloque {scanProgress.done} de {scanProgress.total}…
                    </div>
                    <div className="text-xs text-slate-600 tabular-nums">
                      {scanProgress.dialogues.toLocaleString('es-ES')} diálogos ·{' '}
                      {scanProgress.menus.toLocaleString('es-ES')} menús
                      {scanProgress.lz10Files > 0
                        ? ` · ${scanProgress.lz10Files} archivo(s) LZ10 descomprimidos`
                        : ''}
                    </div>
                    <button
                      type="button"
                      onClick={handleStopScan}
                      className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100"
                    >
                      <Square className="h-3 w-3" aria-hidden="true" />
                      Detener análisis
                    </button>
                  </div>
                ) : filteredStrings.length === 0 ? (
                  <div className="px-5 py-12 text-center text-xs text-slate-500">
                    {strings.length > 0 && kindFilter !== 'all'
                      ? 'No se encontraron diálogos ni textos de menú con el filtro actual. Prueba cambiar a "Todo" para ver cadenas técnicas, pulsar "Escanear ROM completa", o alternar entre UTF-16LE y ASCII / Latin-1.'
                      : selectedFile
                        ? 'No se detectaron cadenas legibles en este archivo (ni siquiera tras intentar LZ10/NARC). Prueba alternar entre UTF-16LE y ASCII / Latin-1 o pulsar "Escanear ROM completa".'
                        : 'No aparecieron diálogos en codificación estándar (UTF-16LE / ASCII) ni en bloques LZ10/NARC/ARM9. Prueba revisar el archivo concreto a la izquierda o cambiar la longitud mínima.'}
                  </div>
                ) : (
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50 text-slate-500">
                      <tr>
                        <th className="whitespace-nowrap px-4 py-2 font-medium">Offset / Tipo</th>
                        <th className="w-[38%] px-3 py-2 font-medium">Inglés (original)</th>
                        <th className="w-[42%] px-3 py-2 font-medium">Español (editable)</th>
                        <th className="whitespace-nowrap px-4 py-2 text-right font-medium">Bytes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedStrings.map((row) => {
                        const usedBytes = row.spanish
                          ? encodeTextBytes(row.spanish, row.encoding).length
                          : 0;
                        const isOver = usedBytes > row.maxBytes;
                        const kindLabel =
                          row.kind === 'dialogue'
                            ? 'Diálogo'
                            : row.kind === 'menu'
                              ? 'Menú'
                              : row.kind === 'technical'
                                ? 'Técnico'
                                : 'Otro';
                        const kindColor =
                          row.kind === 'dialogue'
                            ? 'text-blue-700'
                            : row.kind === 'menu'
                              ? 'text-emerald-700'
                              : 'text-slate-400';
                        return (
                          <tr key={row.id} className="align-top hover:bg-slate-50/60">
                            <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-slate-500 tabular-nums">
                              <div>{formatOffset(row.offset)}</div>
                              <div className={`font-sans text-[10px] font-medium ${kindColor}`}>
                                {kindLabel}
                                {row.compression === 'lz10' ? (
                                  <span className="font-mono font-medium text-amber-700">
                                    {' · LZ10'}
                                  </span>
                                ) : null}
                                {allFilesMode ? (
                                  <span className="font-mono font-normal text-slate-400">
                                    {' · '}
                                    {row.filePath.split('/').pop()}
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-slate-700 break-words">
                              {row.english}
                            </td>
                            <td className="px-3 py-2">
                              <input
                                type="text"
                                value={row.spanish}
                                placeholder={row.english}
                                onChange={(e) => updateRowSpanish(row.id, e.target.value)}
                                className={`w-full rounded border px-2 py-1 text-xs text-slate-900 placeholder:text-slate-300 focus:bg-white ${
                                  isOver
                                    ? 'border-red-400 bg-red-50/50 focus:border-red-600'
                                    : row.spanish
                                      ? 'border-emerald-300 bg-emerald-50/30 focus:border-blue-600'
                                      : 'border-slate-200 bg-slate-50 focus:border-blue-600'
                                }`}
                              />
                              {isOver ? (
                                <div className="mt-1 flex items-center gap-1 text-[11px] font-medium text-red-700">
                                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  <span>
                                    Excede +{usedBytes - row.maxBytes} B (no se escribirá para no romper punteros)
                                  </span>
                                </div>
                              ) : null}
                            </td>
                            <td
                              className={`whitespace-nowrap px-4 py-2.5 text-right font-mono text-[11px] tabular-nums ${
                                isOver
                                  ? 'font-semibold text-red-700'
                                  : row.spanish
                                    ? 'text-emerald-800'
                                    : 'text-slate-500'
                              }`}
                            >
                              {row.spanish ? usedBytes : row.byteLength} / {row.maxBytes}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {filteredStrings.length > STRINGS_PER_PAGE ? (
                <div className="flex items-center justify-between border-t border-slate-200 bg-white px-5 py-2.5 text-xs text-slate-600">
                  <span className="tabular-nums">
                    Mostrando {(safePage * STRINGS_PER_PAGE + 1).toLocaleString('es-ES')}–
                    {Math.min((safePage + 1) * STRINGS_PER_PAGE, filteredStrings.length).toLocaleString('es-ES')}{' '}
                    de {filteredStrings.length.toLocaleString('es-ES')} cadenas
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safePage === 0}
                      onClick={() => setStringPage((p) => Math.max(0, p - 1))}
                      className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                      aria-label="Página anterior"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="font-mono tabular-nums">
                      {safePage + 1} / {totalStringPages}
                    </span>
                    <button
                      type="button"
                      disabled={safePage >= totalStringPages - 1}
                      onClick={() => setStringPage((p) => Math.min(totalStringPages - 1, p + 1))}
                      className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                      aria-label="Página siguiente"
                    >
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Export Footer */}
              <div className="flex flex-col gap-3 border-t border-slate-200 bg-slate-50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-slate-600">Formato parche:</span>
                  <div className="inline-flex rounded-md bg-slate-200/70 p-0.5">
                    {(['bps', 'ups', 'ips'] as PatchFormat[]).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => setPatchFormat(fmt)}
                        className={`rounded px-2.5 py-1 text-xs font-semibold transition-colors ${
                          patchFormat === fmt
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {fmt.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleDownloadSpanishRom}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-md border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-100"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Descargar ROM .nds en español
                  </button>

                  <button
                    type="button"
                    disabled={!canExportPatch}
                    onClick={handleDownloadSpanishPatch}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Exportar parche .{patchFormat}
                  </button>
                </div>
              </div>
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}

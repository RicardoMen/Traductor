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
  FileCode2,
  FilePlus2,
  FileSpreadsheet,
  FolderOpen,
  Languages,
  Loader2,
  PackageCheck,
  Save,
  Search,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { downloadBytes, formatBytes, formatOffset } from '../lib/checksums';
import { stripSpanishAccents, type StringKind } from '../lib/nds';
import {
  buildRiivolutionXml,
  buildRiivolutionZip,
  parseWiiGameId,
  sanitizeModSlug,
} from '../lib/riivolution';
import {
  createSampleWiiBmg,
  encodeWiiText,
  normalizeDiscPath,
  parseWiiFile,
  rebuildWiiFile,
  type WiiParsedFile,
  type WiiStringEntry,
} from '../lib/wii';

type KindFilter = 'dialogue_menu' | 'dialogue' | 'menu' | 'all';
type StatusFilter = 'all' | 'pending' | 'translated' | 'overflow';

interface LoadedWiiFileRecord {
  parsed: WiiParsedFile;
  rawBytes: Uint8Array;
  editedDiscPath: string;
}

const PAGE_SIZE = 50;

const KIND_LABELS: Record<StringKind, string> = {
  dialogue: 'Diálogo',
  menu: 'Menú',
  technical: 'Técnico',
  noise: 'Otros',
};

const KIND_RANK: Record<StringKind, number> = {
  dialogue: 0,
  menu: 1,
  technical: 2,
  noise: 3,
};

function getWiiRowUsedBytes(row: WiiStringEntry): number {
  if (!row.spanish) return 0;
  return encodeWiiText(row.spanish, row.encoding).length;
}

function isWiiRowOverflow(row: WiiStringEntry): boolean {
  if (row.resizable || !row.spanish.trim()) return false;
  return getWiiRowUsedBytes(row) > row.maxBytes;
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

function getStorageKey(gameId: string): string {
  const clean = parseWiiGameId(gameId).cleanId || 'GENERAL';
  return `forjarom_wii_${clean}`;
}

export function WiiRiivolutionView() {
  const [gameId, setGameId] = useState('RMGE01');
  const [modName, setModName] = useState('Traducción al Español');
  const [modFolder, setModFolder] = useState('ParcheES');

  const [files, setFiles] = useState<LoadedWiiFileRecord[]>([]);
  const [entries, setEntries] = useState<WiiStringEntry[]>([]);
  const [savedById, setSavedById] = useState<Record<string, string>>({});

  const [selectedFileKey, setSelectedFileKey] = useState<string>('__all__');
  const [kindFilter, setKindFilter] = useState<KindFilter>('dialogue_menu');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(0);
  const [avoidAccents, setAvoidAccents] = useState(false);

  const [loadingFiles, setLoadingFiles] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translateProgress, setTranslateProgress] = useState<{ done: number; total: number } | null>(null);
  const [translateNotice, setTranslateNotice] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [xmlCopied, setXmlCopied] = useState(false);

  const [statusMessage, setStatusMessage] = useState<{
    kind: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const hydratedKeyRef = useRef<string | null>(null);

  const parsedGameId = useMemo(() => parseWiiGameId(gameId), [gameId]);
  const storageKey = useMemo(() => getStorageKey(gameId), [gameId]);
  const safeModFolder = useMemo(() => sanitizeModSlug(modFolder, 'ParcheES'), [modFolder]);
  const safeXmlFileName = useMemo(
    () => `${sanitizeModSlug(modName || modFolder, safeModFolder)}.xml`,
    [modName, modFolder, safeModFolder],
  );

  // Restore saved translations for this Game ID when switching Game ID
  useEffect(() => {
    if (hydratedKeyRef.current === storageKey) return;
    hydratedKeyRef.current = storageKey;
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { translations?: Record<string, string> };
      if (parsed.translations && typeof parsed.translations === 'object') {
        const restored = parsed.translations;
        setSavedById((prev) => ({ ...restored, ...prev }));
        setEntries((prev) =>
          prev.map((row) =>
            !row.spanish && restored[row.id] ? { ...row, spanish: restored[row.id] } : row,
          ),
        );
      }
    } catch {
      // Ignore malformed localStorage cache
    }
  }, [storageKey]);

  // Union of savedById and currently translated rows so counts and saves are always accurate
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

  // Auto-save to localStorage
  useEffect(() => {
    if (totalSavedCount === 0) return;
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          gameId: parsedGameId.cleanId,
          translations: mergedSavedMap,
        }),
      );
    } catch {
      // Ignore storage quota overflow; user can export .json project
    }
  }, [mergedSavedMap, totalSavedCount, storageKey, parsedGameId.cleanId]);

  const ingestWiiFiles = (
    items: Array<{ fileName: string; discPath: string; bytes: Uint8Array }>,
  ) => {
    const nextRecords: LoadedWiiFileRecord[] = [];
    const nextEntries: WiiStringEntry[] = [];
    const existingKeys = new Set(files.map((f) => f.parsed.fileKey));
    let skippedDupes = 0;

    for (const item of items) {
      const parsed = parseWiiFile(item.fileName, item.bytes, item.discPath);
      if (existingKeys.has(parsed.fileKey)) {
        skippedDupes++;
        continue;
      }
      existingKeys.add(parsed.fileKey);
      nextRecords.push({
        parsed,
        rawBytes: item.bytes,
        editedDiscPath: parsed.discPath,
      });
      for (const s of parsed.strings) {
        const savedText = mergedSavedMap[s.id];
        nextEntries.push(savedText ? { ...s, spanish: savedText } : s);
      }
    }

    if (nextRecords.length > 0) {
      setFiles((prev) => [...prev, ...nextRecords]);
      setEntries((prev) => {
        const combined = [...prev, ...nextEntries];
        combined.sort((a, b) => {
          const rankDiff = (KIND_RANK[a.kind] ?? 3) - (KIND_RANK[b.kind] ?? 3);
          if (rankDiff !== 0) return rankDiff;
          if (a.discPath !== b.discPath) return a.discPath.localeCompare(b.discPath);
          return a.offset - b.offset;
        });
        return combined;
      });
      setPage(0);

      const dialogues = nextEntries.filter((e) => e.kind === 'dialogue').length;
      const menus = nextEntries.filter((e) => e.kind === 'menu').length;
      const total = nextEntries.length;
      setStatusMessage({
        kind: total > 0 ? 'success' : 'info',
        text:
          total > 0
            ? `Se cargaron ${nextRecords.length} archivo(s) Wii con ${dialogues.toLocaleString('es-ES')} diálogos y ${menus.toLocaleString('es-ES')} menús (${total.toLocaleString('es-ES')} cadenas en total)${skippedDupes > 0 ? ` · ${skippedDupes} duplicado(s) omitido(s)` : ''}.`
            : `Se cargaron ${nextRecords.length} archivo(s), pero no se detectaron textos legibles en inglés (BMG / MSBT / U8 / SZS / texto / binario).`,
      });
    } else if (skippedDupes > 0) {
      setStatusMessage({
        kind: 'info',
        text: `Los ${skippedDupes} archivo(s) seleccionados ya estaban cargados.`,
      });
    }
  };

  const handleUploadFiles = async (fileList: FileList | null, fromFolder = false) => {
    if (!fileList || fileList.length === 0) return;
    setLoadingFiles(true);
    setStatusMessage(null);

    try {
      const items: Array<{ fileName: string; discPath: string; bytes: Uint8Array }> = [];
      for (const file of Array.from(fileList)) {
        if (file.size === 0 || file.size > 64 * 1024 * 1024) continue;
        const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
        let discPath = `/${file.name}`;
        if (fromFolder && rel) {
          const parts = rel.split('/');
          // Strip top-level chosen folder name when user selects e.g. "files/UsEnglish/..."
          const trimmed = parts.length > 1 ? parts.slice(1).join('/') : rel;
          discPath = normalizeDiscPath(trimmed);
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        items.push({ fileName: file.name, discPath, bytes });
      }
      if (items.length === 0) {
        setStatusMessage({
          kind: 'error',
          text: 'No se encontraron archivos válidos (máx. 64 MB por archivo extraído).',
        });
      } else {
        ingestWiiFiles(items);
      }
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudieron leer los archivos seleccionados.',
      });
    } finally {
      setLoadingFiles(false);
    }
  };

  const handleLoadSample = () => {
    const sample = createSampleWiiBmg();
    setGameId('RMGE01');
    setModName('Ejemplo Wii ES');
    setModFolder('EjemploWiiES');
    ingestWiiFiles([sample]);
  };

  const handleRemoveFile = (fileKey: string) => {
    setFiles((prev) => prev.filter((f) => f.parsed.fileKey !== fileKey));
    setEntries((prev) => prev.filter((e) => e.fileKey !== fileKey));
    if (selectedFileKey === fileKey) {
      setSelectedFileKey('__all__');
    }
    setPage(0);
  };

  const handleUpdateDiscPath = (fileKey: string, nextPath: string) => {
    setFiles((prev) =>
      prev.map((f) =>
        f.parsed.fileKey === fileKey ? { ...f, editedDiscPath: nextPath } : f,
      ),
    );
  };

  const handleDownloadSingleRebuilt = (record: LoadedWiiFileRecord) => {
    const fileEntries = entries.filter((e) => e.fileKey === record.parsed.fileKey);
    const result = rebuildWiiFile(record.parsed, record.rawBytes, fileEntries);
    downloadBytes(result.bytes, record.parsed.fileName);
    setStatusMessage({
      kind: 'success',
      text: `Archivo "${record.parsed.fileName}" reconstruido (${result.appliedCount} textos aplicados${result.skippedOverflow > 0 ? `, ${result.skippedOverflow} omitidos por límite fijo` : ''}).`,
    });
  };

  const updateRowSpanish = (id: string, spanish: string) => {
    setEntries((prev) => prev.map((r) => (r.id === id ? { ...r, spanish } : r)));
    setSavedById((prev) => {
      const next = { ...prev };
      if (spanish.trim().length > 0) {
        next[id] = spanish;
      } else {
        delete next[id];
      }
      return next;
    });
  };

  const handleStripAllAccents = () => {
    const updates: Record<string, string> = {};
    const nextEntries = entries.map((row) => {
      if (!row.spanish) return row;
      const stripped = stripSpanishAccents(row.spanish);
      if (stripped.trim().length > 0) updates[row.id] = stripped;
      return { ...row, spanish: stripped };
    });
    setEntries(nextEntries);
    if (Object.keys(updates).length > 0) {
      setSavedById((prev) => ({ ...prev, ...updates }));
    }
  };

  const filePathByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of files) {
      map.set(f.parsed.fileKey, normalizeDiscPath(f.editedDiscPath || f.parsed.discPath));
    }
    return map;
  }, [files]);

  const scopedEntries = useMemo(() => {
    return entries.filter((row) => {
      if (selectedFileKey !== '__all__' && row.fileKey !== selectedFileKey) return false;
      if (kindFilter === 'dialogue_menu' && row.kind !== 'dialogue' && row.kind !== 'menu') {
        return false;
      }
      if (kindFilter === 'dialogue' && row.kind !== 'dialogue') return false;
      if (kindFilter === 'menu' && row.kind !== 'menu') return false;
      return true;
    });
  }, [entries, selectedFileKey, kindFilter]);

  const counts = useMemo(() => {
    let dialogue = 0;
    let menu = 0;
    let translated = 0;
    let pending = 0;
    let overflow = 0;
    for (const row of entries) {
      if (row.kind === 'dialogue') dialogue++;
      else if (row.kind === 'menu') menu++;
    }
    for (const row of scopedEntries) {
      if (row.spanish.trim().length > 0) translated++;
      else pending++;
      if (isWiiRowOverflow(row)) overflow++;
    }
    return { dialogue, menu, translated, pending, overflow };
  }, [entries, scopedEntries]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedEntries.filter((row) => {
      if (statusFilter === 'pending' && row.spanish.trim().length > 0) return false;
      if (statusFilter === 'translated' && row.spanish.trim().length === 0) return false;
      if (statusFilter === 'overflow' && !isWiiRowOverflow(row)) return false;
      if (!q) return true;
      const dp = filePathByKey.get(row.fileKey) ?? row.discPath;
      return (
        row.english.toLowerCase().includes(q) ||
        row.spanish.toLowerCase().includes(q) ||
        dp.toLowerCase().includes(q) ||
        (row.subPath?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [scopedEntries, statusFilter, searchQuery, filePathByKey]);

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = filteredEntries.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleStopTranslate = () => {
    abortControllerRef.current?.abort();
  };

  const runBatchTranslation = async (
    rawTargets: WiiStringEntry[],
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
            ? `Los ${skippedTooLong} textos pendientes superan los ${MAX_ITEM_CHARS} caracteres y requieren edición manual.`
            : mode === 'shorten'
              ? 'No hay frases que excedan el tamaño fijo.'
              : 'Todos los textos de este filtro ya están traducidos.',
      };
      setTranslateNotice(msg);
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
            text: `${mode === 'shorten' ? 'Ajustando' : 'Traduciendo'} ${targets.length.toLocaleString('es-ES')} textos (${skippedTooLong} bloque(s) > ${MAX_ITEM_CHARS} car. omitidos).`,
          }
        : null,
    );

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
          text: `Límite temporal de peticiones alcanzado. Esperando ${remaining}s antes de reintentar automáticamente (tu avance está guardado)…`,
        });
        const ok = await sleepWithAbort(1000);
        if (!ok) return false;
      }
      setTranslateNotice(null);
      return true;
    };

    const sendBatchWithRetry = async (batch: WiiStringEntry[]) => {
      const payload = {
        mode,
        avoidAccents,
        items: batch.map((row) => {
          const isUtf16 = row.encoding === 'utf16be' || row.encoding === 'utf16le';
          const maxChars = row.resizable
            ? Math.min(2800, Math.max(row.english.length * 2 + 24, 60))
            : isUtf16
              ? Math.max(1, Math.floor(row.maxBytes / 2))
              : row.maxBytes;
          return {
            id: row.id,
            english: row.english,
            maxChars,
            ...(mode === 'shorten' ? { currentSpanish: row.spanish } : {}),
          };
        }),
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

        // Build saved updates synchronously to avoid React 19 deferred updater race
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
        setTranslateProgress({ done, total: targets.length });
      }

      if (controller.signal.aborted) {
        setTranslateNotice({
          kind: 'info',
          text: `${mode === 'shorten' ? 'Ajuste detenido' : 'Traducción detenida'} tras ${done.toLocaleString('es-ES')} textos. Todo tu progreso se conservó.`,
        });
      } else {
        setTranslateNotice({
          kind: 'success',
          text:
            mode === 'shorten'
              ? `Listo: se ajustaron ${done.toLocaleString('es-ES')} frases para que quepan en su espacio fijo.`
              : `Listo: se tradujeron ${done.toLocaleString('es-ES')} textos al español.`,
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

  const handleAutoTranslate = () => {
    const pending = scopedEntries.filter((r) => !r.spanish.trim());
    void runBatchTranslation(pending, 'translate');
  };

  const handleShortenOverflows = () => {
    const overflows = scopedEntries.filter((r) => isWiiRowOverflow(r));
    void runBatchTranslation(overflows, 'shorten');
  };

  const handleExportCsv = () => {
    if (scopedEntries.length === 0) return;
    const header = ['id', 'discPath', 'subPath', 'offset', 'encoding', 'english', 'spanish'];
    const lines = [header.join(',')];
    for (const row of scopedEntries) {
      const dp = filePathByKey.get(row.fileKey) ?? row.discPath;
      lines.push(
        [
          row.id,
          dp,
          row.subPath ?? '',
          String(row.offset),
          row.encoding,
          row.english,
          row.spanish,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }
    const bytes = new TextEncoder().encode(`\uFEFF${lines.join('\r\n')}`);
    downloadBytes(bytes, `${safeModFolder}_textos.csv`);
  };

  const handleImportCsv = async (file: File | undefined) => {
    if (!file) return;
    try {
      const raw = (await file.text()).replace(/^\uFEFF/, '');
      const rows = parseCsvRows(raw);
      if (rows.length < 2) return;
      const head = rows[0].map((h) => h.trim().toLowerCase());
      const idIdx = head.indexOf('id');
      const spIdx = head.indexOf('spanish');
      if (idIdx < 0 || spIdx < 0) {
        setTranslateNotice({
          kind: 'error',
          text: 'El CSV debe incluir las columnas "id" y "spanish".',
        });
        return;
      }
      const updates: Record<string, string> = {};
      for (let i = 1; i < rows.length; i++) {
        const id = rows[i][idIdx]?.trim();
        const sp = rows[i][spIdx] ?? '';
        if (id && sp.trim().length > 0) {
          updates[id] = sp;
        }
      }
      const count = Object.keys(updates).length;
      if (count === 0) {
        setTranslateNotice({
          kind: 'info',
          text: 'No se encontraron traducciones nuevas en el CSV.',
        });
        return;
      }
      setSavedById((prev) => ({ ...prev, ...updates }));
      setEntries((prev) =>
        prev.map((r) => (updates[r.id] !== undefined ? { ...r, spanish: updates[r.id] } : r)),
      );
      setTranslateNotice({
        kind: 'success',
        text: `Se importaron ${count.toLocaleString('es-ES')} traducciones desde el CSV.`,
      });
    } catch {
      setTranslateNotice({
        kind: 'error',
        text: 'No se pudo leer el archivo CSV.',
      });
    }
  };

  const handleSaveProjectJson = () => {
    const payload = {
      format: 'forjarom-wii-project-v1',
      updatedAt: new Date().toISOString(),
      gameId: parsedGameId.cleanId,
      modName,
      modFolder: safeModFolder,
      translations: mergedSavedMap,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    downloadBytes(bytes, `${safeModFolder}_${parsedGameId.cleanId || 'wii'}.json`);
    setTranslateNotice({
      kind: 'success',
      text: `Progreso guardado (${totalSavedCount.toLocaleString('es-ES')} textos) en archivo .json.`,
    });
  };

  const handleLoadProjectJson = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as {
        gameId?: string;
        modName?: string;
        modFolder?: string;
        translations?: Record<string, string>;
      };
      if (!parsed.translations || typeof parsed.translations !== 'object') {
        throw new Error('Archivo de proyecto no válido.');
      }
      if (parsed.gameId) setGameId(parsed.gameId);
      if (parsed.modName) setModName(parsed.modName);
      if (parsed.modFolder) setModFolder(parsed.modFolder);
      const loaded = parsed.translations;
      setSavedById((prev) => ({ ...prev, ...loaded }));
      setEntries((prev) =>
        prev.map((r) => (loaded[r.id] !== undefined ? { ...r, spanish: loaded[r.id] } : r)),
      );
      setTranslateNotice({
        kind: 'success',
        text: `Proyecto cargado: ${Object.keys(loaded).length.toLocaleString('es-ES')} textos restaurados.`,
      });
    } catch {
      setTranslateNotice({
        kind: 'error',
        text: 'No se pudo cargar el archivo de proyecto (.json).',
      });
    }
  };

  const xmlPreview = useMemo(() => {
    return buildRiivolutionXml({
      modName,
      modFolder: safeModFolder,
      gameId,
      discPaths: files.map((f) => normalizeDiscPath(f.editedDiscPath || f.parsed.discPath)),
    });
  }, [modName, safeModFolder, gameId, files]);

  const handleCopyXml = async () => {
    try {
      await navigator.clipboard.writeText(xmlPreview);
      setXmlCopied(true);
      window.setTimeout(() => setXmlCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleDownloadXmlOnly = () => {
    downloadBytes(new TextEncoder().encode(xmlPreview), safeXmlFileName);
  };

  const handleExportRiivolutionZip = async () => {
    if (files.length === 0) {
      setStatusMessage({
        kind: 'error',
        text: 'Carga al menos un archivo interno de Wii antes de generar el parche Riivolution.',
      });
      return;
    }

    setExporting(true);
    try {
      let totalApplied = 0;
      let totalOverflow = 0;
      const packedFiles = files.map((record) => {
        const fileEntries = entries.filter((e) => e.fileKey === record.parsed.fileKey);
        const rebuilt = rebuildWiiFile(record.parsed, record.rawBytes, fileEntries);
        totalApplied += rebuilt.appliedCount;
        totalOverflow += rebuilt.skippedOverflow;
        return {
          discPath: normalizeDiscPath(record.editedDiscPath || record.parsed.discPath),
          bytes: rebuilt.bytes,
        };
      });

      const { zipBytes } = await buildRiivolutionZip({
        modName,
        modFolder: safeModFolder,
        gameId,
        files: packedFiles,
      });

      const zipName = `${safeModFolder}_Riivolution_${parsedGameId.cleanId || 'Wii'}.zip`;
      downloadBytes(zipBytes, zipName);

      setStatusMessage({
        kind: 'success',
        text: `Parche Riivolution "${zipName}" generado (${packedFiles.length} archivo(s), ${totalApplied.toLocaleString('es-ES')} textos aplicados${totalOverflow > 0 ? `, ${totalOverflow} omitidos por límite fijo` : ''}).`,
      });
    } catch (e) {
      setStatusMessage({
        kind: 'error',
        text: e instanceof Error ? e.message : 'No se pudo generar el paquete Riivolution (.zip).',
      });
    } finally {
      setExporting(false);
    }
  };

  const totalTranslatedAll = useMemo(
    () => entries.filter((e) => e.spanish.trim().length > 0).length,
    [entries],
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Wii — Parche Riivolution para Dolphin
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Sube archivos internos extraídos de tu juego de Wii, tradúcelos al español y descarga un paquete <span className="font-mono text-slate-800">.zip</span> listo para Riivolution sin modificar la ISO.
          </p>
        </div>
        <button
          type="button"
          onClick={handleLoadSample}
          className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
        >
          <FilePlus2 className="h-4 w-4 text-slate-500" aria-hidden="true" />
          <span>Cargar ejemplo Wii (.bmg)</span>
        </button>
      </div>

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

      {/* Step 1: Game ID & Wii internal files */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              1. Datos del juego y archivos internos
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Formatos compatibles: BMG, MSBT, archivos U8, SZS (Yaz0), texto plano y binarios Wii (UTF-16BE / Latin-1).
            </p>
          </div>
          {parsedGameId.isValid && (
            <p className="font-mono text-xs tabular-nums text-slate-500">
              Código: <span className="font-medium text-slate-800">{parsedGameId.gameCode}</span>
              {parsedGameId.region ? (
                <>
                  {' · '}Región: <span className="font-medium text-slate-800">{parsedGameId.region}</span>
                </>
              ) : null}
              {parsedGameId.developer ? (
                <>
                  {' · '}Dev: <span className="font-medium text-slate-800">{parsedGameId.developer}</span>
                </>
              ) : null}
            </p>
          )}
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          <label className="block text-sm">
            <span className="font-medium text-slate-700">ID del juego (Dolphin)</span>
            <input
              type="text"
              value={gameId}
              onChange={(e) => setGameId(e.target.value.toUpperCase().slice(0, 6))}
              placeholder="RMGE01"
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 font-mono text-sm uppercase text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Dolphin → clic derecho → Propiedades → Info
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-slate-700">Nombre del parche</span>
            <input
              type="text"
              value={modName}
              onChange={(e) => setModName(e.target.value)}
              placeholder="Traducción al Español"
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Se muestra en el menú de Riivolution
            </span>
          </label>

          <label className="block text-sm">
            <span className="font-medium text-slate-700">Carpeta del mod</span>
            <input
              type="text"
              value={modFolder}
              onChange={(e) => setModFolder(e.target.value)}
              placeholder="ParcheES"
              className="mt-1.5 w-full rounded-md border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Carpeta real: <span className="font-mono text-slate-700">/{safeModFolder}/</span>
            </span>
          </label>
        </div>

        {/* Upload bar */}
        <div className="mt-5 flex flex-wrap items-center gap-3 rounded-md border border-dashed border-slate-300 bg-slate-50 p-4">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              void handleUploadFiles(e.target.files, false);
              e.target.value = '';
            }}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            className="hidden"
            {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
            onChange={(e) => {
              void handleUploadFiles(e.target.files, true);
              e.target.value = '';
            }}
          />

          <button
            type="button"
            disabled={loadingFiles}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-60"
          >
            {loadingFiles ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Subir archivos Wii</span>
          </button>

          <button
            type="button"
            disabled={loadingFiles}
            onClick={() => folderInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-60"
          >
            <FolderOpen className="h-4 w-4 text-slate-500" aria-hidden="true" />
            <span>Subir carpeta extraída</span>
          </button>

          <span className="text-xs text-slate-500">
            Consejo: en Dolphin, clic derecho en el juego → Propiedades → Sistema de archivos → Extraer archivos.
          </span>
        </div>

        {/* Loaded files list */}
        {files.length > 0 && (
          <div className="mt-5 divide-y divide-slate-200 rounded-md border border-slate-200">
            {files.map((rec) => (
              <div
                key={rec.parsed.fileKey}
                className="flex flex-col gap-3 p-3.5 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                    <span className="font-medium text-slate-900">{rec.parsed.fileName}</span>
                    <span className="text-xs text-slate-500">
                      {rec.parsed.formatLabel} · <span className="font-mono tabular-nums">{formatBytes(rec.parsed.size)}</span> ·{' '}
                      <span className="font-mono tabular-nums">{rec.parsed.dialogueCount}</span> diálogos ·{' '}
                      <span className="font-mono tabular-nums">{rec.parsed.menuCount}</span> menús
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-xs text-slate-500">Ruta en disco:</span>
                    <input
                      type="text"
                      value={rec.editedDiscPath}
                      onChange={(e) => handleUpdateDiscPath(rec.parsed.fileKey, e.target.value)}
                      placeholder="/UsEnglish/MessageData/msg.bmg"
                      className="w-full max-w-lg rounded border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-800 focus:border-blue-600 focus:bg-white focus:outline-none"
                    />
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDownloadSingleRebuilt(rec)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Descargar archivo</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Quitar ${rec.parsed.fileName}`}
                    onClick={() => handleRemoveFile(rec.parsed.fileKey)}
                    className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Step 2: Translate strings */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              2. Traducir textos al español
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Sesión local: <span className="font-mono tabular-nums font-medium text-slate-700">{totalSavedCount.toLocaleString('es-ES')}</span> textos guardados ·{' '}
              <span className="font-mono tabular-nums">{totalTranslatedAll.toLocaleString('es-ES')}</span> /{' '}
              <span className="font-mono tabular-nums">{entries.length.toLocaleString('es-ES')}</span> traducidos en los archivos cargados.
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
              onClick={() => csvInputRef.current?.click()}
              disabled={entries.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Importar CSV</span>
            </button>
          </div>
        </div>

        {/* Action & filter toolbar */}
        <div className="mt-4 flex flex-col gap-3 rounded-md border border-slate-200 bg-slate-50 p-3.5">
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
                <button
                  type="button"
                  onClick={handleAutoTranslate}
                  disabled={counts.pending === 0}
                  className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
                >
                  <Languages className="h-4 w-4" aria-hidden="true" />
                  <span>
                    Traducir al español ({counts.pending.toLocaleString('es-ES')})
                  </span>
                </button>
              )}

              {counts.overflow > 0 && !translating && (
                <button
                  type="button"
                  onClick={handleShortenOverflows}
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

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={avoidAccents}
                onChange={(e) => setAvoidAccents(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <span>Adaptar sin tildes ni ñ (solo si la fuente del juego no las tiene)</span>
            </label>
          </div>

          {translating && translateProgress && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-600">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" aria-hidden="true" />
                  <span>Traduciendo por lotes…</span>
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

        {/* Filter row */}
        <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {files.length > 1 && (
              <select
                value={selectedFileKey}
                onChange={(e) => {
                  setSelectedFileKey(e.target.value);
                  setPage(0);
                }}
                aria-label="Filtrar por archivo"
                className="rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-blue-600 focus:outline-none"
              >
                <option value="__all__">Todos los archivos ({files.length})</option>
                {files.map((f) => (
                  <option key={f.parsed.fileKey} value={f.parsed.fileKey}>
                    {f.parsed.fileName}
                  </option>
                ))}
              </select>
            )}

            <div className="inline-flex rounded-md border border-slate-200 bg-slate-50 p-0.5 text-xs">
              {(
                [
                  ['dialogue_menu', 'Diálogos y menús'],
                  ['dialogue', 'Solo diálogos'],
                  ['menu', 'Solo menús'],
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

          <div className="relative w-full lg:w-64">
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
              placeholder="Buscar texto o archivo…"
              className="w-full rounded-md border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>

        {/* Translation table */}
        <div className="mt-4 overflow-x-auto rounded-md border border-slate-200">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600">
                <th className="w-40 px-3 py-2.5">Origen</th>
                <th className="px-3 py-2.5">Texto original (EN)</th>
                <th className="px-3 py-2.5">Traducción (ES)</th>
                <th className="w-32 px-3 py-2.5 text-right">Capacidad</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {pageRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-10 text-center text-sm text-slate-500">
                    {entries.length === 0
                      ? 'Sube archivos internos de Wii en el paso 1 o pulsa "Cargar ejemplo Wii (.bmg)" para probar.'
                      : 'No hay textos que coincidan con este filtro.'}
                  </td>
                </tr>
              ) : (
                pageRows.map((row) => {
                  const usedBytes = getWiiRowUsedBytes(row);
                  const overflow = isWiiRowOverflow(row);
                  const fileLabel = (filePathByKey.get(row.fileKey) ?? row.discPath)
                    .split('/')
                    .pop();

                  return (
                    <tr key={row.id} className={overflow ? 'bg-amber-50/40' : 'bg-white'}>
                      <td className="px-3 py-2.5 align-top text-xs">
                        <div className="font-medium text-slate-700">{KIND_LABELS[row.kind]}</div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                          {fileLabel}
                        </div>
                        <div className="font-mono text-[11px] tabular-nums text-slate-400">
                          {typeof row.index === 'number'
                            ? `#${row.index}`
                            : formatOffset(row.offset)}
                          {row.subPath ? ` · ${row.subPath.split('/').pop()}` : ''}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-xs leading-relaxed text-slate-800 whitespace-pre-wrap break-words">
                        {row.english}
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
                        {row.resizable ? (
                          <span className="text-emerald-700">Redimensionable</span>
                        ) : (
                          <span className={overflow ? 'font-semibold text-amber-800' : 'text-slate-600'}>
                            {usedBytes} / {row.maxBytes} B
                          </span>
                        )}
                        <div className="mt-0.5 text-slate-400">{row.encoding.toUpperCase()}</div>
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

      {/* Step 3: Export Riivolution ZIP for Dolphin */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 sm:p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              3. Exportar parche Riivolution (.zip) para Dolphin
            </h2>
            <p className="mt-1 text-sm text-slate-500">
              Incluye <span className="font-mono text-slate-700">riivolution/{safeXmlFileName}</span> ·{' '}
              <span className="font-mono text-slate-700">{safeModFolder}/</span> ({files.length} archivo(s)) ·{' '}
              <span className="font-mono text-slate-700">LEEME_DOLPHIN.txt</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyXml}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              {xmlCopied ? (
                <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{xmlCopied ? 'XML copiado' : 'Copiar XML'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadXmlOnly}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Solo .xml</span>
            </button>
            <button
              type="button"
              disabled={files.length === 0 || exporting}
              onClick={() => void handleExportRiivolutionZip()}
              className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-50"
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <PackageCheck className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Descargar parche Riivolution (.zip)</span>
            </button>
          </div>
        </div>

        <pre className="mt-4 overflow-x-auto rounded-md border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-800">
          {xmlPreview}
        </pre>

        <div className="mt-4 grid gap-3 border-t border-slate-200 pt-4 text-xs text-slate-600 sm:grid-cols-3">
          <div>
            <p className="font-semibold text-slate-800">1. Descomprime en Dolphin</p>
            <p className="mt-1 leading-relaxed">
              Extrae el <span className="font-mono">.zip</span> dentro de <span className="font-mono">Documentos/Dolphin Emulator/Load/Riivolution/</span> (o la carpeta equivalente en Android/Linux/macOS).
            </p>
          </div>
          <div>
            <p className="font-semibold text-slate-800">2. Carga el parche</p>
            <p className="mt-1 leading-relaxed">
              Clic derecho en tu juego de Wii → <span className="font-medium text-slate-800">Iniciar con parches de Riivolution…</span> → elige <span className="font-mono">{safeXmlFileName}</span>.
            </p>
          </div>
          <div>
            <p className="font-semibold text-slate-800">3. Inicia en español</p>
            <p className="mt-1 leading-relaxed">
              Deja la opción en <span className="font-medium text-slate-800">Español</span> y pulsa <span className="font-medium text-slate-800">Iniciar</span>. Tu ISO/WBFS/RVZ original queda intacta.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}

import JSZip from 'jszip';
import { normalizeDiscPath } from './wii';

export interface ParsedWiiGameId {
  cleanId: string;
  gameCode: string; // 3-char Riivolution game attribute (e.g. RMG)
  region: string | null; // 4th char (e.g. E, P, J, K)
  developer: string | null; // 5th-6th chars (e.g. 01)
  isValid: boolean;
}

export interface RiivolutionXmlOptions {
  modName: string;
  modFolder: string;
  gameId: string;
  discPaths: string[];
  sectionName?: string;
  optionName?: string;
  patchId?: string;
}

export interface RiivolutionFileEntry {
  discPath: string;
  bytes: Uint8Array;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeModSlug(name: string, fallback = 'ParcheES'): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return ascii || fallback;
}

export function parseWiiGameId(rawId: string): ParsedWiiGameId {
  const cleanId = rawId
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);

  if (cleanId.length < 3) {
    return {
      cleanId,
      gameCode: cleanId,
      region: null,
      developer: null,
      isValid: false,
    };
  }

  return {
    cleanId,
    gameCode: cleanId.slice(0, 3),
    region: cleanId.length >= 4 ? cleanId[3] : null,
    developer: cleanId.length === 6 ? cleanId.slice(4, 6) : null,
    isValid: true,
  };
}

export function buildRiivolutionXml(opts: RiivolutionXmlOptions): string {
  const parsed = parseWiiGameId(opts.gameId);
  const gameCode = parsed.isValid ? parsed.gameCode : 'RXX';
  const modFolder = sanitizeModSlug(opts.modFolder, 'ParcheES');
  const sectionName = opts.sectionName?.trim() || opts.modName.trim() || 'Traduccion al Espanol';
  const optionName = opts.optionName?.trim() || 'Idioma';
  const patchId = sanitizeModSlug(opts.patchId || 'traduccion_es', 'traduccion_es').toLowerCase();

  // Deduplicate normalized disc paths
  const seen = new Set<string>();
  const uniquePaths: string[] = [];
  for (const raw of opts.discPaths) {
    const norm = normalizeDiscPath(raw);
    if (!seen.has(norm)) {
      seen.add(norm);
      uniquePaths.push(norm);
    }
  }

  const idAttrs = [`game="${escapeXmlAttr(gameCode)}"`];
  if (parsed.developer) {
    idAttrs.push(`developer="${escapeXmlAttr(parsed.developer)}"`);
  }

  const regionLine = parsed.region
    ? `    <region type="${escapeXmlAttr(parsed.region)}" />\n`
    : '';

  const fileLines =
    uniquePaths.length > 0
      ? uniquePaths
          .map((discPath) => {
            const relPath = discPath.replace(/^\/+/, '');
            return `    <file disc="${escapeXmlAttr(discPath)}" external="/${escapeXmlAttr(modFolder)}/${escapeXmlAttr(relPath)}" />`;
          })
          .join('\n')
      : '    <!-- Agrega archivos de juego para generar reemplazos Riivolution -->';

  return `<?xml version="1.0" encoding="UTF-8"?>
<wiidisc version="1">
  <id ${idAttrs.join(' ')}>
${regionLine}  </id>
  <options>
    <section name="${escapeXmlAttr(sectionName)}">
      <option name="${escapeXmlAttr(optionName)}" default="1">
        <choice name="Español">
          <patch id="${escapeXmlAttr(patchId)}" />
        </choice>
      </option>
    </section>
  </options>
  <patch id="${escapeXmlAttr(patchId)}">
${fileLines}
  </patch>
</wiidisc>
`;
}

export function buildDolphinReadme(opts: {
  modName: string;
  modFolder: string;
  xmlFileName: string;
  gameId: string;
  filePaths: string[];
}): string {
  const listed = opts.filePaths
    .map((p) => `  - ${opts.modFolder}${normalizeDiscPath(p)} -> disco: ${normalizeDiscPath(p)}`)
    .join('\n');

  return `====================================================================
${opts.modName} — Parche Riivolution para Dolphin Emulator
====================================================================

ID del juego: ${opts.gameId || 'Sin definir'}
Archivo XML:  riivolution/${opts.xmlFileName}
Carpeta mod:  ${opts.modFolder}/

CÓMO INSTALAR Y JUGAR EN DOLPHIN (PC / Android)
--------------------------------------------------------------------
1. Descomprime este archivo .zip dentro de la carpeta Riivolution
   de Dolphin:
   - Windows: Documentos/Dolphin Emulator/Load/Riivolution/
   - macOS:   ~/Library/Application Support/Dolphin/Load/Riivolution/
   - Linux:   ~/.local/share/dolphin-emu/Load/Riivolution/
   - Android: Android/data/org.dolphinemu.dolphinemu/files/Load/Riivolution/

   Debe quedar así:
     .../Load/Riivolution/riivolution/${opts.xmlFileName}
     .../Load/Riivolution/${opts.modFolder}/...

2. Abre Dolphin y haz clic derecho sobre tu juego de Wii
   (ISO, WBFS o RVZ sin modificar).

3. Elige "Iniciar con parches de Riivolution..."
   ("Start with Riivolution Patches...").

4. Si no aparece la opción de inmediato, pulsa "Abrir XML de
   Riivolution..." y selecciona riivolution/${opts.xmlFileName}.

5. Verifica que la opción esté en "Español" y pulsa "Iniciar".

NOTAS
--------------------------------------------------------------------
- Comprueba que el ID del juego (primeros 4-6 caracteres en
  Propiedades -> Info de Dolphin) coincida con "${opts.gameId || 'tu ISO'}".
- Tu ISO/RVZ/WBFS original nunca se modifica.
- Para quitar la traducción, simplemente inicia el juego de forma normal.

ARCHIVOS INCLUIDOS
--------------------------------------------------------------------
${listed || '  (Ninguno)'}

Generado localmente con ForjaROM.
`;
}

export async function buildRiivolutionZip(opts: {
  modName: string;
  modFolder: string;
  gameId: string;
  files: RiivolutionFileEntry[];
}): Promise<{ zipBytes: Uint8Array; xml: string; xmlFileName: string; modFolder: string }> {
  const modFolder = sanitizeModSlug(opts.modFolder, 'ParcheES');
  const xmlSlug = sanitizeModSlug(opts.modName || opts.modFolder, modFolder);
  const xmlFileName = `${xmlSlug}.xml`;
  const discPaths = opts.files.map((f) => normalizeDiscPath(f.discPath));

  const xml = buildRiivolutionXml({
    modName: opts.modName,
    modFolder,
    gameId: opts.gameId,
    discPaths,
  });

  const zip = new JSZip();
  zip.file(`riivolution/${xmlFileName}`, xml);

  const usedEntries = new Set<string>();
  for (const file of opts.files) {
    const norm = normalizeDiscPath(file.discPath);
    const relPath = norm.replace(/^\/+/, '');
    const zipEntryPath = `${modFolder}/${relPath}`;
    if (usedEntries.has(zipEntryPath)) continue;
    usedEntries.add(zipEntryPath);
    zip.file(zipEntryPath, file.bytes);
  }

  zip.file(
    'LEEME_DOLPHIN.txt',
    buildDolphinReadme({
      modName: opts.modName,
      modFolder,
      xmlFileName,
      gameId: parseWiiGameId(opts.gameId).cleanId,
      filePaths: discPaths,
    }),
  );

  const zipBytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return { zipBytes, xml, xmlFileName, modFolder };
}

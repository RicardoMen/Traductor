export interface Mmz3Entry {
  id: string;
  english: string;
  refPt: string;
  spanish: string;
  maxLineLen: number;
  maxBoxLines: number;
  expectedCodes: string[];
  isOperator: boolean;
}

export type Mmz3IssueKind =
  | 'code_mismatch'
  | 'line_too_long'
  | 'too_many_lines'
  | 'forbidden_char'
  | 'prefix_mismatch';

export interface Mmz3Issue {
  kind: Mmz3IssueKind;
  detail: string;
}

const TOKEN_REGEX = /\{[0-9a-fA-F]{2}\}/g;
const FORBIDDEN_CHAR_REGEX = /[Ñ"«»“”()[\]—–]/g;
const EMOJI_OR_DISALLOWED_REGEX = /[^\n A-Za-z0-9áéíóúÁÉÍÓÚñ¡¿çÇ.,!?:;\-%'…{}]/g;

/**
 * Extracts all {xx} control codes in exact order.
 */
export function extractControlCodes(text: string): string[] {
  const matches = text.match(TOKEN_REGEX);
  return matches ? matches.map((m) => m.toLowerCase()) : [];
}

/**
 * Strips {xx} tokens so we measure visible character width on screen.
 */
export function stripControlCodes(text: string): string {
  return text.replace(TOKEN_REGEX, '');
}

/**
 * Computes max allowed visible chars per line per the Mega Man Zero 3 Switch spec:
 * - 26 if message starts with {f3}{00}
 * - 28 if full-screen text with no {f3} and not an operator line
 * - 20 otherwise (standard portrait dialogue, CIEL{f0}{04}, SOLDIER{f0}{04}, menus)
 */
export function getMmz3LineLimit(english: string): number {
  const trimmed = english.trimStart();
  if (/^\{f3\}\{00\}/i.test(trimmed)) return 26;
  if (/^(CIEL|SOLDIER|SOLDADO)\{f0\}\{04\}/i.test(trimmed)) return 20;
  if (!/\{f3\}/i.test(trimmed)) return 28;
  return 20;
}

/**
 * Computes max lines per {fd} box (3 by default, or 4 if the original already had 4+).
 */
export function getMmz3MaxBoxLines(english: string): number {
  const boxes = english.split(/\{fd\}/i);
  let maxOrig = 3;
  for (const box of boxes) {
    const clean = box.replace(/^\n+|\n+$/g, '');
    const count = clean ? clean.split('\n').length : 0;
    if (count > maxOrig) maxOrig = Math.min(count, 4);
  }
  return maxOrig;
}

/**
 * Parses a Mega Man Zero 3 [[ID]] script file (e.g. parte_01_de_06.txt).
 * Ignores optional "REF:" Portuguese reference lines in exported output.
 */
export function parseMmz3Script(rawText: string): Mmz3Entry[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const entries: Mmz3Entry[] = [];

  let currentId: string | null = null;
  let bodyLines: string[] = [];
  let refLines: string[] = [];

  const flush = () => {
    if (currentId === null) return;
    // Trim trailing empty lines only (preserve intentional internal newlines)
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') {
      bodyLines.pop();
    }
    while (bodyLines.length > 0 && bodyLines[0] === '') {
      bodyLines.shift();
    }
    const english = bodyLines.join('\n');
    const refPt = refLines.join('\n').trim();
    if (english.length > 0 || currentId.length > 0) {
      entries.push({
        id: currentId,
        english,
        refPt,
        spanish: '',
        maxLineLen: getMmz3LineLimit(english),
        maxBoxLines: getMmz3MaxBoxLines(english),
        expectedCodes: extractControlCodes(english),
        isOperator: /^(CIEL|SOLDIER)\{f0\}\{04\}/i.test(english.trimStart()),
      });
    }
    currentId = null;
    bodyLines = [];
    refLines = [];
  };

  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[\[([^\]]+)\]\]\s*$/);
    if (headerMatch) {
      flush();
      currentId = headerMatch[1].trim();
      continue;
    }

    if (currentId === null) continue;

    if (/^\s*REF:\s*/i.test(line)) {
      refLines.push(line.replace(/^\s*REF:\s*/i, '').trim());
    } else {
      bodyLines.push(line);
    }
  }
  flush();

  return entries;
}

/**
 * Sanitizes characters to strictly match the Mega Man Zero 3 Switch allowed table.
 */
export function sanitizeMmz3Chars(text: string): string {
  // Protect {xx} control codes while replacing forbidden punctuation/chars
  const tokens: string[] = [];
  const placeholder = (i: number) => `\u0000T${i}\u0000`;
  let out = text.replace(TOKEN_REGEX, (m) => {
    const idx = tokens.length;
    tokens.push(m.toLowerCase());
    return placeholder(idx);
  });

  out = out
    .replace(/Ñ/g, 'N')
    .replace(/…/g, '...')
    .replace(/[—–]/g, '-')
    .replace(/["“”«»]/g, '\u0000E\u0000')
    .replace(/[()[\]]/g, '')
    .replace(/;/g, ',')
    .replace(/[‘’]/g, "'");

  // Remove any remaining disallowed chars (emojis, stray braces, symbols, etc.)
  out = out.replace(/[^\u0000\n A-Za-z0-9áéíóúÁÉÍÓÚñ¡¿çÇ.,!?:\-%'ET]/g, '');

  // Restore tokens and converted quote codes
  out = out
    .replace(/\u0000E\u0000/g, '{e9}')
    .replace(/\u0000T(\d+)\u0000/g, (_m, i) => tokens[Number(i)] ?? '');

  // Clean accidental trailing spaces per line
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
}

function measureVisibleLineLength(line: string, isOperator: boolean): number {
  let clean = line;
  if (isOperator) {
    clean = clean.replace(/^(CIEL|SOLDIER|SOLDADO)\{f0\}\{04\}/i, '');
  }
  return stripControlCodes(clean).length;
}

/**
 * Validates a translated entry against all Mega Man Zero 3 technical constraints.
 */
export function validateMmz3Entry(entry: Mmz3Entry): Mmz3Issue[] {
  const sp = entry.spanish;
  if (!sp.trim()) return [];

  const issues: Mmz3Issue[] = [];

  // 1. Control code parity & exact order (ignore English apostrophe codes {eb}/{d0} that naturally disappear in Spanish)
  const isRequiredCode = (code: string) => code !== '{eb}' && code !== '{d0}';
  const actualCodes = extractControlCodes(sp).filter(isRequiredCode);
  const expected = entry.expectedCodes.filter(isRequiredCode);
  if (actualCodes.length !== expected.length) {
    issues.push({
      kind: 'code_mismatch',
      detail: `Códigos {..}: esperados ${expected.length}, encontrados ${actualCodes.length}`,
    });
  } else {
    for (let i = 0; i < expected.length; i++) {
      if (actualCodes[i] !== expected[i]) {
        issues.push({
          kind: 'code_mismatch',
          detail: `Código #${i + 1}: se esperaba ${expected[i]} y hay ${actualCodes[i]}`,
        });
        break;
      }
    }
  }

  // 2. Operator prefixes per {fd} box
  if (entry.isOperator) {
    const boxes = sp.split(/\{fd\}/i);
    for (let b = 0; b < boxes.length; b++) {
      if (!/^(CIEL|SOLDADO)\{f0\}\{04\}/i.test(boxes[b].trimStart())) {
        issues.push({
          kind: 'prefix_mismatch',
          detail: `Caja #${b + 1} sin prefijo CIEL{f0}{04} o SOLDADO{f0}{04}`,
        });
        break;
      }
    }
  }

  // 3. Forbidden characters (ignoring {xx} codes)
  const visibleOnly = stripControlCodes(sp);
  const forbiddenHits = visibleOnly.match(FORBIDDEN_CHAR_REGEX);
  const emojiHits = visibleOnly.match(EMOJI_OR_DISALLOWED_REGEX);
  const badChars = new Set<string>([...(forbiddenHits ?? []), ...(emojiHits ?? [])]);
  if (badChars.size > 0) {
    const preview = Array.from(badChars).slice(0, 6).join(' ');
    issues.push({
      kind: 'forbidden_char',
      detail: `Carácter prohibido: ${preview}`,
    });
  }

  // 4. Line width & box line count
  const boxes = sp.split(/\{fd\}/i);
  for (let b = 0; b < boxes.length; b++) {
    const lines = boxes[b].split('\n');
    if (lines.length > entry.maxBoxLines && !entry.isOperator) {
      issues.push({
        kind: 'too_many_lines',
        detail: `Caja #${b + 1} tiene ${lines.length} líneas (máx. ${entry.maxBoxLines})`,
      });
    }
    for (let l = 0; l < lines.length; l++) {
      const len = measureVisibleLineLength(lines[l], entry.isOperator);
      if (len > entry.maxLineLen) {
        issues.push({
          kind: 'line_too_long',
          detail: `Línea con ${len} car. (máx. ${entry.maxLineLen}): "${stripControlCodes(lines[l]).slice(0, 22)}…"`,
        });
        break;
      }
    }
  }

  return issues;
}

/**
 * Word-wraps a single box respecting {xx} control tokens as zero-width atoms.
 */
function wrapBoxText(boxText: string, maxLen: number, isOperator: boolean): string {
  // Keep leading portrait code like {f3}{04} stuck to the first word
  const leadMatch = boxText.match(/^((?:CIEL|SOLDADO|SOLDIER)\{f0\}\{04\}|(?:\{f3\}\{[0-9a-fA-F]{2}\}))/i);
  const prefix = leadMatch ? leadMatch[1] : '';
  const rest = leadMatch ? boxText.slice(prefix.length) : boxText;

  // For operator single-line notices, keep on one line (trimmed of accidental newlines)
  if (isOperator) {
    return `${prefix}${rest.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim()}`;
  }

  const words = rest.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return prefix;

  const lines: string[] = [];
  let current = prefix;
  let currentVis = stripControlCodes(prefix).length - (isOperator ? stripControlCodes(prefix).length : 0);

  for (const word of words) {
    const wordVis = stripControlCodes(word).length;
    const isEmptyLine = current === prefix && lines.length === 0;
    if (isEmptyLine) {
      current += word;
      currentVis += wordVis;
    } else if (currentVis + 1 + wordVis <= maxLen) {
      current += ` ${word}`;
      currentVis += 1 + wordVis;
    } else {
      lines.push(current);
      current = word;
      currentVis = wordVis;
    }
  }
  if (current) lines.push(current);

  return lines.join('\n');
}

/**
 * Safely sanitizes forbidden characters and re-wraps oversized lines without changing any {xx} codes.
 */
export function autoFixMmz3Entry(entry: Mmz3Entry): string {
  if (!entry.spanish.trim()) return entry.spanish;

  const sanitized = sanitizeMmz3Chars(entry.spanish);
  const boxes = sanitized.split(/(\{fd\})/i);
  const rebuilt = boxes.map((part) => {
    if (/^\{fd\}$/i.test(part)) return '{fd}';
    return wrapBoxText(part, entry.maxLineLen, entry.isOperator);
  });

  return rebuilt.join('');
}

/**
 * Exports all entries in exact [[ID]]\ntexto format expected by build_main.py.
 * Never includes REF: lines, comments, markdown code fences, or numbering.
 */
export function exportMmz3Script(entries: Mmz3Entry[], includeUntranslated = true): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    const text = entry.spanish.trim() ? entry.spanish : includeUntranslated ? entry.english : '';
    if (!text && !includeUntranslated) continue;
    blocks.push(`[[${entry.id}]]\n${text}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Sample script using the exact examples provided in the MMZ3 localization guide.
 */
export function createSampleMmz3Script(): { fileName: string; content: string } {
  return {
    fileName: 'parte_ejemplo_mmz3.txt',
    content: `[[0x287ecb4:2]]
CIEL{f0}{04}There{eb}s a massive{fd}CIEL{f0}{04}energy reading{fd}CIEL{f0}{04}ahead.{fd}CIEL{f0}{04}Stay alert..
REF: Há uma grande leitura de energia à frente.

[[0x287dd4a:2]]
{f3}{04}Ciel,
I{d0}ll need some help
with the trailer.
REF: Ciel, vou precisar de ajuda com o reboque.

[[0x2829aca:56]]
{f2}Disposal{f1} {f2}Center{f1}
REF: Centro de Descarte

[[0x287f100:2]]
{f3}{04}Zero!
Dr. Weil has unleashed
the {f2}Dark Elf{f1}!
`,
  };
}

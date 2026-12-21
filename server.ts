import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

interface TranslateItemInput {
  id: string;
  english: string;
  maxChars: number;
  currentSpanish?: string;
}

interface TranslateItemOutput {
  id: string;
  spanish: string;
}

function stripSpanishAccentsServer(text: string): string {
  const map: Record<string, string> = {
    á: 'a',
    é: 'e',
    í: 'i',
    ó: 'o',
    ú: 'u',
    ü: 'u',
    ñ: 'n',
    Á: 'A',
    É: 'E',
    Í: 'I',
    Ó: 'O',
    Ú: 'U',
    Ü: 'U',
    Ñ: 'N',
    '¿': '',
    '¡': '',
    '“': '"',
    '”': '"',
    '‘': "'",
    '’': "'",
    '…': '...',
  };
  let out = text.replace(/[áéíóúüñÁÉÍÓÚÜÑ¿¡“”‘’…]/g, (c) => map[c] ?? c);
  // Avoid the most embarrassing ASCII-only false friend when ñ is unavailable
  out = out
    .replace(/\bFeliz ano nuevo\b/gi, (m) => (m === m.toUpperCase() ? 'BUEN CICLO NUEVO' : 'Buen ciclo nuevo'))
    .replace(/\b(\d+)\s+anos\b/gi, '$1 ciclos')
    .replace(/\bano\b/gi, (m) => (m === m.toUpperCase() ? 'CICLO' : m[0] === 'A' ? 'Ciclo' : 'ciclo'))
    .replace(/\banos\b/gi, (m) => (m === m.toUpperCase() ? 'CICLOS' : m[0] === 'A' ? 'Ciclos' : 'ciclos'));
  return out;
}

const RETRO_ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\s{2,}/g, ' '],
  [/\bconfiguracion\b/gi, 'config.'],
  [/\binformacion\b/gi, 'info'],
  [/\bexperiencia\b/gi, 'EXP'],
  [/\bseleccionar\b/gi, 'selec.'],
  [/\bcontinuar\b/gi, 'cont.'],
  [/\bhabilidad(es)?\b/gi, 'hab.'],
  [/\binventario\b/gi, 'inv.'],
  [/\bpersonaje\b/gi, 'pers.'],
  [/\bcompañer([oa]s?)\b/gi, 'aliad$1'],
  [/\bcompaner([oa]s?)\b/gi, 'aliad$1'],
  [/\bizquierda\b/gi, 'izq.'],
  [/\bderecha\b/gi, 'der.'],
  [/\bsiguiente\b/gi, 'sig.'],
  [/\bcantidad\b/gi, 'cant.'],
  [/\bvelocidad\b/gi, 'vel.'],
  [/\bposicion\b/gi, 'pos.'],
  [/\bvolumen\b/gi, 'vol.'],
  [/\bmensaje\b/gi, 'msj'],
  [/\bopciones\b/gi, 'opc.'],
  [/\bpartida\b/gi, 'part.'],
  [/\bguardar\b/gi, 'guard.'],
  [/\bdefensa\b/gi, 'def.'],
  [/\bataque\b/gi, 'atq.'],
  [/\benemigo\b/gi, 'enem.'],
  [/\bpregunta\b/gi, 'preg.'],
  [/\brespuesta\b/gi, 'resp.'],
  [/\btesoro\b/gi, 'tes.'],
  [/\bnivel\b/gi, 'nv.'],
  [/\bpara\b/gi, 'p/'],
  [/\bporque\b/gi, 'x q'],
  [/\bde la\b/gi, 'd/la'],
  [/\bde el\b/gi, 'del'],
  [/\bestas\b/gi, 'sts'],
  [/\bquieres\b/gi, 'deseas'],
];

function measureLength(text: string, byteEncoding: 'chars' | 'utf8'): number {
  return byteEncoding === 'utf8' ? Buffer.byteLength(text, 'utf8') : text.length;
}

function fitSpanishToMaxChars(
  text: string,
  maxChars: number,
  avoidAccents: boolean,
  byteEncoding: 'chars' | 'utf8' = 'chars',
): string {
  let out = (avoidAccents ? stripSpanishAccentsServer(text) : text).trim();
  if (measureLength(out, byteEncoding) <= maxChars) return out;

  // Strip optional leading inverted punctuation first
  out = out.replace(/[¿¡]/g, '').trim();
  if (measureLength(out, byteEncoding) <= maxChars) return out;

  // Collapse multiple spaces / trim trailing period or exclamation if needed
  out = out.replace(/\s+/g, ' ');
  if (measureLength(out, byteEncoding) <= maxChars) return out;

  // Apply natural retro game abbreviations one by one until it fits
  for (const [pattern, replacement] of RETRO_ABBREVIATIONS) {
    if (measureLength(out, byteEncoding) <= maxChars) break;
    out = out.replace(pattern, replacement).replace(/\s+/g, ' ').trim();
  }
  if (measureLength(out, byteEncoding) <= maxChars) return out;

  // Remove trailing punctuation if that saves the last 1-3 chars
  const withoutEndPunct = out.replace(/[.!?,;:]+$/g, '').trim();
  if (measureLength(withoutEndPunct, byteEncoding) <= maxChars) return withoutEndPunct;

  // If UTF-8 byte budget is tight, drop accents cleanly to reclaim 2-byte chars before slicing
  if (byteEncoding === 'utf8' && !avoidAccents) {
    const noAcc = stripSpanishAccentsServer(withoutEndPunct);
    if (measureLength(noAcc, 'utf8') <= maxChars) return noAcc;
    out = noAcc;
  } else {
    out = withoutEndPunct;
  }

  // Last-resort clean word-boundary cut (or hard slice if single long word)
  let slice = out;
  while (slice.length > 0 && measureLength(slice, byteEncoding) > maxChars) {
    slice = slice.slice(0, -1);
  }
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(slice.length * 0.55)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

const NO_ACCENTS_RULE = [
  '4. La fuente del juego NO tiene tildes, ñ, ü, ¿ ni ¡ (solo ASCII inglés).',
  '   CRÍTICO: NO te limites a quitar la ñ o la tilde dejando palabras raras o con otro sentido.',
  '   Reformula o usa sinónimos naturales en español que NO lleven ñ ni tildes:',
  '   - evita "ano"/"anos" incluso en "Feliz ano nuevo" (usa ciclo, epoca, edad o "Buen inicio!"),',
  '   - evita "senor" (usa don, jefe, caballero o maestro),',
  '   - evita "dano" (usa golpe, herida o mal), "nino" (usa chico, joven o peque),',
  '   - evita "pequeno" (usa chico, breve o corto), "manana" (usa al alba, otro dia o luego),',
  '   - evita "tamano" (usa medida, escala o peso), "companero" (usa aliado, socio o camarada),',
  '   - evita "montana" (usa monte, cumbre o pico), "sueno" (usa descanso, idea o vision),',
  '   - evita "bano" (usa aseo), "puno" (usa golpe), "engano" (usa trampa o farsa),',
  '   - evita "ensenar" (usa mostrar o guiar), "anadir" (usa sumar o poner), "espanol" (usa hispano).',
  '   También redacta evitando ambigüedades por falta de tilde (por ejemplo prefiere "deseas?" a "si/sí" ambiguo).',
].join('\n');

const RESPONSE_SCHEMA = {
  type: 'text' as const,
  mime_type: 'application/json' as const,
  schema: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Identificador exacto de la cadena original.' },
        spanish: {
          type: 'string',
          description: 'Traducción natural al español cumpliendo longitud <= maxChars.',
        },
      },
      required: ['id', 'spanish'],
    },
  },
};

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.post('/api/translate-strings', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        items?: unknown;
        avoidAccents?: unknown;
        mode?: unknown;
        platform?: unknown;
        byteEncoding?: unknown;
      };

      if (!Array.isArray(body?.items) || body.items.length === 0) {
        res.status(400).json({ error: 'Debes enviar al menos un texto para traducir.' });
        return;
      }

      if (body.items.length > 50) {
        res.status(400).json({ error: 'El lote máximo es de 50 cadenas por solicitud.' });
        return;
      }

      const avoidAccents = Boolean(body.avoidAccents);
      const mode = body.mode === 'shorten' ? 'shorten' : 'translate';
      const byteEncoding: 'chars' | 'utf8' = body.byteEncoding === 'utf8' ? 'utf8' : 'chars';
      const platformLabel =
        body.platform === 'switch'
          ? 'Nintendo Switch (como Mega Man Zero/ZX Legacy Collection)'
          : body.platform === 'wii'
            ? 'Nintendo Wii'
            : 'Nintendo DS';
      const items: TranslateItemInput[] = [];

      for (const raw of body.items) {
        if (
          !raw ||
          typeof raw !== 'object' ||
          typeof (raw as TranslateItemInput).id !== 'string' ||
          typeof (raw as TranslateItemInput).english !== 'string' ||
          typeof (raw as TranslateItemInput).maxChars !== 'number'
        ) {
          res.status(400).json({ error: 'Formato inválido en la lista de cadenas.' });
          return;
        }
        const entry = raw as TranslateItemInput;
        if (entry.english.length > 3000) {
          res.status(400).json({ error: 'Una de las cadenas excede el límite de 3000 caracteres.' });
          return;
        }
        items.push({
          id: entry.id,
          english: entry.english,
          maxChars: Math.max(1, Math.floor(entry.maxChars)),
          currentSpanish:
            typeof entry.currentSpanish === 'string'
              ? entry.currentSpanish.slice(0, 3000)
              : undefined,
        });
      }

      const baseRules = [
        `Eres un traductor profesional de videojuegos de ${platformLabel} (inglés -> español neutro).`,
        byteEncoding === 'utf8'
          ? 'Recibirás un arreglo JSON de cadenas con: id, english y maxChars (límite MÁXIMO ESTRICTO en BYTES UTF-8; recuerda que á, é, í, ó, ú, ñ, ¿ y ¡ ocupan 2 bytes cada una).'
          : 'Recibirás un arreglo JSON de cadenas con: id, english y maxChars (límite MÁXIMO ESTRICTO de caracteres para no romper punteros binarios en la ROM).',
        mode === 'shorten'
          ? 'MODO AJUSTE CORTO: cada entrada incluye "currentSpanish" que EXCEDE maxChars. Reescríbela en español MÁS CORTA conservando exactamente el mismo sentido. Puedes usar sinónimos breves o abreviaturas limpias de videojuegos si hace falta.'
          : 'Traduce cada cadena de forma natural, concisa y fiel al contexto de videojuego.',
        'REGLAS ESTRICTAS:',
        byteEncoding === 'utf8'
          ? '1. Cada valor "spanish" DEBE medir <= maxChars BYTES en UTF-8 (cuenta espacios, signos y tildes de 2 bytes). ¡Nunca te pases!'
          : '1. Cada valor "spanish" DEBE tener longitud <= maxChars (cuenta espacios y signos). ¡Nunca te pases!',
        '2. Conserva códigos de formato, placeholders (%s, %d, {0}, [A], etc.), mayúsculas sostenidas de menús y saltos de línea.',
        '3. Si una cadena parece basura binaria, código interno o identificador técnico, déjala igual que en "english" (respetando maxChars).',
        avoidAccents
          ? NO_ACCENTS_RULE
          : '4. Usa ortografía española correcta con tildes, ñ, ¿ y ¡ siempre que quepan en maxChars.',
        '5. Devuelve exactamente los mismos "id" recibidos.',
      ].join('\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-3.5-flash-lite',
        system_instruction: baseRules,
        input: JSON.stringify(items),
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: RESPONSE_SCHEMA,
      });

      const rawOutput = interaction.output_text?.trim();
      if (!rawOutput) {
        res.status(502).json({ error: 'El servicio de traducción no devolvió texto.' });
        return;
      }

      const parsed = JSON.parse(rawOutput) as TranslateItemOutput[];
      if (!Array.isArray(parsed)) {
        res.status(502).json({ error: 'Respuesta inesperada del servicio de traducción.' });
        return;
      }

      const resultMap = new Map<string, string>();
      for (const entry of parsed) {
        const cleaned = avoidAccents
          ? stripSpanishAccentsServer(String(entry.spanish ?? '').trim())
          : String(entry.spanish ?? '').trim();
        resultMap.set(String(entry.id), cleaned);
      }

      // Second strict shortening pass for any item still exceeding maxChars
      const stillTooLong = items.filter((item) => {
        const current = resultMap.get(item.id) ?? '';
        return measureLength(current, byteEncoding) > item.maxChars;
      });

      if (stillTooLong.length > 0) {
        try {
          const shortenPrompt = [
            'Eres un editor experto en compresión de texto para videojuegos.',
            'Las siguientes traducciones al español EXCEDEN su límite estricto "maxChars".',
            'Reescribe CADA UNA con el mismo significado pero estrictamente <= maxChars caracteres (usa palabras más cortas, quita palabras sobrantes o usa abreviaturas claras de videojuego).',
            avoidAccents ? NO_ACCENTS_RULE : 'Mantén ortografía española natural.',
            'Devuelve exactamente los mismos "id".',
          ].join('\n');

          const retryInput = stillTooLong.map((item) => ({
            id: item.id,
            english: item.english,
            currentSpanish: resultMap.get(item.id) ?? '',
            currentLength: (resultMap.get(item.id) ?? '').length,
            maxChars: item.maxChars,
          }));

          const retryRes = await ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            system_instruction: shortenPrompt,
            input: JSON.stringify(retryInput),
            generation_config: { thinking_level: 'low' },
            store: false,
            response_format: RESPONSE_SCHEMA,
          });

          const retryText = retryRes.output_text?.trim();
          if (retryText) {
            const retryParsed = JSON.parse(retryText) as TranslateItemOutput[];
            if (Array.isArray(retryParsed)) {
              for (const entry of retryParsed) {
                const candidate = avoidAccents
                  ? stripSpanishAccentsServer(String(entry.spanish ?? '').trim())
                  : String(entry.spanish ?? '').trim();
                const prev = resultMap.get(String(entry.id)) ?? '';
                if (candidate && candidate.length < prev.length) {
                  resultMap.set(String(entry.id), candidate);
                }
              }
            }
          }
        } catch {
          // Fall through to deterministic abbreviation guarantee below
        }
      }

      // Final hard guarantee: zero returned strings exceed maxChars
      const normalized = items.map((item) => {
        const draft = resultMap.get(item.id) ?? item.currentSpanish ?? item.english;
        return {
          id: item.id,
          spanish: fitSpanishToMaxChars(draft, item.maxChars, avoidAccents, byteEncoding),
        };
      });

      res.json({ translations: normalized });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error interno al traducir.';
      const status =
        /PERMISSION_DENIED|API_KEY_INVALID|403/i.test(message)
          ? 403
          : /RESOURCE_EXHAUSTED|429/i.test(message)
            ? 429
            : 500;

      const userMessage =
        status === 403
          ? 'No se pudo autenticar la clave de API. Verifica tu clave en Settings > Secrets.'
          : status === 429
            ? 'Se alcanzó el límite de cuota del servicio de traducción. Espera un momento o revisa tu clave en Settings > Secrets.'
            : `Error al traducir cadenas: ${message}`;

      res.status(status).json({ error: userMessage });
    }
  });

  app.post('/api/translate-mmz3-script', async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        items?: unknown;
        mode?: unknown;
      };

      if (!Array.isArray(body?.items) || body.items.length === 0) {
        res.status(400).json({ error: 'Debes enviar al menos un mensaje para traducir.' });
        return;
      }
      if (body.items.length > 45) {
        res.status(400).json({ error: 'El lote máximo para guion MMZ3 es de 45 mensajes.' });
        return;
      }

      const mode = body.mode === 'fix' ? 'fix' : 'translate';
      const items: Array<{
        id: string;
        english: string;
        refPt?: string;
        maxLineLen: number;
        maxBoxLines: number;
        maxBytes?: number;
        currentSpanish?: string;
        issues?: string[];
      }> = [];

      for (const raw of body.items) {
        if (
          !raw ||
          typeof raw !== 'object' ||
          typeof (raw as { id?: unknown }).id !== 'string' ||
          typeof (raw as { english?: unknown }).english !== 'string'
        ) {
          res.status(400).json({ error: 'Formato inválido en los mensajes MMZ3.' });
          return;
        }
        const entry = raw as {
          id: string;
          english: string;
          refPt?: unknown;
          maxLineLen?: unknown;
          maxBoxLines?: unknown;
          maxBytes?: unknown;
          currentSpanish?: unknown;
          issues?: unknown;
        };
        if (entry.english.length > 4000) {
          res.status(400).json({ error: 'Un mensaje supera el límite de 4000 caracteres.' });
          return;
        }
        items.push({
          id: entry.id,
          english: entry.english,
          refPt: typeof entry.refPt === 'string' && entry.refPt.trim() ? entry.refPt.slice(0, 2000) : undefined,
          maxLineLen:
            typeof entry.maxLineLen === 'number' && entry.maxLineLen >= 10 && entry.maxLineLen <= 40
              ? Math.floor(entry.maxLineLen)
              : 20,
          maxBoxLines:
            typeof entry.maxBoxLines === 'number' && entry.maxBoxLines >= 1 && entry.maxBoxLines <= 8
              ? Math.floor(entry.maxBoxLines)
              : 3,
          maxBytes:
            typeof entry.maxBytes === 'number' && entry.maxBytes >= 1 && entry.maxBytes <= 4000
              ? Math.floor(entry.maxBytes)
              : undefined,
          currentSpanish:
            typeof entry.currentSpanish === 'string' ? entry.currentSpanish.slice(0, 4000) : undefined,
          issues: Array.isArray(entry.issues)
            ? entry.issues.filter((x): x is string => typeof x === 'string').slice(0, 5)
            : undefined,
        });
      }

      const mmz3Instruction = [
        'ROL: Eres traductor y localizador técnico de videojuegos. Traduces del inglés al español neutro latinoamericano (tuteo) los textos de Mega Man Zero 3 (Zero/ZX Legacy Collection de Switch).',
        'Cada objeto incluye id, english, maxLineLen (máximo de caracteres visibles por línea), maxBoxLines (máximo de líneas por caja {fd}) y opcionalmente refPt (referencia en portugués solo de apoyo; NO la copies).',
        mode === 'fix'
          ? 'MODO CORRECCIÓN: cada objeto trae "currentSpanish" e "issues" que rompieron reglas técnicas. Corrígelo manteniendo el mismo sentido y cumpliendo TODAS las reglas.'
          : 'Traduce fielmente cada mensaje sin resumir ni añadir información.',
        '',
        'REGLAS TÉCNICAS (OBLIGATORIAS):',
        '1) CÓDIGOS ENTRE LLAVES: Conserva EXACTAMENTE los mismos códigos entre llaves ({n}, {p}, {f0:xx}, {f3:xx}, {xx}, {f3}{04}, {fd}, {fb}, {fa}, {f1}, {f2}, {e9}, {eb}, {d0}, {d3}, {d6}, {f0}{08}, {e2}, {d9}, {04}) en el mismo orden y cantidad. NO los traduzcas, NO los quites, NO inventes otros. Si un mensaje incluye "maxBytes", el texto traducido (contando 1 byte por letra ASCII, {n}, {p} o {xx}, y 2 bytes por acentos/ñ/¡/¿/{f0:xx}/{f3:xx}) NO debe superar maxBytes: abrevia si hace falta.',
        '   - {fd} separa cajas de diálogo.',
        '   - {f3}{xx} indica quién habla (no toques xx).',
        '   - {f2}...{f1} encierra palabras en color; mantén cuántas hay.',
        '   - {e9} son comillas (abrir y cerrar); {eb} y {d0} son apóstrofos; {d6} es tartamudeo; {d3} es efecto de sonido.',
        '2) SALTOS DE LÍNEA: Cada línea debe tener como MÁXIMO maxLineLen caracteres visibles (sin contar códigos {..}, contando espacios; en avisos CIEL{f0}{04}/SOLDADO{f0}{04} no cuentes el prefijo). Cada caja entre {fd} debe tener máximo maxBoxLines líneas. Si no cabe, abrevia o reformula sin perder el sentido.',
        '3) AVISOS DE OPERADORA: Mantén CIEL{f0}{04} en cada fragmento separado por {fd}. Si el prefijo es SOLDIER{f0}{04}, tradúcelo como SOLDADO{f0}{04}.',
        '4) CARACTERES PERMITIDOS: A-Z a-z, á é í ó ú Á É Í Ó Ú, ñ, ¡ ¿, ç solo si es imprescindible, 0-9, espacio, . , ! ? : - … % \' más {xx} y salto de línea.',
        '   PROHIBIDO: Ñ mayúscula (escribe N), comillas " " « » “ ”, paréntesis (), corchetes [], guiones largos (—), emojis. Para comillas usa {e9} al abrir y {e9} al cerrar.',
        '5) Usa ¿ ¡ de apertura siempre que corresponda. Mantén "..." como tres puntos normales.',
        '6) TONO Y FIDELIDAD: Zero parco y serio; Ciel amable y técnica; Weil burlón y cruel; Neige mujer valiente y directa; Guardianes y jefes orgullosos y teatrales. Usa tuteo.',
        '7) Si es una sola palabra o menú, tradúcela breve (cabe en maxLineLen).',
        '8) Devuelve exactamente los mismos "id". No incluyas REF:, ni comentarios, ni markdown.',
        '',
        'GLOSARIO: Zero, Ciel, Neige (mujer), Craft (Cmdte. Craft), Neo Arcadia, Resistencia, Base de la Resistencia, Asentamiento, Área Zero, Elfo Oscuro, Elfo Madre, Elfos Bebé, Cyber-elf, Guerras Elficas, Dr. Weil, Lord Weil, Copy X, Maestro X, Reploid/Reploids, Mechaniloid, Maverick(s), los cuatro Guardianes, los Numbers de Weil, guerreros Einherjar, Ragnarok, Operadora, Chip de Hielo / Chip Trueno / Chip de Fuego, Sable, Buster, Zero Knuckle, Recoil Rod, Harpuia, Fefnir, Phantom, Leviathan, Omega.',
        '',
        'EJEMPLOS:',
        'IN:  CIEL{f0}{04}There{eb}s a massive{fd}CIEL{f0}{04}energy reading{fd}CIEL{f0}{04}ahead.{fd}CIEL{f0}{04}Stay alert..',
        'OUT: CIEL{f0}{04}Hay una gran{fd}CIEL{f0}{04}lectura de energía{fd}CIEL{f0}{04}más adelante.{fd}CIEL{f0}{04}Mantente alerta..',
        'IN:  {f3}{04}Ciel,\\nI{d0}ll need some help\\nwith the trailer.',
        'OUT: {f3}{04}Ciel,\\nnecesitaré ayuda\\ncon el remolque.',
        'IN:  {f2}Disposal{f1} {f2}Center{f1}',
        'OUT: {f2}Centro{f1} {f2}de{f1} {f2}Desechos{f1}',
      ].join('\n');

      const interaction = await ai.interactions.create({
        model: 'gemini-3.5-flash-lite',
        system_instruction: mmz3Instruction,
        input: JSON.stringify(items),
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: RESPONSE_SCHEMA,
      });

      const rawOutput = interaction.output_text?.trim();
      if (!rawOutput) {
        res.status(502).json({ error: 'El servicio de traducción no devolvió texto.' });
        return;
      }

      const parsed = JSON.parse(rawOutput) as TranslateItemOutput[];
      if (!Array.isArray(parsed)) {
        res.status(502).json({ error: 'Respuesta inesperada del servicio de traducción.' });
        return;
      }

      const resultMap = new Map<string, string>();
      for (const entry of parsed) {
        const cleaned = String(entry.spanish ?? '')
          .replace(/Ñ/g, 'N')
          .replace(/…/g, '...')
          .replace(/[—–]/g, '-')
          .replace(/["“”«»]/g, '{e9}')
          .replace(/[()[\]]/g, '')
          .trim();
        resultMap.set(String(entry.id), cleaned);
      }

      const translations = items.map((item) => ({
        id: item.id,
        spanish: resultMap.get(item.id) ?? item.currentSpanish ?? item.english,
      }));

      res.json({ translations });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Error interno al traducir guion MMZ3.';
      const status =
        /PERMISSION_DENIED|API_KEY_INVALID|403/i.test(message)
          ? 403
          : /RESOURCE_EXHAUSTED|429/i.test(message)
            ? 429
            : 500;
      const userMessage =
        status === 403
          ? 'No se pudo autenticar la clave de API. Verifica tu clave en Settings > Secrets.'
          : status === 429
            ? 'Se alcanzó el límite de cuota del servicio de traducción. Espera un momento o revisa tu clave en Settings > Secrets.'
            : `Error al traducir guion MMZ3: ${message}`;
      res.status(status).json({ error: userMessage });
    }
  });

  const httpServer = http.createServer(app);

  if (!isProduction) {
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) { return url; }
export const ErrorOverlay = class {};
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`ForjaROM server listening on http://localhost:${PORT}`);
  });
}

void createApp();

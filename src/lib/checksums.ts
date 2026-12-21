const CRC32_TABLE = new Uint32Array(256);

for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes: Uint8Array, end?: number): number {
  const len = end === undefined ? bytes.length : Math.min(end, bytes.length);
  let crc = 0xffffffff;
  for (let i = 0; i < len; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Hex(value: number): string {
  return (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export async function sha1Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const view = new Uint8Array(bytes);
    const digest = await crypto.subtle.digest('SHA-1', view);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
      .join('');
  }
  return crc32Hex(crc32(bytes));
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size % 1024 === 0 ? 0 : 1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatByteHex(byte: number): string {
  return (byte & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

export function formatOffset(offset: number, pad = 6): string {
  return `0x${offset.toString(16).toUpperCase().padStart(pad, '0')}`;
}

export function toAsciiChar(byte: number): string {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
}

export function bytesToHexPreview(bytes: Uint8Array, maxBytes = 12): string {
  const slice = bytes.subarray(0, maxBytes);
  const text = Array.from(slice).map(formatByteHex).join(' ');
  return bytes.length > maxBytes ? `${text} …` : text;
}

export function bytesToAsciiPreview(bytes: Uint8Array, maxBytes = 16): string {
  const slice = bytes.subarray(0, maxBytes);
  const text = Array.from(slice).map(toAsciiChar).join('');
  return bytes.length > maxBytes ? `${text}…` : text;
}

export function downloadBytes(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes);
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function replaceExtension(filename: string, newExt: string): string {
  const ext = newExt.startsWith('.') ? newExt : `.${newExt}`;
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) return `${filename}${ext}`;
  return `${filename.slice(0, lastDot)}${ext}`;
}

export function appendSuffixBeforeExt(filename: string, suffix: string): string {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) return `${filename}${suffix}`;
  return `${filename.slice(0, lastDot)}${suffix}${filename.slice(lastDot)}`;
}

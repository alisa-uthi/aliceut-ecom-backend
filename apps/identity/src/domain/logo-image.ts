/**
 * Business logo rules (profile.md "Upload business logo", US-B-15): JPEG, PNG or WebP, at most 2 MB, resized down to fit
 * 800 x 800. The type is decided from the file's own bytes: the client's Content-Type and file name are never trusted.
 * Pure: no framework imports.
 */
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_DIMENSION = 800;
/** Decompression-bomb guard for the decoder: 16 megapixels (4096 x 4096) is far above any 2 MB logo and far below memory trouble. */
export const LOGO_MAX_INPUT_PIXELS = 16_000_000;
/** Wall-clock cap on one decode and re-encode. */
export const LOGO_PROCESS_TIMEOUT_SECONDS = 10;

export type LogoFormat = { ext: 'png' | 'jpg' | 'webp'; mime: 'image/png' | 'image/jpeg' | 'image/webp' };

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

const startsWith = (buf: Buffer, signature: readonly number[], offset = 0): boolean => buf.length >= offset + signature.length && signature.every((byte, i) => buf[offset + i] === byte);

/** The real format from the magic bytes, or null for anything else (svg, html, gif, a renamed binary, an empty file). */
export function detectLogoFormat(buf: Buffer): LogoFormat | null {
  if (startsWith(buf, PNG)) return { ext: 'png', mime: 'image/png' };
  if (startsWith(buf, JPEG)) return { ext: 'jpg', mime: 'image/jpeg' };
  // RIFF....WEBP
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

/** The declared Content-Type must agree with the bytes (a PNG sent as image/jpeg is refused, not silently re-labelled). */
export function declaredTypeMatches(declared: string | undefined, format: LogoFormat): boolean {
  const normalized = (declared ?? '').split(';')[0]?.trim().toLowerCase();
  return normalized === format.mime;
}

export const ALLOWED_DECLARED_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];

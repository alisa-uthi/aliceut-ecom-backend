import { LOGO_MAX_DIMENSION, LOGO_MAX_INPUT_PIXELS, LOGO_PROCESS_TIMEOUT_SECONDS, type LogoFormat } from '../../domain/logo-image';

/** The bytes carry a valid signature but are not an image this service accepts (corrupt, truncated, over the pixel cap, unsupported). A 400. */
export class UndecodableImageError extends Error {
  constructor() {
    super('The file is not a valid image');
    this.name = 'UndecodableImageError';
  }
}

/** The image library could not be loaded or failed for a reason that is not the client's file (native load, out of memory, timeout). A 503. */
export class ImageProcessingUnavailableError extends Error {
  constructor(readonly causeClass: string) {
    super('Image processing is unavailable');
    this.name = 'ImageProcessingUnavailableError';
  }
}

type Sharp = typeof import('sharp').default;

let loading: Promise<Sharp> | undefined;

/**
 * sharp is a native module. It is loaded on the first logo upload, not at import, so a missing or broken binary degrades only this route
 * (503) and never keeps the whole api from booting. A failed load is not memoised: the next upload tries again.
 */
export function loadSharp(): Promise<Sharp> {
  loading ??= import('sharp').then(
    (mod) => {
      const sharp = ((mod as { default?: Sharp }).default ?? (mod as unknown)) as Sharp;
      // No decoded-image cache (each upload is processed once) and one libvips thread per image: the lane bound, not libvips, sets the parallelism.
      sharp.cache(false);
      sharp.concurrency(1);
      return sharp;
    },
    (error: unknown) => {
      loading = undefined;
      throw new ImageProcessingUnavailableError(error instanceof Error ? error.name : 'unknown');
    },
  );
  return loading;
}

/** Test seam: forget the memoised module. */
export function resetSharpForTests(): void {
  loading = undefined;
}

/** libvips messages that mean "the client's file is bad", as opposed to "the process is unwell". */
const CLIENT_FAULT = /input buffer|unsupported image format|invalid|corrupt|truncated|pixel limit|exceeds pixel|bad seek|vips.*(read|load)|premature end|unexpected end|not a (png|jpeg|webp)|header/i;

/**
 * Decodes the upload, applies its EXIF orientation, resizes down to fit 800 x 800 (never up), and re-encodes it in the format the
 * bytes proved to be. Re-encoding is the defence: it drops every metadata block and any appended payload, so what is stored is a
 * freshly written image and never the client's bytes. The pixel cap stops a small file that decodes to gigabytes, and the timeout
 * stops a pathological one from holding a worker. sharp's default failOn ('warning') is kept: a file libvips only half-trusts is refused.
 * Only decode-class failures are the client's (400); a timeout or anything else is the service's (503), so a server fault is not blamed on the user.
 */
export async function processLogo(input: Buffer, format: LogoFormat): Promise<Buffer> {
  const sharp = await loadSharp();
  try {
    const pipeline = sharp(input, { limitInputPixels: LOGO_MAX_INPUT_PIXELS })
      .timeout({ seconds: LOGO_PROCESS_TIMEOUT_SECONDS })
      .rotate()
      .resize(LOGO_MAX_DIMENSION, LOGO_MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true });
    switch (format.ext) {
      case 'png':
        return await pipeline.png().toBuffer();
      case 'jpg':
        return await pipeline.jpeg({ quality: 85 }).toBuffer();
      case 'webp':
        return await pipeline.webp({ quality: 85 }).toBuffer();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/timeout|time out|memory/i.test(message) || !CLIENT_FAULT.test(message)) {
      throw new ImageProcessingUnavailableError(error instanceof Error ? error.name : 'unknown');
    }
    throw new UndecodableImageError();
  }
}

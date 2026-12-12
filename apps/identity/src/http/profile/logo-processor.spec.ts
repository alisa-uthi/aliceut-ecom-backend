import sharp from 'sharp';

import { processLogo, UndecodableImageError } from './logo-processor';

const make = (width: number, height: number, format: 'png' | 'jpeg' | 'webp'): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 3, background: '#ff0000' } })[format]().toBuffer();

describe('processLogo', () => {
  it.each([
    ['png', { ext: 'png', mime: 'image/png' }, 'png'],
    ['jpeg', { ext: 'jpg', mime: 'image/jpeg' }, 'jpeg'],
    ['webp', { ext: 'webp', mime: 'image/webp' }, 'webp'],
  ] as const)('should resize a 1600x800 %s to 800x400 and keep its format', async (kind, format, sharpFormat) => {
    const out = await processLogo(await make(1600, 800, kind), format);
    const meta = await sharp(out).metadata();

    expect(meta).toMatchObject({ width: 800, height: 400, format: sharpFormat });
  });

  it('should never enlarge a small image', async () => {
    const meta = await sharp(await processLogo(await make(100, 50, 'png'), { ext: 'png', mime: 'image/png' })).metadata();

    expect(meta).toMatchObject({ width: 100, height: 50 });
  });

  it('should drop metadata and any bytes appended after the image', async () => {
    const withExif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#00ff00' } }).withMetadata({ exif: { IFD0: { Copyright: 'secret-marker' } } }).jpeg().toBuffer();
    const polyglot = Buffer.concat([withExif, Buffer.from('<script>alert(1)</script>')]);

    const out = await processLogo(polyglot, { ext: 'jpg', mime: 'image/jpeg' });

    expect(out.includes(Buffer.from('secret-marker'))).toBe(false);
    expect(out.includes(Buffer.from('<script>'))).toBe(false);
  });

  it('should refuse bytes with a valid signature that do not decode', async () => {
    const truncated = (await make(50, 50, 'png')).subarray(0, 30);

    await expect(processLogo(truncated, { ext: 'png', mime: 'image/png' })).rejects.toBeInstanceOf(UndecodableImageError);
  });

  it('should refuse an image above the pixel cap', async () => {
    const huge = await sharp({ create: { width: 6000, height: 6000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();

    await expect(processLogo(huge, { ext: 'png', mime: 'image/png' })).rejects.toBeInstanceOf(UndecodableImageError);
  });
});

describe('processLogo failure classification', () => {
  const PNG = { ext: 'png', mime: 'image/png' } as const;

  it('should map a bad file to UndecodableImageError (400) and keep sharp default strictness', async () => {
    const garbage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);

    await expect(processLogo(garbage, PNG)).rejects.toBeInstanceOf(UndecodableImageError);
  });

  it('should turn a failure that is not the client\'s file into ImageProcessingUnavailableError, never a 400', async () => {
    jest.resetModules();
    jest.doMock('sharp', () => {
      const fake = (): never => {
        throw new Error('VipsOperation: out of memory in worker');
      };
      return Object.assign(fake, { cache: jest.fn(), concurrency: jest.fn(), default: fake });
    });
    try {
      const fresh = await import('./logo-processor');
      await expect(fresh.processLogo(await make(10, 10, 'png'), PNG)).rejects.toBeInstanceOf(fresh.ImageProcessingUnavailableError);
    } finally {
      jest.dontMock('sharp');
      jest.resetModules();
    }
  });

  it('should answer ImageProcessingUnavailableError when sharp cannot be loaded at all, and retry the load on the next call', async () => {
    jest.resetModules();
    let attempts = 0;
    jest.doMock('sharp', () => {
      attempts += 1;
      throw new Error('Could not load the "sharp" module using the linux-x64 runtime');
    });
    try {
      const fresh = await import('./logo-processor');
      await expect(fresh.processLogo(Buffer.from('x'), PNG)).rejects.toBeInstanceOf(fresh.ImageProcessingUnavailableError);
      await expect(fresh.processLogo(Buffer.from('x'), PNG)).rejects.toBeInstanceOf(fresh.ImageProcessingUnavailableError);
      expect(attempts).toBe(2); // a failed load is not memoised
    } finally {
      jest.dontMock('sharp');
      jest.resetModules();
    }
  });
});

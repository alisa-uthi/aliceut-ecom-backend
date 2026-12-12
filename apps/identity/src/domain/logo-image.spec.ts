import { declaredTypeMatches, detectLogoFormat } from './logo-image';

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(8)]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);

describe('detectLogoFormat', () => {
  it.each([
    ['png', png, 'image/png'],
    ['jpg', jpg, 'image/jpeg'],
    ['webp', webp, 'image/webp'],
  ])('should recognise %s from its magic bytes', (ext, buf, mime) => {
    expect(detectLogoFormat(buf)).toEqual({ ext, mime });
  });

  it.each([
    ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['html', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['gif', Buffer.from('GIF89a......')],
    ['RIFF that is not WebP', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')])],
    ['empty', Buffer.alloc(0)],
    ['a truncated PNG signature', png.subarray(0, 5)],
    ['plain text', Buffer.from('hello')],
  ])('should reject %s', (_name, buf) => {
    expect(detectLogoFormat(buf)).toBeNull();
  });
});

describe('declaredTypeMatches', () => {
  it('should accept the same type, ignoring case and parameters', () => {
    expect(declaredTypeMatches('IMAGE/PNG; charset=binary', { ext: 'png', mime: 'image/png' })).toBe(true);
  });

  it.each([undefined, '', 'image/jpeg', 'image/svg+xml', 'application/octet-stream'])('should refuse a declared type of %p for a PNG', (declared) => {
    expect(declaredTypeMatches(declared, { ext: 'png', mime: 'image/png' })).toBe(false);
  });
});

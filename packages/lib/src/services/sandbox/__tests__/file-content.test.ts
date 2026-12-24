import { describe, it, expect } from 'vitest';
import { classifySandboxFile, imageLimitRefusal, MAX_MODEL_IMAGE_BYTES, MAX_MODEL_IMAGE_SIDE } from '../file-content';

const b64 = (value: string) => Buffer.from(value, 'base64');

/** Real 3x2 files written by Pillow. */
const IMAGES = {
  png: b64('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGM8ISfHAAZMEIqBgQEAEy4BCM4gtFgAAAAASUVORK5CYII='),
  jpeg: b64('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCEAdYf/9k='),
  gif: b64('R0lGODdhAwACAIEAAMgeHgAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7'),
  webpLossy: b64('UklGRjQAAABXRUJQVlA4ICgAAABwAQCdASoDAAIABUB8JaACdAFAAAD+54v6qOxyc//BBfxBfxBWAAAA'),
  webpLossless: b64('UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAdQjyLXo/+BiOh/AAA='),
  webpAlpha: b64('UklGRlYAAABXRUJQVlA4WAoAAAAQAAAAAgAAAQAAQUxQSAcAAAAAWlpaWlpaAFZQOCAoAAAAcAEAnQEqAwACAAVAfCWgAnQBQAAA/ueL+qjscnP/wQX8QX8QVgAAAA=='),
};
const ANIMATED = {
  gif: b64('R0lGODdhAwACAIEAAMgeHgAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAAh+QQBAAABACwAAAAAAwACAIEAHsgAAAAAAAAAAAAIBgABCBwYEAA7'),
  webp: b64('UklGRoYAAABXRUJQVlA4WAoAAAACAAAAAgAAAQAAQU5JTQYAAAAAAAAAAABBTk1GKgAAAAAAAAAAAAIAAAEAAAAAAAJWUDhMEQAAAC8CQAAAB1CPItej/4GI6H8AAEFOTUYoAAAAAAAAAAAAAgAAAQAAAAAAAFZQOEwQAAAALwJAAAAHUI8ocv8DEdH/AA=='),
};

describe('classifySandboxFile: images', () => {
  it.each([
    ['png', IMAGES.png, 'image/png'],
    ['jpeg', IMAGES.jpeg, 'image/jpeg'],
    ['gif', IMAGES.gif, 'image/gif'],
    ['lossy webp', IMAGES.webpLossy, 'image/webp'],
    ['lossless webp', IMAGES.webpLossless, 'image/webp'],
    ['webp with alpha', IMAGES.webpAlpha, 'image/webp'],
  ])('reads the type and dimensions of a %s from its bytes', (_label, bytes, mediaType) => {
    expect(classifySandboxFile(bytes)).toEqual({ kind: 'image', mediaType, width: 3, height: 2, animated: false });
  });

  it.each([['gif', ANIMATED.gif], ['webp', ANIMATED.webp]])('marks an animated %s', (_label, bytes) => {
    expect(classifySandboxFile(bytes)).toMatchObject({ kind: 'image', width: 3, height: 2, animated: true });
  });

  it.each(Object.entries(IMAGES))('a %s cut short is not an image: it would fail the model call', (_label, bytes) => {
    for (const keep of [0.95, 0.6]) {
      const cut = classifySandboxFile(bytes.subarray(0, Math.floor(bytes.length * keep)));
      expect(cut).toMatchObject({ kind: 'binary', fileType: expect.stringMatching(/cut short or corrupt/) });
    }
  });

  it('an SVG is text, never an image', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    expect(classifySandboxFile(Buffer.from(svg))).toEqual({ kind: 'text', text: svg, encoding: 'utf-8' });
  });

  it('text that starts like an image signature stays text', () => {
    for (const text of ['GIF89a is the header of a GIF file', 'RIFFabcdWEBP is a container', 'MZ is a DOS header', 'ID3 tags hold a title']) {
      expect(classifySandboxFile(Buffer.from(text))).toMatchObject({ kind: 'text', text });
    }
  });
});

describe('classifySandboxFile: text', () => {
  it.each([
    ['empty', ''],
    ['English', 'hello\n\tworld\r\n'],
    ['Japanese', '日本語のテキスト。改行\nあり'],
    ['Arabic', 'مرحبا بالعالم'],
    ['Russian', 'Привет, мир'],
    ['Hindi', 'नमस्ते दुनिया'],
    ['emoji', '👩‍👩‍👧‍👦 🇯🇵'],
    ['a UTF-8 BOM', '\uFEFFname,value\n'],
    ['coloured log output', '\u001b[31mfailed\u001b[0m\n'],
    ['a replacement character already in the file', 'was lossy: \uFFFD'],
    ['a list separated by NULs', './src/components/a.ts\0./src/components/b.ts\0'],
  ])('%s reads exactly as written', (_label, text) => {
    expect(classifySandboxFile(Buffer.from(text, 'utf8'))).toEqual({ kind: 'text', text, encoding: 'utf-8' });
  });

  const TEXT = 'Name;Größe\r\nÅsa;3 €\r\n日本';
  const le = Buffer.from(TEXT, 'utf16le');
  const be = Buffer.from(le).swap16();
  it('decodes UTF-16 with a byte order mark', () => {
    expect(classifySandboxFile(Buffer.concat([Buffer.from([0xff, 0xfe]), le]))).toEqual({ kind: 'text', text: TEXT, encoding: 'utf-16le' });
    expect(classifySandboxFile(Buffer.concat([Buffer.from([0xfe, 0xff]), be]))).toEqual({ kind: 'text', text: TEXT, encoding: 'utf-16be' });
  });
  it('does not take a few NUL-separated letters for UTF-16', () => {
    expect(classifySandboxFile(Buffer.from('a\0b\0c\0d\0'))).toMatchObject({ kind: 'binary' });
  });
  it('decodes UTF-16 without a byte order mark', () => {
    expect(classifySandboxFile(le)).toEqual({ kind: 'text', text: TEXT, encoding: 'utf-16le' });
    expect(classifySandboxFile(be)).toEqual({ kind: 'text', text: TEXT, encoding: 'utf-16be' });
  });
});

describe('classifySandboxFile: other binaries', () => {
  const zip = Buffer.concat([Buffer.from('PK\x03\x04\x14\0\0\0\x08\0', 'latin1'), Buffer.alloc(20), Buffer.from([0xff, 0x9c, 0x00, 0x81])]);
  const tar = Buffer.alloc(1024 * 8, 'text inside\n');
  tar.fill(0, 5, 512);
  tar.write('ustar', 257, 'latin1');
  const utf32 = Buffer.from([0xff, 0xfe, 0, 0, 0x41, 0, 0, 0, 0x42, 0, 0, 0]);

  it.each([
    ['a zip', zip, /archive/, /copy_content/],
    ['a tar of text files, which is valid UTF-8', tar, /archive/, /tar -tf/],
    ['a plain-ASCII PDF', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'), /PDF/, /read_page/],
    ['a SQLite database', Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4000)]), /binary data/, /copy_content/],
    ['a TIFF', Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0]), Buffer.alloc(40)]), /image\/tiff/, /Convert it to PNG/],
    ['UTF-32', utf32, /encoding other than UTF-8/, /iconv/],
    ['Windows-1252 text', Buffer.from('Grüße aus Köln, '.repeat(10), 'latin1'), /encoding other than UTF-8/, /iconv/],
    ['a UTF-8 log with one damaged byte', Buffer.concat([Buffer.from('größe ok\n'.repeat(20)), Buffer.from([0xe9, 0x0a])]), /damaged text/, /iconv -c -f UTF-8 -t UTF-8/],
    ['random bytes', Buffer.from([0x81, 0x00, 0xfe, 0x01, 0x93, 0x02]), /binary data/, /copy_content/],
  ])('%s is binary, named, with something to do instead', (_label, bytes, fileType, advice) => {
    const result = classifySandboxFile(bytes);
    expect(result).toMatchObject({ kind: 'binary', fileType: expect.stringMatching(fileType), advice: expect.stringMatching(advice) });
  });
});

describe('imageLimitRefusal', () => {
  const ok = { width: MAX_MODEL_IMAGE_SIDE, height: 10, animated: false };
  it('allows an image at the limits', () => expect(imageLimitRefusal(ok, MAX_MODEL_IMAGE_BYTES)).toBeNull());
  it('refuses too many bytes, too long a side, or animation', () => {
    expect(imageLimitRefusal(ok, MAX_MODEL_IMAGE_BYTES + 1)).toMatch(/smaller/);
    expect(imageLimitRefusal({ ...ok, height: MAX_MODEL_IMAGE_SIDE + 1 }, 10)).toMatch(/2048 px/);
    expect(imageLimitRefusal({ ...ok, animated: true }, 10)).toMatch(/frame/);
  });
});

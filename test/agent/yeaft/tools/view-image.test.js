import { afterEach, describe, expect, it, vi } from 'vitest';
import * as previews from '../../../../agent/yeaft/image-preview.js';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import viewImage from '../../../../agent/yeaft/tools/view-image.js';
import { persistYeaftAttachments, persistedAttachmentPreviewPayload, referencePersistedAttachmentHistory } from '../../../../agent/yeaft/attachments.js';
import { imageDimensionsFromBase64 } from '../../../../agent/yeaft/image-dimensions.js';
import { estimateContentPartTokens } from '../../../../agent/yeaft/history-window.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64');
let sharp;
try { sharp = createRequire(new URL('../../../../agent/package.json', import.meta.url))('sharp'); }
catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' && !/Could not load the .sharp. module/.test(error.message)) throw error;
}
const directories = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'yeaft-view-image-')); directories.push(root);
  const ctx = { cwd: join(root, 'project'), yeaftDir: join(root, 'instance'), sessionId: 'current-session' };
  mkdirSync(ctx.cwd);
  const image = (sessionId = ctx.sessionId, name = 'pixel.png') => {
    const path = join(ctx.yeaftDir, 'sessions', sessionId, 'attachments', name);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, png); return path;
  };
  const read = async (path, extra = {}) => JSON.parse(await viewImage.execute({ file_path: path }, { ...ctx, ...extra }));
  return { ctx, image, read, root };
}

describe('ViewImage owned Session attachments', () => {
  it('queues independent single-image calls rather than rejecting everything beyond four', async () => {
    const { ctx, read } = fixture();
    writeFileSync(join(ctx.cwd, 'pixel.png'), png);
    const results = await Promise.all(Array.from({ length: 10 }, () => read('pixel.png')));
    for (const result of results) expect(result).toMatchObject({ width: 1, height: 1 });
  });

  it('reads owned images at their exact size and rejects other Sessions, missing ownership, traversal and symlinked attachments without widening the instance allowlist', async () => {
    const { ctx, image, read } = fixture();
    const own = image(), other = image('other-session');
    const extensionless = image(ctx.sessionId, 'extensionless');
    expect(await read(extensionless)).toMatchObject({ path: extensionless, media_type: 'image/png' });
    const refs = maxImageBytes => referencePersistedAttachmentHistory([{
      role: 'user', sessionId: ctx.sessionId, content: '', attachments: [
        { name: 'extensionless', isImage: true, path: extensionless },
        { name: 'foreign.png', isImage: true, path: other },
      ],
    }], { ...ctx, maxImageBytes })[0].content.map(part => part.text);
    expect(refs()[0]).toContain(JSON.stringify(extensionless));
    expect(refs()[1]).toContain('is unavailable');
    expect(refs()[1]).not.toContain(JSON.stringify(other));
    expect(refs(1)[0]).toContain('is unavailable');
    expect(await read(extensionless, { maxImageBytes: 1 })).toHaveProperty('error');
    expect(await read(own)).toMatchObject({ media_type: 'image/png', width: 1, height: 1 });
    // An EXIF thumbnail's frame header inside APP1 must not stand in for the photo's own.
    const photo = image(ctx.sessionId, 'photo.jpg');
    const jpeg = Buffer.from([
      0xFF, 0xD8,
      0xFF, 0xE1, 0x00, 0x0B, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10,
      0xFF, 0xC0, 0x00, 0x11, 0x08, 0x01, 0xE0, 0x02, 0x80, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
      0xFF, 0xD9,
    ]);
    writeFileSync(photo, jpeg);
    expect(await read(photo)).toMatchObject({ media_type: 'image/jpeg', width: 640, height: 480 });
    // The context budget reads the same headers straight from base64, at byte
    // offsets that are not 3-aligned (PNG 16, JPEG 17/20), never decoding it all.
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1'); webp.writeUInt32LE(22, 4); webp.write('WEBPVP8X', 8, 'latin1');
    webp.writeUInt32LE(10, 16); webp.writeUIntLE(1907, 24, 3); webp.writeUIntLE(857, 27, 3);
    expect([png, jpeg, webp].map(bytes => imageDimensionsFromBase64(bytes.toString('base64')))).toEqual([
      { width: 1, height: 1 }, { width: 640, height: 480 }, { width: 1908, height: 858 },
    ]);
    // Non-canonical base64 is refused up front, even where no header read would see it.
    const jpegBase64 = jpeg.toString('base64');
    expect(imageDimensionsFromBase64(`${jpegBase64.slice(0, 40)}\n\n\n\n${jpegBase64.slice(40)}`)).toBeNull();
    expect(imageDimensionsFromBase64(`${jpegBase64}A`)).toBeNull();
    // An inline data URL is image bytes, not text: a 1x1 image costs the per-image minimum.
    expect(estimateContentPartTokens({ type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` })).toBe(1024);
    expect(await read(other)).toMatchObject({ code: 'image_path_denied', errorEffect: 'none' });
    expect(await read(own, { sessionId: 'other-session' })).toHaveProperty('error');
    expect(await read(own, { sessionId: undefined })).toHaveProperty('error');
    expect(await read(own, { yeaftDir: undefined })).toHaveProperty('error');
    expect(await read(dirname(own) + sep + '..' + sep + 'attachments' + sep + 'pixel.png')).toHaveProperty('error');
    const link = join(dirname(own), 'link.png'); symlinkSync(other, link);
    expect(await read(link)).toHaveProperty('error');
    symlinkSync(dirname(other), join(dirname(own), 'linked'));
    expect(await read(join(dirname(own), 'linked', 'pixel.png'))).toHaveProperty('error');
    expect(persistedAttachmentPreviewPayload({ path: other, isImage: true }, ctx)).toBeNull();

    // Project images and uploads are labelled by their bytes, not their file
    // name. A PNG screenshot saved as .jpg: Anthropic rejects an image/jpeg label.
    const misnamed = join(ctx.cwd, 'detail-dark-before.jpg');
    writeFileSync(misnamed, png);
    const result = await read(misnamed);
    expect(result).toMatchObject({ media_type: 'image/png', format: 'PNG', width: 1, height: 1 });
    expect(result.image.startsWith('data:image/png;base64,')).toBe(true);
    expect(result.note).toContain('.jpg');
    const named = join(ctx.cwd, 'pixel.png');
    writeFileSync(named, png);
    expect(await read(named)).not.toHaveProperty('note');
    const vector = join(ctx.cwd, 'vector.png');
    writeFileSync(vector, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const refused = await read(vector);
    expect(refused).toMatchObject({ code: 'image_format_unsupported', errorEffect: 'none' });
    expect(refused).not.toHaveProperty('image');
    // Browsers type an upload by its name; the model-facing part follows the bytes.
    const upload = persistYeaftAttachments([
      { name: 'shot.jpg', mimeType: 'image/jpeg', data: png.toString('base64'), isImage: true },
    ], ctx);
    expect(upload.failed).toEqual([]);
    expect(upload.promptParts[0].source.media_type).toBe('image/png');
  });

});

describe('ViewImage ordered batch and transforms', () => {
  it('overlaps two isolated decoders, preserves input order and drains both on abort', async () => {
    const { ctx } = fixture();
    const paths = ['first.png', 'second.png', 'third.png'];
    for (const path of paths) writeFileSync(join(ctx.cwd, path), png);
    const pending = [];
    const decode = vi.spyOn(previews, 'validateViewImage').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const run = signal => viewImage.execute({ file_paths: paths }, { ...ctx, signal });
    const controller = new AbortController();
    try {
      const result = run();
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      pending[1](true);
      pending[0](false);
      await vi.waitFor(() => expect(pending).toHaveLength(3));
      pending[2](true);
      expect(JSON.parse(await result).images.map(item => item.code || item.path)).toEqual([
        'image_decode_failed', join(ctx.cwd, paths[1]), join(ctx.cwd, paths[2]),
      ]);
      const aborted = run(controller.signal);
      await vi.waitFor(() => expect(pending).toHaveLength(5));
      controller.abort();
      pending[3](true);
      pending[4](true);
      await expect(aborted).rejects.toMatchObject({ name: 'LLMAbortError' });
      expect(decode).toHaveBeenCalledTimes(5);
    } finally {
      decode.mockRestore();
      for (const finish of pending) finish(false);
    }
  });

  it('shares the two encoder slots across four concurrent views instead of timing out queued pairs', async () => {
    const { ctx } = fixture();
    writeFileSync(join(ctx.cwd, 'pixel.png'), png);
    const slots = previews.createImageSlots(2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const decode = vi.spyOn(previews, 'validateViewImage').mockImplementation(async (_, __, signal) => {
      if (!await slots.acquire(signal)) return false;
      try {
        await new Promise(resolve => setTimeout(resolve, 6000));
        return true;
      } finally { slots.release(); }
    });
    try {
      const completed = Promise.all(Array.from({ length: 4 }, () =>
        viewImage.execute({ file_paths: ['pixel.png', 'pixel.png'] }, ctx)));
      await vi.waitFor(() => expect(decode.mock.calls.length).toBeGreaterThanOrEqual(4));
      await vi.advanceTimersByTimeAsync(12_000);
      await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(8));
      await vi.advanceTimersByTimeAsync(12_000);
      for (const batch of await completed) expect(JSON.parse(batch).images.map(item => item.width)).toEqual([1, 1]);
    } finally {
      vi.useRealTimers();
      decode.mockRestore();
    }
  });

  it('keeps slots and independent errors, including denied attachments inside broadly allowlisted roots or reached via links', async () => {
    const { ctx, image, root } = fixture();
    const own = image(), other = image('foreign');
    const outside = join(root, 'outside.png');
    writeFileSync(outside, png);
    writeFileSync(join(ctx.cwd, 'local.png'), png);
    symlinkSync(outside, join(ctx.cwd, 'outside-link.png'));
    symlinkSync(other, join(ctx.cwd, 'foreign-link.png'));
    const run = async (file_paths, imageAllowlist) => JSON.parse(await viewImage.execute({ file_paths }, { ...ctx, imageAllowlist }));
    const result = await run(['local.png', other, 'not-found.png', own, 'foreign-link.png'], [ctx.yeaftDir]);
    expect(result.code).toBe(sharp ? undefined : 'image_batch_failed');
    expect(result.images.map(item => item.code ?? item.path)).toEqual([
      sharp ? join(ctx.cwd, 'local.png') : 'image_decode_failed', 'image_path_denied', 'image_not_found',
      sharp ? own : 'image_decode_failed', 'image_path_denied',
    ]);
    expect(result.images.map(item => Boolean(item.image))).toEqual([Boolean(sharp), false, false, Boolean(sharp), false]);
    expect(await run(['outside-link.png', other], [ctx.yeaftDir])).toMatchObject({ code: 'image_batch_failed', images: [
      { code: 'image_path_denied' }, { code: 'image_path_denied' },
    ] });
    // An in-root symlink into a foreign attachment still hits the ownership gate.
    expect((await run(['foreign-link.png'], [root])).images[0]).toMatchObject({ code: 'image_path_denied' });
    const allowed = (await run([outside], [root])).images[0];
    if (sharp) expect(allowed).toHaveProperty('image');
    else expect(allowed).toMatchObject({ code: 'image_decode_failed' });
  });

  it('denies other data roots through workspace and allowlist, including realpath aliases', async () => {
    const { ctx, image, read, root } = fixture();
    const own = image();
    const defaultRoot = join(root, '.yeaft');
    const defaultImage = join(defaultRoot, 'sessions', ctx.sessionId, 'attachments', 'default.png');
    const namedImage = join(defaultRoot, 'instances', 'named', 'sessions', ctx.sessionId, 'attachments', 'named.png');
    const customImage = join(ctx.cwd, 'custom-root', 'sessions', ctx.sessionId, 'attachments', 'custom.png');
    const ordinary = join(defaultRoot, 'instances', 'named', 'sessions', ctx.sessionId, 'ordinary.png');
    for (const path of [defaultImage, namedImage, customImage, ordinary]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, png);
    }
    for (const [index, path] of [defaultImage, namedImage, customImage].entries()) {
      expect(await read(path, { cwd: root })).toMatchObject({ code: 'image_path_denied' });
      expect(await read(path, { imageAllowlist: [dirname(path)] })).toMatchObject({ code: 'image_path_denied' });
      const link = join(ctx.cwd, `alias-${index}.png`);
      symlinkSync(path, link);
      expect(await read(link, { imageAllowlist: [root] })).toMatchObject({ code: 'image_path_denied' });
    }
    const alias = join(ctx.cwd, 'foreign-uploads');
    symlinkSync(dirname(namedImage), alias, 'junction');
    expect(await read(join(alias, 'named.png'), { cwd: root })).toMatchObject({ code: 'image_path_denied' });
    expect(await read(own, { cwd: root })).toHaveProperty('image');
    expect(await read(ordinary, { imageAllowlist: [root] })).toHaveProperty('image');
  });

  it('verifies original batch pixels without replacing original bytes or affecting single-image reads', async () => {
    const { ctx, read } = fixture();
    // This PNG has a valid signature, dimensions and complete IDAT/IEND lengths,
    // but its IDAT does not decode in a strict raster decoder.
    const invalid = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII=', 'base64');
    const dataUrl = bytes => `data:image/png;base64,${bytes.toString('base64')}`;
    writeFileSync(join(ctx.cwd, 'bad.png'), invalid);
    writeFileSync(join(ctx.cwd, 'good.png'), png);
    // Sharp only decodes the red default image of this two-frame APNG.
    const animatedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAAxJREFUeJxj+M/AAAADAQEAyf6S7wAAABpmY1RMAAAAAQAAAAEAAAABAAAAAAAAAAAAAQAKAADBDNoEAAAAEGZkQVQAAAACeJxjYGD4DwABAwEAaL/t9AAAAABJRU5ErkJggg==', 'base64');
    writeFileSync(join(ctx.cwd, 'animated.png'), animatedPng);
    expect(await read('bad.png')).toMatchObject({ image: dataUrl(invalid) });
    expect(await read('animated.png')).toMatchObject({ image: dataUrl(animatedPng) });
    const result = JSON.parse(await viewImage.execute({ file_paths: ['bad.png', 'animated.png', 'good.png'] }, ctx));
    for (const [index, path] of ['bad.png', 'animated.png'].entries()) {
      expect(result.images[index]).toMatchObject({ path, code: 'image_decode_failed' });
      expect(result.images[index]).not.toHaveProperty('image');
    }
    if (sharp) {
      expect(result).not.toHaveProperty('error');
      expect(result.images[2]).toMatchObject({ image: dataUrl(png) });
    } else {
      expect(result).toMatchObject({ code: 'image_batch_failed' });
      expect(result.images[2]).toMatchObject({ code: 'image_decode_failed' });
      expect(result.images[2]).not.toHaveProperty('image');
    }
  });

  it('rejects malformed options, oversized headers and aggregate source exhaustion before decoding', async () => {
    const { ctx } = fixture();
    const run = async input => JSON.parse(await viewImage.execute(input, ctx));
    const file_path = 'sample.png';
    for (const input of [{}, { file_path, file_paths: [file_path] }, { file_paths: Array(6).fill(file_path) },
      { file_paths: Array(2) }, { file_paths: ['x\0.png'] }, { file_path, resize: { width: 2049, height: 1 } },
      { file_path, resize: { width: Infinity, height: 1 } }, { file_path, crop: { x: -1, y: 0, width: 1, height: 2 } },
      { file_path, crop: { x: 0.5, y: 0, width: 1, height: 2 } }]) {
      expect(await run(input)).toMatchObject({ code: 'image_input_invalid' });
    }
    const huge = Buffer.from(png);
    huge.writeUInt32BE(10000, 16);
    huge.writeUInt32BE(10000, 20);
    writeFileSync(join(ctx.cwd, file_path), huge);
    expect(await run({ file_path })).toMatchObject({ code: 'image_dimensions_invalid' });
    writeFileSync(join(ctx.cwd, file_path), png.subarray(0, png.length - 12));
    expect(await run({ file_path })).toMatchObject({ code: 'image_format_invalid' });
    writeFileSync(join(ctx.cwd, file_path), png);
    expect(await run({ file_path, crop: { x: 1, y: 0, width: 1, height: 1 } })).toMatchObject({ code: 'image_crop_out_of_bounds' });
    for (const name of ['large-1.png', 'large-2.png']) {
      const path = join(ctx.cwd, name);
      writeFileSync(path, 'not a PNG');
      truncateSync(path, 11 * 1024 * 1024);
    }
    expect((await run({ file_paths: ['large-1.png', 'large-2.png', file_path] })).images).toEqual([
      expect.objectContaining({ code: 'image_format_unsupported' }), expect.objectContaining({ code: 'image_too_large', maxSize: 9 * 1024 * 1024 }),
      expect.objectContaining(sharp ? { width: 1, height: 1 } : { code: 'image_decode_failed' }),
    ]);
    await expect(viewImage.execute({ file_path }, { ...ctx, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'LLMAbortError' });
  });

  it('crops the original pixels before an aspect-preserving resize and never returns originals on transform failure', async () => {
    const { ctx } = fixture();
    const raw = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
    const input = { file_path: 'colors.png', crop: { x: 1, y: 0, width: 1, height: 2 }, resize: { width: 4, height: 4 } };
    const path = join(ctx.cwd, input.file_path);
    const run = async (params = input) => JSON.parse(await viewImage.execute(params, ctx));
    if (sharp) {
      writeFileSync(path, await sharp(raw, { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer());
      const cropOnly = await run({ file_path: input.file_path, crop: input.crop });
      const decode = result => sharp(Buffer.from(result.image.split(',')[1], 'base64')).raw().toBuffer();
      expect(await decode(cropOnly)).toEqual(Buffer.from([0, 255, 0, 255, 255, 255]));
      const transformed = await run();
      expect(transformed).toMatchObject({ media_type: 'image/webp', width: 2, height: 4,
        original: { width: 2, height: 2 }, crop: input.crop, resize: input.resize });
      expect((await decode(transformed)).subarray(0, 3)).toEqual(Buffer.from([0, 255, 0]));
      expect(await run({ file_path: input.file_path, resize: { width: 4, height: 2 } })).toMatchObject({ width: 2, height: 2 });
      const corrupt = await sharp(raw, { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
      corrupt[corrupt.indexOf('IDAT') + 4] = 0;
      writeFileSync(path, corrupt);
      expect(await run()).toMatchObject({ code: 'image_transform_failed' });
    }
    writeFileSync(path, png.subarray(0, 24));
    const malformed = await run({ file_path: input.file_path, resize: input.resize });
    expect(malformed).toHaveProperty('error');
    expect(malformed).not.toHaveProperty('image');
  }, 20_000);
});

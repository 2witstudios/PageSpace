import sharp from 'sharp';
import { IMAGE_PRESETS, type ImagePreset } from '../types';
import { runAsFileChild } from './file-child-main';
import type { ImageVariant } from './image-renderer';

/** The process image-renderer starts for one image. */
export interface ImageValue extends ImageVariant {
  presetName: string;
}

function renderPreset(bytes: Buffer, width: number | undefined, preset: ImagePreset): Promise<Buffer> {
  // Auto-rotate based on EXIF.
  let pipeline = sharp(bytes).rotate();
  if (width && width > preset.maxWidth) {
    pipeline = pipeline.resize(preset.maxWidth, preset.maxHeight, { fit: 'inside', withoutEnlargement: true });
  }
  if (preset.format === 'jpeg') pipeline = pipeline.jpeg({ quality: preset.quality, progressive: true, mozjpeg: true });
  else if (preset.format === 'webp') pipeline = pipeline.webp({ quality: preset.quality, effort: 4 });
  else pipeline = pipeline.png({ quality: preset.quality, compressionLevel: 9, adaptiveFiltering: true });
  return pipeline.toBuffer();
}

runAsFileChild<ImageValue>(async (bytes, presetNames, give) => {
  const { width } = await sharp(bytes).metadata();
  for (const presetName of presetNames) {
    const preset = IMAGE_PRESETS[presetName];
    await give({ presetName, buffer: await renderPreset(bytes, width, preset), mimeType: `image/${preset.format}` });
  }
});

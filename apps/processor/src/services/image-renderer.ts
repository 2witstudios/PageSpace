import { fileChildPath, runFileChild, type FileChildOverrides } from './file-child';
import type { ImageValue } from './image-renderer-child';

/**
 * Longest one image may be worked on, in all the sizes asked for.
 *
 * Long enough: on a laptop, all four sizes of an image near sharp's limit of
 * 268 megapixels took 12 seconds as a JPEG. The slowest format tried took 28
 * for 64 megapixels. That leaves about ten times as long for a slow shared CPU.
 *
 * Short enough: images wait for nothing inside their job, so this leaves 10 of
 * the 15 minutes pg-boss allows for fetching the file and saving the results.
 */
export const IMAGE_TIME_LIMIT_MS = 5 * 60 * 1000;

export interface ImageVariant {
  buffer: Buffer;
  mimeType: string;
}
export type ImageVariants = Record<string, ImageVariant>;

/** Make the given IMAGE_PRESETS sizes of an image in a process of its own (see runFileChild). */
export async function renderImageInChild(
  bytes: Buffer,
  presetNames: string[],
  options: FileChildOverrides = {},
): Promise<ImageVariants> {
  const { timeLimitMs = IMAGE_TIME_LIMIT_MS, childPath = fileChildPath('image-renderer-child') } = options;
  const variants: ImageVariants = {};
  await runFileChild<ImageValue>({
    file: 'image',
    verb: 'process',
    childPath,
    args: presetNames,
    bytes,
    timeLimitMs,
    onValue: ({ presetName, buffer, mimeType }) => {
      variants[presetName] = { buffer, mimeType };
    },
  });
  return variants;
}

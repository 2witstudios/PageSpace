/** A .docx file is a zip; the older .doc, rich text and web pages that also get called ".doc" are not. */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

/** "PSE1": an original encrypted in storage (FILE_ENCRYPTION_ENABLED). Only the processor can see what is inside. */
const ENCRYPTED_SIGNATURE = [0x50, 0x53, 0x45, 0x31];

const startsWith = (bytes: Uint8Array, signature: readonly number[]) => signature.every((byte, i) => bytes[i] === byte);

/**
 * Whether a Word file has to be saved as .docx before "Convert to document" can
 * read it, by its first bytes. Its stored type cannot tell: that is only what
 * the upload called it.
 */
export const needsSavingAsDocx = (bytes: Uint8Array): boolean =>
  !startsWith(bytes, ZIP_SIGNATURE) && !startsWith(bytes, ENCRYPTED_SIGNATURE);

export const SAVE_AS_DOCX_FIRST =
  'Only .docx files can be converted, and this file is in another format, such as the older .doc. Open it in Word, save it as .docx, and upload that file.';

import React from 'react';
import { RichContentRenderer } from './RichContentRenderer';
import { toolImage } from './ToolImage';

interface SandboxFileReadRendererProps {
  path?: string;
  output: Record<string, unknown>;
  /** Where the file is. */
  environment?: string;
}

/** Which lines of the file are shown, or null when it is all of them. */
function windowNote({ truncated, firstLine, lastLine, totalLines }: Record<string, unknown>): string | null {
  if (truncated !== true || typeof firstLine !== 'number' || typeof lastLine !== 'number' || typeof totalLines !== 'number') return null;
  return `Lines ${firstLine}–${lastLine} of ${totalLines}`;
}

/** What `readFile` returned: the file's text as it is, or the image. */
export const SandboxFileReadRenderer: React.FC<SandboxFileReadRendererProps> = ({ path, output, environment }) => {
  const title = path ?? (typeof output.path === 'string' ? output.path : 'File');
  const note = [windowNote(output), environment].filter(Boolean).join(' · ');
  const image = toolImage(output.imageBase64, output.mediaType, title);
  const content = typeof output.content === 'string' ? output.content : typeof output.message === 'string' ? output.message : '';
  return (
    <>
      {image
        ? <figure className="my-2 space-y-1"><figcaption className="text-sm font-medium">{title}</figcaption>{image}</figure>
        : <RichContentRenderer title={title} content={content === '' ? 'The file is empty.' : content} plainText />}
      {note !== '' && <p className="px-1 text-xs text-muted-foreground">{note}</p>}
    </>
  );
};

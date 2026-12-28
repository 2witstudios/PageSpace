import mammoth from 'mammoth';
import { runAsFileChild } from './file-child-main';

/** The process word-renderer starts for one Word document. */
export interface WordHtml {
  html: string;
  warningCount: number;
}

runAsFileChild<WordHtml>(async (buffer, _args, give) => {
  const { value, messages } = await mammoth.convertToHtml({ buffer });
  const html = value.replace(/\n\s*\n\s*\n/g, '\n\n').trim();
  await give({ html, warningCount: messages.length });
});

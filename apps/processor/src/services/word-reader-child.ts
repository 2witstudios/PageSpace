import mammoth from 'mammoth';
import { runAsFileChild } from './file-child-main';

/** The process word-reader starts for one Word document. */
export interface WordText {
  text: string;
  warningCount: number;
}

runAsFileChild<WordText>(async (buffer, _args, give) => {
  const { value, messages } = await mammoth.extractRawText({ buffer });
  await give({ text: value, warningCount: messages.length });
});

import Tesseract from 'tesseract.js';
import { runAsFileChild } from './file-child-main';

/** The process ocr-reader starts for one image. */
runAsFileChild<string>(async (bytes, [language], give) => {
  const text = await new Promise<string>((resolve, reject) => {
    // Without an errorHandler Tesseract throws on its own, outside any promise;
    // and when the language cannot be loaded, createWorker never settles.
    Tesseract.createWorker(language, Tesseract.OEM.LSTM_ONLY, { errorHandler: reject })
      .then((worker) => worker.recognize(bytes))
      .then(({ data }) => resolve(data.text), reject);
  });
  await give(text);
});

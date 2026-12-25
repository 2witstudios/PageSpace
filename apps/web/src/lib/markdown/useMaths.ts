import { useEffect, useState } from 'react';
import { hasMaths, isMathsLoaded, loadMaths } from './maths-on-demand';

/** Loads the maths renderer once `content` has maths, and answers whether it can be drawn now. */
export const useMaths = (content: string): boolean => {
  const [loaded, setLoaded] = useState(isMathsLoaded);
  const wanted = hasMaths(content);

  useEffect(() => {
    if (!wanted || loaded) return;
    let current = true;
    loadMaths().then(
      () => { if (current) setLoaded(true); },
      () => { /* The source text stays readable, and the next message with maths tries again. */ },
    );
    return () => { current = false; };
  }, [wanted, loaded]);

  return wanted && loaded;
};

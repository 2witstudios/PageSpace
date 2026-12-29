'use client';

import { useRef, useState, type CSSProperties, type SyntheticEvent } from 'react';
import { Button } from '@/components/ui/button';
import { DownloadButton } from './DownloadButton';

/** A second failure this soon after a new URL is not about the URL. */
const NEW_URL_AGAIN_AFTER_MS = 30_000;

type Problem =
  /** It never opened: most likely a format this browser has no player for, such as MKV or AVI. */
  | 'unplayable'
  /** It opens, but without a picture: a video format this browser cannot decode. */
  | 'no-picture'
  /** It played, and then could not be read any further. */
  | 'interrupted';

const MESSAGE: Record<Problem, string> = {
  unplayable: 'Your browser can’t play this video. Download it to watch it.',
  'no-picture': 'Your browser can’t show the picture of this video. Download it to watch it.',
  interrupted: 'The video stopped loading.',
};

interface VideoPlayerProps {
  fileId: string;
  /** For an attachment, which has no page to take its name from. */
  name?: string;
  poster?: string;
  className?: string;
  style?: CSSProperties;
  /** The player, or what is shown in its place, can be seen. */
  onReady?: () => void;
}

/**
 * Plays a stored video. The browser reads it from storage in ranges, over a URL
 * that lasts an hour. When that runs out while the video is open, the player
 * gets a new one and goes on where it was.
 */
export function VideoPlayer({ fileId, name, poster, className, style, onReady }: VideoPlayerProps) {
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState<Problem | null>(null);
  const opened = useRef(false);
  const renewedAt = useRef(-Infinity);
  const resume = useRef<{ time: number; playing: boolean } | null>(null);

  const loadAgain = (at: { time: number; playing: boolean }) => {
    resume.current = at;
    renewedAt.current = Date.now();
    setProblem(null);
    setAttempt((n) => n + 1);
  };

  const onLoadedMetadata = ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    opened.current = true;
    setProblem(video.videoWidth === 0 ? 'no-picture' : null);
    if (resume.current) {
      video.currentTime = resume.current.time;
      if (resume.current.playing) void video.play().catch(() => undefined);
      resume.current = null;
    }
    onReady?.();
  };

  const onError = ({ currentTarget: video }: SyntheticEvent<HTMLVideoElement>) => {
    // Not `video.currentTime` when the new URL failed as well: that is 0 by now.
    const at = resume.current ?? { time: video.currentTime, playing: !video.paused };
    if (opened.current && Date.now() - renewedAt.current > NEW_URL_AGAIN_AFTER_MS) return loadAgain(at);
    resume.current = at;
    setProblem(opened.current ? 'interrupted' : 'unplayable');
    onReady?.();
  };

  const interrupted = problem === 'interrupted';
  return (
    <>
      {problem !== 'unplayable' && !interrupted && (
        <video
          src={`/api/files/${fileId}/view${attempt > 0 ? `?again=${attempt}` : ''}`}
          poster={poster}
          controls
          preload="metadata"
          className={className}
          style={style}
          onLoadedMetadata={onLoadedMetadata}
          onError={onError}
        />
      )}
      {problem && (
        <div className="flex flex-col items-center gap-3 p-4 text-center">
          <p className="text-sm text-muted-foreground">{MESSAGE[problem]}</p>
          <div className="flex gap-2">
            {interrupted && (
              <Button size="sm" onClick={() => loadAgain(resume.current ?? { time: 0, playing: false })}>
                Try again
              </Button>
            )}
            <DownloadButton fileId={fileId} name={name} />
          </div>
        </div>
      )}
    </>
  );
}

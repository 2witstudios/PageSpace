import type { ReactNode } from 'react';
import { PAGE_OUTDATED_MESSAGE } from '@/lib/ai/shared/page-outdated';
import type { StartFailure } from '@/imago/retained-adapters/retained-chat';
import { Button } from '@/components/ui/button';
import { renderIcon } from '../../components/icon/icon.render';
import {
  helloClass, helloColumnClass, helloComposerClass, helloFailedClass, helloHeadlineClass, helloLineClass, helloLinkClass, helloStarterClass, helloStartersClass,
} from './hello-class';
import { LOOK_AROUND } from './hello-content';

export type HelloRenderProps = {
  readonly headline: string;
  readonly line: string;
  readonly starters: readonly string[];
  readonly onStarter: (text: string) => void;
  /** Void action: skip the first conversation. */
  readonly onLookAround: () => void;
  /** A send that did not start, its request back in the composer; or a choice of credits that was not kept, with nothing sent. */
  readonly failed: StartFailure | null;
  /** Void action: send the restored request again. */
  readonly onRetry: () => void;
  /** Imago's orb over the headline, where there is no showcase. */
  readonly orb: ReactNode;
  readonly composer: ReactNode;
  readonly showcase: ReactNode;
};

/** The first screen a new person sees, in place of the empty chat home. */
export function renderHello(props: HelloRenderProps): ReactNode {
  return (
    <div className={helloClass} data-hello="">
      <section aria-labelledby="hello-headline" className={helloColumnClass}>
        {props.orb}
        <h2 id="hello-headline" className={helloHeadlineClass}>{props.headline}</h2>
        <p className={helloLineClass}>{props.line}</p>
        {props.failed === 'source' ? (
          <p role="alert" className={helloFailedClass}><strong>I couldn’t set which credits to use.</strong> Nothing was sent. Choose again before you send.</p>
        ) : null}
        {props.failed === 'outdated' ? (
          <p role="alert" className={helloFailedClass}><strong>{PAGE_OUTDATED_MESSAGE}</strong> Your request is still here.</p>
        ) : null}
        {props.failed === 'send' ? (
          <div role="alert" className={helloFailedClass}>
            <p className="m-0"><strong>I couldn’t start on that.</strong> Your request is still here, and nothing was made.</p>
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={props.onRetry}>Try again</Button>
              <Button size="sm" variant="outline" onClick={props.onLookAround}>Look around</Button>
            </div>
          </div>
        ) : null}
        <div className={helloComposerClass}>{props.composer}</div>
        <div className="phone:px-3">
        <ul className={helloStartersClass} aria-label="Ways to start">
          {props.starters.map((text) => (
            <li key={text}>
              <button type="button" className={helloStarterClass} onClick={() => props.onStarter(text)}>
                <span>{text}</span>
                {renderIcon({ name: 'chevronRight', size: 16 })}
              </button>
            </li>
          ))}
        </ul>
        </div>
        <button type="button" className={helloLinkClass} onClick={props.onLookAround}>{LOOK_AROUND}</button>
      </section>
      {props.showcase}
    </div>
  );
}

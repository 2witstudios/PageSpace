import type { CSSProperties, KeyboardEvent, ReactNode, Ref } from 'react';
import { buttonClass } from '../../components/button/button-class';
import type { TourStop } from './tour-stops';
import {
  tourBodyClass, tourCardClass, tourCountClass, tourFlagClass, tourHeadClass, tourNavClass, tourOutlineClass, tourPlaceClass, tourPlacesClass,
  tourPlaceWhatClass, tourTitleClass,
} from './tour-class';
import type { Anchor } from './use-anchor';

export type TourRenderProps = {
  readonly stop: TourStop;
  readonly body: string;
  /** 1-based, among the stops that are shown. */
  readonly at: number;
  readonly of: number;
  readonly phone: boolean;
  /** What the outline is drawn around; null while it is not on screen. */
  readonly anchor: Anchor | null;
  readonly place: CSSProperties | undefined;
  readonly orb: ReactNode;
  readonly onNext: () => void;
  readonly onSkip: () => void;
  readonly cardRef: Ref<HTMLDivElement>;
};

const FLAG_ROOM = 28;

/** One stop: the outline around the real thing, and the card that says what it is. */
export function renderTour(props: TourRenderProps): ReactNode {
  const { stop, anchor, phone } = props;
  const last = props.at === props.of;
  return (
    <>
      {anchor === null ? null : (
        <div
          aria-hidden="true"
          data-tour-outline={stop.id}
          className={tourOutlineClass}
          style={{ top: anchor.top, left: anchor.left, width: anchor.width, height: anchor.height }}
        >
          {/* Over the outline, not on the title it points at; left out over a control, or with no room above. */}
          {anchor.height < 80 || anchor.width < 120 || anchor.top < FLAG_ROOM ? null : <span className={tourFlagClass}>{stop.flag}</span>}
        </div>
      )}
      <div
        ref={props.cardRef}
        role="dialog"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        tabIndex={-1}
        data-tour-stop={stop.id}
        className={tourCardClass(phone)}
        style={props.place}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          props.onSkip();
        }}
      >
        <div className={tourHeadClass}>
          {props.orb}
          <h2 id="tour-title" className={tourTitleClass}>{stop.title}</h2>
        </div>
        <p id="tour-body" className={tourBodyClass}>{props.body}</p>
        {stop.places === undefined ? null : (
          <dl className={tourPlacesClass}>
            {stop.places.map(([name, what]) => (
              <div key={name} className="contents">
                <dt className={tourPlaceClass}>{name}</dt>
                <dd className={tourPlaceWhatClass}>{what}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className={tourNavClass(phone)}>
          <button type="button" className={buttonClass('primary')} onClick={props.onNext}>{last ? 'Got it' : 'Next'}</button>
          <span className={tourCountClass}>{props.at} of {props.of}</span>
          {last ? null : <button type="button" className={buttonClass('ghost')} onClick={props.onSkip}>Skip</button>}
        </div>
      </div>
    </>
  );
}

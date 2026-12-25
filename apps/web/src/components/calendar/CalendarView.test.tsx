// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { CalendarView, type EmbeddedCalendarState } from './CalendarView';

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(async () => new Response('{}', { status: 200 })) }));
vi.mock('@/imago/retained-adapters/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('./useCalendarData', () => ({ useCalendarData: () => ({ events: [], tasks: [], isLoading: false, error: null }) }));
// The two layouts' grids are covered by their own tests; here only the form over them matters.
vi.mock('./MobileCalendarView', () => ({ MobileCalendarView: () => <p>Narrow</p> }));
vi.mock('@/components/calendar/MonthView', () => ({ MonthView: () => <p>Wide</p> }));

const screenSize = { width: 440, listeners: new Set<() => void>() };
const turnTo = (width: number) =>
  act(() => {
    screenSize.width = width;
    screenSize.listeners.forEach((listener) => listener());
  });

const title = (): HTMLInputElement => {
  const input = document.querySelector<HTMLInputElement>('input#title');
  if (!input) throw new Error('no title field');
  return input;
};

const embedded: EmbeddedCalendarState = {
  viewMode: 'month',
  currentDate: new Date(2027, 2, 10),
  openEventId: null,
  composing: true,
  onViewModeChange: vi.fn(),
  onDateChange: vi.fn(),
  onOpenEventChange: vi.fn(),
  onComposingChange: vi.fn(),
};

describe('CalendarView with the event form open', () => {
  beforeEach(() => {
    Object.assign(screenSize, { width: 440 });
    screenSize.listeners.clear();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        const max = /max-width: ([\d.]+)px/.exec(query);
        return max !== null && screenSize.width <= Number(max[1]);
      },
      addEventListener: (_: string, listener: () => void) => screenSize.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => screenSize.listeners.delete(listener),
    }));
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
  });

  test('typed text survives the change between the narrow and the wide layout', () => {
    mount(<CalendarView context="drive" driveId="drive-1" embedded={embedded} />);
    typeInto(title(), 'Launch review');
    const seen = [956, 440].map((width) => {
      turnTo(width);
      return [document.body.textContent?.includes('Wide') ? 'wide' : 'narrow', title().value];
    });
    assert({
      given: 'a title typed in a new event, and the screen crossing 768px both ways',
      should: 'keep the title',
      actual: seen,
      expected: [['wide', 'Launch review'], ['narrow', 'Launch review']],
    });
  });
});

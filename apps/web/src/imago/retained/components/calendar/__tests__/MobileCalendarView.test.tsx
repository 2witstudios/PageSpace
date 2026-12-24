// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { useState } from 'react';
import { describe, test, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { assert } from '@/test/riteway';
import { MobileCalendarView } from '@/imago/retained/components/calendar/MobileCalendarView';
import type { CalendarEvent, CalendarHandlers } from '@/components/calendar/calendar-types';

// A day with nothing on it, in a month that does have events elsewhere.
const SELECTED = new Date(2027, 2, 10, 0, 0, 0, 0);

const handlers = (): CalendarHandlers => ({
  onEventClick: vi.fn(),
  onEventCreate: vi.fn(),
  onEventUpdate: vi.fn(),
  onEventDelete: vi.fn(),
  onDateChange: vi.fn(),
  onViewChange: vi.fn(),
});

const eventOn = (day: number): CalendarEvent => ({
  id: `evt-${day}`,
  driveId: 'drive-1',
  createdById: 'user-1',
  pageId: null,
  title: `Event on the ${day}th`,
  description: null,
  location: null,
  startAt: new Date(2027, 2, day, 9, 0).toISOString(),
  endAt: new Date(2027, 2, day, 10, 0).toISOString(),
  allDay: false,
  timezone: 'UTC',
  recurrenceRule: null,
  visibility: 'DRIVE',
  color: 'blue',
  syncedFromGoogle: false,
  googleSyncReadOnly: null,
  createdAt: SELECTED.toISOString(),
  updatedAt: SELECTED.toISOString(),
  createdBy: { id: 'user-1', name: 'Owner', image: null },
  attendees: [],
});

describe('MobileCalendarView initial date', () => {
  test('an empty starting date is still in the list', () => {
    render(
      <MobileCalendarView
        events={[eventOn(3), eventOn(21)]}
        tasks={[]}
        handlers={handlers()}
        showTasks={false}
        onShowTasksChange={vi.fn()}
        currentDate={SELECTED}
      />
    );

    assert({
      given: 'a starting date with no events, in a month that has some',
      should: 'still render that day, so the agenda does not open elsewhere',
      actual: screen.getByText('Wed 10') !== null,
      expected: true,
    });

    assert({
      given: 'a starting date with no events',
      should: 'say so on one line',
      actual: screen.getByText('Nothing scheduled') !== null,
      expected: true,
    });
  });
});

describe('MobileCalendarView event creation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('creating an event late at night stays on the day in view', () => {
    // 23:17: "the next hour" is tomorrow, and setHours(24) has already rolled the
    // date over -- clamping the rolled-over value lands 23:00 on the WRONG day.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 2, 10, 23, 17, 0));

    const h = handlers();
    render(
      <MobileCalendarView
        events={[]}
        tasks={[]}
        handlers={h}
        showTasks={false}
        onShowTasksChange={vi.fn()}
        currentDate={new Date(2027, 2, 10)}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'New event' }));

    const [start, end] = vi.mocked(h.onEventCreate).mock.calls[0];

    assert({
      given: 'the create button tapped at 23:17 on the day in view',
      should: 'keep the event on that day, not roll it into tomorrow',
      actual: start.getDate(),
      expected: 10,
    });

    assert({
      given: 'the create button tapped at 23:17 on the day in view',
      should: 'start it at 23:00 rather than 23:00 tomorrow',
      actual: start.getHours(),
      expected: 23,
    });

    assert({
      given: 'a late-night event whose hour would end at midnight',
      should: 'end on a half-hour EventModal can actually display',
      actual: `${end.getDate()}@${end.getHours()}:${end.getMinutes()}`,
      expected: '10@23:30',
    });
  });

  test('creating an event earlier in the day still uses the next hour', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 2, 10, 9, 30, 0));

    const h = handlers();
    render(
      <MobileCalendarView
        events={[]}
        tasks={[]}
        handlers={h}
        showTasks={false}
        onShowTasksChange={vi.fn()}
        currentDate={new Date(2027, 2, 10)}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'New event' }));

    const [start] = vi.mocked(h.onEventCreate).mock.calls[0];

    assert({
      given: 'the create button tapped at 09:30',
      should: 'start the event on the next hour',
      actual: `${start.getDate()}@${start.getHours()}`,
      expected: '10@10',
    });
  });
});

/**
 * Mirrors CalendarView: `onDateChange` is a plain synchronous setState feeding
 * `currentDate` straight back down, which is what makes echo suppression safe.
 */
function Harness({ events }: { events: CalendarEvent[] }) {
  const [currentDate, setCurrentDate] = useState(new Date(2027, 2, 10));
  return (
    <>
      <button onClick={() => setCurrentDate(new Date(2027, 2, 10))}>relink</button>
      <MobileCalendarView
        events={events}
        tasks={[]}
        handlers={{ ...handlers(), onDateChange: setCurrentDate }}
        showTasks={false}
        onShowTasksChange={vi.fn()}
        currentDate={currentDate}
      />
    </>
  );
}

describe('MobileCalendarView external date sync', () => {
  test('a second link to the day the user has scrolled away from still lands', async () => {
    // The echo guard must suppress only OUR OWN echo. Once scroll-sync has moved
    // selectedDate on, re-selecting the same day from outside is a real request.
    const { container } = render(<Harness events={[eventOn(3), eventOn(21)]} />);

    // jsdom reports every rect as 0, so scroll-sync resolves to the last section.
    const scroller = container.querySelector('.overflow-y-auto');
    await act(async () => {
      fireEvent.scroll(scroller as Element);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });

    assert({
      given: 'the agenda scrolled away from the initially selected day',
      should: 'move the strip selection to the day now at the top',
      // Asserted by value, not by `!== 'Wednesday, March 10'`: with optional
      // chaining a MISSING selection would satisfy the negative form too.
      actual: container
        .querySelector('[aria-current="date"]')
        ?.getAttribute('aria-label'),
      expected: 'Sunday, March 21',
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'relink' }));
    });

    assert({
      given: 'a fresh selection of the same day after drifting away from it',
      should: 'select that day again rather than dismissing it as our own echo',
      actual: container
        .querySelector('[aria-current="date"]')
        ?.getAttribute('aria-label'),
      expected: 'Wednesday, March 10',
    });
  });
});

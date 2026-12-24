import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { PullToRefresh } from '../pull-to-refresh';

const device = { width: 440, touch: true, listeners: new Set<() => void>() };

const turnTo = (width: number) =>
  act(() => {
    device.width = width;
    device.listeners.forEach((listener) => listener());
  });

/** Each touch on its own, as a finger's are: the end reads the distance the move before it left. */
const drag = (element: HTMLElement) => {
  fireEvent.touchStart(element, { touches: [{ clientX: 0, clientY: 0 }] });
  fireEvent.touchMove(element, { touches: [{ clientX: 0, clientY: 400 }] });
};
const pull = async (element: HTMLElement) => {
  drag(element);
  await act(async () => void fireEvent.touchEnd(element));
};

describe('PullToRefresh', () => {
  beforeEach(() => {
    Object.assign(device, { width: 440, touch: true });
    device.listeners.clear();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        if (query.includes('pointer')) return device.touch;
        const max = /max-width: ([\d.]+)px/.exec(query);
        return max !== null && device.width <= Number(max[1]);
      },
      addEventListener: (_: string, listener: () => void) => device.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => device.listeners.delete(listener),
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = () => {
    const onRefresh = vi.fn(async () => {});
    render(
      <PullToRefresh onRefresh={onRefresh}>
        <div data-testid="scroller">
          <textarea aria-label="Text" />
        </div>
      </PullToRefresh>,
    );
    return onRefresh;
  };

  test('given a phone turned to landscape and back, should keep the same field, with its focus, text and cursor', () => {
    show();
    const field = screen.getByLabelText<HTMLTextAreaElement>('Text');
    field.focus();
    fireEvent.change(field, { target: { value: 'unsaved' } });
    field.setSelectionRange(3, 3);

    for (const width of [956, 440]) {
      turnTo(width);
      expect(screen.getByLabelText('Text')).toBe(field);
      expect(document.activeElement).toBe(field);
      expect([field.value, field.selectionStart]).toEqual(['unsaved', 3]);
    }
  });

  test('given a touch screen, should refresh on a pull at a phone width only', async () => {
    const onRefresh = show();

    turnTo(956);
    await pull(screen.getByTestId('scroller'));
    expect(onRefresh).not.toHaveBeenCalled();

    turnTo(440);
    await pull(screen.getByTestId('scroller'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  test('given no touch, or a width above a phone’s, should have no box of its own and leave the child as it was', () => {
    const wrapper = () => screen.getByTestId('scroller').parentElement as HTMLElement;
    const plain = () => [wrapper().style.display, wrapper().className, wrapper().childElementCount, screen.getByTestId('scroller').style.length];
    show();
    expect(wrapper().style.display).toBe('');
    turnTo(956);
    expect(plain()).toEqual(['contents', '', 1, 0]);
    device.touch = false;
    turnTo(440);
    expect(plain()).toEqual(['contents', '', 1, 0]);
  });

  test('given a phone turned during a pull, should end the pull and leave nothing offset, there or back', async () => {
    const onRefresh = show();
    const scroller = screen.getByTestId('scroller');
    drag(scroller);
    expect(scroller.style.transform).not.toBe('');

    turnTo(956);
    expect(scroller.style.transform).toBe('');
    await act(async () => void fireEvent.touchEnd(scroller));
    turnTo(440);
    expect([scroller.style.transform, scroller.style.touchAction]).toEqual(['', '']);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  test('given a phone, should keep the server’s child when it hydrates', async () => {
    const page = (
      <PullToRefresh onRefresh={async () => {}}>
        <div data-testid="scroller" />
      </PullToRefresh>
    );
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = renderToString(page);
    const fromServer = screen.getByTestId('scroller');
    const onRecoverableError = vi.fn();
    const root = await act(async () => hydrateRoot(container, page, { onRecoverableError }));
    expect(screen.getByTestId('scroller')).toBe(fromServer);
    expect(fromServer.parentElement?.style.display).toBe('');
    expect(onRecoverableError).not.toHaveBeenCalled();
    act(() => root.unmount());
    container.remove();
  });
});

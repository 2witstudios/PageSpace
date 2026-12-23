// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wakeOrbs } from '../wake-orbs';

const setUp = ({ reduced = false, decode = () => Promise.resolve() } = {}) => {
  const fetched: string[] = [];
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
  vi.stubGlobal('Image', class { decode = decode; set src(src: string) { fetched.push(src); } });
  document.body.innerHTML = '<div id="root"><p></p><span class="imw-orb" style="--imw-orb-frames: url(/orb.webp)"></span></div>';
  const root = document.getElementById('root')!;
  const orb = root.querySelector<HTMLElement>('.imw-orb')!;
  const stop = wakeOrbs(root);
  const enter = async (relatedTarget: Node | null = document.body) => {
    root.querySelector('p')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget }));
    await new Promise((resolve) => setTimeout(resolve));
  };
  return { fetched, orb, enter, stop };
};

afterEach(() => vi.unstubAllGlobals());

describe('wakeOrbs', () => {
  it('fetches nothing until a pointer enters, then wakes the orb', async () => {
    const { fetched, orb, enter } = setUp();
    expect(fetched).toEqual([]);
    await enter();
    expect(fetched).toEqual(['/orb.webp']);
    expect(orb.dataset.awake).toBe('');
  });

  it('goes back to the still when the frames have played', async () => {
    const { orb, enter } = setUp();
    await enter();
    orb.dispatchEvent(Object.assign(new Event('animationend', { bubbles: true }), { animationName: 'imw-orb-flow' }));
    expect(orb.dataset.awake).toBeUndefined();
  });

  it('ignores a pointer that only moves about inside', async () => {
    const { fetched, orb, enter } = setUp();
    await enter(orb);
    expect(fetched).toEqual([]);
  });

  it('stays still for reduced motion, for frames that fail, and once stopped', async () => {
    const reduced = setUp({ reduced: true });
    await reduced.enter();
    expect(reduced.fetched).toEqual([]);
    const failing = setUp({ decode: () => Promise.reject(new Error('gone')) });
    await failing.enter();
    expect(failing.orb.dataset.awake).toBeUndefined();
    const stopped = setUp();
    stopped.stop();
    await stopped.enter();
    expect(stopped.orb.dataset.awake).toBeUndefined();
  });
});

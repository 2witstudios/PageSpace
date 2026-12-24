// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { runPersonChange } from '@/lib/auth/session-end';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { useTypedTextWarning, useUnsavedPagesWarning } from './use-unsaved-warning';

const asksBeforeClosing = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const store = () => useDocumentManagerStore.getState();
const type = () => {
  store().upsertDocument('p1', 'old', 'html');
  store().updateDocument('p1', { content: 'new', isDirty: true });
};

beforeEach(() => store().clearAllDocuments());
afterEach(() => {
  cleanup();
  delete (window as { electron?: unknown }).electron;
});

describe('useUnsavedPagesWarning', () => {
  it('asks only while a page holds text the server does not have', () => {
    renderHook(() => useUnsavedPagesWarning());
    store().upsertDocument('p1', 'old', 'html');
    expect(asksBeforeClosing()).toBe(false);
    type();
    expect(asksBeforeClosing()).toBe(true);
    store().markAsSaved('p1');
    expect(asksBeforeClosing()).toBe(false);
  });

  it('never asks in the desktop app, which would not close and not say why', () => {
    (window as { electron?: unknown }).electron = { isDesktop: true };
    renderHook(() => useUnsavedPagesWarning());
    type();
    expect(asksBeforeClosing()).toBe(false);
  });
});

it('does not hold up the reload for someone else who signed in', () => {
  renderHook(() => useTypedTextWarning(true));
  expect(asksBeforeClosing()).toBe(true);
  runPersonChange();
  expect(asksBeforeClosing()).toBe(false);
});

it('useTypedTextWarning asks while something is typed, and no longer once it is not', () => {
  const { rerender } = renderHook(({ isTyped }) => useTypedTextWarning(isTyped), { initialProps: { isTyped: false } });
  expect(asksBeforeClosing()).toBe(false);
  rerender({ isTyped: true });
  expect(asksBeforeClosing()).toBe(true);
  rerender({ isTyped: false });
  expect(asksBeforeClosing()).toBe(false);
});

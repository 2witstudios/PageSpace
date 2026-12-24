import { useLayoutEffect, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TreePage } from '@/hooks/usePageTree';
import ImageViewer from '../ImageViewer';

const imagePage = (id: string, title = id) => ({ id, title }) as TreePage;

/** Loads the image as soon as it is in the document, before any effect of the viewer's runs. */
function LoadsAtOnce({ title, children }: { title: string; children: ReactNode }) {
  useLayoutEffect(() => {
    fireEvent.load(screen.getByAltText(title));
  }, [title]);
  return children;
}

describe('ImageViewer', () => {
  it('should show an image that loads as it is inserted', () => {
    render(<LoadsAtOnce title="Fast"><ImageViewer page={imagePage('Fast')} /></LoadsAtOnce>);
    expect(screen.getByAltText('Fast')).toBeVisible();
  });

  it('should hide the next page’s image until it loads', () => {
    const { rerender } = render(<ImageViewer page={imagePage('One')} />);
    expect(screen.getByAltText('One')).not.toBeVisible();
    fireEvent.load(screen.getByAltText('One'));
    expect(screen.getByAltText('One')).toBeVisible();

    rerender(<ImageViewer page={imagePage('Two')} />);
    expect(screen.getByAltText('Two')).not.toBeVisible();
    fireEvent.load(screen.getByAltText('Two'));
    expect(screen.getByAltText('Two')).toBeVisible();
  });

  it('should keep a loaded image shown when its page is renamed', () => {
    const { rerender } = render(<ImageViewer page={imagePage('one', 'Before')} />);
    fireEvent.load(screen.getByAltText('Before'));
    rerender(<ImageViewer page={imagePage('one', 'After')} />);
    expect(screen.getByAltText('After')).toBeVisible();
  });

  it('should not carry one page’s failure over to the next', () => {
    const { rerender } = render(<ImageViewer page={imagePage('Broken')} />);
    fireEvent.error(screen.getByAltText('Broken'));
    expect(screen.getByText('Error: Failed to load image')).toBeInTheDocument();
    rerender(<ImageViewer page={imagePage('Good')} />);
    fireEvent.load(screen.getByAltText('Good'));
    expect(screen.getByAltText('Good')).toBeVisible();
  });
});

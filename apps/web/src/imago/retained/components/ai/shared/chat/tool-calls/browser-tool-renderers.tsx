import React from 'react';
import { ExternalLink, Globe } from 'lucide-react';
import { maskSecretsInText } from '@/lib/ai/tools/mask-secrets';
import type { ToolRenderer } from './registry';
import { RichContentRenderer } from './RichContentRenderer';
import { webUrl } from './CommandResultRenderer';
import { toolImage } from './ToolImage';

interface BrowserPage {
  tabId?: string;
  url?: string;
  title?: string;
}

/** A form field in a page snapshot: `- textbox "Password" [ref=e5]: the value`. */
const FIELD_LINE_RE = /^(\s*)- (["']?)(?:textbox|searchbox|combobox|spinbutton)\b(?:\s+(?:"(?:[^"\\]|\\.)*"|\/(?:[^/\\]|\\.)*\/))?(?:\s+\[[^\]]*\])*\2(:?)/;

/**
 * A snapshot holds what every field on the page contains, passwords included,
 * and does not say which field is one. So no field shows its value.
 */
export function hideFieldValues(snapshot: string): string {
  let fieldIndent = -1;
  return snapshot.split('\n').map((line) => {
    const indent = line.length - line.trimStart().length;
    if (indent <= fieldIndent) fieldIndent = -1;
    const field = FIELD_LINE_RE.exec(line);
    if (field) {
      fieldIndent = indent;
      const hasValue = field[3] === ':' && line.slice(field[0].length).trim() !== '';
      return hasValue ? `${field[0]} [hidden]` : line;
    }
    // A field with a placeholder lists its value on a line below it.
    return fieldIndent === -1 ? line : line.replace(/^(\s*- text:).*$/, '$1 [hidden]');
  }).join('\n');
}

function PageRow({ page, note }: { page: BrowserPage; note?: string }) {
  const url = webUrl(page.url);
  const shownUrl = url && maskSecretsInText(url);
  return (
    <div className="px-3 py-2 text-sm">
      <div className="flex items-center gap-2">
        <span className="truncate font-medium">{maskSecretsInText(page.title || page.url || 'Untitled page')}</span>
        {note && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{note}</span>}
      </div>
      {shownUrl && shownUrl !== url && <span className="block truncate text-xs text-muted-foreground">{shownUrl}</span>}
      {url && shownUrl === url && (
        <a href={url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-xs text-primary hover:underline">
          <span className="truncate">{url}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </a>
      )}
    </div>
  );
}

function BrowserCard({ action, children }: { action: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="flex items-center gap-2 border-b bg-muted/30 px-3 py-2 text-sm font-medium">
        <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 break-words">{action}</span>
      </div>
      <div className="divide-y">{children}</div>
    </div>
  );
}

const pageOf = (output: Record<string, unknown>): BrowserPage | null =>
  typeof output.page === 'object' && output.page !== null ? (output.page as BrowserPage) : null;

/** A card for an action that ends on a page; null (the generic card, with its error) when it did not. */
const onPage = (describe: (input: Record<string, unknown>) => string): ToolRenderer => function BrowserAction({ parsedInput, parsedOutput }) {
  const page = pageOf(parsedOutput);
  if (parsedOutput.success !== true || !page) return null;
  return <BrowserCard action={describe(parsedInput ?? {})}><PageRow page={page} /></BrowserCard>;
};

const TAB_ACTIONS: Record<string, string> = { open: 'Opened a tab', select: 'Switched tab', close: 'Closed a tab' };

/** The agent browser's tools (createBrowserTools). `browser_login` has its own card. */
export const browserToolRenderers: Record<string, ToolRenderer> = {
  browser_navigate: onPage(() => 'Opened a page'),
  browser_click: onPage(({ ref }) => `Clicked ${typeof ref === 'string' ? maskSecretsInText(ref) : 'an element'}`),
  browser_type: onPage(({ ref, submit }) => `Typed into ${typeof ref === 'string' ? maskSecretsInText(ref) : 'a field'}${submit === true ? ' and pressed Enter' : ''}. The text is hidden, because it can be a password.`),

  browser_read: ({ parsedOutput }) => {
    if (parsedOutput.success !== true || typeof parsedOutput.snapshot !== 'string') return null;
    const page = pageOf(parsedOutput);
    return (
      <>
        {page && <BrowserCard action="Read a page"><PageRow page={page} /></BrowserCard>}
        <RichContentRenderer title={parsedOutput.truncated === true ? 'Page content (cut short)' : 'Page content'} content={maskSecretsInText(hideFieldValues(parsedOutput.snapshot))} plainText />
      </>
    );
  },

  browser_screenshot: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const page = pageOf(parsedOutput);
    const image = toolImage(parsedOutput.imageBase64, parsedOutput.mediaType, `Screenshot of ${maskSecretsInText(page?.title || 'the page')}`);
    return (
      <BrowserCard action="Took a screenshot">
        {page && <PageRow page={page} />}
        {image
          ? <div className="p-3">{image}</div>
          : <p className="px-3 py-2 text-xs text-muted-foreground">The image was not kept.</p>}
      </BrowserCard>
    );
  },

  browser_tabs: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true || !Array.isArray(parsedOutput.tabs)) return null;
    const tabs = parsedOutput.tabs as BrowserPage[];
    return (
      <BrowserCard action={TAB_ACTIONS[String(parsedInput?.action)] ?? 'Open tabs'}>
        {tabs.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No tabs are open.</p>}
        {tabs.map((tab, i) => <PageRow key={tab.tabId ?? i} page={tab} note={tab.tabId === parsedOutput.activeTabId ? 'current' : undefined} />)}
      </BrowserCard>
    );
  },
};

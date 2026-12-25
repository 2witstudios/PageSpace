import React from 'react';
import { ExternalLink, Terminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { maskSecrets, maskSecretsInOutput } from '@/lib/ai/tools/mask-secrets';
import { ToolDetails } from './ToolDetails';
import { asksForSecretFile, hideSecretFilesInPatch } from './secret-patch';

type Fields = Record<string, unknown>;

/** A git or gh tool's result: the shape a command run has, or its refusal. */
export function isCommandResult(toolName: string, output: Fields): boolean {
  return /^(git|gh)_/.test(toolName) && typeof output.success === 'boolean';
}

const text = (value: unknown): string | undefined => {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
};

const firstText = (row: Fields, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = text(row[key]);
    if (value !== undefined) return value;
  }
  return undefined;
};

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only a web address becomes a link. */
export const webUrl = (value: unknown): string | undefined =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : undefined;

const TITLE_KEYS = ['title', 'displayTitle', 'nameWithOwner', 'fullName', 'name', 'context', 'path'];
const STATE_KEYS = ['conclusion', 'state', 'status', 'visibility'];

/** What the GitHub API answered, when it is a list of things that have a title. */
function parseItems(stdout: string): Fields[] | null {
  const parsed = parseJson(stdout);
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  return parsed.every((item): item is Fields => isFields(item) && firstText(item, TITLE_KEYS) !== undefined) ? parsed : null;
}

function parseJson(stdout: string): unknown {
  if (!/^\s*[[{]/.test(stdout)) return undefined;
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function ItemList({ items }: { items: Fields[] }) {
  return (
    <ul className="max-h-[400px] divide-y overflow-auto text-sm">
      {items.map((item, i) => {
        const url = webUrl(item.url) ?? webUrl(item.html_url) ?? webUrl(item.detailsUrl);
        const number = text(item.number);
        const state = firstText(item, STATE_KEYS);
        const about = text(item.description);
        const label = `${number ? `#${number} ` : ''}${firstText(item, TITLE_KEYS)}`;
        return (
          <li key={i} className="px-3 py-1.5">
            <div className="flex items-center gap-2">
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1 text-primary hover:underline">
                  <span className="truncate">{label}</span>
                  <ExternalLink className="h-3 w-3 shrink-0" />
                </a>
              ) : <span className="truncate">{label}</span>}
              {state && <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{state.toLowerCase().replace(/_/g, ' ')}</span>}
            </div>
            {about && <p className="truncate text-xs text-muted-foreground">{about}</p>}
          </li>
        );
      })}
    </ul>
  );
}

const isPatch = (stdout: string): boolean => /^diff --(git|cc|combined) /m.test(stdout);

/** What was printed, with secrets hidden. JSON is masked value by value, so it still reads as JSON. */
function printable(stdout: string): string {
  if (isPatch(stdout)) return maskSecretsInOutput(hideSecretFilesInPatch(stdout));
  const parsed = parseJson(stdout);
  return parsed === undefined ? maskSecretsInOutput(stdout) : JSON.stringify(maskSecrets(parsed, '', maskSecretsInOutput));
}

const patchLineClass = (line: string, inHunk: boolean): string | undefined => {
  if (line.startsWith('diff --')) return 'mt-2 bg-muted font-semibold';
  if (line.startsWith('@@')) return 'text-blue-700 dark:text-blue-300';
  if (!inHunk) return 'text-muted-foreground';
  if (line.startsWith('+')) return 'bg-green-100 text-green-900 dark:bg-green-900/40 dark:text-green-200';
  if (line.startsWith('-')) return 'bg-red-100 text-red-900 dark:bg-red-900/40 dark:text-red-200';
  return undefined;
};

/** Rows drawn before the rest is only counted: a patch can be tens of thousands of lines. */
const MAX_PATCH_LINES = 2000;

/** A unified diff, coloured line by line. */
function Patch({ patch }: { patch: string }) {
  const lines = patch.replace(/\n$/, '').split('\n');
  // Before a file's first @@ come its headers, where --- and +++ are not changes.
  let inHunk = false;
  const rows = lines.slice(0, MAX_PATCH_LINES).map((line) => {
    if (line.startsWith('diff --')) inHunk = false;
    else if (line.startsWith('@@')) inHunk = true;
    return { line, className: patchLineClass(line, inHunk) };
  });
  const hidden = lines.length - rows.length;
  return (
    <div className="max-h-[400px] overflow-auto py-1">
      <div className="min-w-max font-mono text-xs leading-5">
        {rows.map(({ line, className }, i) => (
          <div key={i} className={cn('whitespace-pre px-3', className)}>{line === '' ? ' ' : line}</div>
        ))}
      </div>
      {hidden > 0 && <p className="px-3 py-1 text-xs text-muted-foreground">{hidden} more lines not shown</p>}
    </div>
  );
}

function Output({ stdout }: { stdout: string }) {
  if (isPatch(stdout)) return <Patch patch={stdout} />;
  const items = parseItems(stdout);
  if (items) return <ItemList items={items} />;
  const parsed = parseJson(stdout);
  if (Array.isArray(parsed) && parsed.length === 0) return <p className="px-3 py-2 text-xs text-muted-foreground">Nothing found.</p>;
  return (
    <pre className="max-h-[400px] overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs">
      {parsed === undefined ? stdout.replace(/\n+$/, '') : JSON.stringify(parsed, null, 2)}
    </pre>
  );
}

interface CommandResultRendererProps {
  toolName: string;
  input: Fields | null;
  output: Fields;
}

/** What a git or gh tool was asked to do, and what came back. */
export const CommandResultRenderer: React.FC<CommandResultRendererProps> = ({ toolName, input, output }) => {
  const exitCode = typeof output.exitCode === 'number' ? output.exitCode : 0;
  const failed = output.success === false || exitCode !== 0;
  const stdout = text(output.stdout)?.trim() ? (output.stdout as string) : '';
  const isHidden = stdout !== '' && !isPatch(stdout) && asksForSecretFile(toolName, input);
  // git reports progress on stderr, so it is part of the answer even on success.
  const said = maskSecretsInOutput([text(output.stderr), text(output.error)].filter(Boolean).join('\n').trim());
  return (
    <>
      <ToolDetails title="Input" values={input} hide={['environmentId']} />
      <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
        <div className="flex items-center gap-2 border-b bg-muted/30 px-3 py-2">
          <Terminal className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="font-mono text-sm font-medium">{toolName.replace(/_/g, ' ')}</span>
          {failed && (
            <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-xs text-red-700 dark:text-red-400">
              {exitCode !== 0 ? `Exit code ${exitCode}` : 'Failed'}
            </span>
          )}
        </div>
        {isHidden && <p className="px-3 py-2 text-xs text-muted-foreground">This file can hold secrets, so its content is not shown here.</p>}
        {stdout !== '' && !isHidden && <Output stdout={printable(stdout)} />}
        {said !== '' && (
          <pre className={cn('max-h-[200px] overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs', failed ? 'text-red-700 dark:text-red-400' : 'text-muted-foreground')}>
            {said}
          </pre>
        )}
        {stdout === '' && said === '' && <p className="px-3 py-2 text-xs text-muted-foreground">It printed nothing.</p>}
        {output.truncated === true && <p className="border-t px-3 py-1 text-xs text-muted-foreground">The output was cut short.</p>}
      </div>
    </>
  );
};

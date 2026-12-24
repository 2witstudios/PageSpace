/**
 * Pure argv builders for the two gh subcommands that need a clone: `gh pr create`
 * (reads the current branch) and `gh pr checkout` (changes it). The other gh
 * tools call the GitHub API (../../api). Branch-tested in `__tests__`.
 */
import { csvFlag, optArg, optFlag } from '../arg-builders';

export interface PrCreateArgsInput {
  title: string;
  body: string;
  base?: string;
  head?: string;
  draft?: boolean;
  labels?: string[];
}

export function buildPrCreateArgs({ title, body, base, head, draft, labels }: PrCreateArgsInput): string[] {
  return [
    'pr', 'create',
    '--title', title,
    '--body', body,
    ...optArg('--base', base),
    ...optArg('--head', head),
    ...optFlag('--draft', draft),
    ...csvFlag('--label', labels),
  ];
}

export function buildPrCheckoutArgs(number: number): string[] {
  return ['pr', 'checkout', String(number)];
}

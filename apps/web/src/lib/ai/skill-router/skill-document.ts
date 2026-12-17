/**
 * What the router knows about a skill: its name, its description and 3-5
 * example user requests. Stage A embeds this text, and the reranker reads it.
 * Never the body: the body is what gets injected once a skill is chosen.
 */

import { createHash } from 'node:crypto';
import { clipDescription } from '@pagespace/lib/commands/command-core';

export interface SkillDocument {
  readonly trigger: string;
  readonly description: string;
  readonly examples: readonly string[];
}

const DESCRIPTION_LIMIT = 1024;
const EXAMPLE_LIMIT = 200;
const MAX_EXAMPLES = 5;

export function skillDocumentText({ trigger, description, examples }: SkillDocument): string {
  const lines = [`${trigger}: ${clipDescription(description, DESCRIPTION_LIMIT)}`];
  const listed = examples.slice(0, MAX_EXAMPLES).map((e) => clipDescription(e, EXAMPLE_LIMIT)).filter(Boolean);
  if (listed.length) lines.push('Example requests:', ...listed.map((e) => `- ${e}`));
  return lines.join('\n');
}

/** Cache key for a document's vector: the embedding model + a hash of the exact text. */
export function skillDocumentKey(model: string, document: SkillDocument): string {
  return `${model}:${createHash('sha256').update(skillDocumentText(document)).digest('hex')}`;
}

/**
 * What the router knows about a skill: its name and its description. Stage A
 * embeds this text, and the reranker reads it. Never the body: the body is what
 * gets injected once a skill is chosen. No example requests: in the bake-off,
 * examples lowered set F1.
 */

import { createHash } from 'node:crypto';
import { clipDescription } from '@pagespace/lib/commands/command-core';

export interface SkillDocument {
  readonly trigger: string;
  readonly description: string;
}

const DESCRIPTION_LIMIT = 1024;

export function skillDocumentText({ trigger, description }: SkillDocument): string {
  return `${trigger}: ${clipDescription(description, DESCRIPTION_LIMIT)}`;
}

/** Cache key for a document's vector: the embedding model + a hash of the exact text. */
export function skillDocumentKey(model: string, document: SkillDocument): string {
  return `${model}:${createHash('sha256').update(skillDocumentText(document)).digest('hex')}`;
}

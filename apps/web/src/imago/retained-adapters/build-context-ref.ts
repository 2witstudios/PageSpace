import { imagoHref } from '@/imago/retained-adapters/navigation';
import { contextRefFor, type ContextRef } from '@/imago/ui/chat/chat-context/context-ref';
import { stageFor } from '@/imago/ui/frame/stage/stage';

export const buildContextRef = (href: string): ContextRef => contextRefFor(stageFor(imagoHref(href)));

export type { ContextRef };

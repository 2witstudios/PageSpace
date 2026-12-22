import { imagoHref } from '@/retained-adapters/navigation';
import { contextRefFor, type ContextRef } from '@/ui/chat/chat-context/context-ref';
import { stageFor } from '@/ui/frame/stage/stage';

export const buildContextRef = (href: string): ContextRef => contextRefFor(stageFor(imagoHref(href)));

export type { ContextRef };

import React from 'react';
import {
  File,
  FileCheck2,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  BotMessageSquare,
  MessagesSquare,
  SquareCheckBig,
  SquareTerminal,
} from 'lucide-react';
import { PageType } from '@pagespace/lib/utils/enums';
import { getPageTypeIconName } from '@pagespace/lib/content/page-types.config';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';

interface PageTypeIconProps {
  type: PageType;
  className?: string;
  isTaskLinked?: boolean;
  /** The page's id: an agent page is drawn as the agent's orb (Imago maintained edit). */
  pageId?: string;
}

const iconMap = {
  Folder,
  FileText,
  FileCheck2,
  FileCode,
  FileImage,
  FileSpreadsheet,
  File,
  MessagesSquare,
  BotMessageSquare,
  SquareTerminal,
  SquareCheckBig,
} as const;

export function PageTypeIcon({ type, className, isTaskLinked, pageId }: PageTypeIconProps) {
  if (type === 'AI_CHAT' && pageId !== undefined) return <AgentOrb agentId={pageId} size="glyph" className={className} />;
  const iconName = getPageTypeIconName(type);

  if (type === 'DOCUMENT' && isTaskLinked) {
    return <FileCheck2 className={className} />;
  }

  const Icon = iconMap[iconName as keyof typeof iconMap] || FileText;

  return <Icon className={className} />;
}

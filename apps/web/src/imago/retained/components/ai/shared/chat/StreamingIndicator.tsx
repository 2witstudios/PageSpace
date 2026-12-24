/**
 * StreamingIndicator - Shows "Thinking..." state during AI response generation
 * Used by both Agent engine and Global Assistant engine
 */

import React from 'react';
import { Loader2 } from 'lucide-react';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { useThreadAgentId } from '@/imago/ui/metal/imago-thread';

interface StreamingIndicatorProps {
  /** Custom message to show instead of "Thinking..." */
  message?: string;
  /** Optional className for styling */
  className?: string;
}

/**
 * Streaming indicator shown while AI is generating a response
 */
export const StreamingIndicator: React.FC<StreamingIndicatorProps> = ({
  message = 'Thinking...',
  className,
}) => {
  const agentId = useThreadAgentId();
  return (
    <div
      data-testid="streaming-indicator"
      className={`mb-4 mr-8 ${className || ''}`}
      style={{ contain: 'layout style paint' }}
    >
      <div className="flex items-center space-x-2 text-gray-500">
        {/* An agent thinks as its orb; a chat with no agent page keeps the spinner (Imago maintained edit). */}
        {agentId !== null ? <AgentOrb agentId={agentId} size="glyph" live phase="thinking" /> : <Loader2 className="h-4 w-4 animate-spin" style={{ willChange: 'transform' }} />}
        <span>{message}</span>
      </div>
    </div>
  );
};

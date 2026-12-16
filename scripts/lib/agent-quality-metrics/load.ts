/**
 * Turn saved JSON transcripts into `Transcript`s. Two shapes are accepted:
 * this tool's own `Transcript` (written by `--save-transcripts`), and the
 * audit dump shape (`conversations.read` output plus an `_agent` summary),
 * so the audit's 556-conversation baseline can be re-measured as-is.
 */
import type { Transcript, TranscriptMessage } from './metrics';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const str = (value: unknown, fallback: string): string => (typeof value === 'string' && value.length > 0 ? value : fallback);

function messagesOf(value: unknown): TranscriptMessage[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((m) => ({
    id: str(m.id, ''),
    role: m.role === 'assistant' || m.role === 'system' ? m.role : 'user',
    parts: Array.isArray(m.parts) ? (m.parts.filter(isRecord) as unknown as TranscriptMessage['parts']) : [],
    createdAt: typeof m.createdAt === 'string' ? m.createdAt : undefined,
  }));
}

function lastActivity(messages: TranscriptMessage[]): string | undefined {
  return messages.map((m) => m.createdAt).filter((d): d is string => Boolean(d)).sort().at(-1);
}

/** Pure: one parsed JSON file → a Transcript, or null when it is neither shape. */
export function fromAuditFile(fallbackId: string, json: unknown): Transcript | null {
  if (!isRecord(json) || !Array.isArray(json.messages)) return null;
  const messages = messagesOf(json.messages);

  if (json.source === 'page' || json.source === 'global') {
    return {
      id: str(json.id, fallbackId),
      source: json.source,
      agentId: typeof json.agentId === 'string' ? json.agentId : null,
      agentTitle: str(json.agentTitle, 'Unknown agent'),
      model: str(json.model, 'unknown'),
      driveName: typeof json.driveName === 'string' ? json.driveName : null,
      enabledTools: Array.isArray(json.enabledTools) ? json.enabledTools.filter((t): t is string => typeof t === 'string') : [],
      messages,
      updatedAt: typeof json.updatedAt === 'string' ? json.updatedAt : lastActivity(messages),
    };
  }

  const agent = isRecord(json._agent) ? json._agent : {};
  return {
    id: str(json.conversationId, fallbackId),
    source: 'page',
    agentId: typeof agent.id === 'string' ? agent.id : null,
    agentTitle: str(agent.title, 'Unknown agent'),
    model: str(agent.aiModel, 'unknown'),
    driveName: typeof agent.driveName === 'string' ? agent.driveName : null,
    enabledTools: Array.isArray(agent.enabledTools) ? agent.enabledTools.filter((t): t is string => typeof t === 'string') : [],
    messages,
    updatedAt: lastActivity(messages),
  };
}

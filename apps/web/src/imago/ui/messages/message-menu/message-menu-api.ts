// The read marks a channel or DM row's menu sets, through imago's API client, on the routes
// apps/web already answers. Access is decided there.

import type { ApiClient } from '@/imago/api/client';

const segment = encodeURIComponent;

/** Moves the viewer's read watermark on a channel to now. */
export const markChannelRead = async (client: ApiClient, pageId: string): Promise<void> => {
  await client.apiFetch(`/api/channels/${segment(pageId)}/read`, { method: 'POST', json: {} });
};

/** Marks a DM conversation read for the viewer. */
export const markDmRead = async (client: ApiClient, conversationId: string): Promise<void> => {
  await client.apiFetch(`/api/messages/${segment(conversationId)}`, { method: 'PATCH', json: {} });
};

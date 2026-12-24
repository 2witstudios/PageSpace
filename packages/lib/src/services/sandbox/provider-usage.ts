/**
 * provider-usage — reads the compute usage the Sprites platform recorded for our organization
 * (`GET /v1/usage`, docs.fly.io/sprites/api/usage), one figure per machine.
 *
 * Uses the same organization token as every other Sprites call. Whether a given token may read usage
 * is the platform's decision, so a 401/403 is an ordinary answer here (`refused`), not an exception.
 */

import { z } from 'zod';
import { resolveSpritesToken } from './sandbox-client/sprites';
import { resolveSpritesApiBaseUrl } from './preview/ports-watch';

export const PROVIDER_USAGE_TIMEOUT_MS = 30_000;

/** The API version this response shape belongs to; pinned so a new default cannot change it under us. */
const SPRITES_API_VERSION = '2026-01-09';

export interface ProviderUsageConfig {
  token: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

/** Null when no Sprites token is set: code execution is off here, so there is no usage to read. */
export function resolveProviderUsageConfig(): ProviderUsageConfig | null {
  const token = resolveSpritesToken().trim();
  return token ? { token, baseUrl: resolveSpritesApiBaseUrl() } : null;
}

export interface UsageWindow {
  /** Inclusive. */
  start: Date;
  /** Exclusive. */
  end: Date;
}

export interface MachineUsage {
  /** The Sprite's name, as `sandboxId` stores it. */
  machine: string;
  cpuSeconds: number;
  memoryByteSeconds: number;
}

export type ProviderUsageResult =
  | { outcome: 'ok'; partial: boolean; machines: MachineUsage[] }
  /** The token is not allowed to read usage. */
  | { outcome: 'refused'; status: number }
  /** No usable answer: a network failure, any other status, a body we do not recognise, or an incomplete record with nothing in it. */
  | { outcome: 'unavailable'; status: number | null };

const usageResponse = z.object({
  partial: z.boolean(),
  usage: z.array(
    z.object({
      sprite_ref: z.string().min(1),
      cpu_time_sec: z.number().finite().nonnegative(),
      reserved_memory_byte_sec: z.number().finite().nonnegative(),
    }),
  ),
});

/** `default/demo` → `demo`. A Sprite name is one DNS label, so it never holds a slash itself. */
const machineName = (spriteRef: string): string => spriteRef.slice(spriteRef.lastIndexOf('/') + 1);

/** Never throws, and never returns the platform's error text: only its status. */
export async function fetchProviderUsage(
  { token, baseUrl, fetchImpl = fetch }: ProviderUsageConfig,
  { start, end }: UsageWindow,
): Promise<ProviderUsageResult> {
  let status: number | null = null;
  try {
    const url = new URL('/v1/usage', baseUrl);
    url.searchParams.set('start', start.toISOString());
    url.searchParams.set('end', end.toISOString());
    url.searchParams.set('group_by', 'sprite');
    const response = await fetchImpl(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Sprites-Api-Version': SPRITES_API_VERSION,
      },
      signal: AbortSignal.timeout(PROVIDER_USAGE_TIMEOUT_MS),
    });
    status = response.status;
    if (status === 401 || status === 403) return { outcome: 'refused', status };
    if (!response.ok) return { outcome: 'unavailable', status };

    const body = usageResponse.parse(await response.json());
    // Incomplete and empty says nothing about the window; reading it as zero usage would.
    if (body.partial && body.usage.length === 0) return { outcome: 'unavailable', status };
    const byMachine = new Map<string, MachineUsage>();
    for (const bucket of body.usage) {
      const machine = machineName(bucket.sprite_ref);
      const total = byMachine.get(machine) ?? { machine, cpuSeconds: 0, memoryByteSeconds: 0 };
      total.cpuSeconds += bucket.cpu_time_sec;
      total.memoryByteSeconds += bucket.reserved_memory_byte_sec;
      byMachine.set(machine, total);
    }
    return { outcome: 'ok', partial: body.partial, machines: [...byMachine.values()] };
  } catch {
    return { outcome: 'unavailable', status };
  }
}

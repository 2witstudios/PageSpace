'use client';

import { useMemo, useState } from 'react';
import useSWR from 'swr';
import { toast } from 'sonner';
import { Switch } from '@/imago/retained/components/ui/switch';
import { Input } from '@/imago/retained/components/ui/input';
import { Button } from '@/imago/retained/components/ui/button';
import { fetchWithAuth, patch, put } from '@/imago/retained/lib/auth/auth-fetch';
import { SettingsGroup, SettingsRow, SettingsSection } from '@/imago/ui/settings/settings-screen/settings-screen';

export interface AgentMessagePreferencesView {
  agentMessagesEnabled: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  dailyCap: number;
}

export interface AgentMessageSettingsView {
  preferences: AgentMessagePreferencesView;
  timezone: string | null;
  timezoneSource: 'browser' | 'manual' | null;
}

const SETTINGS_URL = '/api/settings/agent-messages';
const CAP_MIN = 1;
const CAP_MAX = 20;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

const isSettingsView = (value: unknown): value is AgentMessageSettingsView =>
  typeof value === 'object' &&
  value !== null &&
  'preferences' in value &&
  typeof (value as { preferences: unknown }).preferences === 'object' &&
  (value as { preferences: unknown }).preferences !== null &&
  'agentMessagesEnabled' in (value as { preferences: object }).preferences;

const fetcher = async (url: string): Promise<unknown> => {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  return response.json();
};

/** The browser's IANA timezone, or null when Intl cannot say. */
export function browserTimezone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length > 0 ? zone : null;
  } catch {
    return null;
  }
}

function timezoneOptions(current: string | null): string[] {
  let zones: string[] = [];
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    zones = supported ? supported('timeZone') : [];
  } catch {
    zones = [];
  }
  const all = new Set(['UTC', ...zones]);
  if (current) all.add(current);
  const detected = browserTimezone();
  if (detected) all.add(detected);
  return [...all].sort();
}

const formatZone = (zone: string): string => zone.replace(/_/g, ' ');

/**
 * Account › Notifications › Agent messages (SLP-2.4), in Imago's settings grammar. Agents can
 * message their owner on their own (notify_user); the message always lands in the agent's chat,
 * and these rows decide when a notification is raised about it. Same route as classic's card.
 */
export function AgentMessagesSection() {
  const { data, mutate, error } = useSWR<unknown>(SETTINGS_URL, fetcher);
  const settings = isSettingsView(data) ? data : null;
  const [saving, setSaving] = useState<string | null>(null);
  const [capDraft, setCapDraft] = useState<string | null>(null);
  const zones = useMemo(() => timezoneOptions(settings?.timezone ?? null), [settings?.timezone]);
  const detected = browserTimezone();

  const save = async (field: string, body: Partial<AgentMessagePreferencesView>, success: string) => {
    if (!settings) return;
    setSaving(field);
    const optimistic: AgentMessageSettingsView = { ...settings, preferences: { ...settings.preferences, ...body } };
    try {
      await mutate(
        async () => (await patch<AgentMessageSettingsView>(SETTINGS_URL, body)) ?? optimistic,
        { optimisticData: optimistic, rollbackOnError: true, revalidate: false },
      );
      toast.success(success);
    } catch (saveError) {
      toast.error('Could not save your agent message settings');
      console.error('Error saving agent message settings:', saveError);
    } finally {
      setSaving(null);
    }
  };

  const saveTimezone = async (timezone: string, mode: 'manual' | 'browser') => {
    if (!settings) return;
    setSaving('timezone');
    try {
      await put('/api/settings/timezone', { timezone, mode });
      await mutate({ ...settings, timezone, timezoneSource: mode }, { revalidate: false });
      toast.success(mode === 'browser' ? 'Following your browser’s timezone' : 'Timezone updated');
    } catch (saveError) {
      toast.error('Could not save your timezone');
      console.error('Error saving timezone:', saveError);
    } finally {
      setSaving(null);
    }
  };

  const commitCap = () => {
    if (!settings || capDraft === null) return;
    const value = Number(capDraft);
    setCapDraft(null);
    if (!Number.isInteger(value) || value < CAP_MIN || value > CAP_MAX) {
      toast.error(`Choose a daily limit from ${CAP_MIN} to ${CAP_MAX}`);
      return;
    }
    if (value === settings.preferences.dailyCap) return;
    void save('dailyCap', { dailyCap: value }, `Up to ${value} agent message${value === 1 ? '' : 's'} a day`);
  };

  const commitClock = (field: 'quietHoursStart' | 'quietHoursEnd', value: string) => {
    if (!settings || !CLOCK.test(value) || value === settings.preferences[field]) return;
    void save(field, { [field]: value }, 'Quiet hours updated');
  };

  const description = 'Agents can message you on their own: a check-in, a reminder, or work they finished. The message always lands in the agent’s chat; these choose when you are notified.';

  if (!settings) {
    return (
      <SettingsSection title="Agent messages" description={description}>
        <SettingsGroup>
          <SettingsRow label={error ? 'Could not load your agent message settings' : 'Loading…'} hint={error ? 'Refresh the page to try again.' : undefined} />
        </SettingsGroup>
      </SettingsSection>
    );
  }

  const { preferences } = settings;
  const off = !preferences.agentMessagesEnabled;
  const zoneLabel = settings.timezone ? formatZone(settings.timezone) : 'UTC (not set yet)';
  const zoneHint = !settings.timezone
    ? 'Saved the next time you open PageSpace.'
    : settings.timezoneSource === 'manual'
      ? 'Set by you. Quiet hours and the daily limit follow it.'
      : 'Detected from your browser. Quiet hours and the daily limit follow it.';

  return (
    <SettingsSection title="Agent messages" description={description}>
      <SettingsGroup>
        <SettingsRow label="Notify me when an agent messages me" hint="Bell, pop-up, phone push and email. Off still keeps the message in its chat.">
          <Switch
            aria-label="Notify me when an agent messages me"
            checked={preferences.agentMessagesEnabled}
            disabled={saving === 'agentMessagesEnabled'}
            onCheckedChange={(checked) =>
              void save('agentMessagesEnabled', { agentMessagesEnabled: checked }, checked ? 'Agent messages turned on' : 'Agent messages turned off')
            }
          />
        </SettingsRow>
        <SettingsRow label="Quiet hours" hint={`No pop-ups or pushes at night; you are notified when they end. In ${zoneLabel}.`}>
          <Input
            type="time"
            aria-label="Quiet hours from"
            className="w-28"
            defaultValue={preferences.quietHoursStart}
            key={`start-${preferences.quietHoursStart}`}
            disabled={off || !preferences.quietHoursEnabled}
            onBlur={(event) => commitClock('quietHoursStart', event.currentTarget.value)}
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="time"
            aria-label="Quiet hours until"
            className="w-28"
            defaultValue={preferences.quietHoursEnd}
            key={`end-${preferences.quietHoursEnd}`}
            disabled={off || !preferences.quietHoursEnabled}
            onBlur={(event) => commitClock('quietHoursEnd', event.currentTarget.value)}
          />
          <Switch
            aria-label="Quiet hours"
            checked={preferences.quietHoursEnabled}
            disabled={off || saving === 'quietHoursEnabled'}
            onCheckedChange={(checked) =>
              void save('quietHoursEnabled', { quietHoursEnabled: checked }, checked ? 'Quiet hours on' : 'Quiet hours off')
            }
          />
        </SettingsRow>
        <SettingsRow label="Daily limit" hint={`Most agent-message notifications a day (${CAP_MIN}–${CAP_MAX}). Past it, messages land in chat without one.`}>
          <Input
            type="number"
            inputMode="numeric"
            aria-label="Daily limit"
            min={CAP_MIN}
            max={CAP_MAX}
            step={1}
            className="w-20"
            value={capDraft ?? String(preferences.dailyCap)}
            disabled={off || saving === 'dailyCap'}
            onChange={(event) => setCapDraft(event.currentTarget.value)}
            onBlur={commitCap}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitCap();
            }}
          />
        </SettingsRow>
        <SettingsRow label="Timezone" hint={zoneHint}>
          {detected && (settings.timezoneSource === 'manual' || settings.timezone !== detected) && (
            <Button variant="outline" size="sm" disabled={saving === 'timezone'} onClick={() => void saveTimezone(detected, 'browser')}>
              Use {formatZone(detected)}
            </Button>
          )}
          <select
            aria-label="Timezone"
            className="h-9 w-56 rounded-md border border-input bg-background px-2 text-sm text-foreground"
            value={settings.timezone ?? ''}
            disabled={saving === 'timezone'}
            onChange={(event) => {
              if (event.currentTarget.value) void saveTimezone(event.currentTarget.value, 'manual');
            }}
          >
            {!settings.timezone && <option value="">UTC (not set)</option>}
            {zones.map((zone) => (
              <option key={zone} value={zone}>{formatZone(zone)}</option>
            ))}
          </select>
        </SettingsRow>
      </SettingsGroup>
    </SettingsSection>
  );
}

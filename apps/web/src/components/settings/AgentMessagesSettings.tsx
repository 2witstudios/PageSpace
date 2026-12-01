'use client';

import { useMemo, useState } from 'react';
import useSWR from 'swr';
import { toast } from 'sonner';
import { Bot, Globe, Loader2, Moon } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { fetchWithAuth, patch, put } from '@/lib/auth/auth-fetch';
import { browserTimezone } from '@/lib/timezone/browser-timezone-sync';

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

/** Every IANA zone the browser knows, with the person's current one guaranteed in the list. */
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
 * Settings → Notifications → Agent messages (SLP-2.4). Agents can message their owner on their
 * own (notify_user): the message always lands in the agent's chat, and these settings decide when
 * a notification is raised about it.
 */
export function AgentMessagesSettings() {
  const { data, mutate, isLoading, error } = useSWR<unknown>(SETTINGS_URL, fetcher);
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
      await put(`/api/settings/timezone`, { timezone, mode });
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

  if (error && !settings) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bot className="h-5 w-5" />Agent messages</CardTitle>
          <CardDescription>Could not load your agent message settings. Refresh the page to try again.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (isLoading || !settings) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Bot className="h-5 w-5" />Agent messages</CardTitle>
        </CardHeader>
        <CardContent className="flex justify-center py-6">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading agent message settings" />
        </CardContent>
      </Card>
    );
  }

  const { preferences } = settings;
  const off = !preferences.agentMessagesEnabled;
  const timezoneLabel = settings.timezone ? formatZone(settings.timezone) : 'Not set yet (using UTC)';
  const timezoneOrigin = !settings.timezone
    ? 'Your timezone is saved the next time you open PageSpace.'
    : settings.timezoneSource === 'manual'
      ? 'Set by you.'
      : 'Detected from your browser.';

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bot className="h-5 w-5" />
          Agent messages
        </CardTitle>
        <CardDescription>
          Your agents can message you on their own — a scheduled check-in, a reminder you asked for, or something they
          finished while you were away. The message always lands in the agent&apos;s chat; these settings decide when
          you get a notification about it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center justify-between gap-4 p-3 rounded-lg border bg-card">
          <div className="space-y-0.5">
            <Label htmlFor="agent-messages-enabled" className="text-sm font-medium cursor-pointer">
              Notify me when an agent messages me
            </Label>
            <p className="text-xs text-muted-foreground">
              Bell, pop-up, phone push and email. When this is off, agent messages still appear in their chats.
            </p>
          </div>
          <Switch
            id="agent-messages-enabled"
            checked={preferences.agentMessagesEnabled}
            disabled={saving === 'agentMessagesEnabled'}
            onCheckedChange={(checked) =>
              void save('agentMessagesEnabled', { agentMessagesEnabled: checked }, checked ? 'Agent messages turned on' : 'Agent messages turned off')
            }
          />
        </div>

        <div className={off ? 'space-y-6 opacity-50' : 'space-y-6'} aria-disabled={off}>
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-0.5">
                <Label htmlFor="agent-quiet-hours" className="text-sm font-medium cursor-pointer flex items-center gap-2">
                  <Moon className="h-4 w-4" />
                  Quiet hours
                </Label>
                <p className="text-xs text-muted-foreground">
                  No pop-ups or pushes at night. A message that arrives during quiet hours notifies you when they end.
                </p>
              </div>
              <Switch
                id="agent-quiet-hours"
                checked={preferences.quietHoursEnabled}
                disabled={off || saving === 'quietHoursEnabled'}
                onCheckedChange={(checked) =>
                  void save('quietHoursEnabled', { quietHoursEnabled: checked }, checked ? 'Quiet hours on' : 'Quiet hours off')
                }
              />
            </div>
            <div className="flex flex-wrap items-end gap-4 pl-6">
              <div className="space-y-1">
                <Label htmlFor="agent-quiet-start" className="text-xs text-muted-foreground">From</Label>
                <Input
                  id="agent-quiet-start"
                  type="time"
                  className="w-32"
                  defaultValue={preferences.quietHoursStart}
                  key={`start-${preferences.quietHoursStart}`}
                  disabled={off || !preferences.quietHoursEnabled}
                  onBlur={(event) => commitClock('quietHoursStart', event.currentTarget.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="agent-quiet-end" className="text-xs text-muted-foreground">Until</Label>
                <Input
                  id="agent-quiet-end"
                  type="time"
                  className="w-32"
                  defaultValue={preferences.quietHoursEnd}
                  key={`end-${preferences.quietHoursEnd}`}
                  disabled={off || !preferences.quietHoursEnabled}
                  onBlur={(event) => commitClock('quietHoursEnd', event.currentTarget.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground pb-2">in {timezoneLabel}</p>
            </div>
          </div>

          <Separator />

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="agent-daily-cap" className="text-sm font-medium">Daily limit</Label>
              <p className="text-xs text-muted-foreground">
                The most agent-message notifications you get in a day ({CAP_MIN}–{CAP_MAX}). Past it, messages still land in chat without a notification.
              </p>
            </div>
            <Input
              id="agent-daily-cap"
              type="number"
              inputMode="numeric"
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
          </div>
        </div>

        <Separator />

        <div className="space-y-3">
          <div className="space-y-0.5">
            <Label htmlFor="agent-timezone" className="text-sm font-medium flex items-center gap-2">
              <Globe className="h-4 w-4" />
              Timezone
            </Label>
            <p className="text-xs text-muted-foreground">
              Quiet hours and the daily limit follow this timezone. {timezoneOrigin}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <select
              id="agent-timezone"
              aria-label="Timezone"
              className="h-9 w-72 rounded-md border border-input bg-background px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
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
            {detected && (settings.timezoneSource === 'manual' || settings.timezone !== detected) && (
              <Button
                variant="outline"
                size="sm"
                disabled={saving === 'timezone'}
                onClick={() => void saveTimezone(detected, 'browser')}
              >
                Use my browser&apos;s timezone ({formatZone(detected)})
              </Button>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

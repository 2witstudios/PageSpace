"use client";

/**
 * Feature flags: turn a not-yet-GA feature on for named people, or for everyone. A person's own setting wins
 * over the default. Every change is audited.
 */
import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader, DataState } from "@/components/admin/kit";
import { useAdminQuery } from "@/hooks/use-admin-query";
import { fetchWithAuth } from "@/lib/auth/auth-fetch";

interface FlagState {
  key: string;
  label: string;
  description: string;
  enabledByDefault: boolean;
  userOverrideCount: number;
  unavailableHere: boolean;
}

interface FlagUser {
  userId: string;
  name: string | null;
  email: string | null;
  enabled: boolean;
  updatedAt: string;
}

interface UserSearchResult {
  id: string;
  name: string | null;
  email: string | null;
}

async function send(url: string, method: "PUT" | "PATCH" | "DELETE" | "POST", body?: unknown): Promise<string | null> {
  const response = await fetchWithAuth(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok) return null;
  const json = (await response.json().catch(() => ({}))) as { error?: string };
  return json.error ?? `Request failed (${response.status})`;
}

function FlagPeople({ flag, onChanged }: { flag: FlagState; onChanged: () => void }) {
  const usersUrl = `/api/admin/feature-flags/${flag.key}/users`;
  const people = useAdminQuery<{ users: FlagUser[] }>(usersUrl);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<UserSearchResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restarted, setRestarted] = useState<string | null>(null);

  async function search() {
    setError(null);
    const response = await fetchWithAuth(`/api/admin/users?q=${encodeURIComponent(query.trim())}&limit=10`);
    if (!response.ok) return setError("Search failed");
    const json = (await response.json()) as { users: UserSearchResult[] };
    setResults(json.users);
  }

  async function act(run: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    setRestarted(null);
    // A request that rejects (network loss) is a failure to show, not an exception that leaves the buttons disabled.
    const failed = await run().catch((err: unknown) => (err instanceof Error ? err.message : "Request failed"));
    setBusy(false);
    if (failed) return setError(failed);
    people.refetch();
    onChanged();
  }

  const assigned = new Set((people.data?.users ?? []).map((user) => user.userId));

  return (
    <div className="space-y-4">
      <form
        className="flex max-w-lg gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (query.trim().length > 0) void search();
        }}
      >
        <Input placeholder="Find a person by name or email" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button type="submit" variant="outline" disabled={query.trim().length === 0}>
          Search
        </Button>
      </form>

      {results.length > 0 && (
        <Table>
          <TableBody>
            {results.map((user) => (
              <TableRow key={user.id}>
                <TableCell>{user.name ?? "—"}</TableCell>
                <TableCell className="text-muted-foreground">{user.email ?? "—"}</TableCell>
                <TableCell className="text-right">
                  {assigned.has(user.id) ? (
                    <Badge variant="secondary">Already set</Badge>
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => act(() => send(`${usersUrl}/${user.id}`, "PUT", { enabled: true }))}>
                      Turn on for this person
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {restarted && <p role="status" className="text-sm text-muted-foreground">{restarted} will get the first conversation again when they next load PageSpace. Nothing they made was removed.</p>}

      <DataState isLoading={people.isLoading} error={people.error} onRetry={people.refetch} hasData={people.data !== null} isEmpty={(people.data?.users.length ?? 0) === 0} emptyMessage="Nobody has their own setting for this flag yet.">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Person</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Setting</TableHead>
              <TableHead className="text-right">Change</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(people.data?.users ?? []).map((user) => (
              <TableRow key={user.userId}>
                <TableCell>{user.name ?? user.userId}</TableCell>
                <TableCell className="text-muted-foreground">{user.email ?? "—"}</TableCell>
                <TableCell>{user.enabled ? <Badge>On</Badge> : <Badge variant="secondary">Off</Badge>}</TableCell>
                <TableCell className="space-x-2 text-right">
                  {flag.key === "first_conversation" && user.enabled && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        act(async () => {
                          const failed = await send(`/api/admin/users/${user.userId}/restart-onboarding`, "POST");
                          if (!failed) setRestarted(user.name ?? user.userId);
                          return failed;
                        })
                      }
                    >
                      Start again
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => send(`${usersUrl}/${user.userId}`, "PUT", { enabled: !user.enabled }))}>
                    Turn {user.enabled ? "off" : "on"}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => send(`${usersUrl}/${user.userId}`, "DELETE"))}>
                    Use default
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DataState>
    </div>
  );
}

export default function FeatureFlagsPage() {
  const flags = useAdminQuery<{ flags: FlagState[] }>("/api/admin/feature-flags");
  const [error, setError] = useState<string | null>(null);

  async function setDefault(flag: FlagState, enabledByDefault: boolean) {
    setError(null);
    const failed = await send("/api/admin/feature-flags", "PATCH", { key: flag.key, enabledByDefault });
    if (failed) setError(failed);
    flags.refetch();
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Feature flags" description="Turn preview features on for specific people, or for everyone. A person's own setting wins over the default." />
      {error && <p className="text-sm text-destructive">{error}</p>}
      <DataState isLoading={flags.isLoading} error={flags.error} onRetry={flags.refetch} hasData={flags.data !== null} isEmpty={(flags.data?.flags.length ?? 0) === 0}>
        {(flags.data?.flags ?? []).map((flag) => (
          <Card key={flag.key}>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2">
                {flag.label}
                <code className="text-xs text-muted-foreground">{flag.key}</code>
                {flag.unavailableHere && <Badge variant="secondary">Off on this deployment</Badge>}
              </CardTitle>
              <CardDescription>{flag.description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
                <div className="text-sm">
                  <p className="font-medium">For everyone else: {flag.enabledByDefault ? "On" : "Off"}</p>
                  <p className="text-muted-foreground">{flag.userOverrideCount} {flag.userOverrideCount === 1 ? "person has" : "people have"} their own setting.</p>
                </div>
                <Button variant={flag.enabledByDefault ? "outline" : "default"} disabled={flag.unavailableHere} onClick={() => setDefault(flag, !flag.enabledByDefault)}>
                  Turn {flag.enabledByDefault ? "off" : "on"} for everyone
                </Button>
              </div>
              <FlagPeople flag={flag} onChanged={flags.refetch} />
            </CardContent>
          </Card>
        ))}
      </DataState>
    </div>
  );
}

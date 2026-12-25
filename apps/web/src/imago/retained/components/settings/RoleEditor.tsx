'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from 'sonner';
import { post, patch } from '@/lib/auth/auth-fetch';
import { ROLE_COLORS } from '@/lib/utils';
import { PermissionsGrid, type PageNode } from '@/imago/retained/components/members/PermissionsGrid';
import { useDriveStore } from '@/hooks/useDrive';
import { LAPSED_LOOSEN_NOTE, useOrgLapsed } from '@/hooks/useOrgLapsed';
import { closedPageOpens, roleGrantWidens } from '@pagespace/lib/organizations/loosening-core';

interface Role {
  id: string;
  name: string;
  description?: string;
  color?: string;
  isDefault: boolean;
  permissions: Record<string, { canView: boolean; canEdit: boolean; canShare: boolean }>;
  driveWidePermissions?: { canView: boolean; canEdit: boolean; canShare: boolean } | null;
  position: number;
}

interface RoleEditorProps {
  driveId: string;
  role?: Role | null;
  onSave: () => void;
  onCancel: () => void;
}

export function RoleEditor({ driveId, role, onSave, onCancel }: RoleEditorProps) {
  const isEditing = !!role;

  const [name, setName] = useState(role?.name || '');
  const [description, setDescription] = useState(role?.description || '');
  const [color, setColor] = useState(role?.color || 'blue');
  const [isDefault, setIsDefault] = useState(role?.isDefault || false);
  const [permissions, setPermissions] = useState<Map<string, { canView: boolean; canEdit: boolean; canShare: boolean }>>(
    () => {
      if (role?.permissions) {
        return new Map(Object.entries(role.permissions));
      }
      return new Map();
    }
  );
  const [driveWidePerms, setDriveWidePerms] = useState<{ canView: boolean; canEdit: boolean; canShare: boolean } | null>(
    role?.driveWidePermissions ?? null
  );
  // As it was opened: the list hands over a new object for the same role when it loads again
  const [opened] = useState(role);
  // The pages with an entry of their own, also when nothing is ticked: those the role listed, and those ticked since
  const [listed, setListed] = useState<ReadonlySet<string>>(() => new Set(Object.keys(role?.permissions ?? {})));
  const [saving, setSaving] = useState(false);
  // When drive-wide access is active, retain all-false entries as explicit denials —
  // the permission resolver uses canView:false entries to remove pages from the drive-wide grant.
  // A page in `listed` stays listed too: without an entry it opens as for every member.
  const staysListed = (pageId: string, perms: { canView: boolean; canEdit: boolean; canShare: boolean }): boolean =>
    perms.canView || perms.canEdit || perms.canShare || !!driveWidePerms || listed.has(pageId);
  const withoutEntry = driveWidePerms ? 'As in the whole drive' : 'As every member';
  const isListed = (pageId: string): boolean => {
    const perms = permissions.get(pageId);
    return perms !== undefined && staysListed(pageId, perms);
  };
  /** What decides about a page the role does not list after a save. Unticked without such a note means closed. */
  const unlistedNote = ({ id, isPrivate }: PageNode): string | null => {
    if (isListed(id)) return null;
    // Neither what every member may do nor the role's permissions for the whole drive reach a private page
    if (isPrivate) return 'Private';
    return withoutEntry;
  };
  /** The control that takes a listed page out of the role again. */
  const unlistLabel = ({ id, isPrivate }: PageNode): string | null => {
    if (!isListed(id)) return null;
    return isPrivate ? 'Not in this role' : withoutEntry;
  };
  const driveOrgId = useDriveStore((state) => state.drives.find((drive) => drive.id === driveId)?.orgId ?? null);
  const lapsed = useOrgLapsed(driveOrgId);
  const [privatePages, setPrivatePages] = useState<ReadonlySet<string>>(new Set());
  const handleTreeLoaded = (tree: readonly PageNode[]) => {
    const privateIds = (nodes: readonly PageNode[]): string[] => nodes.flatMap((node) => [...(node.isPrivate ? [node.id] : []), ...privateIds(node.children ?? [])]);
    setPrivatePages(new Set(privateIds(tree)));
  };
  const savedGrant = { permissions: role?.permissions ?? {}, driveWidePermissions: role?.driveWidePermissions ?? null };
  const editedGrant = { permissions: Object.fromEntries([...permissions].filter(([pageId]) => isListed(pageId))), driveWidePermissions: driveWidePerms };
  const widens = isEditing && role
    ? roleGrantWidens(savedGrant, editedGrant) || closedPageOpens(savedGrant, editedGrant, (pageId) => !privatePages.has(pageId)) || (isDefault && !role.isDefault)
    : isDefault;
  const lapsedBlocksSave = lapsed && widens;

  const handlePermissionChange = (pageId: string, perms: { canView: boolean; canEdit: boolean; canShare: boolean }) => {
    setPermissions(prev => {
      const newPerms = new Map(prev);
      newPerms.set(pageId, perms);
      return newPerms;
    });
    if (perms.canView || perms.canEdit || perms.canShare) setListed(prev => new Set(prev).add(pageId));
  };

  /** The pages below a page the role lists are listed too, also when nothing is ticked: closed like their parent. */
  const handleApply = (pageId: string, perms: { canView: boolean; canEdit: boolean; canShare: boolean }, parentId: string) => {
    handlePermissionChange(pageId, perms);
    if (isListed(parentId)) setListed(prev => new Set(prev).add(pageId));
  };

  const handleUnlist = (pageId: string) => {
    setPermissions(prev => new Map([...prev].filter(([id]) => id !== pageId)));
    setListed(prev => new Set([...prev].filter((id) => id !== pageId)));
  };

  /** A page the role listed when it was opened, and still does, is closed. Any other is as if it was never ticked. */
  const handleClear = (pageId: string) => {
    if (opened?.permissions?.[pageId] !== undefined && listed.has(pageId)) {
      handlePermissionChange(pageId, { canView: false, canEdit: false, canShare: false });
    } else {
      handleUnlist(pageId);
    }
  };

  const handleDriveWideChange = (perm: 'canView' | 'canEdit' | 'canShare', value: boolean) => {
    setDriveWidePerms(prev => {
      const base = prev ?? { canView: false, canEdit: false, canShare: false };
      const next = { ...base };
      if (perm === 'canView' && !value) {
        return null;
      } else if ((perm === 'canEdit' || perm === 'canShare') && value) {
        next.canView = true;
        next[perm] = true;
      } else {
        next[perm] = value;
      }
      return (next.canView || next.canEdit || next.canShare) ? next : null;
    });
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error('Please enter a name for this role');
      return;
    }

    if (trimmedName.length > 50) {
      toast.error('Role name must be 50 characters or less');
      return;
    }

    setSaving(true);
    try {
      const permissionsObj: Record<string, { canView: boolean; canEdit: boolean; canShare: boolean }> = {};
      permissions.forEach((perms, pageId) => {
        // The server keeps stored entries without permissions; it does not take them back.
        if (typeof perms !== 'object') return;
        if (staysListed(pageId, perms)) {
          permissionsObj[pageId] = perms;
        }
      });

      const roleData = {
        name: name.trim(),
        description: description.trim() || undefined,
        color,
        isDefault,
        driveWidePermissions: driveWidePerms,
      };

      if (isEditing && role) {
        // `null` takes a page out of the role, also one whose stored entry has no permissions
        const unlisted = Object.keys(opened?.permissions ?? {}).filter((pageId) => !isListed(pageId));
        const permissionsPatch = { ...permissionsObj, ...Object.fromEntries(unlisted.map((pageId) => [pageId, null])) };
        await patch(`/api/drives/${driveId}/roles/${role.id}`, { ...roleData, permissionsPatch });
        toast.success('Role updated successfully');
      } else {
        await post(`/api/drives/${driveId}/roles`, { ...roleData, permissions: permissionsObj });
        toast.success('Role created successfully');
      }

      onSave();
    } catch (error) {
      console.error('Error saving role:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to save role');
    } finally {
      setSaving(false);
    }
  };

  const title = isEditing ? `Editing “${role?.name ?? ''}”` : 'New role';

  return (
    <section aria-labelledby="role-editor-title" className="flex flex-col gap-6">
      <h2 id="role-editor-title" className="text-base font-semibold text-foreground">
        {title}
      </h2>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="name">Name</Label>
          <Input
            id="name"
            placeholder="e.g., Editor, Viewer, Contributor"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={50}
          />
        </div>
        <div className="space-y-2">
          <Label>Color</Label>
          <fieldset className="flex gap-2">
            <legend className="sr-only">Color</legend>
            {ROLE_COLORS.map((c) => (
              <button
                key={c.name}
                type="button"
                onClick={() => setColor(c.name)}
                aria-label={`Select ${c.name} color`}
                aria-pressed={color === c.name}
                className={`w-8 h-8 rounded-full ${c.class} ${
                  color === c.name ? 'ring-2 ring-offset-2 ring-primary' : ''
                }`}
              />
            ))}
          </fieldset>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="description">Description (optional)</Label>
        <Textarea
          id="description"
          placeholder="Describe what this role is for..."
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
        />
      </div>

      <div className="flex items-center justify-between gap-4 rounded-xl border border-border px-4 py-3">
        <div className="space-y-0.5">
          <Label htmlFor="role-default">Default role</Label>
          <p className="text-sm text-muted-foreground">
            Automatically assign this role to new members
          </p>
        </div>
        <Switch
          id="role-default"
          checked={isDefault}
          onCheckedChange={setIsDefault}
        />
      </div>

      {/* Access level: drive-wide grants, then the per-page Page / View / Edit / Share grid */}
      <div className="space-y-4">
        <div className="space-y-3">
          <div>
            <p className="text-sm font-medium text-foreground">Access level</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Grant the same permission to every non-private page in the drive. Leave unchecked to control access per page below.
            </p>
          </div>
          <div className="flex gap-6">
            {(['canView', 'canEdit', 'canShare'] as const).map((perm) => (
              <label key={perm} className="flex items-center gap-2 cursor-pointer select-none">
                <Checkbox
                  checked={driveWidePerms?.[perm] ?? false}
                  onCheckedChange={(v) => handleDriveWideChange(perm, !!v)}
                />
                <span className="text-sm capitalize">{perm.replace('can', '')}</span>
              </label>
            ))}
          </div>
          {driveWidePerms && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              Drive-wide access is active — use per-page settings below to grant private pages or deny specific pages.
            </p>
          )}
        </div>
        <PermissionsGrid
          driveId={driveId}
          permissions={permissions}
          onChange={handlePermissionChange}
          unlistedNote={unlistedNote}
          unlistLabel={unlistLabel}
          onUnlist={handleUnlist}
          onApply={handleApply}
          onClear={handleClear}
          onTreeLoaded={handleTreeLoaded}
        />
      </div>

      <div className="flex justify-end gap-3">
        <Button variant="outline" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        {lapsedBlocksSave && (
          <p className="mr-auto self-center text-xs text-muted-foreground" data-testid="lapsed-loosen-note">
            Widening a role or making it the default is paused. {LAPSED_LOOSEN_NOTE}
          </p>
        )}
        <Button onClick={handleSave} disabled={saving || lapsedBlocksSave}>
          {saving ? 'Saving…' : 'Save role'}
        </Button>
      </div>
    </section>
  );
}

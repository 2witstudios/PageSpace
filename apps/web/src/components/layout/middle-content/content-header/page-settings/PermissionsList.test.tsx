// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { ApiRequestError, del, fetchWithAuth } from "@/lib/auth/auth-fetch"
import { toast } from "sonner"
import { PermissionsList } from "./PermissionsList"

vi.mock("@/hooks/usePage", () => ({
  usePageStore: (selector: (state: { pageId: string }) => unknown) => selector({ pageId: "plan" }),
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock("@/lib/auth/auth-fetch", async (importOriginal) => ({
  ApiRequestError: (await importOriginal<typeof import("@/lib/auth/auth-fetch")>()).ApiRequestError,
  fetchWithAuth: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  patch: vi.fn(),
}))

const permissionsPayload = {
  owner: { id: "u1", name: "Jono", email: "jono@studio.example", image: null },
  permissions: [
    {
      id: "p1",
      userId: "u2",
      canView: true,
      canEdit: false,
      canShare: false,
      canDelete: false,
      grantedBy: "u1",
      grantedAt: new Date("2026-01-01T00:00:00Z"),
      user: { id: "u2", name: "Dana Whitfield", email: "dana@studio.example", image: null },
    },
  ],
  roles: [{ roleId: "r1", name: "Reviewer", color: null, canView: true, canEdit: false, canShare: false }],
}

describe("PermissionsList (share dialog, Permissions tab)", () => {
  beforeEach(() => {
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      json: async () => permissionsPayload,
    } as unknown as Response)
  })

  afterEach(() => {
    cleanup()
  })

  it("lists the owner, roles and people with Full access and a Remove access control", async () => {
    render(<PermissionsList pageId="plan" />)

    await waitFor(() => expect(screen.getByText("Full access")).toBeTruthy())
    expect(screen.getByText("Jono")).toBeTruthy()
    expect(screen.getByText("Owner")).toBeTruthy()
    expect(screen.getByText("Roles")).toBeTruthy()
    expect(screen.getByText("Reviewer")).toBeTruthy()
    expect(screen.getByText("People")).toBeTruthy()
    expect(screen.getByText("Dana Whitfield")).toBeTruthy()
    expect(screen.getAllByRole("button", { name: "Remove access" })).toHaveLength(2)
  })

  it("gives each person View, Edit, Share and Delete checkboxes, and roles without Delete", async () => {
    render(<PermissionsList pageId="plan" />)
    await waitFor(() => expect(screen.getByText("Dana Whitfield")).toBeTruthy())

    expect(screen.getAllByRole("checkbox", { name: "View" })).toHaveLength(2)
    expect(screen.getAllByRole("checkbox", { name: "Edit" })).toHaveLength(2)
    expect(screen.getAllByRole("checkbox", { name: "Share" })).toHaveLength(2)
    expect(screen.getAllByRole("checkbox", { name: "Delete" })).toHaveLength(1)
  })

  it("marks an AI agent account beside its self-chosen name, for the owner and for people", async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      json: async () => ({
        ...permissionsPayload,
        owner: { ...permissionsPayload.owner, accountType: "agent" },
        permissions: permissionsPayload.permissions.map((p) => ({ ...p, user: { ...p.user, accountType: "agent" } })),
      }),
    } as unknown as Response)
    render(<PermissionsList pageId="plan" />)
    await waitFor(() => expect(screen.getByText("Dana Whitfield")).toBeTruthy())

    const marked = screen.getAllByLabelText("AI agent account").map((badge) => badge.parentElement?.textContent)
    expect(marked).toEqual(["JonoAgent", "Dana WhitfieldAgent"])
  })

  it.each([
    [503, "Something else changed at the same time. Try again.", "Something else changed at the same time. Try again."],
    [500, "Failed to remove role permission", "Failed to remove role access."],
  ])("says to try again only when another change ended this one: %s", async (status, answer, shown) => {
    vi.mocked(del).mockRejectedValueOnce(new ApiRequestError(answer, status))
    render(<PermissionsList pageId="plan" />)
    const role = (await screen.findByText("Reviewer")).closest("div:has(button)") as HTMLElement
    fireEvent.click(within(role).getByRole("button", { name: "Remove access" }))
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(shown))
  })

  it("does not show a Guest badge or an outside-Studio line before the drive-membership API exists", async () => {
    render(<PermissionsList pageId="plan" />)
    await waitFor(() => expect(screen.getByText("Dana Whitfield")).toBeTruthy())

    expect(screen.queryByText("Guest")).toBeNull()
    expect(screen.queryByText(/outside Studio/)).toBeNull()
  })

  it("SEAT-9 (partial) a lapsed org disables wider grants but keeps narrowing and revocation available", async () => {
    render(<PermissionsList {...{ pageId: "plan", lapsed: true }} />)
    await waitFor(() => expect(screen.getByText("Dana Whitfield")).toBeTruthy())
    for (const permission of ["Edit", "Share", "Delete"]) {
      for (const checkbox of screen.getAllByRole("checkbox", { name: permission })) {
        expect(checkbox.hasAttribute("disabled")).toBe(true)
      }
    }
    for (const checkbox of screen.getAllByRole("checkbox", { name: "View" })) {
      expect(checkbox.hasAttribute("disabled")).toBe(false)
    }
    for (const revoke of screen.getAllByRole("button", { name: "Remove access" })) {
      expect(revoke.hasAttribute("disabled")).toBe(false)
    }
  })

})

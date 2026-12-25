// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react"
import { toast } from "sonner"
import { ShareDialog } from "./ShareDialog"
import { fetchWithAuth, patch } from "@/lib/auth/auth-fetch"
import { EMPTY_PUBLISH_STATUS, usePublishStatusStore } from "@/stores/usePublishStatusStore"

const orgState = vi.hoisted(() => ({ lapsed: false }))
vi.mock("@/hooks/useOrgLapsed", () => ({
  useOrgLapsed: () => orgState.lapsed,
  LAPSED_LOOSEN_NOTE: "Removing access and lowering roles still work.",
}))
vi.mock("@/hooks/useDrive", () => ({
  useDriveStore: (selector: (state: { drives: { id: string; orgId: string }[] }) => unknown) => selector({ drives: [{ id: "studio", orgId: "northwind" }] }),
}))

vi.mock("@/hooks/usePage", () => ({
  usePageStore: (selector: (state: { pageId: string }) => unknown) => selector({ pageId: "plan" }),
}))

vi.mock("@/hooks/usePageTree", () => {
  // One tree for every render, as the real hook keeps it.
  const tree = [{ id: "plan", title: "Q4 Launch Plan", type: "DOCUMENT", isPrivate: false, children: [] }]
  return { usePageTree: () => ({ tree }) }
})

vi.mock("@/imago/retained-adapters/navigation", () => ({
  useParams: () => ({ driveId: "studio" }),
  imagoBrowserPath: (href: string) => href,
}))

vi.mock("@/imago/retained/hooks/usePermissions", () => ({
  usePermissions: () => ({
    permissions: { canView: true, canEdit: true, canShare: true, canDelete: true },
    isLoading: false,
    error: null,
    isOwner: true,
  }),
  getPermissionErrorMessage: () => "You do not have permission",
}))

vi.mock("@/hooks/useMobile", () => ({ useMobile: () => false }))

vi.mock("@/hooks/usePageShareLink", () => ({
  usePageShareLink: () => ({
    links: [],
    isLoading: false,
    isGenerating: false,
    revokingId: null,
    handleGenerate: vi.fn(),
    handleCopy: vi.fn(),
    handleRevoke: vi.fn(),
  }),
}))

vi.mock("@/lib/auth/auth-fetch", () => ({
  fetchWithAuth: vi.fn(async (url: string) => ({
    ok: true,
    json: async () => {
      if (url.includes("/permissions")) {
        return {
          owner: { id: "u1", name: "Jono", email: "jono@studio.example", image: null },
          permissions: [],
          roles: [],
        }
      }
      return { roles: [] }
    },
  })),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  patch: vi.fn(),
}))

describe("ShareDialog, a published page made private", () => {
  afterEach(cleanup)

  it("says under the switch that it is still published, with Unpublish", async () => {
    vi.mocked(patch).mockResolvedValue({})
    usePublishStatusStore.getState().setStatus("plan", { ...EMPTY_PUBLISH_STATUS, published: true, canEdit: true, available: true, url: "https://x.test" })
    const fetchStatus = vi.fn(async () => undefined)
    usePublishStatusStore.setState({ fetchStatus })
    render(<ShareDialog pageId="plan" />)
    fireEvent.click(screen.getByRole("button", { name: /Share/ }))
    const toggle = await screen.findByRole("switch", { name: "Toggle page privacy" })
    expect(screen.queryByText(/still published/)).toBeNull()

    fireEvent.click(toggle)
    expect(await screen.findByText(/This page is still published/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }))
    await waitFor(() => expect(screen.queryByText(/still published/)).toBeNull())
    expect(fetchWithAuth).toHaveBeenCalledWith("/api/pages/plan/publish", { method: "DELETE" })
  })
})

describe("ShareDialog, a published page closing to the person who made it private", () => {
  afterEach(cleanup)

  it("tells them it is still published, and who can unpublish it", async () => {
    vi.mocked(patch).mockResolvedValue({ stillPublished: [{ pageId: "plan", title: "Q4 Launch Plan", canUnpublish: false }] })
    const warning = vi.spyOn(toast, "warning")
    render(<ShareDialog pageId="plan" />)
    fireEvent.click(screen.getByRole("button", { name: /Share/ }))
    fireEvent.click(await screen.findByRole("switch", { name: "Toggle page privacy" }))
    await waitFor(() => expect(warning).toHaveBeenCalledWith("“Q4 Launch Plan” is private, but still published.", expect.anything()))
  })
})

describe("ShareDialog (re-skinned share dialog)", () => {
  afterEach(() => {
    cleanup()
  })

  it("opens from the Share button with the page title, Link and ID copy rows, and the privacy toggle", async () => {
    render(<ShareDialog pageId="plan" />)
    fireEvent.click(screen.getByRole("button", { name: /Share/ }))

    expect(await screen.findByRole("dialog")).toBeTruthy()
    expect(screen.getByText("Share “Q4 Launch Plan”")).toBeTruthy()
    expect(screen.getByLabelText("Page link")).toBeTruthy()
    expect(screen.getByLabelText("Page ID")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Copy page link" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Copy page id" })).toBeTruthy()
    expect(screen.getByText("Private page")).toBeTruthy()
    expect(screen.getByRole("switch", { name: "Toggle page privacy" })).toBeTruthy()
  })

  it("asks for the roles of the drive it is given, not the address's", async () => {
    vi.mocked(fetchWithAuth).mockClear()
    render(<ShareDialog pageId="plan" driveId="lab" />)
    fireEvent.click(screen.getByRole("button", { name: /Share/ }))
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith("/api/drives/lab/roles"))
    expect(fetchWithAuth).not.toHaveBeenCalledWith("/api/drives/studio/roles")
  })

  it("offers Share and Permissions tabs, and switches to the Permissions list", async () => {
    render(<ShareDialog pageId="plan" />)
    fireEvent.click(screen.getByRole("button", { name: /Share/ }))
    await screen.findByRole("dialog")

    expect(screen.getByRole("tab", { name: /Share/ })).toBeTruthy()
    const permissionsTab = screen.getByRole("tab", { name: /Permissions/ })
    fireEvent.mouseDown(permissionsTab, { button: 0, ctrlKey: false })

    await waitFor(() => expect(screen.getByText("Full access")).toBeTruthy())
    expect(screen.queryByText("Guest")).toBeNull()
  })

  it("SEAT-9 (partial) a lapsed org pauses granting access and new share links while privacy restriction remains available", async () => {
    orgState.lapsed = true
    try {
      render(<ShareDialog pageId="plan" />)
      fireEvent.click(screen.getByRole("button", { name: /Share/ }))
      await screen.findByRole("dialog")
      expect(screen.getByRole("button", { name: "Grant Access" }).hasAttribute("disabled")).toBe(true)
      expect(screen.getByRole("button", { name: "New share link" }).hasAttribute("disabled")).toBe(true)
      expect(screen.getByRole("switch", { name: "Toggle page privacy" }).hasAttribute("disabled")).toBe(false)
      expect(screen.getByText(/Sharing more is paused/)).toBeTruthy()
    } finally {
      orgState.lapsed = false
    }
  })

})

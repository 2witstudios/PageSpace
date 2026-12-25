// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react"
import type { SelectedPageInfo } from "@/stores/useMultiSelectStore"

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => "toast-id") },
  store: {
    drives: [{ id: "d1", name: "Studio", isOwned: true, role: "OWNER" }],
    fetchDrives: () => undefined,
    isLoading: false,
  },
}))

vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("@/lib/auth/auth-fetch", () => ({ fetchWithAuth: h.fetchWithAuth }))
vi.mock("@/hooks/useDrive", () => ({
  useDriveStore: (selector: (s: typeof h.store) => unknown) => selector(h.store),
}))

import { MovePageDialog } from "./MovePageDialog"
import { CopyPageDialog } from "./CopyPageDialog"

const tree = [
  { id: "launch", title: "Launch", type: "FOLDER", children: [] },
  { id: "research", title: "Research", type: "FOLDER", children: [] },
]

const docInLaunch: SelectedPageInfo[] = [
  { id: "p1", title: "Q4 Launch Plan", type: "DOCUMENT", driveId: "d1", parentId: "launch" },
]
const folderAtTop: SelectedPageInfo[] = [
  { id: "f1", title: "Launch", type: "FOLDER", driveId: "d1", parentId: null },
]

const okResponse = (body: unknown) => ({ ok: true, json: async () => body })

/** The drive list read again after a change elsewhere: the same drives as new objects, one of them renamed. */
const readDrivesAgain = () => { h.store.drives = [{ id: "d0", name: "Archive", isOwned: true, role: "OWNER" }, { ...h.store.drives[0], name: "Studio 2" }] }

beforeEach(() => {
  h.store.drives = [{ id: "d1", name: "Studio", isOwned: true, role: "OWNER" }]
  h.fetchWithAuth.mockReset()
  h.fetchWithAuth.mockImplementation(async (url: string) =>
    url === "/api/pages/tree" ? okResponse({ tree }) : okResponse({})
  )
})

afterEach(cleanup)

describe("MovePageDialog", () => {
  it("shows the destination drive, the folder tree and marks the current folder", async () => {
    render(<MovePageDialog isOpen onClose={vi.fn()} pages={docInLaunch} />)
    expect(screen.getByRole("dialog", { name: "Move Page" })).toBeTruthy()
    expect(screen.getByText("Destination Drive")).toBeTruthy()
    expect(screen.getByText("Destination Folder (optional)")).toBeTruthy()
    await screen.findByText("Launch")
    expect(screen.getByText("Root (Top Level)")).toBeTruthy()
    const launchRow = screen.getByText("Launch").closest("div") as HTMLElement
    expect(launchRow.textContent).toContain("current")
    expect(screen.getByText("Root (Top Level)").parentElement?.textContent).not.toContain("current")
  })

  it("never offers Include child pages", async () => {
    render(<MovePageDialog isOpen onClose={vi.fn()} pages={folderAtTop} />)
    await screen.findByText("Launch")
    expect(screen.queryByText("Include child pages")).toBeNull()
  })

  it("posts the selection to bulk-move on confirm", async () => {
    const onSuccess = vi.fn()
    render(<MovePageDialog isOpen onClose={vi.fn()} pages={docInLaunch} onSuccess={onSuccess} />)
    await screen.findByText("Launch")
    fireEvent.click(screen.getByRole("button", { name: "Move Page" }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    const [url, init] = h.fetchWithAuth.mock.calls.find((c) => c[0] === "/api/pages/bulk-move") ?? []
    expect(url).toBe("/api/pages/bulk-move")
    expect(JSON.parse((init as { body: string }).body)).toEqual({
      pageIds: ["p1"],
      targetDriveId: "d1",
      targetParentId: null,
    })
  })
})

describe("CopyPageDialog", () => {
  it("says pages you can't open are not copied, while child pages are included", async () => {
    render(<CopyPageDialog isOpen onClose={vi.fn()} pages={folderAtTop} />)
    await screen.findByText("Launch", { selector: ".truncate" })
    expect(screen.getByText("Pages you can't open are not copied.")).toBeTruthy()
    fireEvent.click(screen.getByRole("checkbox"))
    expect(screen.queryByText("Pages you can't open are not copied.")).toBeNull()
  })
})

describe("a drive that changes while a dialog is open", () => {
  it("leaves the folder chosen in Move", async () => {
    const view = render(<MovePageDialog isOpen onClose={vi.fn()} pages={docInLaunch} />)
    fireEvent.click(await screen.findByText("Research"))
    readDrivesAgain()
    view.rerender(<MovePageDialog isOpen onClose={vi.fn()} pages={[...docInLaunch]} />)
    fireEvent.click(screen.getByRole("button", { name: "Move Page" }))
    const sent = await waitFor(() => {
      const call = h.fetchWithAuth.mock.calls.find((c) => c[0] === "/api/pages/bulk-move")
      if (!call) throw new Error("not sent")
      return JSON.parse((call[1] as { body: string }).body)
    })
    expect(sent).toEqual({ pageIds: ["p1"], targetDriveId: "d1", targetParentId: "research" })
  })

  it("leaves the folder and Include child pages chosen in Copy", async () => {
    const view = render(<CopyPageDialog isOpen onClose={vi.fn()} pages={folderAtTop} />)
    fireEvent.click(await screen.findByText("Research"))
    fireEvent.click(screen.getByRole("checkbox"))
    readDrivesAgain()
    view.rerender(<CopyPageDialog isOpen onClose={vi.fn()} pages={[...folderAtTop]} />)
    fireEvent.click(screen.getByRole("button", { name: "Copy Page" }))
    const sent = await waitFor(() => {
      const call = h.fetchWithAuth.mock.calls.find((c) => c[0] === "/api/pages/bulk-copy")
      if (!call) throw new Error("not sent")
      return JSON.parse((call[1] as { body: string }).body)
    })
    expect(sent).toMatchObject({ targetDriveId: "d1", targetParentId: "research", includeChildren: false })
  })
})

describe("CopyPageDialog", () => {
  it("shows Include child pages only when the selection has children", async () => {
    const { unmount } = render(<CopyPageDialog isOpen onClose={vi.fn()} pages={docInLaunch} />)
    await screen.findByText("Launch")
    expect(screen.queryByText("Include child pages")).toBeNull()
    unmount()

    render(<CopyPageDialog isOpen onClose={vi.fn()} pages={folderAtTop} />)
    await screen.findByText("Launch")
    expect(screen.getByText("Include child pages")).toBeTruthy()
  })

  it("posts bulk-copy with includeChildren on confirm", async () => {
    const onSuccess = vi.fn()
    render(<CopyPageDialog isOpen onClose={vi.fn()} pages={folderAtTop} onSuccess={onSuccess} />)
    await screen.findByText("Launch")
    fireEvent.click(screen.getByRole("button", { name: "Copy Page" }))
    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    const call = h.fetchWithAuth.mock.calls.find((c) => c[0] === "/api/pages/bulk-copy")
    expect(JSON.parse((call?.[1] as { body: string }).body)).toMatchObject({
      pageIds: ["f1"],
      targetDriveId: "d1",
      includeChildren: true,
    })
  })
})

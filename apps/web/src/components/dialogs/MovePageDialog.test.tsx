// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react"
import type { SelectedPageInfo } from "@/stores/useMultiSelectStore"

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => "toast-id") },
  store: {
    drives: [{ id: "d1", name: "Studio", isOwned: true, role: "OWNER" }] as { id: string; name: string; isOwned: boolean; role: string; kind?: string }[],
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

describe("MovePageDialog into another drive", () => {
  const LOSE = "Other people lose access to this page and everything under it: Home is only for you."
  const home = { id: "home", name: "Home", isOwned: true, role: "OWNER", kind: "HOME" }
  const checks = () => h.fetchWithAuth.mock.calls.filter((c) => c[0] === "/api/pages/move-check")
  const moveButton = () => screen.getByRole("button", { name: "Move Page" }) as HTMLButtonElement
  /** The page's own drive is not in the list, so the first one is chosen. */
  const openWith = (drive: (typeof h.store.drives)[number], answer: () => Promise<unknown>) => {
    h.store.drives = [drive]
    h.fetchWithAuth.mockImplementation(async (url: string) =>
      url === "/api/pages/move-check" ? answer() : okResponse({ tree }))
    render(<MovePageDialog isOpen onClose={vi.fn()} pages={docInLaunch} />)
  }

  it("says that others lose access before the page can be moved", async () => {
    let settle: (value: unknown) => void = () => undefined
    openWith(home, () => new Promise((resolve) => { settle = resolve }))
    await waitFor(() => expect(checks()).toHaveLength(1))
    expect(JSON.parse((checks()[0][1] as { body: string }).body)).toEqual({ pageIds: ["p1"], targetDriveId: "home" })
    expect(moveButton().disabled).toBe(true)
    settle(okResponse({ othersLoseAccess: true }))
    expect(await screen.findByText(LOSE)).toBeTruthy()
    expect(moveButton().disabled).toBe(false)
  })

  it("says nothing when nobody else has access", async () => {
    openWith(home, async () => okResponse({ othersLoseAccess: false }))
    await waitFor(() => expect(checks()).toHaveLength(1))
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("says what may happen when the check fails, and still moves", async () => {
    openWith(home, async () => ({ ok: false, json: async () => ({}) }))
    expect(await screen.findByText("If other people have access to this page and everything under it, they lose it: Home is only for you.")).toBeTruthy()
    expect(moveButton().disabled).toBe(false)
  })

  it("does not ask about the drive the page is in", async () => {
    openWith({ ...home, id: "d1" }, async () => okResponse({}))
    await screen.findByText("Launch")
    expect(checks()).toHaveLength(0)
  })

  it("says in one line that an agent moves for good, and only then", async () => {
    const work = { ...home, id: "d2", name: "Work", kind: "STANDARD" }
    openWith(work, async () => okResponse({ othersLoseAccess: false, movedAgents: { count: 1, canReturn: true, workflows: 0 } }))
    expect((await screen.findByRole("status")).textContent).toBe(
      "The agent works in the new drive from now on and loses the old one, with its role and connections there; it can be added there again.")
    expect(moveButton().disabled).toBe(false)
    cleanup()
    openWith(work, async () => okResponse({ othersLoseAccess: false, movedAgents: { count: 0, canReturn: true, workflows: 0 } }))
    await waitFor(() => expect(checks()).toHaveLength(2))
    await waitFor(() => expect(moveButton().disabled).toBe(false))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("does not speak of Home when the check fails for another drive", async () => {
    openWith({ ...home, id: "d2", kind: "STANDARD" }, async () => ({ ok: false, json: async () => ({}) }))
    expect((await screen.findByRole("status")).textContent).toBe(
      "If an agent is among them, it works in the new drive from now on and loses the old one.")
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

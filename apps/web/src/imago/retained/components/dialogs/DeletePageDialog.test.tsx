// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react"
import { DeletePageDialog } from "./DeletePageDialog"

const fetchWithAuth = vi.hoisted(() => vi.fn())
vi.mock("@/lib/auth/auth-fetch", () => ({ fetchWithAuth }))
const answers = (body: object, ok = true) => fetchWithAuth.mockResolvedValue({ ok, json: async () => body })

beforeEach(() => { answers({ pages: false, below: false }) })
afterEach(cleanup)

describe("DeletePageDialog", () => {
  it("offers a single Move to Trash for a page without children", () => {
    const onConfirm = vi.fn()
    render(<DeletePageDialog pageId="plan" isOpen onClose={vi.fn()} onConfirm={onConfirm} hasChildren={false} />)
    expect(screen.getByRole("alertdialog", { name: "Are you sure?" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Move Page Only" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }))
    expect(onConfirm).toHaveBeenCalledWith(true)
  })

  it("offers Move Page Only and Move Page and All Contents for a folder with children", () => {
    const onConfirm = vi.fn()
    render(<DeletePageDialog pageId="plan" isOpen onClose={vi.fn()} onConfirm={onConfirm} hasChildren />)
    expect(screen.queryByRole("button", { name: "Move to Trash" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Move Page Only" }))
    expect(onConfirm).toHaveBeenLastCalledWith(false)
    fireEvent.click(screen.getByRole("button", { name: "Move Page and All Contents" }))
    expect(onConfirm).toHaveBeenLastCalledWith(true)
  })

  it.each([
    [{ pages: true, below: false }, "This page is published."],
    [{ pages: false, below: true }, "Pages inside this page are published."],
    [{ pages: true, below: true }, "This page and pages inside it are published."],
  ])("says first what comes off the public site: %o", async (body, text) => {
    answers(body)
    render(<DeletePageDialog pageId="plan" isOpen onClose={vi.fn()} onConfirm={vi.fn()} hasChildren />)
    const note = await screen.findByRole("status")
    expect(note.textContent).toContain(text)
    expect(note.textContent).toContain("restoring does not publish them again")
    expect(fetchWithAuth).toHaveBeenLastCalledWith("/api/pages/trash-check", expect.objectContaining({ body: JSON.stringify({ pageIds: ["plan"] }) }))
  })

  it.each([[{ pages: false, below: false }, true], [{ pages: true, below: true }, false]])("adds nothing for %o (ok: %s)", async (body, ok) => {
    answers(body, ok)
    fetchWithAuth.mockClear()
    render(<DeletePageDialog pageId="plan" isOpen onClose={vi.fn()} onConfirm={vi.fn()} hasChildren={false} />)
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled())
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("cancels without confirming", () => {
    const onConfirm = vi.fn()
    render(<DeletePageDialog pageId="plan" isOpen onClose={vi.fn()} onConfirm={onConfirm} hasChildren={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

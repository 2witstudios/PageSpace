// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { SWRConfig } from "swr"

const mocks = vi.hoisted(() => ({ billingProvider: null as string | null, appStoreRenews: false, statusOk: true }))
vi.mock("@/imago/retained/lib/auth/auth-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/imago/retained/lib/auth/auth-fetch")>()),
  fetchWithAuth: vi.fn(async () => ({ ok: mocks.statusOk, status: mocks.statusOk ? 200 : 500, json: async () => ({ billingProvider: mocks.billingProvider, appStoreRenews: mocks.appStoreRenews }) })),
}))

import { ApiRequestError, fetchWithAuth } from "@/imago/retained/lib/auth/auth-fetch"
import { DeleteAccountDialog, ownedOrganizationsFrom } from "./DeleteAccountDialog"

afterEach(() => {
  cleanup()
  mocks.billingProvider = null
  mocks.appStoreRenews = false
  mocks.statusOk = true
})

const renderDialog = (overrides: Partial<React.ComponentProps<typeof DeleteAccountDialog>> = {}) => {
  const onConfirm = vi.fn()
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    <DeleteAccountDialog
      isOpen
      onClose={vi.fn()}
      onConfirm={onConfirm}
      userEmail="jono@studio.example"
      isDeleting={false}
      soloDrivesCount={0}
      {...overrides}
    />
    </SWRConfig>
  )
  return { onConfirm }
}

const deleteButton = () => screen.getByRole("button", { name: "Delete Account Permanently" }) as HTMLButtonElement

describe("ownedOrganizationsFrom", () => {
  it("reads the organizations a refused deletion names", () => {
    const error = new ApiRequestError("refused", 400, { error: "refused", ownedOrganizations: ["Studio", "Ops"] })
    expect(ownedOrganizationsFrom(error)).toEqual(["Studio", "Ops"])
  })

  it("is undefined when the response carries no organization list, so the refusal stays hidden", () => {
    expect(ownedOrganizationsFrom(new ApiRequestError("failed", 500, { error: "failed" }))).toBeUndefined()
    expect(ownedOrganizationsFrom(new ApiRequestError("failed", 500))).toBeUndefined()
    expect(ownedOrganizationsFrom(new ApiRequestError("failed", 400, { ownedOrganizations: [] }))).toBeUndefined()
    expect(ownedOrganizationsFrom(new ApiRequestError("failed", 400, { ownedOrganizations: [7] }))).toBeUndefined()
    expect(ownedOrganizationsFrom(new ApiRequestError("failed", 400, null))).toBeUndefined()
    expect(ownedOrganizationsFrom(new Error("network down"))).toBeUndefined()
  })
})

describe("DeleteAccountDialog", () => {
  it("tells an App Store subscriber that deleting the account does not cancel the subscription, and where to cancel it", async () => {
    mocks.billingProvider = "apple"
    renderDialog()
    expect(await screen.findByTestId("app-store-deletion-notice")).toBeTruthy()
    expect(screen.getByText(/Settings › Apple ID › Subscriptions/)).toBeTruthy()
  })

  it("warns when Apple will charge again even though Stripe sells the current plan", async () => {
    mocks.billingProvider = "stripe"
    mocks.appStoreRenews = true
    renderDialog()
    expect(await screen.findByTestId("app-store-deletion-notice")).toBeTruthy()
  })

  it("shows no App Store notice to anyone else", async () => {
    mocks.billingProvider = "stripe"
    renderDialog()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId("app-store-deletion-notice")).toBeNull()
  })

  it("warns anyway when the App Store status cannot be read, rather than implying there is no subscription", async () => {
    mocks.statusOk = false
    renderDialog()
    expect(await screen.findByTestId("app-store-deletion-notice")).toBeTruthy()
    // The read is bounded, so a request that never answers ends the same way.
    expect(fetchWithAuth).toHaveBeenCalledWith("/api/subscriptions/status", { signal: expect.any(AbortSignal) })
    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    expect(deleteButton().disabled).toBe(false)
  })

  it("on reopen, waits for a fresh App Store answer instead of trusting a cached 'no subscription'", async () => {
    const cache = new Map()
    const props = { onClose: vi.fn(), onConfirm: vi.fn(), userEmail: "jono@studio.example", isDeleting: false, soloDrivesCount: 0 }
    const tree = (isOpen: boolean) => (
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
        <DeleteAccountDialog isOpen={isOpen} {...props} />
      </SWRConfig>
    )
    const { rerender } = render(tree(true))
    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    await waitFor(() => expect(deleteButton().disabled).toBe(false))

    // Closed, the user subscribes in the App Store; on reopen the check is still in flight.
    rerender(tree(false))
    vi.mocked(fetchWithAuth).mockImplementationOnce(() => new Promise<Response>(() => {}))
    rerender(tree(true))
    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    await new Promise((r) => setTimeout(r, 20))
    expect(deleteButton().disabled).toBe(true)
  })

  it("keeps Delete Account Permanently disabled until the email is typed and the App Store status is known", async () => {
    const { onConfirm } = renderDialog()
    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    // The App Store answer is still loading: confirming waits for it.
    expect(deleteButton().disabled).toBe(true)
    fireEvent.click(deleteButton())
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "" } })
    await waitFor(() => expect(deleteButton().disabled).toBe(true))
    fireEvent.click(deleteButton())
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    await waitFor(() => expect(deleteButton().disabled).toBe(false))
    fireEvent.click(deleteButton())
    expect(onConfirm).toHaveBeenCalledWith("jono@studio.example")
  })

  it("shows no refusal when the server named no owned organizations", () => {
    renderDialog()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("shows the refusal with each organization and blocks confirming", () => {
    const { onConfirm } = renderDialog({ ownedOrganizations: ["Studio", "Ops"] })
    const refusal = screen.getByRole("status")
    expect(refusal.textContent).toContain(
      "Transfer ownership of your organizations or delete them before deleting your account"
    )
    expect([...refusal.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Studio", "Ops"])
    // The per-organization Transfer link is not built: no API names an organization id yet.
    expect(screen.queryByRole("link")).toBeNull()

    fireEvent.change(screen.getByLabelText(/Type your email address/), { target: { value: "jono@studio.example" } })
    expect(deleteButton().disabled).toBe(true)
    fireEvent.click(deleteButton())
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

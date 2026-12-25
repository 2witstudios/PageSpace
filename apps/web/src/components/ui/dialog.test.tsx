// @vitest-environment jsdom
import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "./dialog"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "./sheet"
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger,
} from "./dropdown-menu"

describe("v3 overlay primitives", () => {
  it("renders a dialog with radius, scrim and a Close button", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>T</DialogTitle>
          <DialogDescription>D</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    const dialog = screen.getByRole("dialog")
    expect(dialog.className).toContain("rounded-xl")
    expect(dialog.className).toContain("shadow-xl")
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
    expect(document.querySelector("[data-slot=dialog-overlay]")).not.toBeNull()
  })

  it("renders menu rows at 32px with a submenu trigger flagged as popup", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>One</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    )
    expect(screen.getByRole("menu")).toBeTruthy()
    const item = screen.getByRole("menuitem", { name: "One" })
    expect(item.className).toContain("h-8")
    expect(screen.getByRole("menuitem", { name: "More" }).getAttribute("aria-haspopup")).toBe("menu")
    expect(document.querySelector("[data-slot=dropdown-menu-separator]")).not.toBeNull()
  })

  it("renders a right sheet with a 48px header and Close", () => {
    render(
      <Sheet open>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>S</SheetTitle>
            <SheetDescription>d</SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>
    )
    expect(document.querySelector("[data-slot=sheet-header]")?.className).toContain("min-h-12")
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
  })
})

/*
 * jsdom lays nothing out, so these read the classes that do: every overlay below is `fixed` to the
 * layout viewport, outside the frame, and reads the visible screen from the root's
 * --visual-viewport-top/-height and --keyboard-inset (published by the shell's useKeyboardFrame
 * while an on-screen keyboard is up; absent, each falls back to the layout viewport).
 */
describe("overlays on a small screen and above the on-screen keyboard", () => {
  const dialogClasses = (props: { className?: string } = {}) => {
    render(
      <Dialog open>
        <DialogContent {...props}>
          <DialogTitle>T</DialogTitle>
          <DialogDescription>D</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    return screen.getByRole("dialog").className.split(/\s+/)
  }

  it("a dialog never grows past the visible screen, inside the safe areas, and scrolls instead", () => {
    const classes = dialogClasses()
    const maxHeight = classes.find((c) => c.startsWith("max-h-")) ?? ""
    expect(maxHeight).toContain("var(--visual-viewport-height,100%)")
    expect(maxHeight).toContain("env(safe-area-inset-top)")
    expect(maxHeight).toContain("var(--safe-bottom-offset,0px)")
    expect(classes).toContain("overflow-y-auto")
  })

  it("a dialog centres on the visible screen, so the keyboard never hides its foot nor pushes its Close off the top", () => {
    const classes = dialogClasses()
    expect(classes).toContain("top-[calc(var(--visual-viewport-top,0px)_+_var(--visual-viewport-height,100%)_/_2)]")
    expect(classes).not.toContain("top-[50%]")
  })

  it("a caller's own width only applies from sm up, so a phone keeps the 1rem gutters", () => {
    const classes = dialogClasses({ className: "sm:max-w-2xl" })
    expect(classes).toContain("max-w-[calc(100%-2rem)]")
    expect(classes).toContain("sm:max-w-2xl")
  })

  it("a full-screen dialog can move its Close below the status bar", () => {
    render(
      <Dialog open>
        <DialogContent closeClassName="top-[calc(env(safe-area-inset-top)+1rem)]">
          <DialogTitle>T</DialogTitle>
          <DialogDescription>D</DialogDescription>
        </DialogContent>
      </Dialog>
    )
    const close = screen.getByRole("button", { name: "Close" }).className.split(/\s+/)
    expect(close).toContain("top-[calc(env(safe-area-inset-top)+1rem)]")
    expect(close).not.toContain("top-4")
  })

  const sheetParts = (side: "right" | "left" | "bottom") => {
    render(
      <Sheet open>
        <SheetContent side={side}>
          <SheetTitle>S</SheetTitle>
          <SheetDescription>d</SheetDescription>
        </SheetContent>
      </Sheet>
    )
    return {
      content: screen.getByRole("dialog").className.split(/\s+/),
      close: screen.getByRole("button", { name: "Close" }).className.split(/\s+/),
    }
  }

  it.each(["right", "left"] as const)("a %s sheet ends at the keyboard and starts at the visible top", (side) => {
    const { content } = sheetParts(side)
    expect(content).toContain("top-[var(--visual-viewport-top,0px)]")
    expect(content).toContain("bottom-[var(--keyboard-inset,0px)]")
    expect(content).not.toContain("inset-y-0")
    expect(content).not.toContain("h-full")
  })

  it("a bottom sheet sits on the keyboard", () => {
    const { content } = sheetParts("bottom")
    expect(content).toContain("bottom-[var(--keyboard-inset,0px)]")
    expect(content).not.toContain("bottom-0")
  })

  it.each(["right", "left"] as const)("a %s sheet's Close sits below the status bar it pads for", (side) => {
    const { close } = sheetParts(side)
    expect(close).toContain("top-[env(safe-area-inset-top)]")
    expect(close).not.toContain("top-0")
  })
})

describe("dialog callers leave the height and phone width to the base", () => {
  it("no DialogContent caps itself by the layout viewport (vh/dvh/h-screen) or drops the phone gutters", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs")
    const { join } = await import("node:path")
    const root = join(__dirname, "../..")
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (path.endsWith(".tsx") && !/\.test\.tsx$/.test(path)) files.push(path)
      }
    }
    walk(root)
    const offenders: string[] = []
    for (const file of files) {
      const source = readFileSync(file, "utf8")
      for (const match of source.matchAll(/<DialogContent\b[^>]*?className="([^"]*)"/gs)) {
        const classes = match[1].split(/\s+/)
        const bad = classes.filter(
          (c) =>
            /^(max-)?h-\[\d+d?vh\]$/.test(c) ||
            c === "h-screen" ||
            /^max-w-(xs|sm|md|lg|xl|\dxl)$/.test(c)
        )
        if (bad.length > 0) offenders.push(`${file.slice(root.length + 1)}: ${bad.join(" ")}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe("sheet callers size themselves by the visible screen", () => {
  it("a bottom sheet is never taller than the visible screen below the status bar", () => {
    render(
      <Sheet open>
        <SheetContent side="bottom" className="h-full">
          <SheetTitle>S</SheetTitle>
          <SheetDescription>d</SheetDescription>
        </SheetContent>
      </Sheet>
    )
    const classes = screen.getByRole("dialog").className.split(/\s+/)
    expect(classes).toContain("max-h-[calc(var(--visual-viewport-height,100%)_-_env(safe-area-inset-top))]")
  })

  it("no SheetContent sizes itself by the layout viewport (vh) or pads by the raw home-indicator inset", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs")
    const { join } = await import("node:path")
    const root = join(__dirname, "../..")
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (path.endsWith(".tsx") && !/\.test\.tsx$/.test(path)) files.push(path)
      }
    }
    walk(root)
    const offenders: string[] = []
    for (const file of files) {
      const source = readFileSync(file, "utf8")
      for (const match of source.matchAll(/<SheetContent\b[^>]*?className="([^"]*)"/gs)) {
        const bad = match[1].split(/\s+/).filter((c) => /^(max-)?h-\[\d+d?vh\]$/.test(c) || c.includes("env(safe-area-inset-bottom)"))
        if (bad.length > 0) offenders.push(`${file.slice(root.length + 1)}: ${bad.join(" ")}`)
      }
    }
    expect(offenders).toEqual([])
  })
})

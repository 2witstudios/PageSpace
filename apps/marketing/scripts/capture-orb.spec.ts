import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "@playwright/test";
import sharp from "sharp";

/**
 * Regenerates public/_marketing/orb: Imago's orb as the site shows it.
 *
 *   bun run capture:orb
 *
 * Nothing here draws an orb. The app's own engine (apps/web/src/imago/ui/metal)
 * is bundled as it stands, given a canvas the size of the chat head's tile and
 * the app's own colour tokens, and what it paints is saved. Rerun it when the
 * engine or its `--metal-*` tokens change. It needs no server and no database.
 *
 * Per theme: a still at 2x and 3x, and a strip of frames that starts on that
 * still, which imago-window.css plays forwards and back.
 */
const WEB = path.resolve(__dirname, "../../web/src");
const OUT = path.resolve(__dirname, "../public/_marketing/orb");

/** --spacing-orb-tile in the app's theme/v3.css: the orb in the chat head, on the desktop and the phone. */
const TILE = 36;
/** Keep in step with imago-window.css, which steps through this many frames. */
const FRAMES = 30;
const FPS = 12;
/** Seconds the metal settles before the first frame, and where in its flow it starts. */
const SETTLE = 2;
const START = 0.62;

/** The app's colour tokens, from the stylesheets that define them. */
function tokens(): string {
  return ["globals.css", "theme/v3.css"]
    .map((file) => readFileSync(path.join(WEB, "app/(imago)", file), "utf8"))
    .flatMap((css) => css.match(/--(?:metal-[a-z]+|background|shell-well):[^;]+;/g) ?? [])
    .join("\n");
}

function engine(): string {
  const entry = path.join(tmpdir(), `imago-orb-${process.pid}.ts`);
  const out = `${entry}.js`;
  writeFileSync(entry, `import { getMetalEngine } from ${JSON.stringify(path.join(WEB, "imago/ui/metal/metal-engine.ts"))}; window.getMetalEngine = getMetalEngine;`);
  execFileSync("bun", ["build", entry, "--target=browser", "--format=iife", "--outfile", out], { cwd: path.resolve(WEB, "..") });
  return readFileSync(out, "utf8");
}

for (const theme of ["light", "dark"] as const) {
  test(`capture the ${theme} orb`, async ({ browser }) => {
    mkdirSync(OUT, { recursive: true });
    const script = engine();
    const shoot = async (scale: 2 | 3, frames: number): Promise<Buffer[]> => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: scale, colorScheme: theme });
      const page = await context.newPage();
      page.on("pageerror", (error) => { throw error; });
      await page.setContent(`<!doctype html><html data-theme="${theme}"><style>:root{color-scheme:${theme};${tokens()}}body{margin:0;background:var(--background)}
        aside{position:absolute;top:48px;left:920px;width:360px;height:752px;background:var(--shell-well)}canvas{position:absolute;top:5.5px;left:16px;width:${TILE}px;height:${TILE}px}</style>
        <aside data-slot="chat"><canvas></canvas></aside></html>`);
      // A clock and a dice roll of our own, so every run lands on the same frames. The engine also
      // caps itself at 2x; lift that for the 3x still, which is otherwise the 2x one enlarged.
      await page.evaluate(({ start, scale }) => {
        const queue: FrameRequestCallback[] = [];
        const w = window as unknown as { now: number; step: () => void };
        w.now = 1000;
        performance.now = () => w.now;
        Math.random = () => start;
        const min = Math.min;
        Math.min = (...values) => (values.length === 2 && values[0] === 2 && values[1] === scale ? scale : min(...values));
        window.requestAnimationFrame = (callback) => queue.push(callback);
        w.step = () => {
          w.now += 1000 / 60;
          for (const callback of queue.splice(0)) callback(w.now);
        };
      }, { start: START, scale });
      await page.addScriptTag({ content: script });
      const shots = await page.evaluate(async ({ settle, frames, every }) => {
        const w = window as unknown as { step: () => void; getMetalEngine: () => { register: (c: HTMLCanvasElement, mode: "live", lost: () => void) => void } | null };
        const canvas = document.querySelector("canvas")!;
        const metal = w.getMetalEngine();
        if (metal === null) throw new Error("this browser has no WebGL2, so the engine cannot run");
        metal.register(canvas, "live", () => undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const run = (ticks: number) => { for (let i = 0; i < ticks; i++) w.step(); };
        run(settle);
        const out: string[] = [];
        for (let i = 0; i < frames; i++) {
          out.push(canvas.toDataURL("image/png"));
          run(every);
        }
        return out;
      }, { settle: SETTLE * 60, frames, every: 60 / FPS });
      await context.close();
      return shots.map((shot) => Buffer.from(shot.split(",")[1], "base64"));
    };

    const [frames, [large]] = await Promise.all([shoot(2, FRAMES), shoot(3, 1)]);
    const size = TILE * 2;
    const webp = { quality: 82, alphaQuality: 90, effort: 6 } as const;
    await sharp(frames[0]).webp(webp).toFile(path.join(OUT, `${theme}@2x.webp`));
    await sharp(large).webp(webp).toFile(path.join(OUT, `${theme}@3x.webp`));
    await sharp({ create: { width: size * FRAMES, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite(frames.map((input, i) => ({ input, left: i * size, top: 0 })))
      .webp(webp)
      .toFile(path.join(OUT, `${theme}-frames.webp`));
  });
}

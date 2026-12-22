import Image from "next/image";
import { ImagoPhone, type ImagoTurn } from "../../imago/ImagoWindow";
import { FRAME } from "@/lib/app-store-shots";

/* Later, away from the desk: the same chat the window behind it is showing. */
const TURNS: ImagoTurn[] = [
  { said: "Is onboarding on track?", reply: "Yes. Maya closed the last design task an hour ago." },
  {
    said: "What’s left before Tuesday?",
    reply: "Three things. Sam has the announcement, Maya has onboarding, and the support brief is yours.",
  },
  {
    said: "Move mine to Monday.",
    calls: [{ tool: "Update Task", target: "Support brief" }],
    reply: "Moved. It’s due Monday morning.",
  },
];

const { src, width, height, screen } = FRAME.iphone;
const pct = (part: number, whole: number) => `${(part / whole) * 100}%`;

/**
 * Imago on an iPhone, standing in front of the hero window's corner. Apple's
 * bezel is used as supplied; landing.css sizes the phone and scales the screen.
 */
export function HeroPhone() {
  return (
    <div className="hero-phone">
      <div
        className="hero-phone-screen"
        style={{ left: pct(screen.x, width), top: pct(screen.y, height), width: pct(screen.w, width), height: pct(screen.h, height) }}
      >
        <ImagoPhone
          label="The same Imago chat in PageSpace on an iPhone, where Imago has just moved a task to Monday."
          turns={TURNS}
          placeholder="Ask Imago…"
        />
      </div>
      <Image src={src} alt="" width={width} height={height} sizes="190px" className="hero-phone-bezel" />
    </div>
  );
}

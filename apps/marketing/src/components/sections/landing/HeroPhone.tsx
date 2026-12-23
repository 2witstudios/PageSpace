import Image from "next/image";
import { ImagoPhone, type ImagoTurn } from "../../imago/ImagoWindow";
import { FRAME } from "@/lib/app-store-shots";

/* Later, away from the desk: the same chat the window behind it is showing. */
const TURNS: ImagoTurn[] = [
  { said: "Is onboarding on track?", reply: "Yes. Maya closed the last design task an hour ago." },
  {
    said: "What’s left before Tuesday?",
    reply: "Three things. Sam has the announcement, Maya has onboarding, and briefing support is yours.",
  },
  {
    said: "Move mine to Monday.",
    calls: [{ tool: "updateTask", target: "Brief support" }],
    reply: "Moved. It’s due Monday morning.",
  },
];

const { src, width, height, screen } = FRAME.iphone;
const pct = (part: number, whole: number) => `${(part / whole) * 100}%`;

/**
 * Imago on an iPhone, standing in front of the hero window. Apple's bezel is used
 * as supplied; landing.css places the phone in the window's own pixels, so the two
 * scale as one picture.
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
          drive="Acme"
          turns={TURNS}
          placeholder="Ask anything…"
        />
      </div>
      <Image src={src} alt="" width={width} height={height} sizes="(min-width: 1440px) 230px, (min-width: 1100px) 190px, 270px" className="hero-phone-bezel" />
    </div>
  );
}

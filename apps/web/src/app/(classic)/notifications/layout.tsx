import type { Metadata } from "next";
import { ClassicGate } from "@/components/imago/ClassicGate";
import NotificationsLayoutClient from "./NotificationsLayoutClient";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function NotificationsLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClassicGate>
      <NotificationsLayoutClient>{children}</NotificationsLayoutClient>
    </ClassicGate>
  );
}

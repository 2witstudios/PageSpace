import type { Metadata } from "next";
import { isLocalEnvsEnabled } from "@pagespace/lib/services/drive-envs/local-envs-enabled";
import { LocalEnvsFeature } from "@/components/agents/local-envs-feature";
import DashboardLayoutClient from "./DashboardLayoutClient";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <LocalEnvsFeature enabled={isLocalEnvsEnabled()}>
      <DashboardLayoutClient>{children}</DashboardLayoutClient>
    </LocalEnvsFeature>
  );
}

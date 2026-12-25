"use client";

import { FullPageLink } from "@/components/auth/FullPageLink";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AuthLayout } from "@/components/auth/AuthLayout";
import { AuthStatusCard } from "@/components/auth/AuthStatusCard";
import { authPrimaryClass } from "@/components/auth/auth-v3-styles";
import { cn } from "@/lib/utils";
import { authHomePath } from "@/lib/imago/auth-home";

export default function EmailVerified() {
  return (
    <AuthLayout>
      <AuthStatusCard
        icon={<CheckCircle2 className="h-5 w-5" />}
        tone="success"
        title="Email Verified!"
        action={
          <Button asChild className={cn("w-full", authPrimaryClass())}>
            <FullPageLink href={authHomePath()}>Go to Dashboard</FullPageLink>
          </Button>
        }
      >
        <p>Your email address has been successfully verified.</p>
        <p>You can now access all features of PageSpace.</p>
      </AuthStatusCard>
    </AuthLayout>
  );
}

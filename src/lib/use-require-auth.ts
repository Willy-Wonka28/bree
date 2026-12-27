"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAuth } from "@/components/providers/AuthContext";

/**
 * Every route except the landing page requires sign-in. Signed-out visitors
 * are sent back to the landing page, which is the only place that starts
 * Google sign-in (via Get Started).
 */
export function useRequireAuth() {
  const router = useRouter();
  const auth = useAuth();

  useEffect(() => {
    if (auth.isReady && !auth.isAuthenticated) {
      router.replace("/");
    }
  }, [auth.isReady, auth.isAuthenticated, router]);

  return auth;
}

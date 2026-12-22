"use client";

import { useEffect, useState } from "react";

/** Whether the visitor has a PageSpace session. False on the server and the first render, so nothing shifts. */
export function useLoggedIn(): boolean {
  const [loggedIn, setLoggedIn] = useState(false);
  useEffect(() => {
    setLoggedIn(document.cookie.split(";").some((c) => c.trim().startsWith("ps_logged_in=")));
  }, []);
  return loggedIn;
}

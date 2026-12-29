import React from "react";
import ReactDOM from "react-dom/client";
import DashboardRoot from "./DashboardRoot";
import "./styles.css";
import "./agent-os.css";
import { claimOpenTicket, claimSession, readPageKey } from "./sessionKey";

// a "launch" query param carries the local session token printed in the terminal. It works until the server
// stops, and is new on every launch unless AGENT_OS_TOKEN fixes it. Claim it (the server sets the session cookie
// and answers with the page key, which claimSession keeps), strip it from the
// URL (so it never lingers in history or gets sent as a Referer), then render.
async function claimLaunchToken() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("launch");
  if (!token) {
    // Opened by the plug-in's server: no launch link, but a one-time ticket in a cookie. Only asked while there is no page key.
    if (!readPageKey()) await claimOpenTicket().catch(() => false);
    return;
  }
  try {
    await claimSession(token);
  } catch {
    // Network error: the LockedScreen still shows if the session stayed locked.
  } finally {
    params.delete("launch");
    const query = params.toString();
    const next = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", next);
  }
}

// No top-level await: the configured build target (older browsers) doesn't
// support it, so chain the render instead.
void claimLaunchToken().then(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <DashboardRoot />
    </React.StrictMode>
  );
});

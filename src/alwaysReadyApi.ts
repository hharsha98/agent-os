// API helpers for the Safety page's "Always ready" switch (server/runtime/always-ready.js).
import { request } from "./api";
import type { AlwaysReadyStatus } from "./ui/alwaysReadyShared";

export function getAlwaysReady() {
  return request<AlwaysReadyStatus>("/api/always-ready");
}

// Only the Agent OS window may change it; turning it on waits while a computer task works (409 computer_task_working).
export function setAlwaysReady(on: boolean) {
  return request<AlwaysReadyStatus>("/api/always-ready", { method: "PUT", body: JSON.stringify({ on }) });
}

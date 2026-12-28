// "A helper is controlling this Mac right now": one small flag in memory, nothing else.
//
// While a computer task works, the helper could be the one clicking in the Agent OS window. So nothing that makes
// Agent OS MORE open may be changed meanwhile (the safety level up, machine control on, a new connection key, the
// "let connected apps start runs" switch on, a Yes on any task). Making it LESS open (gate off, machine control off,
// switch off, deleting the key), saying No and pressing Stop always work.
//
// The lock also stays when a computer task is over for Agent OS but Hermes has not confirmed that it stopped: it might
// still be clicking. It goes when Hermes confirms, or when the person says in the window that it has stopped.
//
// This module imports nothing, so routes and the task manager can both use it without a loop. The task manager is the
// only one that sets it, and it clears it on every way a computer task can end.
let workingTaskId = null;
let workingAccess = null;
let endIsUnconfirmed = false;
// Counts the times a full task took the lock (not held -> held). A terminal window says "Typing is off" once per number.
let fullLockEpoch = 0;

// The kinds of task that use the screen (and so take the lock): app control, and full access.
export function usesScreen(access) {
  return access === "computer" || access === "full";
}

export const COMPUTER_TASK_LOCK_MESSAGE =
  "A helper is controlling this Mac right now. You can change this when it is done, or stop it first.";

export const UNCONFIRMED_LOCK_MESSAGE =
  "Hermes has not confirmed that it stopped, so it may still be controlling this Mac. Open the warning in the Agent OS window first: press Stop again, or say there that it has stopped.";

export function setComputerTaskWorking(id, { unconfirmed = false, access = "computer" } = {}) {
  const wasFull = workingTaskId !== null && workingAccess === "full";
  workingTaskId = typeof id === "string" && id ? id : null;
  workingAccess = workingTaskId ? access : null;
  endIsUnconfirmed = workingTaskId !== null && unconfirmed === true;
  if (!wasFull && workingTaskId !== null && workingAccess === "full") fullLockEpoch += 1;
}

// Which full lock this is (0 = none yet). Changes each time a full task takes the lock anew.
export function fullLockNumber() {
  return fullLockEpoch;
}

export function isComputerTaskWorking() {
  return workingTaskId !== null;
}

export const FULL_TASK_LOCK_MESSAGE = "A helper has full access to this Mac right now. Only Stop and No work until it is done.";

// A full task holds the lock: working, or over but not confirmed. Then the server refuses every change except the short list below.
export function isFullTaskHolding() {
  return workingTaskId !== null && workingAccess === "full";
}

// The full task is over, only its end is not confirmed. Then the person needs the page to say "It has stopped".
export function isFullTaskOverUnconfirmed() {
  return isFullTaskHolding() && endIsUnconfirmed;
}

// Which task holds the full lock (null when none does). The one route that stays open for a full task's own risky-step
// question (full-lock-guard.js) is open for this task only.
export function fullTaskHolderId() {
  return isFullTaskHolding() ? workingTaskId : null;
}

// The answer a route sends when it refuses because of the lock.
export function computerTaskLockBody() {
  const message = endIsUnconfirmed ? UNCONFIRMED_LOCK_MESSAGE : isFullTaskHolding() ? FULL_TASK_LOCK_MESSAGE : COMPUTER_TASK_LOCK_MESSAGE;
  return { ok: false, error: "computer_task_working", message };
}

// For the two safety switches in server/index.js (the gate, machine control): goes before the handler and refuses only
// a request that turns `field` ON. Turning it off, or a request with anything else in it, goes on to the handler.
export function refuseTurningOnWhileComputerTaskWorks(field) {
  return (req, res, next) => {
    const value = req.body?.[field];
    const turnsOn = value === true || value === "true" || value === 1 || value === "1";
    if (turnsOn && isComputerTaskWorking()) {
      res.status(409).json(computerTaskLockBody());
      return;
    }
    next();
  };
}

// "A helper is controlling this Mac right now": one small flag in memory, nothing else.
//
// While a computer task works, the helper could be the one clicking in the Agent OS window. So nothing that makes
// Agent OS MORE open may be changed meanwhile (the safety level up, machine control on, a new connection key, the
// "let connected apps start runs" switch on, a Yes on any task). Making it LESS open (gate off, machine control off,
// switch off, deleting the key), saying No and pressing Stop always work.
//
// This module imports nothing, so routes and the task manager can both use it without a loop. The task manager is the
// only one that sets it, and it clears it on every way a computer task can end.
let workingTaskId = null;

export const COMPUTER_TASK_LOCK_MESSAGE =
  "A helper is controlling this Mac right now. You can change this when it is done, or stop it first.";

export function setComputerTaskWorking(id) {
  workingTaskId = typeof id === "string" && id ? id : null;
}

export function isComputerTaskWorking() {
  return workingTaskId !== null;
}

// The answer a route sends when it refuses because of the lock.
export function computerTaskLockBody() {
  return { ok: false, error: "computer_task_working", message: COMPUTER_TASK_LOCK_MESSAGE };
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

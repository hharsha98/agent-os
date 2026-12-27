// The tasks that connected apps hand to Agent OS (GET /api/tasks): read every 2 s while the page is visible (paused while
// the window is hidden, useInterval), one read at a time with the newest answer winning (latestRead.ts), each with a time
// limit (tasksApi.ts). After a good read a failed one keeps the last list and marks it stale, so a card never vanishes just
// because one read failed. Where the server has no such route (404) nothing is handed over, so the answer is an empty list.
// `put` lets the card place the task the server sent back after an answer or a Stop at once, without waiting 2 s.
import { useCallback, useEffect, useState } from "react";
import { readTasks, taskProblem } from "../tasksApi";
import type { ChatAnswerStatus, TaskView } from "../tasksApi";
import { useInterval } from "./components/useInterval";
import { failedLoad, loaded } from "./homeShared";
import type { Source } from "./homeShared";
import { TASKS_POLL_MS } from "./handedTasksShared";
import { createLatestRead } from "./latestRead";

export interface HandedTasksRead {
  tasks: TaskView[];
  // The last read failed; the list is the one from before.
  stale: boolean;
  refresh: () => void;
  put: (task: TaskView) => void;
  // "Let the button in Claude Code count as your Yes?" waits here while `pending` is set; null when the server sends none.
  chatAnswer: ChatAnswerStatus | null;
  // Places the status an Allow or No answered with at once, without waiting 2 s.
  putChatAnswer: (status: ChatAnswerStatus | null) => void;
}

export function useHandedTasks(active = true): HandedTasksRead {
  const [source, setSource] = useState<Source<TaskView[]>>({ state: "loading" });
  const [chatAnswer, setChatAnswer] = useState<ChatAnswerStatus | null>(null);
  const [reads] = useState(createLatestRead);
  const load = useCallback(
    (fresh: boolean) => {
      if (!active) return;
      if (fresh) reads.cancel();
      void reads.run(
        () => readTasks(),
        (outcome) => {
          if (outcome.ok) {
            setSource(loaded(outcome.value.tasks));
            setChatAnswer(outcome.value.chatAnswer);
          }
          else setSource((prev) => failedLoad(prev, taskProblem(outcome.error)));
        }
      );
    },
    [active, reads]
  );
  useEffect(() => {
    load(true);
    // A read still waiting when the page goes away must not update it.
    return () => reads.cancel();
  }, [load, reads]);
  useInterval(() => load(false), active ? TASKS_POLL_MS : null);
  const refresh = useCallback(() => load(true), [load]);
  const put = useCallback((task: TaskView) => {
    setSource((prev) => {
      if (prev.state !== "ok") return loaded([task]);
      const has = prev.data.some((t) => t.id === task.id);
      return { ...prev, data: has ? prev.data.map((t) => (t.id === task.id ? task : t)) : [task, ...prev.data] };
    });
  }, []);
  return {
    tasks: source.state === "ok" ? source.data : [],
    stale: source.state === "ok" && Boolean(source.stale),
    refresh,
    put,
    chatAnswer,
    putChatAnswer: setChatAnswer
  };
}

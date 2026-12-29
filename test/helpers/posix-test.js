// `test` for files whose fake helper is a POSIX shell script, or that check Mac and Linux paths: skipped on Windows, with
// the reason. A screen task, its safety net and its secret-place checks are Mac work: Agent OS itself refuses full access and app control there ("works only on a Mac for now").
import nodeTest from "node:test";

export const test =
  process.platform === "win32" ? (name) => nodeTest(name, { skip: "the fake helper is a POSIX script" }, () => {}) : nodeTest;
export default test;

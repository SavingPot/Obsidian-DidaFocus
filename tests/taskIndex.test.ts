import assert from "node:assert/strict";
import { resolveTaskIndex } from "../src/taskIndex";

const tasks = [
    { id: "done-1", didaId: "done-1" },
    { id: "task-a", didaId: "task-a" },
    { id: "task-b", didaId: "task-b" }
];

const visibleTasks = tasks.filter((task) => task.id !== "done-1");
const visibleTask = visibleTasks[0];

assert.equal(
    resolveTaskIndex(tasks, visibleTask, 0),
    1,
    "visible list index must not be reused as the settings.tasks index"
);

assert.equal(
    resolveTaskIndex(tasks, { id: "local-only", didaId: null }, 5),
    -1,
    "nonexistent tasks should not resolve to an arbitrary fallback index"
);

assert.equal(
    resolveTaskIndex(tasks, { id: "removed-child" }, 1),
    -1,
    "stale task with an id must not fall back to a visible index"
);
assert.equal(resolveTaskIndex(tasks, {}, 1), 1, "identity-less placeholder may still use a visible index");

console.log("taskIndex regression test passed");

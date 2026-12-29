import { strict as assert } from "assert";
import { insertNativeSubtaskLine, removeNativeTaskLine } from "../src/nativeSubtaskProjection";
import { DidaTask } from "../src/types";

const parentId = "parent123";
const childId = "child123";

function makeTask(overrides: Partial<DidaTask> = {}): DidaTask {
    return {
        id: "local-child",
        didaId: childId,
        title: "子任务",
        content: "",
        status: 0,
        projectId: "p1",
        projectName: "项目",
        ...overrides
    };
}

{
    const content = [
        `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `- [ ] 另一个任务`
    ].join("\n");
    const updated = insertNativeSubtaskLine(content, parentId, makeTask({
        dueDate: "2026-06-10T00:00:00+0800",
        startDate: "2026-06-10T00:00:00+0800",
        isAllDay: true,
        priority: 3,
        tags: ["工作", "带 空格"]
    }));
    const lines = updated.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[1].startsWith("\t- [ ] 子任务 "));
    assert.ok(lines[1].includes(`[🔗Dida](obsidian://dida-task?didaId=${childId})`));
    assert.ok(lines[1].includes("📅 2026-06-10"));
    assert.ok(lines[1].includes("🟡"));
    assert.ok(lines[1].includes("🏷️ #工作 #带%20空格"));
    assert.ok(lines[1].includes("^[项目]"));
    assert.equal(lines[2], "- [ ] 另一个任务");
}

{
    const content = [
        `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `  - [ ] 已有子任务`,
        `    - [ ] 孙任务`,
        `- [ ] 兄弟任务`
    ].join("\n");
    const updated = insertNativeSubtaskLine(content, parentId, makeTask());
    const lines = updated.split("\n");
    assert.equal(lines.length, 5);
    assert.equal(lines[3], `  - [ ] 子任务 [🔗Dida](obsidian://dida-task?didaId=${childId}) ⚪ ^[项目]`);
    assert.equal(lines[4], "- [ ] 兄弟任务");
}

{
    const content = [
        `- [ ] 根任务`,
        `    - [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `      主任务说明`,
        `    - [ ] 兄弟任务`
    ].join("\n");
    const updated = insertNativeSubtaskLine(content, parentId, makeTask());
    const lines = updated.split("\n");
    assert.equal(lines.length, 5);
    assert.equal(lines[3], `        - [ ] 子任务 [🔗Dida](obsidian://dida-task?didaId=${childId}) ⚪ ^[项目]`);
    assert.equal(lines[4], "    - [ ] 兄弟任务");
}

{
    const content = [
        `> - [ ] 引用主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `> - [ ] 引用兄弟任务`
    ].join("\n");
    const updated = insertNativeSubtaskLine(content, parentId, makeTask());
    const lines = updated.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[1].startsWith(`> \t- [ ] 子任务 [🔗Dida](obsidian://dida-task?didaId=${childId}) ⚪`));
    assert.equal(lines[2], "> - [ ] 引用兄弟任务");
}

{
    const content = [
        "```md",
        `- [ ] 代码块里的假任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        "```",
        `- [ ] 真实主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`
    ].join("\n");
    const updated = insertNativeSubtaskLine(content, parentId, makeTask());
    const lines = updated.split("\n");
    assert.equal(lines.length, 5);
    assert.equal(lines[3], `- [ ] 真实主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`);
    assert.ok(lines[4].startsWith("\t- [ ] 子任务 "));
}

{
    const content = [
        `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `  - [ ] 子任务 [🔗Dida](obsidian://dida-task?didaId=${childId})`
    ].join("\n");
    assert.equal(insertNativeSubtaskLine(content, parentId, makeTask()), content);
}

{
    const content = `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`;
    assert.equal(insertNativeSubtaskLine(content, "missing-parent", makeTask()), content);
    assert.equal(insertNativeSubtaskLine(content, parentId, makeTask({ didaId: null })), content);
}

{
    const content = [
        `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`,
        `  - [ ] 子任务 [🔗Dida](obsidian://dida-task?didaId=${childId})`,
        `  - [ ] 兄弟子任务 [🔗Dida](obsidian://dida-task?didaId=other123)`
    ].join("\n");
    const updated = removeNativeTaskLine(content, childId);
    const lines = updated.split("\n");
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`);
    assert.equal(lines[1], `  - [ ] 兄弟子任务 [🔗Dida](obsidian://dida-task?didaId=other123)`);
}

{
    const content = [
        "```md",
        `- [ ] 代码块里的假任务 [🔗Dida](obsidian://dida-task?didaId=${childId})`,
        "```",
        `- [ ] 真实子任务 [🔗Dida](obsidian://dida-task?didaId=${childId})`
    ].join("\n");
    const updated = removeNativeTaskLine(content, childId);
    const lines = updated.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[1].includes("代码块里的假任务"));
    assert.equal(lines[2], "```");
}

{
    const content = `- [ ] 主任务 [🔗Dida](obsidian://dida-task?didaId=${parentId})`;
    assert.equal(removeNativeTaskLine(content, childId), content);
    assert.equal(removeNativeTaskLine(content, ""), content);
}

console.log("native subtask projection tests passed");

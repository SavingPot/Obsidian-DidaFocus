import assert from "node:assert/strict";
import Module from "node:module";

export {};

const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") {
        return {
            Notice: class Notice { constructor(_message?: string) { } },
            Platform: { isMobile: false },
            ItemView: class ItemView { },
            Component: class Component { },
            MarkdownRenderChild: class MarkdownRenderChild { },
            Modal: class Modal { },
            SuggestModal: class SuggestModal { },
            Plugin: class Plugin { },
            PluginSettingTab: class PluginSettingTab { },
            Setting: class Setting { },
            TFile: class TFile { },
            WorkspaceLeaf: class WorkspaceLeaf { },
            getIconIds: () => [],
            normalizePath: (value: string) => value.replace(/\/+/g, "/"),
            setIcon: () => { },
            setTooltip: () => { }
        };
    }
    if (request === "electron") return {};
    return originalLoad.call(this, request, parent, isMain);
};

async function run() {
    (globalThis as any).window = {
        setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
        clearTimeout: (timer: number) => clearTimeout(timer)
    };

    const { applyParsedLineFieldChanges, canonicalRepeatFlag } = require("../src/markdownTaskFieldSync");
    const { formatTaskLineFromTask, makeLocalDateTime, parseTaskLine } = require("../src/taskLineFormat");

    const link = (id: string) => `[🔗Dida](obsidian://dida-task?didaId=${id})`;

    // 1. 完全一致的 Markdown 行不会误改任务（包括详细周重复规则与行内 every week 的等价比较）。
    {
        const task: any = {
            id: "local-1",
            didaId: "id1",
            title: "Full task",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-06-10", 9, 0),
            dueDate: makeLocalDateTime("2026-06-10", 10, 30),
            isAllDay: false,
            priority: 5,
            repeatFlag: "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO",
            tags: ["work", "home"],
            reminders: [{ minutes: 5 }]
        };
        const line = formatTaskLineFromTask(task, "", "", "Untitled");
        const parsed = parseTaskLine(line);
        assert.ok(parsed);
        const result = applyParsedLineFieldChanges(task, parsed);
        assert.equal(result.changed, false);
        assert.equal(task.priority, 5);
        assert.equal(task.repeatFlag, "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO");
        assert.deepEqual(task.tags, ["work", "home"]);
        assert.equal(canonicalRepeatFlag("RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO"), canonicalRepeatFlag("RRULE:FREQ=WEEKLY;INTERVAL=1"));
    }

    // 2. 删除所有同步字段后，本地字段全部清空。
    {
        const task: any = {
            id: "local-2",
            didaId: "id2",
            title: "Draft",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-06-10", 9, 0),
            dueDate: makeLocalDateTime("2026-06-10", 10, 0),
            isAllDay: false,
            priority: 5,
            repeatFlag: "RRULE:FREQ=DAILY;INTERVAL=1",
            tags: ["work"],
            reminders: [{ minutes: 10 }]
        };
        const parsed = parseTaskLine(`- [ ] Draft ${link("id2")}`);
        assert.ok(parsed);
        const result = applyParsedLineFieldChanges(task, parsed);
        assert.equal(result.title, false);
        assert.equal(result.schedule, true);
        assert.equal(result.priority, true);
        assert.equal(result.repeat, true);
        assert.equal(result.tags, true);
        assert.equal(result.changed, true);
        assert.equal(task.startDate, null);
        assert.equal(task.dueDate, null);
        assert.equal(task.isAllDay, false);
        assert.deepEqual(task.reminders, []);
        assert.equal(task.priority, 0);
        assert.equal(task.repeatFlag, undefined);
        assert.deepEqual(task.tags, []);
    }

    // 3. 只删除日期字段时，其余字段保持不变。
    {
        const task: any = {
            id: "local-3",
            didaId: "id3",
            title: "Partial",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-06-10", 0, 0),
            dueDate: makeLocalDateTime("2026-06-10", 0, 0),
            isAllDay: true,
            priority: 3,
            repeatFlag: "RRULE:FREQ=DAILY;INTERVAL=1",
            tags: ["work"],
            reminders: [{ minutes: 15 }]
        };
        const parsed = parseTaskLine(`- [ ] Partial ${link("id3")} 🟡 🔁 every day 🏷️ #work`);
        assert.ok(parsed);
        const result = applyParsedLineFieldChanges(task, parsed);
        assert.equal(result.schedule, true);
        assert.equal(result.priority, false);
        assert.equal(result.repeat, false);
        assert.equal(result.tags, false);
        assert.equal(task.dueDate, null);
        assert.deepEqual(task.reminders, []);
        assert.equal(task.priority, 3);
        assert.equal(task.repeatFlag, "RRULE:FREQ=DAILY;INTERVAL=1");
    }

    // 4. 删除时间段变成全天：保留日期，清除具体时刻。
    {
        const task: any = {
            id: "local-4",
            didaId: "id4",
            title: "Timed",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-06-10", 9, 0),
            dueDate: makeLocalDateTime("2026-06-10", 10, 0),
            isAllDay: false,
            priority: 0,
            tags: []
        };
        const parsed = parseTaskLine(`- [ ] Timed ${link("id4")} 📅 2026-06-10`);
        assert.ok(parsed);
        const result = applyParsedLineFieldChanges(task, parsed);
        assert.equal(result.schedule, true);
        assert.equal(task.isAllDay, true);
        assert.equal(new Date(task.dueDate).getHours(), 0);
        assert.equal(new Date(task.dueDate).getMinutes(), 0);
    }

    // 5. 单点时间（本地 startDate 为空、dueDate 有时刻）与行内相同时间视为一致。
    {
        const task: any = {
            id: "local-5",
            didaId: "id5",
            title: "Point",
            projectId: "inbox",
            status: 0,
            startDate: null,
            dueDate: makeLocalDateTime("2026-06-10", 9, 0),
            isAllDay: false,
            priority: 0,
            tags: []
        };
        const parsed = parseTaskLine(`- [ ] Point ${link("id5")} [09:00 - 09:00] 📅 2026-06-10`);
        assert.ok(parsed);
        const result = applyParsedLineFieldChanges(task, parsed);
        assert.equal(result.schedule, false);
        assert.equal(result.changed, false);
    }

    // 6. 空标题不覆盖原任务标题；标签删除可清空；标签顺序不同不误判。
    {
        const task: any = {
            id: "local-6",
            didaId: "id6",
            title: "Keep title",
            projectId: "inbox",
            status: 0,
            priority: 0,
            tags: ["home", "work"]
        };
        const parsedEmptyTitle = parseTaskLine(`- [ ] ${link("id6")}`);
        assert.ok(parsedEmptyTitle);
        const result = applyParsedLineFieldChanges(task, parsedEmptyTitle);
        assert.equal(result.title, false);
        assert.equal(task.title, "Keep title");
        assert.equal(result.tags, true);
        assert.deepEqual(task.tags, []);

        task.tags = ["home", "work"];
        const parsedReordered = parseTaskLine(`- [ ] Keep title ${link("id6")} 🏷️ #work #home`);
        assert.ok(parsedReordered);
        const reorderedResult = applyParsedLineFieldChanges(task, parsedReordered);
        assert.equal(reorderedResult.tags, false);
        assert.deepEqual(task.tags, ["home", "work"]);
    }

    // 7. 编辑器手动删掉同步字段后，经防抖触发反向同步并推送到远端。
    {
        const DidaFocusPlugin = require("../src/main").default;
        const plugin: any = new DidaFocusPlugin();
        const remoteUpdates: any[] = [];
        const task: any = {
            id: "local-7",
            didaId: "id7",
            title: "Manual clear",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-06-10", 9, 0),
            dueDate: makeLocalDateTime("2026-06-10", 10, 0),
            isAllDay: false,
            priority: 5,
            repeatFlag: "RRULE:FREQ=DAILY;INTERVAL=1",
            tags: ["work"],
            reminders: [{ minutes: 5 }]
        };
        plugin.settings = {
            enableNativeTaskSync: true,
            accessToken: "fake-access-token",
            tasks: [task]
        };
        plugin.refreshTaskView = () => { };
        plugin.saveSettings = async () => { };
        plugin.t = (key: string) => key;
        plugin.updateTaskInDidaList = async (updated: any) => {
            remoteUpdates.push({
                didaId: updated.didaId,
                dueDate: updated.dueDate,
                priority: updated.priority,
                repeatFlag: updated.repeatFlag,
                tags: updated.tags ? updated.tags.slice() : updated.tags
            });
        };

        const line = `- [ ] Manual clear ${link("id7")}`;
        const editor = {
            getCursor: () => ({ line: 0, ch: line.length }),
            getLine: () => line
        };
        plugin.handleEditorChange(editor as any, {});
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.equal(task.dueDate, null);
        assert.equal(task.startDate, null);
        assert.equal(task.priority, 0);
        assert.equal(task.repeatFlag, undefined);
        assert.deepEqual(task.tags, []);
        assert.equal(remoteUpdates.length, 1);
        assert.equal(remoteUpdates[0].didaId, "id7");
        assert.equal(remoteUpdates[0].dueDate, null);
        assert.equal(remoteUpdates[0].priority, 0);
        assert.deepEqual(remoteUpdates[0].tags, []);

        const noChangeParsed = parseTaskLine(line);
        const changedAgain = await plugin.syncMarkdownTaskFieldsToTask("id7", noChangeParsed);
        assert.equal(changedAgain, false);
        assert.equal(remoteUpdates.length, 1);
    }

    // 8. 清空重复规则后更新载荷必须显式发送空 repeatFlag，否则远端保留旧规则，刷新会复活。
    {
        const { TaskSyncService } = require("../src/sync/TaskSyncService");
        const payloads: any[] = [];
        const plugin: any = {
            settings: { tasks: [], accessToken: "fake-access-token", pendingSyncOperations: [] },
            apiClient: {
                buildApiUrl: (path: string) => `https://api.example.test${path}`,
                makeAuthenticatedRequest: async (_url: string, init: any) => {
                    payloads.push(JSON.parse(init.body));
                    return { ok: true, status: 200, async json() { return {}; } };
                }
            },
            t: (key: string) => key,
            saveSettings: async () => { },
            isNoteSyncTaskLike: () => false,
            getUserTimeZone: () => "Asia/Shanghai"
        };
        const service = new TaskSyncService(plugin);
        const task: any = {
            id: "local-8",
            didaId: "dida-8",
            title: "Clear repeat",
            projectId: "p1",
            status: 0,
            repeatFlag: undefined
        };
        await service.updateTaskInDidaList(task, false, false);
        assert.equal(payloads.length, 1);
        assert.equal(payloads[0].repeatFlag, "");
    }

    // 9. 被外部插件改写成编号 / 项目符号列表项的关联行，修改标题仍能反向同步。
    {
        const { parseLinkedTaskLine } = require("../src/taskLineFormat");
        const numbered = parseLinkedTaskLine(`1. 新标题 ${link("id9")} 📅 2026-06-10 🔴`);
        assert.ok(numbered);
        assert.equal(numbered.didaId, "id9");
        assert.equal(numbered.title, "新标题");
        assert.equal(numbered.priority, 5);
        const bulletWithDoneDate = parseLinkedTaskLine(`- 已完成标题 ${link("id9")} ✅ 2026-06-10`);
        assert.ok(bulletWithDoneDate);
        assert.equal(bulletWithDoneDate.title, "已完成标题");

        const DidaFocusPlugin = require("../src/main").default;
        const plugin: any = new DidaFocusPlugin();
        const remoteUpdates: any[] = [];
        const task: any = {
            id: "local-9",
            didaId: "id9",
            title: "旧标题",
            projectId: "inbox",
            status: 2,
            priority: 0,
            tags: []
        };
        plugin.settings = {
            enableNativeTaskSync: true,
            accessToken: "fake-access-token",
            tasks: [task],
            completedTasks: [{ didaId: "id9", title: "旧标题", status: 2 }]
        };
        plugin.refreshTaskView = () => { };
        plugin.saveSettings = async () => { };
        plugin.t = (key: string) => key;
        plugin.updateTaskInDidaList = async (updated: any) => {
            remoteUpdates.push(updated.title);
        };
        const line = `1. 新标题 ${link("id9")}`;
        const editor = {
            getCursor: () => ({ line: 0, ch: line.length }),
            getLine: () => line
        };
        plugin.handleEditorChange(editor as any, {});
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.equal(task.title, "新标题");
        assert.equal(plugin.settings.completedTasks[0].title, "新标题");
        assert.deepEqual(remoteUpdates, ["新标题"]);
    }

    console.log("markdown task field sync tests passed");
}

run()
    .finally(() => {
        (Module as any)._load = originalLoad;
    })
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });

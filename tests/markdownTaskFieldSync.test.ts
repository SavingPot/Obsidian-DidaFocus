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

    // 10. 全天 / 定时跨月跨年经 Markdown 生成→解析→字段同步完整往返，开始日不丢失。
    {
        const allDayTask: any = {
            id: "local-cross-allday",
            didaId: "crossallday",
            title: "All day cross year",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-12-30", 0, 0),
            dueDate: makeLocalDateTime("2027-01-03", 0, 0),
            isAllDay: true,
            priority: 0,
            tags: []
        };
        const line = formatTaskLineFromTask(allDayTask, "", "", "Untitled");
        assert.ok(line.includes("📅 2026-12-30 → 2027-01-03"), line);
        const parsed = parseTaskLine(line)!;
        const sameResult = applyParsedLineFieldChanges(allDayTask, parsed);
        assert.equal(sameResult.changed, false, "往返后不应误判字段变化");
        assert.equal(new Date(allDayTask.startDate).getFullYear(), 2026);
        assert.equal(new Date(allDayTask.startDate).getMonth(), 11);
        assert.equal(new Date(allDayTask.startDate).getDate(), 30);
        assert.equal(new Date(allDayTask.dueDate).getMonth(), 0);
        assert.equal(new Date(allDayTask.dueDate).getDate(), 3);

        // 手动把范围行改成 12/28 → 01/05：开始日和结束日都被更新
        const editedLine = line.replace("📅 2026-12-30 → 2027-01-03", "📅 2026-12-28 → 2027-01-05");
        const editedParsed = parseTaskLine(editedLine)!;
        const editResult = applyParsedLineFieldChanges(allDayTask, editedParsed);
        assert.equal(editResult.schedule, true);
        const newStart = new Date(allDayTask.startDate);
        const newDue = new Date(allDayTask.dueDate);
        assert.deepEqual([newStart.getFullYear(), newStart.getMonth() + 1, newStart.getDate()], [2026, 12, 28]);
        assert.deepEqual([newDue.getFullYear(), newDue.getMonth() + 1, newDue.getDate()], [2027, 1, 5]);
        assert.equal(allDayTask.isAllDay, true);
        assert.equal(editedParsed.title, "All day cross year");

        // 定时跨月跨年往返
        const timedTask: any = {
            id: "local-cross-timed",
            didaId: "crosstimed",
            title: "Timed cross year",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-12-30", 21, 15),
            dueDate: makeLocalDateTime("2027-01-02", 7, 45),
            isAllDay: false,
            priority: 3,
            tags: []
        };
        const timedLine = formatTaskLineFromTask(timedTask, "", "", "Untitled");
        assert.ok(timedLine.includes("[21:15 - 07:45]"), timedLine);
        assert.ok(timedLine.includes("📅 2026-12-30 → 2027-01-02"), timedLine);
        const timedParsed = parseTaskLine(timedLine)!;
        const timedSame = applyParsedLineFieldChanges(timedTask, timedParsed);
        assert.equal(timedSame.changed, false, "定时跨日往返后不应误判字段变化");

        // 手动把定时范围行改期：起止自然日与时刻同步更新
        const manualTimed = parseTaskLine(`- [ ] Timed cross year ${link("crosstimed")} [22:05 - 06:50] 📅 2026-12-29 → 2027-01-04 🟡`)!;
        const manualResult = applyParsedLineFieldChanges(timedTask, manualTimed);
        assert.equal(manualResult.schedule, true);
        const tStart = new Date(timedTask.startDate);
        const tDue = new Date(timedTask.dueDate);
        assert.deepEqual([tStart.getFullYear(), tStart.getMonth() + 1, tStart.getDate(), tStart.getHours(), tStart.getMinutes()], [2026, 12, 29, 22, 5]);
        assert.deepEqual([tDue.getFullYear(), tDue.getMonth() + 1, tDue.getDate(), tDue.getHours(), tDue.getMinutes()], [2027, 1, 4, 6, 50]);
        assert.equal(timedTask.isAllDay, false);

        // 第二次解析同样内容不会重复触发同步
        const repeatResult = applyParsedLineFieldChanges(timedTask, parseTaskLine(timedLine.replace("21:15", "22:05").replace("07:45", "06:50").replace("2026-12-30", "2026-12-29").replace("2027-01-02", "2027-01-04"))!);
        assert.equal(repeatResult.changed, false);
    }

    // 12. 真实 TaskSyncService deferred 响应回归：A 在途时发生时间线 B 改期，A 的旧响应不得覆盖 B 的日期/etag、不得 clearOperation。
    {
        const { TaskSyncService } = require("../src/sync/TaskSyncService");

        const initialStart = makeLocalDateTime("2026-12-30", 9, 0);
        const initialDue = makeLocalDateTime("2027-01-01", 18, 0);
        const responseStart = makeLocalDateTime("2027-02-10", 11, 0);
        const responseDue = makeLocalDateTime("2027-02-11", 12, 0);

        const runScenario = async (scenario: { initialUpdatedAt?: string; editDuringFlight?: (task: any) => void }) => {
            let resolveHttp!: (value: any) => void;
            let signalRequestSent!: () => void;
            const requestSent = new Promise<void>((resolve) => { signalRequestSent = resolve; });
            const httpResponse = new Promise<any>((resolve) => { resolveHttp = resolve; });
            const payloads: any[] = [];
            let clearOperationCalls = 0;
            let saveSettingsCalls = 0;
            let saveCallsBeforeResponse = 0;

            const task: any = {
                id: "local-inflight",
                didaId: "dida-inflight",
                title: "In flight cross day",
                projectId: "p1",
                status: 0,
                startDate: initialStart,
                dueDate: initialDue,
                isAllDay: false,
                timeZone: "Asia/Shanghai",
                priority: 1,
                sortOrder: 12,
                repeatFlag: null,
                etag: "etag-before-request",
                modifiedTime: "2026-12-29T08:00:00+0800"
            };
            if ("initialUpdatedAt" in scenario) {
                if (scenario.initialUpdatedAt !== undefined) task.updatedAt = scenario.initialUpdatedAt;
            } else {
                task.updatedAt = "2026-12-30T00:00:00.000Z";
            }

            const plugin: any = {
                settings: { tasks: [task], accessToken: "fake-access-token", pendingSyncOperations: [] },
                apiClient: {
                    buildApiUrl: (path: string) => `https://api.example.test${path}`,
                    makeAuthenticatedRequest: async (_url: string, init: any) => {
                        payloads.push(JSON.parse(init.body));
                        signalRequestSent();
                        return httpResponse;
                    }
                },
                t: (key: string) => key,
                saveSettings: async () => { saveSettingsCalls++; },
                isNoteSyncTaskLike: () => false,
                getUserTimeZone: () => "Asia/Shanghai"
            };

            const service = new TaskSyncService(plugin);
            const originalClearOperation = service.clearOperation.bind(service);
            (service as any).clearOperation = async (t: any) => {
                clearOperationCalls++;
                return originalClearOperation(t);
            };

            const promise = service.updateTaskInDidaList(task, true, true);
            await requestSent;
            assert.equal(payloads.length, 1, "A 请求已发出且在响应返回前等待");
            assert.equal(clearOperationCalls, 0);
            assert.equal(plugin.settings.pendingSyncOperations.length, 1, "trackPending=true 已写入待同步保护");

            saveCallsBeforeResponse = saveSettingsCalls;
            if (scenario.editDuringFlight) scenario.editDuringFlight(task);
            const updatedAtBeforeResponse = task.updatedAt;

            resolveHttp({
                ok: true,
                status: 200,
                json: async () => ({
                    startDate: responseStart,
                    dueDate: responseDue,
                    timeZone: "UTC",
                    modifiedTime: "2026-12-31T23:00:00+0800",
                    etag: "etag-from-a-response",
                    priority: 5,
                    sortOrder: 999
                })
            });
            await promise;

            return {
                task,
                payloadA: payloads[0],
                initialStart,
                initialDue,
                updatedAtBeforeResponse,
                clearOperationCalls,
                pendingOps: plugin.settings.pendingSyncOperations.slice(),
                saveCallsDuringResponse: saveSettingsCalls - saveCallsBeforeResponse
            };
        };

        // 场景 A：请求在途时时间线 B 改了 start/due/updatedAt → 旧响应全部字段与 etag 不写入、不清 pending，但仍 saveSettings
        const bStart = makeLocalDateTime("2027-01-02", 10, 0);
        const bDue = makeLocalDateTime("2027-01-05", 17, 30);
        const staleResult = await runScenario({
            editDuringFlight: (task) => {
                task.startDate = bStart;
                task.dueDate = bDue;
                task.updatedAt = "2027-01-01T12:34:56.000Z";
            }
        });
        // A 发出的 payload 确实是旧跨日日期
        assert.equal(staleResult.payloadA.startDate, staleResult.initialStart);
        assert.equal(staleResult.payloadA.dueDate, staleResult.initialDue);
        assert.ok(staleResult.payloadA.startDate.includes("2026-12-30"));
        assert.ok(staleResult.payloadA.dueDate.includes("2027-01-01"));

        assert.equal(staleResult.task.startDate, bStart, "B 的 startDate 不被旧响应覆盖");
        assert.equal(staleResult.task.dueDate, bDue, "B 的 dueDate 不被旧响应覆盖");
        assert.equal(staleResult.task.etag, "etag-before-request", "B 任务 etag 不被旧响应覆盖");
        assert.equal(staleResult.task.updatedAt, staleResult.updatedAtBeforeResponse, "updatedAt 不被旧响应改成当前时间");
        assert.equal(staleResult.task.timeZone, "Asia/Shanghai", "timeZone 不被旧响应覆盖");
        assert.equal(staleResult.task.modifiedTime, "2026-12-29T08:00:00+0800", "modifiedTime 不被旧响应覆盖");
        assert.equal(staleResult.task.priority, 1, "priority 不被旧响应覆盖");
        assert.equal(staleResult.task.sortOrder, 12, "sortOrder 不被旧响应覆盖");
        assert.equal(staleResult.clearOperationCalls, 0, "旧响应未调用 clearOperation");
        assert.equal(staleResult.pendingOps.length, 1, "待同步保护不被旧响应清掉");
        assert.equal(staleResult.pendingOps[0].localTaskId, staleResult.task.id);
        assert.ok(staleResult.saveCallsDuringResponse >= 1, "仍执行了 saveSettings 持久化最新内存与 pending");

        // 场景 B：请求期间无后续编辑 → 原有合并、etag/priority/sortOrder 与 clearOnSuccess 完全不变
        const normalResult = await runScenario({});
        assert.equal(normalResult.task.startDate, responseStart, "无后续编辑时正常合并远端 startDate");
        assert.equal(normalResult.task.dueDate, responseDue, "无后续编辑时正常合并远端 dueDate");
        assert.equal(normalResult.task.etag, "etag-from-a-response", "无后续编辑时正常合并 etag");
        assert.equal(normalResult.task.timeZone, "UTC");
        assert.equal(normalResult.task.modifiedTime, "2026-12-31T23:00:00+0800");
        assert.equal(normalResult.task.priority, 5);
        assert.equal(normalResult.task.sortOrder, 999);
        assert.notEqual(normalResult.task.updatedAt, normalResult.updatedAtBeforeResponse, "正常路径 updatedAt 刷新");
        assert.equal(normalResult.clearOperationCalls, 1, "正常路径 clearOperation 按 clearOnSuccess 调用一次");
        assert.equal(normalResult.pendingOps.length, 0, "正常路径 pending 已清理");

        // 场景 C：updatedAt 两边都为 undefined → 不判 stale，正常合并
        const undefinedUpdatedAtResult = await runScenario({ initialUpdatedAt: undefined });
        assert.equal(undefinedUpdatedAtResult.task.startDate, responseStart);
        assert.equal(undefinedUpdatedAtResult.task.dueDate, responseDue);
        assert.equal(undefinedUpdatedAtResult.task.etag, "etag-from-a-response");
        assert.equal(undefinedUpdatedAtResult.clearOperationCalls, 1, "两者均 undefined 不判 stale");
        assert.equal(undefinedUpdatedAtResult.pendingOps.length, 0);
    }

    // 13. updateTaskInDidaList 的 content 在 resolveRemoteParentId/ProjectId await 之后与 payload/requestUpdatedAt 同一同步快照读取
    {
        const { TaskSyncService } = require("../src/sync/TaskSyncService");
        const payloads: any[] = [];
        let releaseParentGate!: () => void;
        let signalGateEntered!: () => void;
        const gateEntered = new Promise<void>((resolve) => { signalGateEntered = resolve; });
        const parentGate = new Promise<void>((resolve) => { releaseParentGate = resolve; });

        const plugin: any = {
            settings: { tasks: [], accessToken: "fake-access-token", pendingSyncOperations: [] },
            apiClient: {
                buildApiUrl: (path: string) => `https://api.example.test${path}`,
                makeAuthenticatedRequest: async (_url: string, init: any) => {
                    payloads.push(JSON.parse(init.body));
                    return { ok: true, status: 200, async json() { return { etag: "e-content-1" }; } };
                }
            },
            t: (key: string) => key,
            saveSettings: async () => { },
            isNoteSyncTaskLike: () => false,
            getUserTimeZone: () => "Asia/Shanghai"
        };

        const service = new TaskSyncService(plugin);
        const originalResolveParent = (service as any).resolveRemoteParentId.bind(service);
        (service as any).resolveRemoteParentId = async (task: any, seen?: any) => {
            signalGateEntered();
            await parentGate;
            return originalResolveParent(task, seen);
        };

        const task: any = {
            id: "local-content-snap",
            didaId: "dida-content-snap",
            title: "Content snapshot",
            projectId: "p1",
            status: 0,
            content: "payload 前的旧内容",
            startDate: makeLocalDateTime("2026-12-30", 9, 0),
            dueDate: makeLocalDateTime("2027-01-03", 18, 0),
            isAllDay: false,
            priority: 0,
            updatedAt: "2026-12-30T00:00:00.000Z"
        };
        plugin.settings.tasks.push(task);

        const updatePromise = service.updateTaskInDidaList(task, false, true);
        await gateEntered;
        // 正处于 resolveRemoteParentId 的 await 中：模拟用户/编辑器同步修改 content（updatedAt 不改，模拟同步期间的内容更新）
        task.content = "await 期间写入的最新正文";
        releaseParentGate();
        await updatePromise;

        assert.equal(payloads.length, 1);
        assert.equal(payloads[0].content, "await 期间写入的最新正文", "payload.content 必须是 await 后的最新值而非进入函数时的旧值");
        assert.equal(payloads[0].desc, "await 期间写入的最新正文", "payload.desc 同步使用最新正文");
    }

    // 14. main.ts handleDateChange 清理 newTitle 时兼容 📅 YYYY-MM-DD → YYYY-MM-DD，不残留箭头日期进标题
    {
        const DidaFocusPlugin = require("../src/main").default;
        const plugin: any = new DidaFocusPlugin();
        const task: any = {
            id: "title-clean-1",
            didaId: "dida-title-clean-1",
            title: "旧标题",
            projectId: "inbox",
            status: 0,
            startDate: makeLocalDateTime("2026-12-20", 9, 0),
            dueDate: makeLocalDateTime("2026-12-20", 10, 0),
            isAllDay: false,
            priority: 0
        };
        plugin.settings = { tasks: [task], accessToken: "" };
        plugin.refreshTaskView = () => { };
        plugin.saveSettings = async () => { };
        plugin.t = (key: string) => key;

        await plugin.handleDateChange("dida-title-clean-1", "2027-01-05", "定时新标题 [09:00 - 11:00] 📅 2026-12-30 → 2027-01-03");
        assert.equal(task.title, "定时新标题", "定时范围 📅 后缀整体剥离，不残留 → 日期");

        await plugin.handleDateChange("dida-title-clean-1", "2027-01-06", "全天新标题 📅 2026-12-30 → 2027-01-03");
        assert.equal(task.title, "全天新标题", "全天范围 📅 后缀整体剥离");

        await plugin.handleDateChange("dida-title-clean-1", "2027-01-07", "单日标题 📅 2026-12-30");
        assert.equal(task.title, "单日标题", "旧单日 📅 后缀兼容不变");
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

import assert from "node:assert/strict";
import { commitTaskScheduleChange, TaskScheduleCommitQueue } from "../src/taskScheduleCommit";
import { updateNativeTaskScheduleLines } from "../src/nativeTaskSchedule";
import { moveProjectTimelineTaskSchedule, resizeProjectTimelineTaskSchedule } from "../src/projectTimeline";

function pad2(v: number): string {
    return String(v).padStart(2, "0");
}

function formatLocalIso(date: Date): string {
    const offset = date.getTimezoneOffset();
    const tz = (offset <= 0 ? "+" : "-") + pad2(Math.abs(Math.floor(offset / 60))) + pad2(Math.abs(offset % 60));
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
        + `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${tz}`;
}

function localDate(y: number, m: number, d: number, h: number = 0, min: number = 0): Date {
    return new Date(y, m - 1, d, h, min, 0, 0);
}

async function flushMicrotasks(rounds: number = 4): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
}

async function run() {
    // 1. saveSettings 永不 resolve：内存与 render 在返回前已同步更新；连续改期不被卡死
    {
        const task: any = {
            id: "t1",
            didaId: "d1",
            title: "Task 1",
            projectId: "inbox",
            status: 0,
            startDate: formatLocalIso(localDate(2026, 12, 20, 9, 0)),
            dueDate: formatLocalIso(localDate(2026, 12, 21, 10, 0)),
            isAllDay: false,
            repeatFlag: "RRULE:FREQ=DAILY",
            reminders: [{ id: "r1", trigger: "TRIGGER:PT0S" }]
        };
        const events: string[] = [];
        let saveCalls = 0;
        let remoteCalls = 0;
        const host = {
            settings: { tasks: [task], accessToken: "token" },
            formatDidaDateTime: formatLocalIso,
            saveSettings: () => {
                saveCalls++;
                events.push(`save:${saveCalls}`);
                return new Promise<void>(() => { });
            },
            updateTaskInDidaList: async () => {
                remoteCalls++;
            },
            syncTaskStore: () => { events.push("store"); }
        };

        const move1 = moveProjectTimelineTaskSchedule(task, 10)!; // 12/30 ~ 12/31 20:00 段
        const pending1 = commitTaskScheduleChange(host, task, move1, {
            render: () => {
                events.push("render");
                // render 执行时内存里已是新日期
                assert.ok(task.startDate.includes("2026-12-30"), "render 内读取到的 startDate 已是新值");
                assert.ok(task.dueDate.includes("2026-12-31"));
            }
        });
        assert.ok(pending1, "应返回持久化 Promise");
        let settled1 = false;
        void pending1!.then(() => { settled1 = true; }, () => { settled1 = true; });
        assert.equal(saveCalls, 1, "saveSettings 已发起但尚未 resolve");
        assert.equal(remoteCalls, 0, "save 未完成时不得提前推远端");
        assert.equal(events.slice(0, 3).join(","), "store,render,save:1", "顺序必须是内存→store→render→save");

        // 第一次 save 还挂着，用户再次拖动同一任务：内存与 render 仍然立即更新
        const move2 = resizeProjectTimelineTaskSchedule(task, "due", localDate(2027, 1, 5))!;
        const pending2 = commitTaskScheduleChange(host, task, move2, {
            render: () => { events.push("render2"); }
        });
        assert.ok(pending2);
        assert.ok(task.dueDate.includes("2027-01-05"), "第二次改期不被第一次未完成的 save 阻塞");
        assert.ok(task.startDate.includes("2026-12-30"), "resize 保留开始日与时刻");
        assert.ok(task.startDate.includes("T09:00:00"), "start 时刻保留");
        assert.ok(task.dueDate.includes("T10:00:00"), "due 时刻保留");
        assert.equal(task.repeatFlag, "RRULE:FREQ=DAILY", "repeatFlag 保留");
        assert.deepEqual(task.reminders, [{ id: "r1", trigger: "TRIGGER:PT0S" }], "提醒保留");
        assert.equal(events[events.length - 1], "render2", "第二次 render 同步执行，第二个 save 在队列里等待");
        assert.equal(saveCalls, 1, "同一任务的持久化尾段串行：第二个 save 尚未发起");
        await flushMicrotasks(6);
        assert.equal(settled1, false, "第一次 save 永不 resolve 时返回的 Promise 也保持 pending");
    }

    // 2. 双链模型：同任务 local（save+native）只等前一次 local，不等前一次远端；同任务 remote 仍严格串行；不同任务互不阻塞
    {
        const taskA: any = { id: "a", didaId: "da", title: "A", status: 0, isAllDay: true, dueDate: formatLocalIso(localDate(2026, 12, 20)) };
        const taskB: any = { id: "b", didaId: "db", title: "B", status: 0, isAllDay: true, dueDate: formatLocalIso(localDate(2026, 12, 20)) };
        const tasks = [taskA, taskB];
        const queue = new TaskScheduleCommitQueue();
        const saveResolvers: Array<() => void> = [];
        const log: string[] = [];
        let remoteAInFlight = 0;
        let maxRemoteAConcurrent = 0;
        const remoteAResolvers: Array<() => void> = [];
        const remoteOtherResolvers: Array<() => void> = [];

        const host: any = {
            settings: { tasks, accessToken: "token" },
            formatDidaDateTime: formatLocalIso,
            saveSettings: () => new Promise<void>(resolve => { saveResolvers.push(resolve); }),
            updateTaskInDidaList: (task: any) => {
                log.push(`remote:${task.didaId}:${task.dueDate?.slice(0, 10)}`);
                if (task.didaId === "da") {
                    remoteAInFlight++;
                    maxRemoteAConcurrent = Math.max(maxRemoteAConcurrent, remoteAInFlight);
                    return new Promise<void>(resolve => {
                        remoteAResolvers.push(() => {
                            remoteAInFlight--;
                            resolve();
                        });
                    });
                }
                return new Promise<void>(resolve => {
                    remoteOtherResolvers.push(resolve);
                });
            }
        };

        const doneFlags = { a1: false, a2: false, b1: false };
        const pushA1 = commitTaskScheduleChange(host, taskA, { startDate: null, dueDate: localDate(2026, 12, 25), isAllDay: true, repeatFlag: null }, {
            queue,
            writeNativeLines: (t) => { log.push(`native:${t.didaId}:${t.dueDate?.slice(0, 10)}`); }
        })!.then(() => { doneFlags.a1 = true; });
        const pushA2 = commitTaskScheduleChange(host, taskA, { startDate: null, dueDate: localDate(2026, 12, 28), isAllDay: true, repeatFlag: null }, {
            queue,
            writeNativeLines: (t) => { log.push(`native:${t.didaId}:${t.dueDate?.slice(0, 10)}`); }
        })!.then(() => { doneFlags.a2 = true; });
        const pushB1 = commitTaskScheduleChange(host, taskB, { startDate: null, dueDate: localDate(2027, 1, 2), isAllDay: true, repeatFlag: null }, {
            queue,
            writeNativeLines: (t) => { log.push(`native:${t.didaId}:${t.dueDate?.slice(0, 10)}`); }
        })!.then(() => { doneFlags.b1 = true; });

        assert.equal(taskA.dueDate.slice(0, 10), formatLocalIso(localDate(2026, 12, 28)).slice(0, 10));
        assert.equal(taskB.dueDate.slice(0, 10), formatLocalIso(localDate(2027, 1, 2)).slice(0, 10));

        assert.equal(saveResolvers.length, 2, "A1 与 B1 的 save 在同步阶段即并行发起，A2 local 只等 A1 local 完成（非远端）");
        assert.equal(log.length, 0, "save 未完成时不写原生行也不推远端");

        // 把 taskA 在数组里换到末尾，验证尾部持久化通过身份（id/didaId）找实时任务而不是用过期下标
        tasks.reverse();

        // 释放 A1 的 save：A1 返回 Promise 在 save+native 后 resolve，同时 A1 远端发起（仍 pending），A2 local 立即跟上不再等 A1 远端
        saveResolvers[0]();
        await flushMicrotasks(10);
        assert.ok(log.includes("native:da:2026-12-28"));
        assert.ok(log.includes("remote:da:2026-12-28"));
        assert.ok(!log.some(entry => entry.includes("2026-12-25")), "不会把中间态 12-25 推到原生行或远端");
        assert.equal(doneFlags.a1, true, "A1 返回的 Promise 不等待远端即已 resolve");
        assert.equal(doneFlags.a2, false);
        assert.equal(saveResolvers.length, 3, "A1 远端仍 pending 时 A2 的 save 已在前一次 local 完成后发起");

        // 释放 A2 的 save：A2 save+native 完成，返回 Promise resolve，但 A2 远端仍等 A1 远端结束
        saveResolvers[2]();
        await flushMicrotasks(10);
        assert.equal(doneFlags.a2, true, "A2 的 save+native 在 A1 远端 pending 时已完成且返回 Promise 已 resolve");
        assert.equal(log.filter(entry => entry.startsWith("remote:da")).length, 1, "A2 远端必须等 A1 远端结束才开始");
        assert.equal(remoteAInFlight, 1);

        // 释放 B1 的 save：B 的 local/remote 不与 A 互相阻塞
        saveResolvers[1]();
        await flushMicrotasks(10);
        assert.ok(log.includes("remote:db:2027-01-02"));
        assert.equal(doneFlags.b1, true);

        // 只释放 A1 的远端响应 → A2 的远端现在才发起，且 A 远端并发数始终为 1
        remoteAResolvers.shift()!();
        await flushMicrotasks(10);
        assert.equal(log.filter(entry => entry.startsWith("remote:da")).length, 2, "A1 远端结束后 A2 远端才开始");
        assert.equal(maxRemoteAConcurrent, 1);

        // 释放剩余远端响应收尾
        for (let round = 0; round < 12; round++) {
            saveResolvers.splice(0).forEach(r => r());
            remoteAResolvers.splice(0).forEach(r => r());
            remoteOtherResolvers.splice(0).forEach(r => r());
            await flushMicrotasks(4);
        }
        await Promise.all([pushA1, pushA2, pushB1]);
        assert.equal(maxRemoteAConcurrent, 1, "同一任务的远端更新绝不并发");
        const remoteAEntries = log.filter(entry => entry.startsWith("remote:da"));
        assert.equal(remoteAEntries.length, 2);
        const firstRemoteAIndex = log.indexOf("remote:da:2026-12-28");
        const firstNativeAIndex = log.indexOf("native:da:2026-12-28");
        assert.ok(firstNativeAIndex !== -1 && firstNativeAIndex < firstRemoteAIndex, "A 的原生行回写在远端更新之前");
    }

    // 3. 完整链路集成（假 vault，无 TaskView 实例）：12/30~01/03 内存先改 → render → save → 原生行范围 → 远端
    {
        const didaId = "abc123def456";
        let fileContent = `- [ ] 跨年任务 [🔗Dida](obsidian://dida-task?didaId=${didaId}) 📅 2026-12-20 → 2026-12-21 🔁 every day\n- [ ] 无关行 📅 2026-12-20`;
        const order: string[] = [];
        let savedSnapshotDue = "";
        let remotePayloadDue = "";
        let remoteDoneResolver: (() => void) | null = null;

        const task: any = {
            id: "t9",
            didaId,
            title: "跨年任务",
            projectId: "p1",
            status: 0,
            startDate: formatLocalIso(localDate(2026, 12, 20)),
            dueDate: formatLocalIso(localDate(2026, 12, 21)),
            isAllDay: true,
            priority: 0,
            repeatFlag: "RRULE:FREQ=DAILY"
        };
        const pluginHost: any = {
            _isUpdatingNativeTaskStatus: false,
            t: (key: string) => key === "common.untitledTask" ? "无标题任务" : key,
            settings: { tasks: [task], accessToken: "token" },
            formatDidaDateTime: formatLocalIso,
            saveSettings: async () => {
                order.push("save");
                savedSnapshotDue = task.dueDate;
            },
            updateTaskInDidaList: (t: any) => {
                order.push("remote");
                remotePayloadDue = t.dueDate;
                return new Promise<void>(resolve => {
                    remoteDoneResolver = () => {
                        order.push("remote:done");
                        resolve();
                    };
                });
            }
        };
        const app = {
            vault: {
                getMarkdownFiles: () => [{ path: "note.md" }],
                read: async () => fileContent,
                modify: async (_file: any, next: string) => {
                    order.push("native");
                    fileContent = next;
                }
            }
        };

        const explicitRange = {
            startDate: localDate(2026, 12, 30),
            dueDate: localDate(2027, 1, 3),
            isAllDay: true,
            repeatFlag: task.repeatFlag
        };
        const pending = commitTaskScheduleChange(pluginHost, task, explicitRange, {
            render: () => { order.push("render"); },
            writeNativeLines: async (t, oldDue, newDue) => {
                await updateNativeTaskScheduleLines(pluginHost, app, t, oldDue, newDue);
            }
        });
        assert.deepEqual(order.slice(0, 2), ["render", "save"], "内存更新与 render 完成后立即发起 saveSettings（首个 await 前）");
        assert.equal(new Date(task.dueDate).getDate(), 3);
        assert.equal(new Date(task.startDate).getDate(), 30);

        await pending;
        await flushMicrotasks(2);
        // 远端 Promise 仍 pending，但返回的 Promise 已 resolve，且顺序为 render→save→native→remote 已发起
        assert.deepEqual(order, ["render", "save", "native", "remote"], "返回 Promise resolve 时远端已发起但不必完成，顺序为 render→save→native→remote");
        assert.ok(savedSnapshotDue.includes("2027-01-03"));
        assert.ok(remotePayloadDue.includes("2027-01-03"));
        remoteDoneResolver!();
        await flushMicrotasks(2);
        assert.equal(order[order.length - 1], "remote:done");
        assert.ok(fileContent.includes(`📅 2026-12-30 → 2027-01-03`), `原生行写入范围：${fileContent}`);
        assert.ok(fileContent.includes("🔁 every day"), "原生行重复规则保留");
        assert.ok(fileContent.includes("- [ ] 无关行 📅 2026-12-20"), "无关行不被改动");
        assert.equal(pluginHost._isUpdatingNativeTaskStatus, false, "防重入标记正确复位");
    }

    // 4. 明确回归：远端 Promise pending 时返回 Promise 已在 save+native 后 resolve；第 2 次 save/native 不等第 1 次 remote，第 2 次 remote 仍等第 1 次 remote
    {
        const task: any = { id: "reg-task", didaId: "reg-dida", title: "Reg", status: 0, isAllDay: true, dueDate: formatLocalIso(localDate(2026, 12, 20)) };
        const queue = new TaskScheduleCommitQueue();
        const events: string[] = [];
        let saveCalls = 0;
        let nativeCalls = 0;
        let remoteCalls = 0;
        const remoteResolvers: Array<() => void> = [];

        const host = {
            settings: { tasks: [task], accessToken: "token" },
            formatDidaDateTime: formatLocalIso,
            saveSettings: async () => {
                saveCalls++;
                events.push(`save:${saveCalls}`);
            },
            updateTaskInDidaList: () => {
                remoteCalls++;
                events.push(`remote:${remoteCalls}`);
                return new Promise<void>(resolve => { remoteResolvers.push(resolve); });
            }
        };
        const nativeOpts = (tag: string) => ({
            queue,
            writeNativeLines: (t: any) => {
                nativeCalls++;
                events.push(`native:${tag}:${t.dueDate?.slice(0, 10)}`);
            }
        });

        let done1 = false;
        const p1 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 30), isAllDay: true, repeatFlag: null }, nativeOpts("c1"))!;
        void p1.then(() => { done1 = true; });
        await flushMicrotasks(8);

        assert.equal(done1, true, "远端 Promise 仍 pending 时，返回 Promise 必须已在 save+native 后 resolve");
        assert.equal(saveCalls, 1);
        assert.equal(nativeCalls, 1);
        assert.equal(remoteCalls, 1, "远端已发起但未完成");
        assert.deepEqual(events, ["save:1", "native:c1:2026-12-30", "remote:1"]);

        // 紧接着提交同任务第二次改期：内存立即更新；第 2 次 save/native 在第 1 次 remote pending 时即可完成
        let done2 = false;
        const p2 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2027, 1, 4), isAllDay: true, repeatFlag: null }, nativeOpts("c2"))!;
        void p2.then(() => { done2 = true; });
        assert.equal(task.dueDate.slice(0, 10), "2027-01-04", "第二次改期内存同步更新");
        await flushMicrotasks(10);
        assert.equal(saveCalls, 2, "第 2 次 save 不等第 1 次 remote pending，直接执行");
        assert.equal(nativeCalls, 2, "第 2 次 native 不等第 1 次 remote pending，直接执行");
        assert.equal(done2, true, "第 2 次返回 Promise 在第 2 次 save+native 后即 resolve");
        assert.equal(remoteCalls, 1, "第 2 次 remote 仍等第 1 次 remote 结束，尚未发起");
        assert.deepEqual(events, [
            "save:1", "native:c1:2026-12-30", "remote:1",
            "save:2", "native:c2:2027-01-04"
        ]);

        // 释放第一次远端 → 第二次 remote 才执行，且两次返回 Promise 都已 settle
        remoteResolvers.shift()!();
        await flushMicrotasks(10);
        assert.equal(remoteCalls, 2, "第 1 次 remote 释放后第 2 次 remote 发起");
        assert.deepEqual(events, [
            "save:1", "native:c1:2026-12-30", "remote:1",
            "save:2", "native:c2:2027-01-04", "remote:2"
        ]);

        remoteResolvers.shift()!();
        await Promise.all([p1, p2]);
    }

    // 5. 失败语义：save/native 失败返回 Promise reject 且不推远端、队列后续仍可继续；远端失败仍被吞掉不影响返回 Promise
    {
        // 5a. writeNativeLines 失败
        {
            const task: any = { id: "f1", didaId: "fd1", status: 0, isAllDay: true };
            const queue = new TaskScheduleCommitQueue();
            let saveCalls = 0;
            let nativeCalls = 0;
            let remoteCalls = 0;
            let shouldFailNative = true;
            const host = {
                settings: { tasks: [task], accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: async () => { saveCalls++; },
                updateTaskInDidaList: async () => { remoteCalls++; }
            };
            const opts = () => ({
                queue,
                writeNativeLines: async () => {
                    nativeCalls++;
                    if (shouldFailNative) throw new Error("native write failed");
                }
            });

            const p1 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 25), isAllDay: true, repeatFlag: null }, opts())!;
            await assert.rejects(p1, /native write failed/, "native 失败时返回 Promise reject");
            await flushMicrotasks(4);
            assert.equal(remoteCalls, 0, "native 失败不推远端");

            // 队列不被失败卡住：下一次同任务 local/native/remote 正常执行
            shouldFailNative = false;
            const p2 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 26), isAllDay: true, repeatFlag: null }, opts())!;
            await p2;
            await flushMicrotasks(4);
            assert.equal(saveCalls, 2);
            assert.equal(nativeCalls, 2);
            assert.equal(remoteCalls, 1, "前一次失败后队列恢复，后续成功改期正常推远端");
        }

        // 5b. saveSettings 失败
        {
            const task: any = { id: "f2", didaId: "fd2", status: 0, isAllDay: true };
            let nativeCalls = 0;
            let remoteCalls = 0;
            const host = {
                settings: { tasks: [task], accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: async () => { throw new Error("save failed"); },
                updateTaskInDidaList: async () => { remoteCalls++; }
            };
            const p = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 25), isAllDay: true, repeatFlag: null }, {
                writeNativeLines: async () => { nativeCalls++; }
            })!;
            await assert.rejects(p, /save failed/);
            await flushMicrotasks(4);
            assert.equal(nativeCalls, 0);
            assert.equal(remoteCalls, 0);
        }

        // 5c. 远端失败：返回 Promise 仍正常 resolve，远端异常不外溢、队列继续
        {
            const task: any = { id: "f3", didaId: "fd3", status: 0, isAllDay: true };
            const queue = new TaskScheduleCommitQueue();
            let remoteCalls = 0;
            const host = {
                settings: { tasks: [task], accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: async () => { },
                updateTaskInDidaList: async () => {
                    remoteCalls++;
                    throw new Error("remote offline");
                }
            };
            const p1 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 25), isAllDay: true, repeatFlag: null }, { queue })!;
            await p1;
            const p2 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 26), isAllDay: true, repeatFlag: null }, { queue })!;
            await p2;
            for (let i = 0; i < 20 && remoteCalls < 2; i++) await flushMicrotasks(5);
            assert.equal(remoteCalls, 2, "远端 reject 被内部捕获，不会中断队列或产生未处理 rejection");
        }
    }

    // 6. 任务中途被删除或数组换位时：resolveLiveCurrent 返回 null，local/background 均跳过，不回退 targetTask 或 originalIndex 发幽灵 POST
    {
        // 6a. 本地 save 在途时删除任务：原生行回写与远端都不执行；数组里其它任务不被 originalIndex 兜底误写
        {
            const other: any = { id: "other", didaId: "d-other", title: "Other", status: 0, isAllDay: true, dueDate: "other-due" };
            const task: any = { id: "del-1", didaId: "d-del-1", title: "Delete me", status: 0, isAllDay: true, dueDate: "2026-12-20", originalIndex: 0 };
            const tasks = [task];
            let releaseSave!: () => void;
            const saveGate = new Promise<void>(r => { releaseSave = r; });
            let nativeCalls = 0;
            const writtenTasks: any[] = [];
            let remoteCalls = 0;
            const host = {
                settings: { tasks, accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: () => saveGate,
                updateTaskInDidaList: async (t: any) => { remoteCalls++; writtenTasks.push(t); }
            };
            const p = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 30), isAllDay: true, repeatFlag: null }, {
                queue: new TaskScheduleCommitQueue(),
                writeNativeLines: async (t: any) => { nativeCalls++; writtenTasks.push(t); }
            });
            assert.ok(p);

            // 删除 task 并把另一个任务放到原 originalIndex=0 的位置
            tasks.splice(0, 1, other);
            releaseSave();
            await p;
            await flushMicrotasks(6);
            assert.equal(nativeCalls, 0, "任务已删除时不回写原生行");
            assert.equal(remoteCalls, 0, "任务已删除时不发远端 POST");
            assert.deepEqual(writtenTasks, [], "不会误命中 originalIndex 位置的其它任务");
        }

        // 6b. local 2 已完成但 remote 1 仍 pending 时删除任务：remote 2 跳过（不补发幽灵 POST），已返回的 Promise 不挂起
        {
            const task: any = { id: "del-2", didaId: "d-del-2", title: "Delete later", status: 0, isAllDay: true, dueDate: "2026-12-20" };
            const tasks = [task];
            const remoteResolvers: Array<() => void> = [];
            const remoteTargets: any[] = [];
            let saveCalls = 0;
            let nativeCalls = 0;
            const host = {
                settings: { tasks, accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: async () => { saveCalls++; },
                updateTaskInDidaList: (t: any) => {
                    remoteTargets.push(t);
                    return new Promise<void>(r => { remoteResolvers.push(r); });
                }
            };
            const queue = new TaskScheduleCommitQueue();
            const p1 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2026, 12, 30), isAllDay: true, repeatFlag: null }, {
                queue,
                writeNativeLines: async () => { nativeCalls++; }
            })!;
            const p2 = commitTaskScheduleChange(host, task, { startDate: null, dueDate: localDate(2027, 1, 2), isAllDay: true, repeatFlag: null }, {
                queue,
                writeNativeLines: async () => { nativeCalls++; }
            })!;
            await Promise.all([p1, p2]);
            assert.equal(saveCalls, 2, "两次 local save 均已独立完成（不等 remote）");
            assert.equal(nativeCalls, 2);
            assert.equal(remoteTargets.length, 1, "remote 1 已发出，remote 2 在等 remote 1");

            // 在 remote 1 返回前删除任务：remote 2 执行时 resolveLiveCurrent 为 null → 跳过
            tasks.length = 0;
            remoteResolvers.shift()!();
            await flushMicrotasks(10);
            assert.equal(remoteTargets.length, 1, "删除后不会为已删任务补发第 2 次 POST");
        }

        // 6c. 调用 commit 时任务已不在 settings.tasks（只剩 originalIndex 指向别人）：直接返回 null，内存不动别人
        {
            const other: any = { id: "o2", didaId: "d-o2", title: "Keep me", status: 0, isAllDay: true, dueDate: "keep" };
            const deletedRef: any = { id: "gone", didaId: "d-gone", title: "Gone", status: 0, dueDate: "old", originalIndex: 0 };
            let saveCalls = 0;
            const host = {
                settings: { tasks: [other], accessToken: "token" },
                formatDidaDateTime: formatLocalIso,
                saveSettings: async () => { saveCalls++; },
                updateTaskInDidaList: async () => { }
            };
            const result = commitTaskScheduleChange(host, deletedRef, { startDate: null, dueDate: localDate(2027, 2, 2), isAllDay: true, repeatFlag: null });
            assert.equal(result, null);
            assert.equal(other.dueDate, "keep");
            assert.equal(saveCalls, 0);
        }
    }

    console.log("task schedule commit tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exit(1);
});

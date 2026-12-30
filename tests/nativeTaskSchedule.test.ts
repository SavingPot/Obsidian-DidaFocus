import assert from "node:assert/strict";
import {
    updateNativeTaskScheduleLines,
    updateNativeTaskScheduleLinesBatch,
    NativeTaskScheduleLineHost
} from "../src/nativeTaskSchedule";
import { makeLocalDateTime } from "../src/taskLineFormat";

function lineFor(title: string, didaId: string): string {
    return `- [ ] ${title} [🔗Dida](obsidian://dida-task?didaId=${didaId})`;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function run() {
    // 1. 两个不同任务的并发回写落到同一 markdown 文件：互斥链保证串行 read→modify，后写不覆盖先写
    {
        const file = { path: "shared.md" };
        const lines = [
            lineFor("任务A", "didaA"),
            lineFor("任务B", "didaB"),
            "普通说明行",
            lineFor("任务C", "didaC"),
            lineFor("任务D", "didaD")
        ].join("\n");
        let fileContent = lines;

        const host: NativeTaskScheduleLineHost = {
            _isUpdatingNativeTaskStatus: false,
            t: () => "无标题任务"
        };
        const guardStatesDuringIo: Array<boolean | undefined> = [];
        const events: string[] = [];
        let activeWriteUnits = 0;
        let maxActiveWriteUnits = 0;

        const app = {
            vault: {
                getMarkdownFiles: () => [file],
                read: async (_f: any) => {
                    guardStatesDuringIo.push(host._isUpdatingNativeTaskStatus);
                    events.push("read:start");
                    activeWriteUnits++;
                    maxActiveWriteUnits = Math.max(maxActiveWriteUnits, activeWriteUnits);
                    // 人为拉长 read 窗口：若无互斥，第二个任务会在第一个任务 modify 前 read 到旧文件
                    await sleep(20);
                    events.push("read:end");
                    return fileContent;
                },
                modify: async (_f: any, next: string) => {
                    guardStatesDuringIo.push(host._isUpdatingNativeTaskStatus);
                    events.push("modify:start");
                    await sleep(10);
                    fileContent = next;
                    events.push("modify:end");
                    activeWriteUnits--;
                }
            }
        };

        const taskA: any = { id: "a", didaId: "didaA", title: "任务A", startDate: makeLocalDateTime("2026-12-30", 0, 0), dueDate: makeLocalDateTime("2027-01-03", 0, 0), isAllDay: true, priority: 0 };
        const taskB: any = { id: "b", didaId: "didaB", title: "任务B", startDate: makeLocalDateTime("2027-01-05", 0, 0), dueDate: makeLocalDateTime("2027-01-06", 0, 0), isAllDay: true, priority: 0 };
        const taskC: any = { id: "c", didaId: "didaC", title: "任务C", startDate: makeLocalDateTime("2027-02-10", 9, 0), dueDate: makeLocalDateTime("2027-02-10", 10, 0), isAllDay: false, priority: 0 };
        const taskD: any = { id: "d", didaId: "didaD", title: "任务D", startDate: null, dueDate: makeLocalDateTime("2027-03-01", 0, 0), isAllDay: true, priority: 5 };

        // 单任务与批量混合并发发起：全部经过模块级同一互斥链
        const pA = updateNativeTaskScheduleLines(host, app, taskA, null, taskA.dueDate);
        const pBC = updateNativeTaskScheduleLinesBatch(host, app, [taskB, taskC]);
        const pD = updateNativeTaskScheduleLines(host, app, taskD, null, taskD.dueDate);
        await Promise.all([pA, pBC, pD]);

        assert.equal(maxActiveWriteUnits, 1, "read→modify 写单元严格串行，任意时刻只有一个任务在改文件");
        assert.ok(guardStatesDuringIo.length > 0);
        assert.ok(guardStatesDuringIo.every(v => v === true), "每次 read/modify 期间 _isUpdatingNativeTaskStatus 均为 true");
        assert.equal(host._isUpdatingNativeTaskStatus, false, "全部写完后 guard 恢复为调用前的 false");

        const outLines = fileContent.split("\n");
        assert.ok(outLines[0].includes("📅 2026-12-30 → 2027-01-03"), `任务A 行已更新且未被覆盖：${outLines[0]}`);
        assert.ok(outLines[1].includes("📅 2027-01-05 → 2027-01-06"), `任务B 行已更新且未被覆盖：${outLines[1]}`);
        assert.equal(outLines[2], "普通说明行", "非关联行保持不动");
        assert.ok(outLines[3].includes("[09:00 - 10:00]") && outLines[3].includes("📅 2027-02-10"), `批量内定时任务C 行已更新：${outLines[3]}`);
        assert.ok(outLines[4].includes("📅 2027-03-01"), `单任务D 行已更新：${outLines[4]}`);

        // 验证严格交替：每次 read 都对应紧跟的 modify（没有 read/read/modify/modify 交错）
        assert.equal(events[0], "read:start");
        const firstModifyEnd = events.indexOf("modify:end");
        const secondReadStart = events.indexOf("read:start", 1);
        assert.ok(firstModifyEnd !== -1 && firstModifyEnd < secondReadStart, "第一个文件 modify 完成后第二个才开始 read");
    }

    // 2. guard 保存 prev 并恢复 prev：调用前已是 true 时，结束后恢复 true 而不是被改成 false
    {
        const file = { path: "g.md" };
        let fileContent = lineFor("外层标记", "guardDida");
        const host: NativeTaskScheduleLineHost = {
            _isUpdatingNativeTaskStatus: true,
            t: () => "无标题任务"
        };
        const app = {
            vault: {
                getMarkdownFiles: () => [file],
                read: async () => {
                    assert.equal(host._isUpdatingNativeTaskStatus, true);
                    return fileContent;
                },
                modify: async (_f: any, next: string) => {
                    assert.equal(host._isUpdatingNativeTaskStatus, true);
                    fileContent = next;
                }
            }
        };
        const task: any = { id: "g", didaId: "guardDida", title: "外层标记", startDate: null, dueDate: makeLocalDateTime("2026-12-31", 0, 0), isAllDay: true };
        await updateNativeTaskScheduleLines(host, app, task, null, task.dueDate);
        assert.equal(host._isUpdatingNativeTaskStatus, true, "prev 为 true 时恢复为 true");

        host._isUpdatingNativeTaskStatus = false;
        await updateNativeTaskScheduleLinesBatch(host, app, [task]);
        assert.equal(host._isUpdatingNativeTaskStatus, false, "prev 为 false 时恢复为 false");
    }

    console.log("native task schedule tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exit(1);
});

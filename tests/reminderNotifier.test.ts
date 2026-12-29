import assert from "node:assert/strict";
import Module from "node:module";

const obsidianMock = {
    Platform: { isMobile: false, isMobileApp: false },
    Menu: class { },
    setIcon: () => { },
    normalizePath: (path: string) => path,
    TFile: class { },
    Notice: class { constructor(_message: string) { } }
};
const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") return obsidianMock;
    return originalLoad.call(this, request, parent, isMain);
};

const { ReminderNotifier } = require("../src/managers/ReminderNotifier");
const { getReminderSoundGain, playReminderSound, stopReminderSoundLoop } = require("../src/reminderSound");

// 音量设置：百分比 → 增益，默认 150%，范围 0–300%
assert.equal(getReminderSoundGain({}), 1.5);
assert.equal(getReminderSoundGain({ reminderSoundVolume: 150 }), 1.5);
assert.equal(getReminderSoundGain({ reminderSoundVolume: 100 }), 1);
assert.equal(getReminderSoundGain({ reminderSoundVolume: 300 }), 3);
assert.equal(getReminderSoundGain({ reminderSoundVolume: 0 }), 0);
assert.equal(getReminderSoundGain({ reminderSoundVolume: -20 }), 0);
assert.equal(getReminderSoundGain({ reminderSoundVolume: 999 }), 3);

// 循环提醒音：开启后持续重复播放，stop() / stopReminderSoundLoop() 才会停
{
    let setCount = 0;
    let clearCount = 0;
    (globalThis as any).window = {
        setInterval: (_fn: () => void, _ms: number) => {
            setCount++;
            return setCount;
        },
        clearInterval: () => { clearCount++; },
        setTimeout: () => 0,
        clearTimeout: () => { }
    };
    const loopSettings = { reminderSoundEnabled: true, reminderSoundVolume: 150, reminderSoundPreset: "alarm" };
    const stop = playReminderSound({} as any, loopSettings as any, { loop: true });
    assert.equal(setCount, 1, "循环模式会启动重复播放");
    stop();
    assert.equal(clearCount, 1, "stop() 会停止循环");
    stop();
    assert.equal(clearCount, 1, "重复 stop() 不会重复清理");

    playReminderSound({} as any, loopSettings as any, { loop: true });
    stopReminderSoundLoop();
    assert.equal(clearCount, 2, "stopReminderSoundLoop() 会停止当前循环");
    delete (globalThis as any).window;
}

function buildPlugin(tasks: any[], options: { enabled?: boolean } = {}) {
    return {
        settings: {
            enableObsidianReminders: options.enabled !== false,
            tasks,
            firedReminderKeys: {}
        },
        app: {},
        saveSettings: async () => { },
        t: (key: string) => String(key)
    };
}

const firedCount = (plugin: any) => Object.keys(plugin.settings.firedReminderKeys).length;

const due = new Date(2026, 5, 24, 15, 0, 0).toISOString();
const dueMs = new Date(due).getTime();

async function main(): Promise<void> {
    // ── 到期窗口内触发一次，并落盘避免重复 ─────────────────────────────────
    const task = { id: "t1", title: "买牛奶", status: 0, dueDate: due, reminders: [{ id: "r1", trigger: "TRIGGER:-PT15M" }] };
    const plugin = buildPlugin([task]);
    const notifier = new ReminderNotifier(plugin as any);
    await notifier.tick(new Date(dueMs - 15 * 60 * 1000 + 5 * 1000));
    assert.equal(firedCount(plugin), 1, "到期提醒被记录");
    await notifier.tick(new Date(dueMs - 15 * 60 * 1000 + 10 * 1000));
    assert.equal(firedCount(plugin), 1, "同一提醒不重复触发");

    // ── 关闭开关时不触发；已完成任务不触发 ─────────────────────────────────
    const closedTask = { id: "t2", title: "已关闭", status: 0, dueDate: due, reminders: [{ id: "r", trigger: "TRIGGER:PT0S" }] };
    const disabledPlugin = buildPlugin([closedTask], { enabled: false });
    await new ReminderNotifier(disabledPlugin as any).tick(new Date(dueMs + 1000));
    assert.equal(firedCount(disabledPlugin), 0, "开关关闭时不触发");

    const completed = { id: "t3", title: "已完成", status: 2, dueDate: due, reminders: [{ id: "r", trigger: "TRIGGER:PT0S" }] };
    const completedPlugin = buildPlugin([completed]);
    await new ReminderNotifier(completedPlugin as any).tick(new Date(dueMs + 1000));
    assert.equal(firedCount(completedPlugin), 0, "已完成任务不触发");

    // ── 未来提醒不提前触发；超过补发窗口的旧提醒不触发 ─────────────────────
    const future = { id: "t4", title: "未来", status: 0, dueDate: due, reminders: [{ id: "r", trigger: "TRIGGER:PT0S" }] };
    const futurePlugin = buildPlugin([future]);
    await new ReminderNotifier(futurePlugin as any).tick(new Date(dueMs - 60 * 1000));
    assert.equal(firedCount(futurePlugin), 0, "未来提醒不提前触发");

    const old = { id: "t5", title: "过期", status: 0, dueDate: due, reminders: [{ id: "r", trigger: "TRIGGER:PT0S" }] };
    const oldPlugin = buildPlugin([old]);
    await new ReminderNotifier(oldPlugin as any).tick(new Date(dueMs + 10 * 60 * 1000));
    assert.equal(firedCount(oldPlugin), 0, "超过 5 分钟补发窗口的旧提醒不触发");

    // ── 精确调度：下一条提醒按 fireAt 精确计算等待时长，不再等 30 秒轮询 ─────
    {
        const timeoutDelays: number[] = [];
        let nextTimerId = 1;
        (globalThis as any).window = {
            setTimeout: (_fn: () => void, ms?: number) => {
                timeoutDelays.push(Number(ms) || 0);
                return nextTimerId++;
            },
            clearTimeout: () => { },
            setInterval: () => nextTimerId++,
            clearInterval: () => { }
        };
        const nowMs = Date.now();
        const nextDue = new Date(nowMs + 60 * 1000).toISOString();
        const nextTask = { id: "t-next", title: "准点", status: 0, dueDate: nextDue, reminders: [{ id: "r", trigger: "TRIGGER:PT0S" }] };
        const nextPlugin = buildPlugin([nextTask]);
        const nextNotifier = new ReminderNotifier(nextPlugin as any);
        assert.equal(nextNotifier.getNextReminderFireTime(new Date(nowMs)), new Date(nextDue).getTime());
        nextNotifier.start();
        assert.ok(timeoutDelays.some((delay) => delay > 50 * 1000 && delay <= 61 * 1000), "会按精确到期时间安排定时器");
        nextPlugin.settings.firedReminderKeys[`t-next:${new Date(nextDue).getTime()}:TRIGGER:PT0S`] = nowMs;
        assert.equal(nextNotifier.getNextReminderFireTime(new Date(nowMs)), null, "已触发过的提醒不再安排下一次");
        nextNotifier.stop();
        delete (globalThis as any).window;
    }

    // ── 多条提醒各自到点触发，超窗口的不补 ─────────────────────────────────
    const multi = {
        id: "t6",
        title: "",
        status: 0,
        dueDate: due,
        reminders: [{ id: "a", trigger: "TRIGGER:PT0S" }, { id: "b", trigger: "TRIGGER:-PT5M" }]
    };
    const multiPlugin = buildPlugin([multi]);
    const multiNotifier = new ReminderNotifier(multiPlugin as any);
    await multiNotifier.tick(new Date(dueMs + 2 * 1000));
    assert.equal(firedCount(multiPlugin), 1, "只补发 5 分钟窗口内的那一条");
    await multiNotifier.tick(new Date(dueMs + 4 * 1000));
    assert.equal(firedCount(multiPlugin), 1, "已触发记录继续压制同一提醒");

    // ── 清理两天前的触发记录 ────────────────────────────────────────────────
    const cleanupPlugin = buildPlugin([]);
    cleanupPlugin.settings.firedReminderKeys = { old: new Date(2026, 5, 20).getTime() } as Record<string, number>;
    await new ReminderNotifier(cleanupPlugin as any).tick(new Date(dueMs));
    assert.equal((cleanupPlugin.settings.firedReminderKeys as Record<string, number>).old, undefined, "过期记录被清理");

    console.log("reminder notifier tests passed");
}

void main().catch((error) => {
    console.error(error);
    process.exit(1);
});

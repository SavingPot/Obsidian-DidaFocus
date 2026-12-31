import assert from "node:assert/strict";
import {
    createTaskReminder,
    describeReminder,
    filterTaskRemindersForSchedule,
    formatReminderTrigger,
    getReminderPresetOffsets,
    getReminderPresetOptions,
    getTaskReminderFireTime,
    normalizeTaskReminders,
    parseReminderTrigger,
    parseReminderTriggerInfo,
    resolveTaskRemindersForSchedule,
    serializeTaskRemindersForDida,
    summarizeTaskReminders
} from "../src/taskReminders";
import { clearTaskSchedule, createTaskScheduleState } from "../src/taskSchedule";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ── trigger 解析 / 生成 ──────────────────────────────────────────────────────
assert.equal(parseReminderTrigger("TRIGGER:PT0S"), 0);
assert.equal(parseReminderTrigger("TRIGGER:-PT15M"), -15 * MIN);
assert.equal(parseReminderTrigger("TRIGGER:-PT1H30M"), -90 * MIN);
assert.equal(parseReminderTrigger("TRIGGER:-P1D"), -DAY);
assert.equal(parseReminderTrigger("TRIGGER:PT9H"), 9 * HOUR);
assert.equal(parseReminderTrigger("trigger:-pt5m"), -5 * MIN, "大小写不敏感");
assert.equal(parseReminderTrigger("PT15M"), null, "缺少 TRIGGER: 前缀");
assert.equal(parseReminderTrigger(undefined), null);
assert.deepEqual(parseReminderTriggerInfo("TRIGGER;RELATED=END:PT0S"), { offsetMs: 0, relatedEnd: true });
assert.deepEqual(parseReminderTriggerInfo("TRIGGER;RELATED=END:-PT15M"), { offsetMs: -15 * MIN, relatedEnd: true });
assert.deepEqual(parseReminderTriggerInfo("TRIGGER;RELATED=START:PT0S"), { offsetMs: 0, relatedEnd: false });
assert.deepEqual(parseReminderTriggerInfo("TRIGGER;RELATED=END:PT1H"), { offsetMs: HOUR, relatedEnd: true });
assert.deepEqual(parseReminderTriggerInfo("TRIGGER:P0DT9H0M0S"), { offsetMs: 9 * HOUR, relatedEnd: false });

assert.equal(formatReminderTrigger(0), "TRIGGER:PT0S");
assert.equal(formatReminderTrigger(-15 * MIN), "TRIGGER:-PT15M");
assert.equal(formatReminderTrigger(-90 * MIN), "TRIGGER:-PT1H30M");
assert.equal(formatReminderTrigger(-DAY), "TRIGGER:-P1D");
assert.equal(formatReminderTrigger(9 * HOUR), "TRIGGER:PT9H");
assert.equal(formatReminderTrigger(-39 * HOUR), "TRIGGER:-P1DT15H");
assert.equal(formatReminderTrigger(0, true), "TRIGGER;RELATED=END:PT0S");
assert.equal(formatReminderTrigger(-15 * MIN, true), "TRIGGER;RELATED=END:-PT15M");
for (const offset of [0, -5 * MIN, -90 * MIN, -DAY, 9 * HOUR, -39 * HOUR]) {
    assert.equal(parseReminderTrigger(formatReminderTrigger(offset)), offset, `格式化后可还原 ${offset}`);
    assert.ok(parseReminderTriggerInfo(formatReminderTrigger(offset, true))?.relatedEnd, "RELATED=END 往返保留");
}

// ── 清洗远端数据 ─────────────────────────────────────────────────────────────
const normalized = normalizeTaskReminders([
    { id: "a", trigger: "TRIGGER:-PT15M" },
    { trigger: "TRIGGER:-PT15M" },
    "TRIGGER:P0DT9H0M0S",
    "TRIGGER;RELATED=END:PT0S",
    { trigger: "bogus" },
    null,
    { trigger: "TRIGGER:PT0S" }
]);
assert.deepEqual(normalized.map(item => item.trigger), ["TRIGGER:-PT15M", "TRIGGER:PT9H", "TRIGGER;RELATED=END:PT0S", "TRIGGER:PT0S"]);
assert.equal(normalized[0].id, "a", "保留远端 id");
assert.ok(normalized[1].id, "字符串提醒也补一个本地 id");
assert.deepEqual(
    serializeTaskRemindersForDida([{ id: "a", trigger: "TRIGGER:-PT15M" }, "TRIGGER;RELATED=END:PT0S", "TRIGGER:PT0S"]),
    ["TRIGGER:-PT15M", "TRIGGER;RELATED=END:PT0S", "TRIGGER:PT0S"],
    "官方 OpenAPI 需要字符串数组，且保留 RELATED=END"
);

// ── 自动提醒设置 ─────────────────────────────────────────────────────────────
const pointValue = {
    startDate: null,
    dueDate: new Date(2026, 5, 24, 15, 15, 0),
    isAllDay: false,
    repeatFlag: null
};
assert.deepEqual(resolveTaskRemindersForSchedule(pointValue, [], {}), [], "开关关闭时不自动添加");
const autoPoint = resolveTaskRemindersForSchedule(pointValue, [], { autoReminderOnPointTime: true });
assert.deepEqual(autoPoint.map(item => item.trigger), ["TRIGGER:PT0S"]);

const rangeValue = {
    startDate: new Date(2026, 5, 24, 14, 0, 0),
    dueDate: new Date(2026, 5, 24, 15, 0, 0),
    isAllDay: false,
    repeatFlag: null
};
assert.deepEqual(
    resolveTaskRemindersForSchedule(rangeValue, [], { autoReminderOnRangeStart: true }).map(item => item.trigger),
    ["TRIGGER:PT0S"],
    "开始提醒：相对开始时间的准时提醒"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(rangeValue, [], { autoReminderOnRangeEnd: true }).map(item => item.trigger),
    ["TRIGGER;RELATED=END:PT0S"],
    "结束提醒：相对结束时间的结束时提醒"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(rangeValue, [], { autoReminderOnRangeStart: true, autoReminderOnRangeEnd: true }).map(item => item.trigger),
    ["TRIGGER:PT0S", "TRIGGER;RELATED=END:PT0S"],
    "开始与结束提醒可以同时生效，且各自锚定正确的时间基准"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(rangeValue, [], { autoReminderOnPointTime: true }).map(item => item.trigger),
    [],
    "时间段不会触发「时间点」规则"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule({ ...pointValue, isAllDay: true }, [], { autoReminderOnPointTime: true }),
    [],
    "全天任务不自动补具体时刻提醒"
);

// 已有提醒优先保留，不被自动规则覆盖
const existing = [{ id: "x", trigger: "TRIGGER:-PT30M" }];
assert.deepEqual(resolveTaskRemindersForSchedule(pointValue, existing, { autoReminderOnPointTime: true }), existing);

// 时间点/全天任务上遗留的「结束时」提醒必须自动清理，避免与准时提醒在同一时刻重复触发
const onTimeReminder = { id: "on", trigger: "TRIGGER:PT0S" };
const endReminder = { id: "end", trigger: "TRIGGER;RELATED=END:PT0S" };
assert.deepEqual(
    filterTaskRemindersForSchedule([onTimeReminder, endReminder], pointValue).map(item => item.id),
    ["on"],
    "时间点任务（startDate=null）丢弃结束时提醒"
);
assert.deepEqual(
    filterTaskRemindersForSchedule([onTimeReminder, endReminder], { ...pointValue, startDate: pointValue.dueDate }).map(item => item.id),
    ["on"],
    "滴答 start == due 的单点时间同样丢弃结束时提醒"
);
assert.deepEqual(
    filterTaskRemindersForSchedule([onTimeReminder, endReminder], { startDate: new Date(2026, 6, 1, 0, 0), dueDate: new Date(2026, 6, 3, 0, 0), isAllDay: true }).map(item => item.id),
    ["on"],
    "全天任务丢弃结束时提醒"
);
assert.deepEqual(
    filterTaskRemindersForSchedule([onTimeReminder, endReminder], rangeValue).map(item => item.id),
    ["on", "end"],
    "真实时间段保留结束时提醒"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(pointValue, [onTimeReminder, endReminder], {}).map(item => item.id),
    ["on"],
    "调整成时间点任务后保留普通提醒、清掉结束时提醒"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(pointValue, [endReminder], {}),
    [],
    "只有结束时提醒的时间点任务清理后不残留"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule(pointValue, [endReminder], { autoReminderOnPointTime: true }).map(item => item.trigger),
    ["TRIGGER:PT0S"],
    "清理后按自动提醒设置补回准时提醒，而不是结束时提醒"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule({ ...pointValue, reminders: [onTimeReminder, endReminder] }, [], {}).map(item => item.id),
    ["on"],
    "显式提交里残留的结束时提醒也按新日程过滤"
);

// 用户在日期选择器里显式给出提醒（含空数组）时，原样采用
assert.deepEqual(
    resolveTaskRemindersForSchedule({ ...pointValue, reminders: [] }, existing, { autoReminderOnPointTime: true }),
    [],
    "用户清空提醒后不自动补回"
);
assert.deepEqual(
    resolveTaskRemindersForSchedule({ ...pointValue, reminders: [createTaskReminder(-5 * MIN)] }, [], { autoReminderOnPointTime: true }).map(item => item.trigger),
    ["TRIGGER:-PT5M"]
);

// 没有到期时间时提醒一并清空
assert.deepEqual(resolveTaskRemindersForSchedule({ startDate: null, dueDate: null, isAllDay: false, repeatFlag: null } as any, existing, { autoReminderOnPointTime: true }), []);

// ── 触发时间 ────────────────────────────────────────────────────────────────
const pointTask = { dueDate: new Date(2026, 5, 24, 15, 0, 0).toISOString(), startDate: null };
assert.equal(getTaskReminderFireTime(pointTask, createTaskReminder(-15 * MIN)), new Date(2026, 5, 24, 14, 45, 0).getTime());
assert.equal(getTaskReminderFireTime(pointTask, createTaskReminder(0)), new Date(2026, 5, 24, 15, 0, 0).getTime());
assert.equal(getTaskReminderFireTime({ dueDate: null, startDate: null } as any, createTaskReminder(0)), null);

// 时间段任务：普通提醒以开始时间为基准，RELATED=END 以结束时间为基准
const rangeTask = {
    startDate: new Date(2026, 5, 24, 14, 0, 0).toISOString(),
    dueDate: new Date(2026, 5, 24, 15, 0, 0).toISOString()
};
assert.equal(getTaskReminderFireTime(rangeTask, createTaskReminder(0)), new Date(2026, 5, 24, 14, 0, 0).getTime(), "准时 = 开始时间");
assert.equal(getTaskReminderFireTime(rangeTask, createTaskReminder(-15 * MIN)), new Date(2026, 5, 24, 13, 45, 0).getTime(), "提前 15 分钟 = 开始前");
assert.equal(getTaskReminderFireTime(rangeTask, createTaskReminder(0, true)), new Date(2026, 5, 24, 15, 0, 0).getTime(), "结束时 = 结束时间");
assert.equal(getTaskReminderFireTime(rangeTask, createTaskReminder(-15 * MIN, true)), new Date(2026, 5, 24, 14, 45, 0).getTime(), "结束前 15 分钟");

// ── 文案 ────────────────────────────────────────────────────────────────────
const messages: Record<string, string> = {
    "reminder.title": "提醒",
    "reminder.count": "{count} 个提醒",
    "reminder.onTime": "准时",
    "reminder.atEnd": "结束时",
    "reminder.before": "提前 {duration}",
    "reminder.after": "延后 {duration}",
    "reminder.beforeEnd": "结束前 {duration}",
    "reminder.afterEnd": "结束后 {duration}",
    "reminder.sameDayAt": "当天 {time}",
    "reminder.daysBeforeAt": "提前 {days} 天 {time}",
    "reminder.daysAfterAt": "延后 {days} 天 {time}",
    "reminder.duration.minutes": "{count} 分钟",
    "reminder.duration.hours": "{count} 小时",
    "reminder.duration.hoursMinutes": "{hours} 小时 {minutes} 分钟",
    "reminder.duration.days": "{count} 天"
};
const t = (key: keyof typeof messages, params?: Record<string, string | number>) => {
    let text = messages[key] || String(key);
    for (const [name, value] of Object.entries(params || {})) text = text.replace(`{${name}}`, String(value));
    return text;
};
const translate = t as any;
assert.equal(describeReminder(createTaskReminder(0), { translate }), "准时");
assert.equal(describeReminder(createTaskReminder(0, true), { translate }), "结束时");
assert.equal(describeReminder(createTaskReminder(-15 * MIN, true), { translate }), "结束前 15 分钟");
assert.equal(describeReminder(createTaskReminder(-15 * MIN), { translate }), "提前 15 分钟");
assert.equal(describeReminder(createTaskReminder(-90 * MIN), { translate }), "提前 1 小时 30 分钟");
assert.equal(describeReminder(createTaskReminder(-DAY), { translate }), "提前 1 天");
assert.equal(describeReminder(createTaskReminder(9 * HOUR), { isAllDay: true, translate }), "当天 09:00");
assert.equal(describeReminder(createTaskReminder(-15 * HOUR), { isAllDay: true, translate }), "提前 1 天 09:00");
assert.equal(summarizeTaskReminders([createTaskReminder(0), createTaskReminder(-5 * MIN)], { translate }), "2 个提醒");
assert.equal(summarizeTaskReminders([], { translate }), "");

// ── 预设档位 ────────────────────────────────────────────────────────────────
assert.deepEqual(getReminderPresetOffsets(false), [0, -5 * MIN, -15 * MIN, -30 * MIN, -HOUR, -2 * HOUR, -DAY]);
assert.deepEqual(getReminderPresetOffsets(true), [9 * HOUR, 12 * HOUR, 18 * HOUR, -15 * HOUR]);
assert.deepEqual(
    getReminderPresetOptions(false, true).slice(0, 3),
    [
        { offsetMs: 0, relatedEnd: false },
        { offsetMs: 0, relatedEnd: true },
        { offsetMs: -5 * MIN, relatedEnd: false }
    ],
    "时间段额外提供「结束时」档位"
);

// ── 日程状态里的提醒：清除日程时一起清空 ────────────────────────────────────
const state = createTaskScheduleState({ dueDate: new Date(2026, 5, 24, 15, 0, 0), reminders: [createTaskReminder(0)] });
assert.equal(state.reminders.length, 1);
clearTaskSchedule(state);
assert.equal(state.reminders.length, 0);

console.log("task reminders tests passed");

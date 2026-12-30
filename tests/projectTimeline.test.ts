import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    buildProjectTimelineAxis,
    createProjectTimelineDragSchedule,
    getProjectTimelineDateAtOffset,
    getProjectTimelineDayOffset,
    getProjectTimelineDragDeltaDays,
    getProjectTimelineDragDeltaPx,
    getProjectTimelineTaskSpan,
    getProjectTimelineWindow,
    layoutProjectTimelineLanes,
    moveProjectTimelineTaskSchedule,
    placeProjectTimelineTaskInWindow,
    resizeProjectTimelineTaskSchedule,
    resizeProjectTimelineTaskScheduleByDays,
    resolveProjectTimelineLaneKey,
    shiftProjectTimelineWindow,
    startOfProjectTimelineWeek,
    toTaskScheduleInput
} from "../src/projectTimeline";
import { calendarDayDiff } from "../src/relativeDate";
import { commitTaskScheduleChange } from "../src/taskScheduleCommit";
import { applyTaskScheduleToPayload, mergeRemoteTaskSchedule } from "../src/taskScheduleSync";
import { applyTaskScheduleValueToTask } from "../src/taskHostActions";

function localDate(y: number, m: number, d: number, h: number = 0, min: number = 0, s: number = 0): Date {
    return new Date(y, m - 1, d, h, min, s, 0);
}

function assertLocalDay(date: Date | null | undefined, y: number, m: number, d: number, h: number = 0, min: number = 0, msg?: string) {
    const label = msg || `expected local ${y}-${m}-${d} ${h}:${min}, got ${date ? date.toString() : String(date)}`;
    assert.ok(date, label);
    assert.equal(date!.getFullYear(), y, label);
    assert.equal(date!.getMonth() + 1, m, label);
    assert.equal(date!.getDate(), d, label);
    assert.equal(date!.getHours(), h, label);
    assert.equal(date!.getMinutes(), min, label);
}

function runAxisAndSpanTests() {
    // 1. 跨年日期轴与月份段、刻度列、周末与今天标记
    {
        const now = localDate(2026, 12, 30, 15, 20);
        const axis = buildProjectTimelineAxis({
            startDate: localDate(2026, 12, 28),
            dayCount: 10,
            scale: "day",
            now
        });
        assert.equal(axis.dayCount, 10);
        assertLocalDay(axis.startDate, 2026, 12, 28);
        assertLocalDay(axis.endDate!, 2027, 1, 6, 0, 0, "endDate 为窗口最后一天（含）");
        assert.equal(axis.days.length, 10);
        assertLocalDay(axis.days[4].date, 2027, 1, 1);
        assert.equal(axis.todayOffset, 2);
        assert.equal(axis.days[2].isToday, true);
        assert.equal(axis.days[0].weekday, 1, "2026-12-28 是周一");
        assert.equal(axis.days[0].isWeekStart, true);
        assert.equal(axis.days[5].isWeekend, true, "2027-01-02 周六");
        assert.equal(axis.days[6].isWeekend, true, "2027-01-03 周日");
        assert.equal(axis.columns.length, 10, "day 模式每天一列");
        assert.equal(axis.months.length, 2, "跨年月分两段");
        assert.equal(axis.months[0].month, 12);
        assert.equal(axis.months[0].daySpan, 4);
        assert.equal(axis.months[1].year, 2027);
        assert.equal(axis.months[1].month, 1);
        assert.equal(axis.months[1].daySpan, 6);
        assert.equal(axis.months[0].startOffset + axis.months[0].daySpan, axis.months[1].startOffset);

        // 周 / 月刻度列覆盖全部窗口自然日且无重叠无缺口
        const weekAxis = buildProjectTimelineAxis({ startDate: localDate(2026, 12, 30), dayCount: 20, scale: "week", now });
        assert.equal(weekAxis.columns[0].startOffset, 0);
        assertLocalDay(weekAxis.columns[0].endDate, 2027, 1, 3, 0, 0, "首个周列到周日为止");
        assert.equal(weekAxis.columns[0].daySpan, 5, "12/30(周三)~1/3(周日) 共 5 天");
        assertLocalDay(weekAxis.columns[1].startDate, 2027, 1, 4, 0, 0, "第二个周列从周一开始");
        for (let i = 1; i < weekAxis.columns.length; i++) {
            assert.equal(weekAxis.columns[i].startOffset, weekAxis.columns[i - 1].startOffset + weekAxis.columns[i - 1].daySpan);
        }
        const lastWeekCol = weekAxis.columns[weekAxis.columns.length - 1];
        assert.equal(lastWeekCol.startOffset + lastWeekCol.daySpan, weekAxis.dayCount);

        const monthAxis = buildProjectTimelineAxis({ startDate: localDate(2026, 12, 15), dayCount: 50, scale: "month", now });
        assert.equal(monthAxis.columns.length, 3, "12 月部分 + 1 月整月 + 2 月部分");
        assert.equal(monthAxis.columns[0].daySpan, 17);
        assert.equal(monthAxis.columns[1].daySpan, 31);
        assert.equal(monthAxis.columns[2].daySpan, 2);

        // 今天不在窗口内
        const farAxis = buildProjectTimelineAxis({ startDate: localDate(2027, 3, 1), dayCount: 10, scale: "day", now });
        assert.equal(farAxis.todayOffset, null);

        // 非法窗口输入安全返回空轴
        const invalidAxis = buildProjectTimelineAxis({ startDate: new Date(NaN), dayCount: 10, scale: "day" });
        assert.equal(invalidAxis.dayCount, 0);
        assert.deepEqual(invalidAxis.days, []);
        assert.equal(invalidAxis.endDate, null);
    }

    // 2. 默认窗口以锚定为中心 / 翻页平铺（日窗口跨 2026→2027）
    {
        const anchor = localDate(2026, 12, 30);
        const dayWin = getProjectTimelineWindow(anchor, "day", 0, anchor);
        assertLocalDay(dayWin.startDate, 2026, 12, 16);
        assert.equal(dayWin.dayCount, 28);
        assert.equal(dayWin.days.some(d => d.isToday), true);

        const nextDayWin = getProjectTimelineWindow(anchor, "day", 1, anchor);
        assertLocalDay(nextDayWin.startDate, 2027, 1, 13, 0, 0, "下一页跨 2026→2027 且与上一页无缝衔接");
        assertLocalDay(dayWin.endDate!, 2027, 1, 12);

        const shifted = shiftProjectTimelineWindow(dayWin, "day", 1);
        const restored = shiftProjectTimelineWindow(shifted, "day", -1);
        assertLocalDay(restored.startDate, 2026, 12, 16);
    }
}

function runPagingTests() {
    const anchor = localDate(2026, 12, 30);
    const monthWin = getProjectTimelineWindow(anchor, "month", 0, anchor);
    assertLocalDay(monthWin.startDate, 2026, 11, 1, 0, 0, "月模式默认覆盖前一月+锚定月+后一月");
    assert.equal(monthWin.dayCount, 30 + 31 + 31, "2026-11、2026-12、2027-01 共 92 天");
    assertLocalDay(monthWin.endDate!, 2027, 1, 31);
    assert.equal(monthWin.columns.length, 3);

    // 锚定 1/15 时窗口为 12/1 ~ 次年 2 月末（12 月 31 天 + 1 月 31 天 + 2 月 28 天 = 90 天）
    const janWindow = getProjectTimelineWindow(localDate(2027, 1, 15), "month", 0, anchor);
    assertLocalDay(janWindow.startDate, 2026, 12, 1);
    assert.equal(janWindow.dayCount, 90);
    assertLocalDay(janWindow.endDate!, 2027, 2, 28);

    const nextMonthWindow = shiftProjectTimelineWindow(janWindow, "month", 1);
    assertLocalDay(nextMonthWindow.startDate, 2027, 3, 1);
    assert.equal(nextMonthWindow.dayCount, 31 + 30 + 31, "3/4/5 月共 92 天");
    assertLocalDay(nextMonthWindow.endDate!, 2027, 5, 31);
    const prevBack = shiftProjectTimelineWindow(nextMonthWindow, "month", -1);
    assertLocalDay(prevBack.startDate, 2026, 12, 1);
    assert.equal(prevBack.dayCount, 90);

    // 非整页对齐的自定义窗口 day/week 翻页按 window.dayCount 平铺
    const custom = { startDate: localDate(2026, 12, 31), dayCount: 5 };
    const shiftedCustom = shiftProjectTimelineWindow(custom, "day", 1);
    assertLocalDay(shiftedCustom.startDate, 2027, 1, 5);
    assert.equal(shiftedCustom.dayCount, 5);
    assertLocalDay(shiftedCustom.endDate, 2027, 1, 9);

    // 周模式默认窗口
    const weekWin = getProjectTimelineWindow(anchor, "week", 0, anchor);
    assertLocalDay(weekWin.startDate, 2026, 11, 30, 0, 0, "12/30 所在周周一为 12/28，往前 4 周为 11/30");
    assert.equal(weekWin.dayCount, 56);
    assert.equal(startOfProjectTimelineWeek(localDate(2027, 1, 3)).getDate(), 28, "周日 2027-01-03 归到 2026-12-28 周一");
    assert.equal(startOfProjectTimelineWeek(localDate(2027, 1, 3)).getMonth(), 11);

    // 自然日位置换算
    const windowStart = localDate(2026, 12, 28);
    assert.equal(getProjectTimelineDayOffset(localDate(2027, 1, 3, 23, 30), windowStart), 6);
    assert.equal(getProjectTimelineDayOffset(localDate(2026, 12, 25, 1, 0), windowStart), -3);
    assert.equal(getProjectTimelineDayOffset("bad-date", windowStart), null);
    assertLocalDay(getProjectTimelineDateAtOffset(windowStart, 4), 2027, 1, 1);
    assertLocalDay(getProjectTimelineDateAtOffset(windowStart, -3), 2026, 12, 25);
}

function runSpanAndLaneTests() {
    // due-only 单日
    const dueOnly = getProjectTimelineTaskSpan({ dueDate: localDate(2026, 12, 30, 16, 0), isAllDay: false });
    assert.ok(dueOnly);
    assertLocalDay(dueOnly!.startDate, 2026, 12, 30);
    assertLocalDay(dueOnly!.endDate, 2026, 12, 30);
    assert.equal(dueOnly!.daySpan, 1);
    assert.equal(dueOnly!.isPoint, true);

    // 全天 2026-12-30 ~ 2027-01-03 是 5 天
    const allDayRange = getProjectTimelineTaskSpan({
        startDate: localDate(2026, 12, 30),
        dueDate: localDate(2027, 1, 3),
        isAllDay: true
    });
    assert.equal(allDayRange?.daySpan, 5);

    // 定时跨日按起止自然日
    const timedSpan = getProjectTimelineTaskSpan({
        startDate: localDate(2026, 12, 30, 20, 0),
        dueDate: localDate(2027, 1, 1, 8, 30),
        isAllDay: false
    });
    assert.equal(timedSpan?.daySpan, 3);
    assertLocalDay(timedSpan!.startDate, 2026, 12, 30);
    assertLocalDay(timedSpan!.endDate, 2027, 1, 1);
    assert.equal(timedSpan!.isAllDay, false);
    assert.equal(timedSpan!.isPoint, false);

    // 单点（start == due 或 startDate 为空）
    const pointSpan = getProjectTimelineTaskSpan({
        startDate: localDate(2026, 12, 30, 9, 0),
        dueDate: localDate(2026, 12, 30, 9, 0),
        isAllDay: false
    });
    assert.equal(pointSpan?.daySpan, 1);
    assert.equal(pointSpan?.isPoint, true);

    // 无效 / 无日期
    assert.equal(getProjectTimelineTaskSpan({ startDate: null, dueDate: null }), null);
    assert.equal(getProjectTimelineTaskSpan({ startDate: "not-a-date", dueDate: "bad" }), null);
    assert.equal(getProjectTimelineTaskSpan(null), null);

    // 可见窗口裁剪与 continuesBefore/After
    const window = { startDate: localDate(2026, 12, 30), dayCount: 3 }; // 12/30, 12/31, 1/1
    const longTask = {
        startDate: localDate(2026, 12, 28, 10, 0),
        dueDate: localDate(2027, 1, 5, 18, 0),
        isAllDay: false
    };
    const placement = placeProjectTimelineTaskInWindow(longTask, window);
    assert.ok(placement);
    assert.equal(placement!.startOffset, -2);
    assert.equal(placement!.endOffset, 6);
    assert.equal(placement!.visibleStartOffset, 0);
    assert.equal(placement!.visibleEndOffset, 2);
    assert.equal(placement!.visibleDaySpan, 3);
    assert.equal(placement!.continuesBefore, true);
    assert.equal(placement!.continuesAfter, true);
    assert.equal(placement!.daySpan, 9, "未裁剪跨度仍为 9 天");

    // 左侧延续、右侧不延续；右侧延续、左侧不延续
    const leftOnly = placeProjectTimelineTaskInWindow({ startDate: localDate(2026, 12, 28), dueDate: localDate(2026, 12, 31), isAllDay: true }, window);
    assert.equal(leftOnly?.continuesBefore, true);
    assert.equal(leftOnly?.continuesAfter, false);
    assert.equal(leftOnly?.visibleStartOffset, 0);
    assert.equal(leftOnly?.visibleDaySpan, 2);

    const rightOnly = placeProjectTimelineTaskInWindow({ startDate: localDate(2027, 1, 1), dueDate: localDate(2027, 1, 10), isAllDay: true }, window);
    assert.equal(rightOnly?.continuesBefore, false);
    assert.equal(rightOnly?.continuesAfter, true);
    assert.equal(rightOnly?.visibleStartOffset, 2);
    assert.equal(rightOnly?.visibleDaySpan, 1);

    // 完全在窗口外返回 null
    assert.equal(placeProjectTimelineTaskInWindow({ dueDate: localDate(2026, 12, 29), isAllDay: true }, window), null);
    assert.equal(placeProjectTimelineTaskInWindow({ dueDate: localDate(2027, 1, 2), isAllDay: true }, window), null);

    // 泳道分配：重叠分不同泳道、不重叠（含相邻自然日）复用泳道、排序与无日期过滤
    const tasks = [
        { id: "D", startDate: localDate(2027, 1, 4), dueDate: localDate(2027, 1, 6), isAllDay: true },
        { id: "C", startDate: localDate(2027, 1, 3), dueDate: localDate(2027, 1, 4), isAllDay: true },
        { id: "unscheduled", startDate: null, dueDate: null },
        { id: "B", startDate: localDate(2027, 1, 1), dueDate: localDate(2027, 1, 5), isAllDay: true },
        { id: "A", startDate: localDate(2026, 12, 30), dueDate: localDate(2027, 1, 2), isAllDay: true },
        { id: "E", startDate: localDate(2027, 1, 7), dueDate: localDate(2027, 1, 8), isAllDay: true }
    ];
    const layout = layoutProjectTimelineLanes(tasks);
    assert.deepEqual(layout.entries.map(e => (e.task as any).id), ["A", "B", "C", "D", "E"]);
    const byId = new Map(layout.entries.map(e => [(e.task as any).id, e.lane]));
    assert.equal(byId.get("A"), 0);
    assert.equal(byId.get("B"), 1, "B 与 A 重叠");
    assert.equal(byId.get("C"), 0, "C 从 1/3 开始，A 在 1/2 已结束，可复用 A 的泳道");
    assert.equal(byId.get("D"), 2, "D 1/4~1/6 同时与 B(到1/5)、C(到1/4) 重叠");
    assert.equal(byId.get("E"), 0, "E 1/7~1/8 与所有先前任务不重叠");
    assert.equal(layout.laneCount, 3);

    const emptyLayout = layoutProjectTimelineLanes([]);
    assert.equal(emptyLayout.laneCount, 0);
    assert.deepEqual(emptyLayout.entries, []);
}

function runMoveAndResizeTests() {
    // 整体移动保留时刻 / 全天 / repeatFlag，跨元旦
    const timedSource = {
        startDate: localDate(2026, 12, 30, 20, 15, 30),
        dueDate: localDate(2027, 1, 2, 8, 45, 10),
        isAllDay: false,
        repeatFlag: "RRULE:FREQ=WEEKLY;INTERVAL=1"
    };
    const movedTimed = moveProjectTimelineTaskSchedule(timedSource, 3);
    assert.ok(movedTimed);
    assertLocalDay(movedTimed!.startDate, 2027, 1, 2, 20, 15);
    assert.equal(movedTimed!.startDate!.getSeconds(), 30, "秒也保留");
    assertLocalDay(movedTimed!.dueDate, 2027, 1, 5, 8, 45);
    assert.equal(movedTimed!.isAllDay, false);
    assert.equal(movedTimed!.repeatFlag, "RRULE:FREQ=WEEKLY;INTERVAL=1");
    assert.equal(getProjectTimelineTaskSpan(movedTimed!)?.daySpan, getProjectTimelineTaskSpan(timedSource)?.daySpan, "移动后跨度不变");

    const allDaySource = {
        startDate: localDate(2026, 12, 30),
        dueDate: localDate(2027, 1, 3),
        isAllDay: true,
        repeatFlag: "RRULE:FREQ=DAILY"
    };
    const movedAllDay = moveProjectTimelineTaskSchedule(allDaySource, 5);
    assertLocalDay(movedAllDay?.startDate, 2027, 1, 4);
    assertLocalDay(movedAllDay?.dueDate, 2027, 1, 8);
    assert.equal(getProjectTimelineTaskSpan(movedAllDay!)?.daySpan, 5);
    assert.equal(movedAllDay?.isAllDay, true);
    assert.equal(movedAllDay?.repeatFlag, "RRULE:FREQ=DAILY");

    // 单点（start == due）移动后仍是 due-only 且保留时刻
    const movedPoint = moveProjectTimelineTaskSchedule({
        startDate: localDate(2026, 12, 30, 9, 30),
        dueDate: localDate(2026, 12, 30, 9, 30),
        isAllDay: false,
        repeatFlag: null
    }, 2);
    assert.equal(movedPoint?.startDate, null);
    assertLocalDay(movedPoint?.dueDate, 2027, 1, 1, 9, 30);

    // 无效日期安全返回 null
    assert.equal(moveProjectTimelineTaskSchedule({ startDate: "bad", dueDate: "worse" }, 1), null);
    assert.equal(moveProjectTimelineTaskSchedule(null, 1), null);
    assert.equal(moveProjectTimelineTaskSchedule(allDaySource, NaN), null);

    // 全天范围左右 resize：跨 12/30 ~ 1/3
    const expandedRight = resizeProjectTimelineTaskSchedule(allDaySource, "due", localDate(2027, 1, 5));
    assertLocalDay(expandedRight?.startDate, 2026, 12, 30);
    assertLocalDay(expandedRight?.dueDate, 2027, 1, 5);
    assert.equal(getProjectTimelineTaskSpan(expandedRight!)?.daySpan, 7);
    assert.equal(expandedRight?.isAllDay, true);
    assert.equal(expandedRight?.repeatFlag, "RRULE:FREQ=DAILY");

    // 缩回同一天恢复 due-only（右把手拖回开始日）
    const shrunkRight = resizeProjectTimelineTaskSchedule(allDaySource, "due", localDate(2026, 12, 30));
    assert.equal(shrunkRight?.startDate, null);
    assertLocalDay(shrunkRight?.dueDate, 2026, 12, 30);
    assert.equal(shrunkRight?.isAllDay, true);
    assert.equal(shrunkRight?.repeatFlag, "RRULE:FREQ=DAILY");
    assert.equal(getProjectTimelineTaskSpan(shrunkRight!)?.daySpan, 1);

    // 左把手拖到结束日（甚至越过结束日）也缩回单日
    const shrunkLeft = resizeProjectTimelineTaskSchedule(allDaySource, "start", localDate(2027, 1, 3));
    assert.equal(shrunkLeft?.startDate, null);
    assertLocalDay(shrunkLeft?.dueDate, 2027, 1, 3);
    const clampedLeft = resizeProjectTimelineTaskSchedule(allDaySource, "start", localDate(2027, 1, 20));
    assert.equal(clampedLeft?.startDate, null);
    assertLocalDay(clampedLeft?.dueDate, 2027, 1, 3);

    // 左把手向左拉长：12/27 ~ 1/3 共 8 天
    const expandedLeft = resizeProjectTimelineTaskSchedule(allDaySource, "start", localDate(2026, 12, 27));
    assertLocalDay(expandedLeft?.startDate, 2026, 12, 27);
    assertLocalDay(expandedLeft?.dueDate, 2027, 1, 3);
    assert.equal(getProjectTimelineTaskSpan(expandedLeft!)?.daySpan, 8);

    // 定时范围 resize 只改起止自然日并保留时刻
    const timedRange = {
        startDate: localDate(2026, 12, 30, 9, 15),
        dueDate: localDate(2027, 1, 3, 18, 45),
        isAllDay: false,
        repeatFlag: "RRULE:FREQ=MONTHLY"
    };
    const resizedTimedRight = resizeProjectTimelineTaskSchedule(timedRange, "due", localDate(2027, 1, 6));
    assertLocalDay(resizedTimedRight?.startDate, 2026, 12, 30, 9, 15);
    assertLocalDay(resizedTimedRight?.dueDate, 2027, 1, 6, 18, 45);
    assert.equal(resizedTimedRight?.repeatFlag, "RRULE:FREQ=MONTHLY");

    const resizedTimedLeft = resizeProjectTimelineTaskSchedule(timedRange, "start", localDate(2026, 12, 28));
    assertLocalDay(resizedTimedLeft?.startDate, 2026, 12, 28, 9, 15);
    assertLocalDay(resizedTimedLeft?.dueDate, 2027, 1, 3, 18, 45);

    // 单日 / 单点首次拉长形成范围，再缩回同一天恢复 due-only
    const dueOnlyTimed = { startDate: null, dueDate: localDate(2026, 12, 30, 14, 20), isAllDay: false, repeatFlag: "RRULE:FREQ=DAILY" };
    const stretchedOnce = resizeProjectTimelineTaskSchedule(dueOnlyTimed, "due", localDate(2027, 1, 2));
    assertLocalDay(stretchedOnce?.startDate, 2026, 12, 30, 14, 20, "单日拉长时保留原时刻");
    assertLocalDay(stretchedOnce?.dueDate, 2027, 1, 2, 14, 20);
    assert.equal(stretchedOnce?.isAllDay, false);
    assert.equal(stretchedOnce?.repeatFlag, "RRULE:FREQ=DAILY");
    assert.equal(getProjectTimelineTaskSpan(stretchedOnce!)?.daySpan, 4);

    const shrunkBack = resizeProjectTimelineTaskSchedule(stretchedOnce!, "due", localDate(2026, 12, 30));
    assert.equal(shrunkBack?.startDate, null, "缩回同一天恢复 due-only");
    assertLocalDay(shrunkBack?.dueDate, 2026, 12, 30, 14, 20, "缩回后仍保留原时刻");
    assert.equal(shrunkBack?.isAllDay, false);

    // 左向拉长 due-only 单日再缩回
    const stretchedLeftOnce = resizeProjectTimelineTaskSchedule(dueOnlyTimed, "start", localDate(2026, 12, 27));
    assertLocalDay(stretchedLeftOnce?.startDate, 2026, 12, 27, 14, 20);
    assertLocalDay(stretchedLeftOnce?.dueDate, 2026, 12, 30, 14, 20);
    const shrunkLeftBack = resizeProjectTimelineTaskSchedule(stretchedLeftOnce!, "start", localDate(2026, 12, 30));
    assert.equal(shrunkLeftBack?.startDate, null);
    assertLocalDay(shrunkLeftBack?.dueDate, 2026, 12, 30, 14, 20);

    // 点任务（start == due）向左拉长形成跨日范围
    const pointTask = { startDate: localDate(2026, 12, 30, 8, 5), dueDate: localDate(2026, 12, 30, 8, 5), isAllDay: false, repeatFlag: null };
    const pointRange = resizeProjectTimelineTaskSchedule(pointTask, "start", localDate(2026, 12, 28));
    assertLocalDay(pointRange?.startDate, 2026, 12, 28, 8, 5);
    assertLocalDay(pointRange?.dueDate, 2026, 12, 30, 8, 5);

    // ByDays 与目标日版本一致
    assert.deepEqual(
        resizeProjectTimelineTaskScheduleByDays(timedRange, "due", 3),
        resizeProjectTimelineTaskSchedule(timedRange, "due", localDate(2027, 1, 6))
    );
    assert.deepEqual(
        resizeProjectTimelineTaskScheduleByDays(allDaySource, "due", -4),
        resizeProjectTimelineTaskSchedule(allDaySource, "due", localDate(2026, 12, 30))
    );

    // 无效输入
    assert.equal(resizeProjectTimelineTaskSchedule(timedRange, "due", "invalid"), null);
    assert.equal(resizeProjectTimelineTaskSchedule({ startDate: "bad", dueDate: null }, "due", localDate(2027, 1, 1)), null);
    assert.equal(resizeProjectTimelineTaskScheduleByDays(timedRange, "due", Infinity), null);

    // 同日 resize 细化：原本真实定时区间且 startClock < dueClock 时保留当日原开始/结束时刻
    {
        const sameDayTimed = {
            startDate: localDate(2026, 12, 30, 9, 0),
            dueDate: localDate(2026, 12, 30, 10, 30),
            isAllDay: false,
            repeatFlag: "RRULE:FREQ=DAILY"
        };
        const sameRight = resizeProjectTimelineTaskSchedule(sameDayTimed, "due", localDate(2026, 12, 30));
        assertLocalDay(sameRight?.startDate, 2026, 12, 30, 9, 0, "09:00~10:30 同日 resize due 不丢 startDate");
        assertLocalDay(sameRight?.dueDate, 2026, 12, 30, 10, 30);
        assert.equal(sameRight?.isAllDay, false);
        assert.equal(sameRight?.repeatFlag, "RRULE:FREQ=DAILY");

        const sameLeft = resizeProjectTimelineTaskSchedule(sameDayTimed, "start", localDate(2026, 12, 30));
        assertLocalDay(sameLeft?.startDate, 2026, 12, 30, 9, 0);
        assertLocalDay(sameLeft?.dueDate, 2026, 12, 30, 10, 30);

        // 跨日但时刻可同日保序（09:00 < 10:30）：缩回开始日保留 09:00~10:30，缩回结束日也保留当日 09:00~10:30
        const multiDayCompatible = {
            startDate: localDate(2026, 12, 30, 9, 0),
            dueDate: localDate(2027, 1, 3, 10, 30),
            isAllDay: false,
            repeatFlag: null
        };
        const shrinkToStartDay = resizeProjectTimelineTaskSchedule(multiDayCompatible, "due", localDate(2026, 12, 30));
        assertLocalDay(shrinkToStartDay?.startDate, 2026, 12, 30, 9, 0);
        assertLocalDay(shrinkToStartDay?.dueDate, 2026, 12, 30, 10, 30);

        const shrinkToEndDay = resizeProjectTimelineTaskSchedule(multiDayCompatible, "start", localDate(2027, 1, 3));
        assertLocalDay(shrinkToEndDay?.startDate, 2027, 1, 3, 9, 0);
        assertLocalDay(shrinkToEndDay?.dueDate, 2027, 1, 3, 10, 30);

        // 跨午夜（22:00 → 次日 06:00）无法同日保序：缩回同一天才恢复 due-only
        const overMidnight = {
            startDate: localDate(2026, 12, 30, 22, 0),
            dueDate: localDate(2027, 1, 3, 6, 0),
            isAllDay: false,
            repeatFlag: "RRULE:FREQ=WEEKLY"
        };
        const overMidnightSameDay = resizeProjectTimelineTaskSchedule(overMidnight, "due", localDate(2026, 12, 30));
        assert.equal(overMidnightSameDay?.startDate, null, "跨午夜时刻无法同日保序时恢复 due-only");
        assertLocalDay(overMidnightSameDay?.dueDate, 2026, 12, 30, 6, 0);
        assert.equal(overMidnightSameDay?.repeatFlag, "RRULE:FREQ=WEEKLY");

        // 单点（start == due 09:00）与 due-only 非全天缩到同一天仍 due-only
        const pointSameDay = resizeProjectTimelineTaskSchedule(pointTask, "due", localDate(2026, 12, 30));
        assert.equal(pointSameDay?.startDate, null, "单点缩回同一天保持 due-only");
        assertLocalDay(pointSameDay?.dueDate, 2026, 12, 30, 8, 5);
        const dueOnlySameDay = resizeProjectTimelineTaskSchedule(dueOnlyTimed, "start", localDate(2026, 12, 30));
        assert.equal(dueOnlySameDay?.startDate, null);
        assertLocalDay(dueOnlySameDay?.dueDate, 2026, 12, 30, 14, 20);

        // 全天同日仍是 0 点 due-only
        const allDaySame = resizeProjectTimelineTaskSchedule({ startDate: localDate(2026, 12, 30), dueDate: localDate(2026, 12, 30), isAllDay: true }, "due", localDate(2026, 12, 30));
        assert.equal(allDaySame?.startDate, null);
        assert.equal(allDaySame?.isAllDay, true);
        assertLocalDay(allDaySame?.dueDate, 2026, 12, 30);
    }
}

function runDragAndDeltaTests() {
    // 空白拖选生成全天范围（正反方向均可）
    const dragged = createProjectTimelineDragSchedule(localDate(2026, 12, 30), localDate(2027, 1, 3));
    assertLocalDay(dragged?.startDate, 2026, 12, 30);
    assertLocalDay(dragged?.dueDate, 2027, 1, 3);
    assert.equal(dragged?.isAllDay, true);
    assert.equal(getProjectTimelineTaskSpan(dragged!)?.daySpan, 5);

    const reverse = createProjectTimelineDragSchedule(localDate(2027, 1, 3), localDate(2026, 12, 30));
    assert.deepEqual(reverse, dragged);

    const single = createProjectTimelineDragSchedule(localDate(2026, 12, 30, 12, 0), localDate(2026, 12, 30, 15, 0));
    assert.equal(single?.startDate, null);
    assertLocalDay(single?.dueDate, 2026, 12, 30);
    assert.equal(single?.isAllDay, true);

    assert.equal(createProjectTimelineDragSchedule("bad", localDate(2026, 12, 30)), null);

    // 转 TaskScheduleInput 供 defaultSchedule 使用
    const input = toTaskScheduleInput(dragged)!;
    assert.ok(input.startDate && input.dueDate);
    assertLocalDay(new Date(input.startDate!), 2026, 12, 30);
    assertLocalDay(new Date(input.dueDate!), 2027, 1, 3);
    assert.equal(input.isAllDay, true);
    assert.equal(toTaskScheduleInput(null), null);

    // 横向手势 delta：clientX 位移 + scrollLeft 变化 -> 整数 deltaDays
    assert.equal(getProjectTimelineDragDeltaPx({ clientX: 180, startClientX: 100 }), 80);
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 180, startClientX: 100, pixelsPerDay: 40 }), 2);
    // 指针不动、容器自动向右滚动 120px（scrollLeft 100 -> 220） => 相对内容移动 120px = 3 天
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 100, startClientX: 100, scrollLeft: 220, startScrollLeft: 100, pixelsPerDay: 40 }), 3);
    // 反向组合：clientX -65, scrollLeft 无变化 => -65 / 40 ≈ -1.625 -> -2
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 35, startClientX: 100, pixelsPerDay: 40 }), -2);
    // clientX -30 且 scrollLeft +70 => 净位移 40px => 1 天
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 70, startClientX: 100, scrollLeft: 170, startScrollLeft: 100, pixelsPerDay: 40 }), 1);
    // 非法 pixelsPerDay
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 200, startClientX: 100, pixelsPerDay: 0 }), 0);
    assert.equal(getProjectTimelineDragDeltaDays({ clientX: 200, startClientX: 100, pixelsPerDay: NaN }), 0);
}

function runDstSpecificTests() {
    const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
    console.log(`running projectTimeline assertions in TZ=${tz}`);

    if (process.env.TZ === "America/New_York") {
        // 2026-03-08 美国春季拨快（当天 23 小时），2026-11-01 秋季拨慢（当天 25 小时）
        const beforeSpring = localDate(2026, 3, 7);
        const afterSpring = localDate(2026, 3, 9);
        assert.equal((afterSpring.getTime() - beforeSpring.getTime()) / 3600000, 47, "跨 spring-forward 两天实际为 47 小时");
        assert.equal(calendarDayDiff(afterSpring, beforeSpring), 2, "calendarDayDiff 不受 47 小时影响");
        assert.equal(getProjectTimelineDayOffset(afterSpring, beforeSpring), 2);

        const axis = buildProjectTimelineAxis({ startDate: beforeSpring, dayCount: 4, scale: "day", now: localDate(2026, 3, 8, 12, 0) });
        assertLocalDay(axis.days[0].date, 2026, 3, 7);
        assertLocalDay(axis.days[1].date, 2026, 3, 8);
        assertLocalDay(axis.days[2].date, 2026, 3, 9);
        assertLocalDay(axis.days[3].date, 2026, 3, 10);
        assert.equal(axis.todayOffset, 1);

        const span = getProjectTimelineTaskSpan({ startDate: localDate(2026, 3, 7), dueDate: localDate(2026, 3, 9), isAllDay: true });
        assert.equal(span?.daySpan, 3);

        const moved = moveProjectTimelineTaskSchedule({
            startDate: localDate(2026, 3, 7, 9, 30),
            dueDate: localDate(2026, 3, 7, 10, 45),
            isAllDay: false,
            repeatFlag: "RRULE:FREQ=DAILY"
        }, 2);
        assertLocalDay(moved?.startDate, 2026, 3, 9, 9, 30, "跨 DST 移动保留时刻");
        assertLocalDay(moved?.dueDate, 2026, 3, 9, 10, 45);

        const resized = resizeProjectTimelineTaskSchedule({
            startDate: localDate(2026, 3, 7, 9, 30),
            dueDate: localDate(2026, 3, 8, 18, 15),
            isAllDay: false
        }, "due", localDate(2026, 3, 10));
        assertLocalDay(resized?.startDate, 2026, 3, 7, 9, 30);
        assertLocalDay(resized?.dueDate, 2026, 3, 10, 18, 15, "跨 DST resize 保留结束时刻");

        // 秋季拨慢也验证
        const fallMoved = moveProjectTimelineTaskSchedule({ startDate: localDate(2026, 10, 31, 8, 0), dueDate: localDate(2026, 10, 31, 8, 0), isAllDay: false }, 2);
        assertLocalDay(fallMoved?.dueDate, 2026, 11, 2, 8, 0);
    }
}

function runScheduleCommitIntegrationTests() {
    // 端到端（纯逻辑）：空白拖选 12/30~01/03 形成 5 天范围 → 提交（save 永不 resolve）→ 内存/渲染先更新 → 远端 +1 天 → 回流仍 5 天
    const formatDidaDateTime = (date: Date) => {
        const p = (v: number) => String(v).padStart(2, "0");
        const offset = date.getTimezoneOffset();
        const tz = (offset <= 0 ? "+" : "-") + p(Math.abs(Math.floor(offset / 60))) + p(Math.abs(offset % 60));
        return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}${tz}`;
    };
    const value = createProjectTimelineDragSchedule(localDate(2026, 12, 30), localDate(2027, 1, 3))!;
    const task: any = {
        id: "timeline-task-1",
        didaId: "timeline-dida-1",
        title: "Time line task",
        projectId: "p1",
        status: 0,
        dueDate: formatDidaDateTime(localDate(2026, 12, 20)),
        startDate: null,
        isAllDay: true,
        priority: 0
    };
    const host = {
        settings: { tasks: [task], accessToken: "token" },
        formatDidaDateTime,
        saveSettings: () => new Promise<void>(() => { }),
        updateTaskInDidaList: async () => { }
    };

    let renderCount = 0;
    const pending = commitTaskScheduleChange(host, task, value, {
        render: () => {
            renderCount++;
            assert.equal(getProjectTimelineTaskSpan(task)?.daySpan, 5, "render 时内存跨度已是 5 天");
        }
    });
    assert.ok(pending);
    assert.equal(renderCount, 1, "不等 saveSettings 已同步 render");
    assert.equal(getProjectTimelineTaskSpan(task)?.daySpan, 5);

    const payload = applyTaskScheduleToPayload({}, {
        startDate: task.startDate,
        dueDate: task.dueDate,
        isAllDay: task.isAllDay
    }, "Asia/Shanghai");
    assertLocalDay(new Date(String(payload.startDate)), 2026, 12, 30);
    assertLocalDay(new Date(String(payload.dueDate)), 2027, 1, 4, 0, 0, "上行 dueDate 为结束日后一天 2027-01-04");

    const folded = mergeRemoteTaskSchedule(task, {
        startDate: payload.startDate,
        dueDate: payload.dueDate,
        isAllDay: true,
        etag: "e1"
    });
    task.startDate = folded.startDate as string;
    task.dueDate = folded.dueDate as string;
    assertLocalDay(new Date(task.dueDate), 2027, 1, 3);
    assert.equal(getProjectTimelineTaskSpan(task)?.daySpan, 5, "刷新/远端回流后跨度仍为 5 天");

    // 复用 applyTaskScheduleValueToTask 直接引用以确认不重复包装类型
    assert.equal(typeof applyTaskScheduleValueToTask, "function");
}

function runLaneAssignmentKeyTests() {
    const laneById = new Map([["inbox", "lane-inbox"], ["p-design", "lane-design"]]);
    const laneByName = new Map([["收集箱", "lane-inbox"], ["设计清单", "lane-design"]]);

    // projectId 为空但 projectName 有值：即使 resolvedInfo 被兜底成 inbox，也按名称优先归到「设计清单」泳道
    const emptyIdLane = resolveProjectTimelineLaneKey(
        { projectId: "", projectName: "设计清单" },
        { id: "inbox", name: "收集箱" },
        laneById,
        laneByName
    );
    assert.equal(emptyIdLane, "lane-design");

    // projectId 非空：按 id 匹配泳道
    assert.equal(resolveProjectTimelineLaneKey(
        { projectId: "p-design", projectName: "别的名字" },
        { id: "p-design", name: "别的名字" },
        laneById,
        laneByName
    ), "lane-design");

    // projectId 为空且名称不在可见泳道里：回落到 resolvedInfo 匹配
    assert.equal(resolveProjectTimelineLaneKey(
        { projectId: null, projectName: "未知清单" },
        { id: "inbox", name: "收集箱" },
        laneById,
        laneByName
    ), "lane-inbox");
}

function runAll() {
    runLaneAssignmentKeyTests();
    runAxisAndSpanTests();
    runPagingTests();
    runSpanAndLaneTests();
    runMoveAndResizeTests();
    runDragAndDeltaTests();
    runScheduleCommitIntegrationTests();
    runDstSpecificTests();
}

runAll();

if (process.env.PROJECT_TIMELINE_TZ_CHILD !== "1") {
    execFileSync(process.execPath, [__filename], {
        env: { ...process.env, TZ: "America/New_York", PROJECT_TIMELINE_TZ_CHILD: "1" },
        stdio: "inherit"
    });
    execFileSync(process.execPath, [__filename], {
        env: { ...process.env, TZ: "UTC", PROJECT_TIMELINE_TZ_CHILD: "1" },
        stdio: "inherit"
    });
}

console.log("projectTimeline tests passed");

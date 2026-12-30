import { strict as assert } from "assert";
import { applyParsedLineToTask, areTaskTagsEqual, formatTaskLine, formatTaskLineFromTask, makeLocalDateTime, normalizeTaskTags, parseTaskLine } from "../src/taskLineFormat";

const didaId = "6a24462bc500bf31a90ce7dd";

{
    const parsed = parseTaskLine(`- [ ] 数电MOOC [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`);
    assert.ok(parsed);
    assert.equal(parsed.quotePrefix, "");
    assert.equal(parsed.checkbox, " ");
    assert.equal(parsed.title, "数电MOOC");
    assert.equal(parsed.didaId, didaId);
    assert.ok(parsed.dueDate?.includes("2026-06-09"));
}

{
    const parsed = parseTaskLine(`> - [x] 数电MOOC [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`);
    assert.ok(parsed);
    assert.equal(parsed.quotePrefix, "> ");
    assert.equal(parsed.checkbox, "x");
    assert.equal(parsed.title, "数电MOOC");
    assert.equal(parsed.didaId, didaId);
    assert.ok(parsed.dueDate?.includes("2026-06-09"));
}

{
    const parsed = parseTaskLine(`> > - [ ] 嵌套任务 [🔗Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`);
    assert.ok(parsed);
    assert.equal(parsed.quotePrefix, "> > ");
    assert.equal(parsed.title, "嵌套任务");
    assert.equal(parsed.didaId, didaId);
}

{
    const line = `> - [ ] 数电MOOC [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`;
    const updated = formatTaskLine(line, {
        checkbox: "x",
        title: "数字电路 MOOC",
        dueDate: "2026-06-10T00:00:00+0800",
        isAllDay: true
    });
    assert.ok(updated.startsWith("> - [x] 数字电路 MOOC "));
    assert.ok(updated.includes(`didaId=${didaId}`));
    assert.ok(updated.includes("2026-06-10"));
}

{
    const line = formatTaskLineFromTask({
        id: "local-id",
        title: "完整任务",
        status: 0,
        didaId,
        dueDate: "2026-06-09T00:00:00+0800",
        startDate: "2026-06-09T00:00:00+0800",
        isAllDay: true,
        priority: 3,
        repeatFlag: "RRULE:FREQ=WEEKLY;INTERVAL=1"
    } as any, "", "> ");
    assert.ok(line.startsWith("> - [ ] 完整任务 "));
    assert.ok(line.includes(`didaId=${didaId}`));
    assert.ok(line.includes("2026-06-09"));
    assert.ok(line.includes("🟡"));
    assert.ok(line.includes("every week"));
}

{
    const lines = [
        `> - [ ] 旧标题 [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`,
        `> - [ ] 新标题 [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`
    ];
    let updated = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        lines[i] = formatTaskLine(line, { title: "新标题" });
        updated = updated || lines[i] !== line;
    }
    assert.equal(updated, true);
    assert.ok(lines[0].includes("新标题"));
    assert.ok(lines[1].includes("新标题"));
}

{
    const lines = [
        `> - [ ] 任务 [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`,
        `> - [ ] 任务 [Dida](obsidian://dida-task?didaId=${didaId}) 📅 2026-06-10`
    ];
    let updated = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        lines[i] = formatTaskLine(line, {
            dueDate: "2026-06-10T00:00:00+0800",
            isAllDay: true
        });
        updated = updated || lines[i] !== line;
    }
    assert.equal(updated, true);
    assert.ok(lines.every(line => line.includes("2026-06-10")));
}

{
    const line = `> - [ ] 时间段任务 [Dida](obsidian://dida-task?didaId=${didaId}) 📅 2026-06-09`;
    const updated = formatTaskLine(line, {
        startDate: "2026-06-10T09:30:00+0800",
        dueDate: "2026-06-10T11:15:00+0800",
        isAllDay: false,
        repeatFlag: "RRULE:FREQ=DAILY;INTERVAL=1"
    });
    assert.ok(updated.includes("[09:30 - 11:15]"));
    assert.ok(updated.includes("📅 2026-06-10"));
    assert.ok(updated.includes("every day"));
}

{
    const parsed = parseTaskLine("- [ ] 项目任务 ^[Project Alpha] 🔴");
    assert.equal(parsed?.title, "项目任务");
    assert.equal(parsed?.projectName, "Project Alpha");
    assert.equal(parsed?.priority, 5);
    const formatted = formatTaskLine("- [ ] 项目任务 ^PROJECT 🔴", {});
    assert.equal(formatted, "- [ ] 项目任务 ^PROJECT 🔴");
    assert.equal(parseTaskLine(formatted)?.projectName, null);
    assert.equal(formatTaskLine("- [ ] 项目任务 🔴", { projectName: "PROJECT" }), "- [ ] 项目任务 🔴 ^[PROJECT]");
    const flagTask = parseTaskLine("- [ ] 旗帜任务 🚩高");
    assert.equal(flagTask?.priority, 0);
    assert.equal(flagTask?.title, "旗帜任务 🚩高");
}

{
    const updated = formatTaskLine("- [ ] 只设置日期", {
        startDate: "2026-06-10T00:00:00+0800",
        dueDate: "2026-06-10T00:00:00+0800",
        isAllDay: true
    });
    assert.equal(updated, "- [ ] 只设置日期 📅 2026-06-10 ⚪");
}

{
    const disconnected = formatTaskLine(`- [ ] 已删除任务 [Dida](obsidian://dida-task?didaId=${didaId})`, {
        didaId: null,
        disconnected: true
    });
    assert.equal(disconnected, "- [ ] 已删除任务 ⚪ 🗑️");
    const parsed = parseTaskLine(disconnected);
    assert.equal(parsed?.title, "已删除任务");
    assert.equal(parsed?.didaId, null);
    assert.equal(parsed?.disconnected, true);
}

{
    const line = `> - [ ] 清除日期 [Dida](obsidian://dida-task?didaId=${didaId}) [09:30 - 11:15] 📅 2026-06-10 🔁 every day`;
    const updated = formatTaskLine(line, {
        startDate: null,
        dueDate: null,
        isAllDay: false,
        repeatFlag: null
    });
    assert.ok(!updated.includes("[09:30 - 11:15]"));
    assert.ok(!updated.includes("📅"));
    assert.ok(!updated.includes("every day"));
}

{
    const lines = [
        `> - [ ] 任务 [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`,
        `> - [x] 任务 [Dida](obsidian://dida-task?didaId=${didaId}) 2026-06-09`
    ];
    let updated = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        lines[i] = formatTaskLine(line, { checkbox: "x" });
        updated = updated || lines[i] !== line;
    }
    assert.equal(updated, true);
    assert.ok(lines.every(line => line.startsWith("> - [x]")));
}

{
    const flag = "ERULE:NAME=FORGETTINGCURVE;CYCLE=2";
    const line = formatTaskLineFromTask({
        id: "local-id",
        title: "记忆任务",
        status: 0,
        didaId,
        dueDate: "2026-06-09T00:00:00+0800",
        startDate: "2026-06-09T00:00:00+0800",
        isAllDay: true,
        repeatFlag: flag
    } as any);
    assert.ok(line.includes(`🔁 ${flag}`));
    const parsed = parseTaskLine(line);
    assert.equal(parsed?.repeatFlag, flag);
    assert.equal(parsed?.title, "记忆任务");
}

{
    const flag = "RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=HOLIDAY,WEEKEND";
    const line = `- [ ] 上班 [Dida](obsidian://dida-task?didaId=${didaId}) 🔁 ${flag} 📅 2026-06-09`;
    const parsed = parseTaskLine(line);
    assert.equal(parsed?.repeatFlag, flag);
    assert.equal(parsed?.title, "上班");
    const updated = formatTaskLine(line, { dueDate: "2026-06-10T00:00:00+0800", isAllDay: true });
    assert.ok(updated.includes(`🔁 ${flag}`));
    assert.ok(updated.includes("📅 2026-06-10"));
}

{
    const line = formatTaskLineFromTask({
        id: "local-id",
        title: "带标签任务",
        status: 0,
        didaId,
        dueDate: "2026-06-09T00:00:00+0800",
        startDate: "2026-06-09T00:00:00+0800",
        isAllDay: true,
        priority: 0,
        tags: ["工作", "带 空格", "a#b", "100%"]
    } as any);
    assert.ok(line.includes("🏷️ #工作 #带%20空格 #a%23b #100%25"));
    const parsed = parseTaskLine(line);
    assert.equal(parsed?.title, "带标签任务");
    assert.equal(parsed?.hasTagsSection, true);
    assert.deepEqual(parsed?.tags, ["工作", "带 空格", "a#b", "100%"]);
    // 更新日期时保留标签段
    const withNewDate = formatTaskLine(line, { dueDate: "2026-06-10T00:00:00+0800", isAllDay: true });
    assert.ok(withNewDate.includes("📅 2026-06-10"));
    assert.ok(withNewDate.includes("🏷️ #工作 #带%20空格 #a%23b #100%25"));
    assert.deepEqual(parseTaskLine(withNewDate)?.tags, ["工作", "带 空格", "a#b", "100%"]);
    // 显式清空标签段
    const cleared = formatTaskLine(line, { tags: [] });
    assert.ok(!cleared.includes("🏷️"));
    assert.equal(parseTaskLine(cleared)?.hasTagsSection, false);
}

{
    const parsed = parseTaskLine(`- [ ] 清空标签 [🔗Dida](obsidian://dida-task?didaId=${didaId}) 🏷️`);
    assert.equal(parsed?.title, "清空标签");
    assert.equal(parsed?.hasTagsSection, true);
    assert.deepEqual(parsed?.tags, []);
    // 只有标记没有标签时，改写其他字段仍保留清空标记
    const updated = formatTaskLine(`- [ ] 清空标签 [🔗Dida](obsidian://dida-task?didaId=${didaId}) 🏷️`, {
        dueDate: "2026-06-10T00:00:00+0800",
        isAllDay: true
    });
    assert.ok(updated.includes("🏷️"));
    assert.equal(parseTaskLine(updated)?.hasTagsSection, true);
    // 旧行没有标签段：不解析出标签，也不覆盖任务已有标签
    const legacy = parseTaskLine(`- [ ] 旧任务 #标题里的话题 [🔗Dida](obsidian://dida-task?didaId=${didaId})`);
    assert.equal(legacy?.hasTagsSection, false);
    assert.deepEqual(legacy?.tags, []);
    assert.equal(legacy?.title, "旧任务 #标题里的话题");
    const task: any = { title: "旧任务", tags: ["保留"] };
    applyParsedLineToTask(task, legacy!);
    assert.deepEqual(task.tags, ["保留"]);
    const clearedTask: any = { title: "旧任务", tags: ["移除"] };
    applyParsedLineToTask(clearedTask, parsed!);
    assert.deepEqual(clearedTask.tags, []);
    assert.equal(clearedTask.title, "清空标签");
}

{
    const flag = "RRULE:FREQ=DAILY;INTERVAL=1";
    const line = `- [ ] 带重复与标签 [🔗Dida](obsidian://dida-task?didaId=${didaId}) 📅 2026-06-09 🔁 ${flag} 🏷️ #日常 #工作`;
    const parsed = parseTaskLine(line);
    assert.equal(parsed?.title, "带重复与标签");
    assert.equal(parsed?.repeatFlag, flag);
    assert.deepEqual(parsed?.tags, ["日常", "工作"]);
    assert.ok(parsed?.dueDate?.includes("2026-06-09"));
    assert.equal(normalizeTaskTags([" a ", "a", "", "b"]).join(","), "a,b");
    assert.equal(areTaskTagsEqual(["a", "b"], ["b", "a"]), true);
    assert.equal(areTaskTagsEqual(["a"], ["a", "b"]), false);
}

{
    // 全天跨月跨年范围：生成 📅 YYYY-MM-DD → YYYY-MM-DD，往返不丢开始日
    const task = {
        id: "cross-year-allday",
        title: "跨年全天",
        status: 0,
        didaId,
        startDate: makeLocalDateTime("2026-12-30", 0, 0),
        dueDate: makeLocalDateTime("2027-01-03", 0, 0),
        isAllDay: true,
        priority: 0,
        tags: []
    } as any;
    const line = formatTaskLineFromTask(task);
    assert.ok(line.includes("📅 2026-12-30 → 2027-01-03"), line);
    assert.ok(!/\[\d{2}:\d{2}\s*-\s*\d{2}:\d{2}\]/.test(line), "全天任务不输出时间段");
    assert.ok(line.includes(`didaId=${didaId}`), "Dida 链接格式不变");

    const parsed = parseTaskLine(line)!;
    assert.ok(parsed);
    assert.equal(parsed.title, "跨年全天");
    assert.equal(parsed.isAllDay, true);
    assert.equal(parsed.didaId, didaId);
    const start = new Date(parsed.startDate!);
    const due = new Date(parsed.dueDate!);
    assert.deepEqual([start.getFullYear(), start.getMonth() + 1, start.getDate(), start.getHours()], [2026, 12, 30, 0]);
    assert.deepEqual([due.getFullYear(), due.getMonth() + 1, due.getDate(), due.getHours()], [2027, 1, 3, 0]);

    // 改其他字段时范围保持不变
    const checked = formatTaskLine(line, { checkbox: "x" });
    assert.ok(checked.includes("📅 2026-12-30 → 2027-01-03"));
    assert.ok(checked.startsWith("- [x] "));

    // 跨日范围内只改 dueDate：保留开始日并更新结束日
    const dueMoved = formatTaskLine(line, { dueDate: makeLocalDateTime("2027-01-05", 0, 0), isAllDay: true });
    assert.ok(dueMoved.includes("📅 2026-12-30 → 2027-01-05"), dueMoved);
    // 跨日范围改回同一天：恢复单日 📅
    const collapsedToSingle = formatTaskLine(line, {
        startDate: makeLocalDateTime("2026-12-30", 0, 0),
        dueDate: makeLocalDateTime("2026-12-30", 0, 0),
        isAllDay: true
    });
    assert.ok(collapsedToSingle.includes("📅 2026-12-30") && !collapsedToSingle.includes("→"), collapsedToSingle);
}

{
    // 定时跨月跨年：保留 [HH:mm - HH:mm] 与起止各自自然日
    const task = {
        id: "cross-year-timed",
        title: "跨年定时",
        status: 0,
        didaId,
        startDate: makeLocalDateTime("2026-12-30", 20, 0),
        dueDate: makeLocalDateTime("2027-01-02", 8, 30),
        isAllDay: false,
        priority: 0,
        tags: []
    } as any;
    const line = formatTaskLineFromTask(task);
    assert.ok(line.includes("[20:00 - 08:30]"), line);
    assert.ok(line.includes("📅 2026-12-30 → 2027-01-02"), line);

    const parsed = parseTaskLine(line)!;
    assert.equal(parsed.title, "跨年定时");
    assert.equal(parsed.isAllDay, false);
    const start = new Date(parsed.startDate!);
    const due = new Date(parsed.dueDate!);
    assert.deepEqual([start.getFullYear(), start.getMonth() + 1, start.getDate(), start.getHours(), start.getMinutes()], [2026, 12, 30, 20, 0]);
    assert.deepEqual([due.getFullYear(), due.getMonth() + 1, due.getDate(), due.getHours(), due.getMinutes()], [2027, 1, 2, 8, 30]);

    // 再生成一次应保持完全一致（幂等）
    const reformatted = formatTaskLineFromTask({ ...task, startDate: parsed.startDate, dueDate: parsed.dueDate, isAllDay: parsed.isAllDay });
    assert.equal(reformatted, line);

    // 手动写范围行也能解析开始日与结束日
    const manual = parseTaskLine(`- [ ] 跨月定时 ${didaId ? `[🔗Dida](obsidian://dida-task?didaId=${didaId})` : ""} [23:10 - 01:20] 📅 2026-10-31 → 2026-11-02 🔴`)!;
    assert.equal(manual.title, "跨月定时");
    assert.equal(manual.priority, 5);
    const mStart = new Date(manual.startDate!);
    const mDue = new Date(manual.dueDate!);
    assert.deepEqual([mStart.getMonth() + 1, mStart.getDate(), mStart.getHours(), mStart.getMinutes()], [10, 31, 23, 10]);
    assert.deepEqual([mDue.getMonth() + 1, mDue.getDate(), mDue.getHours(), mDue.getMinutes()], [11, 2, 1, 20]);
}

{
    // 同日任务输出完全保持原样；旧单日和 due-only 兼容
    assert.equal(
        formatTaskLine("- [ ] 单日定时", {
            startDate: makeLocalDateTime("2026-12-30", 9, 0),
            dueDate: makeLocalDateTime("2026-12-30", 10, 30),
            isAllDay: false
        }),
        "- [ ] 单日定时 [09:00 - 10:30] 📅 2026-12-30 ⚪"
    );
    assert.equal(
        formatTaskLine("- [ ] 单日全天", {
            startDate: makeLocalDateTime("2026-12-30", 0, 0),
            dueDate: makeLocalDateTime("2026-12-30", 0, 0),
            isAllDay: true
        }),
        "- [ ] 单日全天 📅 2026-12-30 ⚪"
    );
    assert.equal(
        formatTaskLine("- [ ] 只有截止", {
            startDate: null,
            dueDate: makeLocalDateTime("2026-12-30", 0, 0),
            isAllDay: true
        }),
        "- [ ] 只有截止 📅 2026-12-30 ⚪"
    );

    // 单行只更新 dueDate（不传 startDate）时不把旧开始日拼成范围
    const singleUpdated = formatTaskLine("- [ ] 旧单日 📅 2026-06-09", {
        dueDate: makeLocalDateTime("2026-12-31", 0, 0),
        isAllDay: true
    });
    assert.equal(singleUpdated, "- [ ] 旧单日 📅 2026-12-31 ⚪");
    assert.equal(parseTaskLine(singleUpdated)?.startDate, parseTaskLine(singleUpdated)?.dueDate);

    // 旧格式兼容：单日 📅 与裸日期
    const legacyEmoji = parseTaskLine("- [ ] 旧 📅 2026-06-09")!;
    assert.equal(legacyEmoji.dueDate, legacyEmoji.startDate);
    const legacyBare = parseTaskLine("- [ ] 旧裸日期 2026-06-09")!;
    assert.equal(legacyBare.dueDate, legacyBare.startDate);
}

console.log("taskLineFormat tests passed");

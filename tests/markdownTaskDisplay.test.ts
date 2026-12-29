import assert from "node:assert/strict";
import { buildMarkdownTaskMetaItems } from "../src/markdownTaskDisplayModel";
import { formatLinkedTaskLine, makeLocalDateTime, parseTaskLine } from "../src/taskLineFormat";

const line = "- [ ] 标题 [🔗Dida](obsidian://dida-task?didaId=task123) 📅 2026-12-29 🔴 🔁 every day 🏷️ #工作 ^[收集箱]";
const parsed = parseTaskLine(line);
assert.ok(parsed);
const meta = buildMarkdownTaskMetaItems(parsed);
assert.deepEqual(meta.map((item) => item.kind), ["date", "priority", "repeat", "project"]);
assert.equal(meta[0].text, "2026-12-29");
assert.equal(meta[0].icon, "calendar");
assert.equal(meta[1].className, "dida-priority-high");
assert.equal(meta[2].text, "every day");
assert.equal(meta[3].text, "收集箱");
assert.deepEqual(parsed.tags, ["工作"]);

const timed = parseTaskLine("- [ ] 会议 [🔗Dida](obsidian://dida-task?didaId=task456) [09:30 - 11:00] 📅 2026-12-29");
assert.ok(timed);
const timedMeta = buildMarkdownTaskMetaItems(timed);
assert.deepEqual(timedMeta.map((item) => item.text), ["2026-12-29", "09:30–11:00"]);

const completed = parseTaskLine("- [x] 完成 [🔗Dida](obsidian://dida-task?didaId=task789) ✅ 2026-12-29");
assert.ok(completed);
assert.equal(completed.checkbox, "x");
assert.equal(parseTaskLine(line)?.title, "标题");

const movedLine = "13. 标题 [🔗Dida](obsidian://dida-task?didaId=task123) 📅 2026-12-29 🔴 ^[收集箱] ✅ 2026-12-29";
const nextDate = makeLocalDateTime("2026-12-30", 0, 0);
const formatted = formatLinkedTaskLine(movedLine, {
    startDate: nextDate,
    dueDate: nextDate,
    isAllDay: true,
    priority: 5,
    repeatFlag: null
});
assert.ok(formatted.startsWith("13. 标题 "));
assert.ok(formatted.includes("📅 2026-12-30"));
assert.ok(formatted.endsWith("✅ 2026-12-29"));

console.log("markdown task display model tests passed");

import assert from "node:assert/strict";
import Module from "node:module";

const originalLoad = (Module as any)._load;

class BaseView {
    containerEl: any;
    constructor() {
        this.containerEl = { children: [{}, {}] };
    }
}

const obsidianMock = {
    App: BaseView,
    ItemView: BaseView,
    Component: BaseView,
    MarkdownRenderChild: BaseView,
    Modal: BaseView,
    SuggestModal: BaseView,
    WorkspaceLeaf: BaseView,
    Notice: class { },
    setIcon: () => { }
};

(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") return obsidianMock;
    return originalLoad.call(this, request, parent, isMain);
};

async function run() {
    try {
        const { TaskViewSurface } = require("../src/views/TaskView");
        const translations: Record<string, string> = {
            "taskView.noDateSet": "未设置日期",
            "taskView.dueToday": "今天",
            "taskView.dueTomorrow": "明天"
        };
        const plugin = {
            app: {},
            settings: {
                tasks: [],
                completedTasks: [],
                defaultCalendarMode: "day",
                defaultShowCompletedInCalendar: false,
                defaultDateFilter: "today",
                showArchivedProjects: true,
                timeBlockStartHour: 0,
                relativeDateStyle: "weekday",
                pomodoroSettings: {}
            },
            getUiLanguage: () => "zh",
            t: (key: string) => translations[key] || key,
            resolveTaskProjectInfo(task: any) {
                return {
                    id: task.projectId || "inbox",
                    name: task.projectName || "收集箱",
                    isArchived: false,
                    isLocalOnly: false
                };
            },
            buildDefaultCompletedTaskQuery() {
                return {};
            },
            isNoteSyncTaskLike() {
                return false;
            },
            isTaskListItem() {
                return true;
            },
            isProjectVisible() {
                return true;
            }
        };

        const now = new Date();
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const view: any = new TaskViewSurface(plugin as any, {} as any, {} as any);
        view.renderTaskList = () => { };

        // 今日筛选：创建框默认带今天，显示“今天”而不是“未设置日期”
        assert.equal(view.dateFilter, "today");
        let schedule = view.getTaskComposerSchedule();
        assert.ok(schedule, "today filter should provide a default schedule");
        assert.equal(new Date(schedule.dueDate).getTime(), today.getTime());
        assert.equal(schedule.isAllDay, true);
        assert.equal(view.getTaskComposerScheduleLabel(), "今天");

        // 明日筛选：默认改成明天
        view.applyTaskDateFilter("tomorrow");
        assert.equal(view.taskComposerSchedule, null);
        schedule = view.getTaskComposerSchedule();
        assert.equal(new Date(schedule.dueDate).getTime(), tomorrow.getTime());
        assert.equal(view.getTaskComposerScheduleLabel(), "明天");

        // 用户显式修改（含清空）优先于筛选默认值
        const customSchedule = {
            startDate: null,
            dueDate: new Date(today.getFullYear(), today.getMonth(), today.getDate() + 3).toISOString(),
            isAllDay: true,
            repeatFlag: null
        };
        view.taskComposerSchedule = customSchedule;
        assert.equal(view.getTaskComposerSchedule(), customSchedule);
        const clearedSchedule = { startDate: null, dueDate: null, isAllDay: false, repeatFlag: null };
        view.taskComposerSchedule = clearedSchedule;
        assert.equal(view.getTaskComposerSchedule(), clearedSchedule);
        assert.equal(view.getTaskComposerScheduleLabel(), "未设置日期");

        // 切换筛选 / 提交后恢复为新筛选的默认值
        view.taskComposerSchedule = customSchedule;
        view.applyTaskDateFilter("today");
        assert.equal(view.taskComposerSchedule, null);
        assert.equal(new Date(view.getTaskComposerSchedule().dueDate).getTime(), today.getTime());

        view.taskComposerSchedule = customSchedule;
        view.resetTaskComposer();
        assert.equal(view.taskComposerSchedule, null);
        assert.equal(new Date(view.getTaskComposerSchedule().dueDate).getTime(), today.getTime());

        // 不限筛选保持不带日期
        view.applyTaskDateFilter("");
        assert.equal(view.getTaskComposerSchedule(), null);
        assert.equal(view.getTaskComposerScheduleLabel(), "未设置日期");

        console.log("task composer default date tests passed");
    } finally {
        (Module as any)._load = originalLoad;
    }
}

run().catch((error) => {
    console.error(error);
    process.exit(1);
});

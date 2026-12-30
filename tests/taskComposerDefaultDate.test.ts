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

        // defaultSchedule（预选跨日范围）优先于 defaultDate；不传 defaultSchedule 时 defaultDate 行为完全不变。
        {
            const { TaskComposerModal } = require("../src/modals/TaskComposerModal");
            const { AddTaskModal } = require("../src/modals/AddTaskModal");
            const { openAddTaskModal } = require("../src/modals/addTaskModalHost");
            const { createProjectTimelineDragSchedule, toTaskScheduleInput } = require("../src/projectTimeline");

            const composerPlugin: any = {
                t: (key: string) => translations[key] || key,
                getUiLanguage: () => "zh",
                getProjectDisplayName: (name: string) => name,
                getAvailableProjectConfigs: () => [{ id: "p1", name: "项目一" }],
                settings: { relativeDateStyle: "weekday" }
            };
            const defaultDate = new Date(2026, 5, 15, 0, 0, 0, 0);
            const startDay = new Date(2026, 11, 30, 0, 0, 0, 0);
            const endDay = new Date(2027, 0, 3, 0, 0, 0, 0);
            const rangeValue = createProjectTimelineDragSchedule(startDay, endDay);
            const rangeInput = toTaskScheduleInput(rangeValue)!;

            const baseOptions = {
                app: {} as any,
                plugin: composerPlugin,
                projects: [{ id: "p1", name: "项目一" }],
                defaultProjectId: "p1",
                onSubmit: () => { }
            };

            // 1) defaultSchedule 优先于 defaultDate
            const modalWithRange: any = new TaskComposerModal({
                ...baseOptions,
                defaultDate,
                defaultSchedule: rangeInput
            });
            const initialRange = modalWithRange.getInitialSchedule();
            assert.ok(initialRange.startDate && initialRange.dueDate);
            assert.equal(new Date(initialRange.startDate).getTime(), startDay.getTime(), "预选开始日为 2026-12-30");
            assert.equal(new Date(initialRange.dueDate).getTime(), endDay.getTime(), "预选结束日为 2027-01-03");
            assert.equal(initialRange.isAllDay, true);
            assert.ok(modalWithRange.getScheduleLabel(initialRange).includes("–"), "标签显示跨日区间");

            // Date 实例形式的 defaultSchedule 也能归一化
            const modalWithDateObjects: any = new TaskComposerModal({
                ...baseOptions,
                defaultSchedule: { startDate: startDay, dueDate: endDay, isAllDay: true, repeatFlag: null }
            });
            const dateObjectSchedule = modalWithDateObjects.getInitialSchedule();
            assert.equal(new Date(dateObjectSchedule.startDate).getTime(), startDay.getTime());
            assert.equal(new Date(dateObjectSchedule.dueDate).getTime(), endDay.getTime());

            // 2) defaultSchedule 显式为 null 时也优先于 defaultDate（未设置日期）
            const modalWithNullSchedule: any = new TaskComposerModal({
                ...baseOptions,
                defaultDate,
                defaultSchedule: null
            });
            assert.equal(modalWithNullSchedule.getInitialSchedule(), null);

            // 3) 未传 defaultSchedule 时 defaultDate 行为不变
            const modalWithDefaultDate: any = new TaskComposerModal({ ...baseOptions, defaultDate });
            const legacyInitial = modalWithDefaultDate.getInitialSchedule();
            assert.equal(legacyInitial.startDate, null);
            assert.equal(new Date(legacyInitial.dueDate).getTime(), defaultDate.getTime());
            assert.equal(legacyInitial.isAllDay, true);

            const modalWithNullDefaultDate: any = new TaskComposerModal({ ...baseOptions, defaultDate: null });
            assert.equal(modalWithNullDefaultDate.getInitialSchedule(), null);

            const modalWithImplicitToday: any = new TaskComposerModal({ ...baseOptions });
            const implicitToday = modalWithImplicitToday.getInitialSchedule();
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            assert.equal(new Date(implicitToday.dueDate).getTime(), todayStart.getTime());

            // 4) AddTaskModal.open 与 openAddTaskModal 透传 defaultSchedule（拦截 open 避免 DOM 脚手架）
            const originalComposerOpen = TaskComposerModal.prototype.open;
            const originalAddModalOpen = AddTaskModal.prototype.open;
            try {
                let capturedComposerOptions: any = null;
                TaskComposerModal.prototype.open = function () {
                    capturedComposerOptions = (this as any).options;
                };
                new AddTaskModal({} as any, () => { }, {
                    plugin: composerPlugin,
                    projects: [{ id: "p1", name: "项目一" }],
                    defaultProjectId: "p1",
                    defaultDate,
                    defaultSchedule: rangeInput
                }).open();
                assert.ok(capturedComposerOptions, "AddTaskModal 应创建并打开 TaskComposerModal");
                assert.deepEqual(capturedComposerOptions.defaultSchedule, rangeInput);
                const fromAddModal: any = new TaskComposerModal(capturedComposerOptions);
                assert.equal(new Date(fromAddModal.getInitialSchedule().startDate).getTime(), startDay.getTime());

                capturedComposerOptions = null;
                new AddTaskModal({} as any, () => { }, {
                    plugin: composerPlugin,
                    projects: [{ id: "p1", name: "项目一" }],
                    defaultDate
                }).open();
                assert.equal(capturedComposerOptions.defaultSchedule, undefined, "未传 defaultSchedule 时保持 undefined");

                let capturedAddModalOptions: any = null;
                AddTaskModal.prototype.open = function () {
                    capturedAddModalOptions = (this as any).options;
                };
                openAddTaskModal({
                    app: {} as any,
                    plugin: composerPlugin,
                    containerEl: {} as any,
                    t: (key: string) => translations[key] || key,
                    refresh: () => { },
                    projectId: "p1",
                    projectName: "项目一",
                    defaultDate,
                    defaultSchedule: rangeInput
                });
                assert.ok(capturedAddModalOptions, "openAddTaskModal 应创建 AddTaskModal");
                assert.deepEqual(capturedAddModalOptions.defaultSchedule, rangeInput);
                assert.equal(capturedAddModalOptions.defaultDate, defaultDate);
            } finally {
                TaskComposerModal.prototype.open = originalComposerOpen;
                AddTaskModal.prototype.open = originalAddModalOpen;
            }
        }

        console.log("task composer default date tests passed");
    } finally {
        (Module as any)._load = originalLoad;
    }
}

run().catch((error) => {
    console.error(error);
    process.exit(1);
});

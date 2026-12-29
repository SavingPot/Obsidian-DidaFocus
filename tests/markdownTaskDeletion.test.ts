import assert from "node:assert/strict";
import Module from "node:module";

export {};

class MockTFile {
    path: string;
    extension = "md";
    basename: string;
    stat = { mtime: Date.now() };

    constructor(path: string) {
        this.path = path;
        this.basename = path.replace(/\.md$/, "").split("/").pop() || path;
    }
}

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
            TFile: MockTFile,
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

function makeApp(initial: Record<string, string>) {
    const contents = new Map(Object.entries(initial));
    const files = new Map<string, MockTFile>();
    for (const path of contents.keys()) files.set(path, new MockTFile(path));
    const app = {
        vault: {
            getMarkdownFiles: () => Array.from(files.values()),
            getAbstractFileByPath: (path: string) => files.get(path) || null,
            cachedRead: async (file: MockTFile) => contents.get(file.path) || "",
            read: async (file: MockTFile) => contents.get(file.path) || "",
            modify: async (file: MockTFile, content: string) => {
                contents.set(file.path, content);
            }
        }
    };
    return { app, contents, files };
}

function makeTask(didaId: string, title = `Task ${didaId}`) {
    return {
        id: `local-${didaId}`,
        didaId,
        title,
        projectId: "inbox",
        status: 0,
        updatedAt: new Date().toISOString()
    };
}

async function run() {
    (globalThis as any).window = { setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms) };
    const DidaFocusPlugin = require("../src/main").default;
    const { LocalDeletionTracker } = require("../src/sync/LocalDeletionTracker");
    const { DEFAULT_SETTINGS } = require("../src/types");
    assert.equal(DEFAULT_SETTINGS.markdownLinkedTaskDeletion, "ask");

    const remoteDeleted: string[] = [];
    const createPlugin = (env: ReturnType<typeof makeApp>, policy: "delete" | "keep" | "ask", tasks: any[]) => {
        const plugin: any = new DidaFocusPlugin();
        plugin.app = env.app;
        plugin.settings = {
            accessToken: "fake-access-token",
            markdownLinkedTaskDeletion: policy,
            tasks,
            deletedTasks: [],
            syncDeletionCandidates: [],
            detachedSyncEntities: [],
            nativeTaskLinkIndex: {},
            didaNoteSyncRecords: []
        };
        plugin.refreshTaskView = () => { };
        plugin.saveSettings = async () => { };
        plugin.t = (key: string) => key;
        plugin.localDeletionTracker = new LocalDeletionTracker(env.app as any, plugin);
        plugin.syncManager = {
            deleteTaskInDidaList: async (taskId: string) => { remoteDeleted.push(taskId); }
        };
        plugin.noteSyncManager = { deleteLocalRecord: async () => { } };
        return plugin;
    };

    const linkedLine = (id: string, title = `Task ${id}`) => `- [ ] ${title} [🔗Dida](obsidian://dida-task?didaId=${id})\n`;
    const loadFile = async (plugin: any, env: ReturnType<typeof makeApp>, path: string) => {
        await plugin.findFilesWithDidaId("warmup");
        return env.files.get(path)!;
    };

    // 1. 同步删除：删掉笔记里的链接任务后，本地任务归档并触发云端删除。
    {
        const env = makeApp({ "tasks.md": linkedLine("id1") });
        const plugin = createPlugin(env, "delete", [makeTask("id1")]);
        const file = await loadFile(plugin, env, "tasks.md");
        assert.equal(plugin.settings.nativeTaskLinkIndex["id1"].path, "tasks.md");
        env.contents.set("tasks.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.tasks.length, 0);
        assert.equal(plugin.settings.deletedTasks.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.deepEqual(remoteDeleted, ["id1"]);
        assert.equal(plugin.settings.nativeTaskLinkIndex["id1"], undefined);
    }

    // 2. 不同步删除：保留本地任务，仅清理链接记录；不写入永久 detached。
    {
        const env = makeApp({ "tasks.md": linkedLine("id2") });
        const plugin = createPlugin(env, "keep", [makeTask("id2")]);
        const file = await loadFile(plugin, env, "tasks.md");
        env.contents.set("tasks.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.equal(plugin.settings.nativeTaskLinkIndex["id2"], undefined);
        assert.deepEqual(plugin.settings.detachedSyncEntities, []);
    }

    // 3. 询问：生成待确认候选并弹窗；选择保留 / 删除分别生效。
    {
        const env = makeApp({ "tasks.md": linkedLine("id3") });
        const plugin = createPlugin(env, "ask", [makeTask("id3")]);
        const file = await loadFile(plugin, env, "tasks.md");
        let opened = 0;
        plugin.openPendingDeletionReview = () => { opened++; };
        env.contents.set("tasks.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(opened, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates[0].id, "task:id3");
        await plugin.resolveSyncDeletionCandidate("task:id3", "detach");
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
    }
    {
        const env = makeApp({ "tasks.md": linkedLine("id4") });
        const plugin = createPlugin(env, "ask", [makeTask("id4")]);
        const file = await loadFile(plugin, env, "tasks.md");
        plugin.openPendingDeletionReview = () => { };
        env.contents.set("tasks.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.syncDeletionCandidates[0].id, "task:id4");
        await plugin.resolveSyncDeletionCandidate("task:id4", "delete_remote");
        assert.equal(plugin.settings.tasks.length, 0);
        assert.equal(plugin.settings.deletedTasks.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.deepEqual(remoteDeleted, ["id1", "id4"]);
    }

    // 4. 点击「取消与滴答清单的链接」不能触发同步删除。
    {
        const env = makeApp({ "tasks.md": linkedLine("id5") });
        const plugin = createPlugin(env, "delete", [makeTask("id5")]);
        const file = await loadFile(plugin, env, "tasks.md");
        let current = linkedLine("id5").trimEnd();
        const editor = {
            getLine: () => current,
            setLine: (_line: number, text: string) => {
                current = text;
                env.contents.set("tasks.md", `${text}\n`);
            }
        };
        await plugin.handleTaskAction(editor as any, { line: 0, ch: 0 } as any, "unlink", {});
        assert.equal(/didaId=/.test(current), false);
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.deletedTasks.length, 0);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
    }

    // 5. 任务详情里移除 Markdown 链接同样不触发删除。
    {
        const env = makeApp({ "tasks.md": linkedLine("id6") });
        const plugin = createPlugin(env, "delete", [makeTask("id6")]);
        const file = await loadFile(plugin, env, "tasks.md");
        await plugin.deleteDidaIdFromMarkdown("id6");
        assert.equal((env.contents.get("tasks.md") || "").includes("id6"), false);
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.deletedTasks.length, 0);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
    }

    // 6. 多文件关联：只删掉其中一处链接不算任务被删除。
    {
        const env = makeApp({
            "a.md": linkedLine("id7"),
            "b.md": linkedLine("id7")
        });
        const plugin = createPlugin(env, "delete", [makeTask("id7")]);
        await plugin.findFilesWithDidaId("id7");
        env.contents.set("a.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(env.files.get("a.md")!);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.nativeTaskLinkIndex["id7"].path, "b.md");
        env.contents.set("b.md", "- [ ] normal\n");
        await plugin.updateDidaLinkIndexForFile(env.files.get("b.md")!);
        assert.equal(plugin.settings.tasks.length, 0);
        assert.equal(plugin.settings.deletedTasks.length, 1);
    }

    // 7. 同步扫描发现本地删除时也遵循设置的自动策略。
    {
        const env = makeApp({ "tasks.md": linkedLine("id8") });
        const plugin = createPlugin(env, "delete", [makeTask("id8")]);
        await plugin.findFilesWithDidaId("id8");
        env.contents.set("tasks.md", "- [ ] normal\n");
        await plugin.localDeletionTracker.scan();
        assert.equal(plugin.settings.syncDeletionCandidates.length, 1);
        await plugin.applyPendingMarkdownTaskDeletionPolicies();
        assert.equal(plugin.settings.tasks.length, 0);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
    }

    // 8. 已完成任务被移到 DoneList 并改成编号 / 项目符号列表项后，链接仍在，不能判为已删除。
    {
        const env = makeApp({ "tasks.md": linkedLine("id9") });
        const plugin = createPlugin(env, "delete", [makeTask("id9")]);
        const deletedBefore = remoteDeleted.slice();
        const file = await loadFile(plugin, env, "tasks.md");
        env.contents.set(
            "tasks.md",
            "## TODO\n- [ ] normal\n\n## DoneList\n1. Task id9 [🔗Dida](obsidian://dida-task?didaId=id9) 📅 2026-12-29\n"
        );
        await plugin.updateDidaLinkIndexForFile(file);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.equal(plugin.settings.nativeTaskLinkIndex["id9"].path, "tasks.md");
        await plugin.localDeletionTracker.scan();
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.deepEqual(remoteDeleted, deletedBefore);
    }

    // 9. 任务行被移动到另一个文件（旧文件不再有链接，新文件里是非任务列表项）也不算删除。
    {
        const env = makeApp({ "a.md": linkedLine("id10") });
        const plugin = createPlugin(env, "delete", [makeTask("id10")]);
        const task = plugin.settings.tasks[0];
        task.hasLink = true;
        task.linkPath = "a.md";
        await plugin.findFilesWithDidaId("id10");
        env.contents.set("a.md", "- [ ] normal\n");
        env.contents.set("b.md", "## DoneList\n- Task id10 [🔗Dida](obsidian://dida-task?didaId=id10)\n");
        env.files.set("b.md", new MockTFile("b.md"));
        await plugin.localDeletionTracker.scan();
        assert.equal(plugin.settings.syncDeletionCandidates.length, 0);
        assert.equal(plugin.settings.tasks.length, 1);
        assert.equal(plugin.settings.nativeTaskLinkIndex["id10"].path, "b.md");
    }

    // 10. 勾选完成后即使行立刻被外部插件改写成编号列表，也要按勾选意图同步为已完成 / 未完成。
    {
        const env = makeApp({ "tasks.md": linkedLine("id11") });
        const plugin = createPlugin(env, "keep", [makeTask("id11")]);
        plugin.settings.enableNativeTaskSync = true;
        plugin.updateTaskStatusDirectly = (task: any, status: number) => { task.status = status; };
        plugin.toggleTaskInDidaList = async () => { };
        plugin.scheduleMarkdownTaskFieldSync = () => { };
        const task = plugin.settings.tasks[0];
        const checkedEditor = {
            getCursor: () => ({ line: 0, ch: 0 }),
            getLine: () => "- [x] Task id11 [🔗Dida](obsidian://dida-task?didaId=id11)"
        };
        plugin.handleEditorChange(checkedEditor as any, {});
        env.contents.set("tasks.md", "## DoneList\n1. Task id11 [🔗Dida](obsidian://dida-task?didaId=id11) ✅ 2026-12-29\n");
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(task.status, 2);
        const uncheckedEditor = {
            getCursor: () => ({ line: 0, ch: 0 }),
            getLine: () => "- [ ] Task id11 [🔗Dida](obsidian://dida-task?didaId=id11)"
        };
        plugin.handleEditorChange(uncheckedEditor as any, {});
        env.contents.set("tasks.md", "## DoneList\n1. Task id11 [🔗Dida](obsidian://dida-task?didaId=id11)\n");
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(task.status, 0);
    }

    // 11. 防抖窗口内勾选后立刻 Ctrl+Z 回到未勾选，不能被旧定时器反向标成已完成。
    {
        const env = makeApp({ "tasks.md": linkedLine("id12") });
        const plugin = createPlugin(env, "keep", [makeTask("id12")]);
        plugin.settings.enableNativeTaskSync = true;
        plugin.updateTaskStatusDirectly = (task: any, status: number) => { task.status = status; };
        plugin.toggleTaskInDidaList = async () => { };
        plugin.scheduleMarkdownTaskFieldSync = () => { };
        const task = plugin.settings.tasks[0];
        const makeEditor = (line: string) => ({
            getCursor: () => ({ line: 0, ch: 0 }),
            getLine: () => line
        });
        plugin.handleEditorChange(makeEditor("- [x] Task id12 [🔗Dida](obsidian://dida-task?didaId=id12)") as any, {});
        plugin.handleEditorChange(makeEditor("- [ ] Task id12 [🔗Dida](obsidian://dida-task?didaId=id12)") as any, {});
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(task.status, 0);
    }

    // 12. 光标不在被勾选任务行上（实时预览点击复选框）时，仍能从编辑器内容识别完成。
    {
        const env = makeApp({ "tasks.md": linkedLine("id13") });
        const plugin = createPlugin(env, "keep", [makeTask("id13")]);
        plugin.settings.enableNativeTaskSync = true;
        plugin.updateTaskStatusDirectly = (task: any, status: number) => { task.status = status; };
        plugin.toggleTaskInDidaList = async () => { };
        plugin.scheduleMarkdownTaskFieldSync = () => { };
        const task = plugin.settings.tasks[0];
        const editor = {
            getCursor: () => ({ line: 0, ch: 0 }),
            getLine: () => "unrelated paragraph",
            getValue: () => "unrelated paragraph\n\n## TODO\n- [x] Task id13 [🔗Dida](obsidian://dida-task?didaId=id13)\n"
        };
        plugin.handleEditorChange(editor as any, {});
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(task.status, 2);
    }

    // 13. 任务状态已由 DidaFocus 置为完成时，同一笔记里别处发生编辑（行仍是旧的 `- [ ]`）不能把它改回未完成。
    {
        const env = makeApp({ "tasks.md": linkedLine("id14") });
        const plugin = createPlugin(env, "keep", [makeTask("id14")]);
        plugin.settings.enableNativeTaskSync = true;
        plugin.updateTaskStatusDirectly = (task: any, status: number) => { task.status = status; };
        plugin.toggleTaskInDidaList = async () => { };
        plugin.scheduleMarkdownTaskFieldSync = () => { };
        const task = plugin.settings.tasks[0];
        let content = "- [ ] Task id14 [🔗Dida](obsidian://dida-task?didaId=id14)\n";
        const makeEditor = () => ({
            getCursor: () => ({ line: 0, ch: 0 }),
            getLine: () => content.split("\n")[0],
            getValue: () => content
        });
        const info = { file: { path: "tasks.md" } };
        // 文件打开时建立基线（Obsidian 不同回调里可能拿到不同 Editor 包装对象，基线必须按文件路径存）。
        plugin.handleEditorChange(makeEditor() as any, info);
        task.status = 2;
        // 模拟 mover 联动在 DoneList 插入条目，触发同文件 editor-change，但原任务行仍是旧的未勾选文本。
        content = "- [ ] Task id14 [🔗Dida](obsidian://dida-task?didaId=id14)\n\n## DoneList\n1. 【Dida】Task id14 <!-- dida:id14 -->\n";
        plugin.handleEditorChange(makeEditor() as any, info);
        await new Promise(resolve => setTimeout(resolve, 350));
        assert.equal(task.status, 2);
    }

    // 14. 文件修改同步必须优先读取打开编辑器的实时内容，而不是可能滞后的磁盘文件。
    {
        const env = makeApp({ "tasks.md": "- [ ] stale [🔗Dida](obsidian://dida-task?didaId=id15)\n" });
        const plugin = createPlugin(env, "keep", [makeTask("id15")]);
        plugin.app.workspace = {
            getActiveViewOfType: () => ({ file: { path: "tasks.md" }, editor: { getValue: () => "1. live [🔗Dida](obsidian://dida-task?didaId=id15)" } }),
            getLeavesOfType: () => []
        };
        assert.equal(plugin.getOpenMarkdownEditorContent("tasks.md"), "1. live [🔗Dida](obsidian://dida-task?didaId=id15)");
        assert.equal(plugin.getOpenMarkdownEditorContent("other.md"), null);
    }

    console.log("markdown task deletion tests passed");
}

run()
    .finally(() => {
        (Module as any)._load = originalLoad;
    })
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });

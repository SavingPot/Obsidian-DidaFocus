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

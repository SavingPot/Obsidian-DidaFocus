import assert from "node:assert/strict";
import Module from "node:module";

export {};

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
            TFile: class TFile { },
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

function makeTask(id: string, parentId?: string) {
    return {
        id: `local-${id}`,
        didaId: id,
        title: `Task ${id}`,
        projectId: "inbox",
        status: 0,
        parentId,
        updatedAt: new Date().toISOString()
    };
}

async function run() {
    const DidaFocusPlugin = require("../src/main").default;
    const remoteDeleted: string[] = [];
    const projectedRemoved: string[] = [];
    const plugin: any = new DidaFocusPlugin();
    const parent = makeTask("parent");
    const child = makeTask("child", "parent");
    const grandchild = makeTask("grandchild", "child");
    const localChild = { id: "local-only", title: "Local only", projectId: "inbox", status: 0, parentId: "grandchild" };
    const unrelated = makeTask("unrelated");
    plugin.settings = {
        accessToken: "fake-access-token",
        tasks: [unrelated, parent, child, localChild, grandchild],
        deletedTasks: []
    };
    plugin.refreshTaskView = () => { };
    plugin.saveSettings = async () => { };
    plugin.removeNativeTaskProjection = async (task: any) => { projectedRemoved.push(task.id); };
    plugin.deleteTaskInDidaList = async (task: any) => { remoteDeleted.push(task.didaId || task.id); };

    await plugin.deleteTask(1);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 父任务、子任务、孙任务以及本地子任务一起删除，无关任务保留。
    assert.deepEqual(plugin.settings.tasks.map((task: any) => task.id), [unrelated.id]);
    // 有 didaId 的任务进入「已删除」归档（本地无 didaId 任务不归档）。
    assert.deepEqual(
        plugin.settings.deletedTasks.map((task: any) => task.didaId).sort(),
        ["child", "grandchild", "parent"]
    );
    assert.deepEqual(projectedRemoved.sort(), ["local-child", "local-grandchild", "local-only", "local-parent"]);
    // 远端从叶子到父任务依次删除。
    assert.deepEqual(remoteDeleted, ["grandchild", "child", "parent"]);
}

run().then(() => {
    console.log("task deletion cascade tests passed");
}).catch((error) => {
    console.error(error);
    process.exit(1);
});

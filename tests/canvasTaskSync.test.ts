import assert from "node:assert/strict";
import Module from "node:module";

export {};

class MockTFile {
    path: string;
    basename: string;
    extension: string;
    stat = { mtime: 1 };
    constructor(path: string) {
        this.path = path;
        this.basename = path.replace(/\.(md|canvas)$/i, "").split("/").pop() || path;
        this.extension = path.split(".").pop() || "";
    }
}

const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") {
        return {
            Notice: class Notice { constructor(_message?: string) { } },
            Platform: { isMobile: false },
            TFile: MockTFile,
            normalizePath: (value: string) => value.replace(/\/+/g, "/")
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

function canvas(texts: string[]) {
    return JSON.stringify({
        nodes: texts.map((text, index) => ({ id: `card-${index}`, type: "text", text })),
        edges: []
    }, null, "\t");
}

function textsOf(content: string): string[] {
    return JSON.parse(content).nodes.filter((node: any) => node.type === "text").map((node: any) => node.text);
}

async function run() {
    (globalThis as any).navigator = { onLine: true };
    (globalThis as any).window = {
        setTimeout,
        clearTimeout,
        addEventListener() { }
    };
    const { cardTexts, replaceCardLine, transformCanvas, updateCards } = require("../src/editor/CanvasTasks");
    const { NativeTaskSyncManager } = require("../src/managers/NativeTaskSyncManager");
    const { LocalDeletionTracker } = require("../src/sync/LocalDeletionTracker");

    const lineTask = "- [ ] Draft [🔗Dida](obsidian://dida-task?didaId=abc123)";
    const boardContent = canvas([lineTask, `> - [ ] Other [🔗Dida](obsidian://dida-task?didaId=abc123)`]);
    assert.deepEqual(cardTexts(boardContent), [lineTask, `> - [ ] Other [🔗Dida](obsidian://dida-task?didaId=abc123)`]);
    assert.throws(() => transformCanvas("broken", (text: string) => text), /JSON/);
    assert.equal(transformCanvas(boardContent, (text: string) => text), boardContent);

    // Live Canvas editing: only the target line is replaced and editor content is never replaced wholesale.
    {
        const boardFile = new MockTFile("Plan.canvas");
        const editingText = "- [ ] one\n- [ ] two";
        const lines = editingText.split("\n");
        const editor = {
            getValue: () => lines.join("\n"),
            setLine: (index: number, value: string) => { lines[index] = value; }
        };
        let saves = 0;
        const node = {
            id: "n1",
            text: "stale",
            isEditing: true,
            child: { editor },
            getData: () => ({ type: "text" }),
            setText: () => { throw new Error("must use live editor"); }
        };
        const view = {
            file: boardFile,
            canvas: { nodes: new Map([[node.id, node]]), requestSave: () => { saves++; } }
        };
        const app = { workspace: { getLeavesOfType: () => [{ view }] } };
        const target = { file: boardFile, id: "n1" };
        const updated = await updateCards(app, boardFile, (text: string) => text.replace("[ ] two", "[x] two"));
        assert.equal(updated, true);
        assert.equal(editor.getValue(), "- [ ] one\n- [x] two");
        assert.equal(saves, 0, "live editor edits must not request an immediate board save");
        assert.equal(await replaceCardLine(app, target, "- [ ] one\n- [x] two", 1, "changed"), true);
        assert.equal(editor.getValue(), "- [ ] one\nchanged");
        // Ambiguous duplicate line refuses to guess after the card changed.
        lines.splice(0, lines.length, "- [ ] same", "- [ ] same", "- [ ] same");
        assert.equal(await replaceCardLine(app, target, "- [ ] same\n- [ ] same", 0, "wrong"), false);
        assert.equal(editor.getValue(), "- [ ] same\n- [ ] same\n- [ ] same");
    }

    // Multiple open views of the same board must not be overwritten.
    {
        const boardFile = new MockTFile("Plan.canvas");
        const makeView = () => ({
            file: boardFile,
            canvas: { nodes: new Map(), requestSave: () => { } }
        });
        const app = { workspace: { getLeavesOfType: () => [{ view: makeView() }, { view: makeView() }] } };
        await assert.rejects(() => updateCards(app, boardFile, (text: string) => text), /not uniquely editable/);
    }

    // Disk updates use one read/transform/process.
    {
        const boardFile = new MockTFile("Disk.canvas");
        let content = canvas(["- [ ] Disk [Dida](obsidian://dida-task?didaId=disk1)"]);
        let writes = 0;
        const app = {
            workspace: { getLeavesOfType: () => [] },
            vault: {
                cachedRead: async () => content,
                process: async (_file: any, update: (value: string) => string) => {
                    writes++;
                    content = update(content);
                    return content;
                }
            }
        };
        const changed = await updateCards(app, boardFile, (text: string) => text.replace("[ ]", "[x]"));
        assert.equal(changed, true);
        assert.equal(writes, 1);
        assert.match(content, /\[x\] Disk/);
    }

    // Checkbox transition from a Canvas card syncs to the note and other cards.
    {
        const note = new MockTFile("Tasks.md");
        const board = new MockTFile("Board.canvas");
        const texts = new Map<any, string>([
            [note, lineTask + "\n"],
            [board, canvas([lineTask, `> - [ ] Other [🔗Dida](obsidian://dida-task?didaId=abc123)`])]
        ]);
        const intents: Array<[string, number]> = [];
        const edits: any[] = [];
        const timers = new Map<number, () => void>();
        let seq = 0;
        Object.assign(window, {
            setTimeout(fn: () => void) { timers.set(++seq, fn); return seq; },
            clearTimeout(id: number) { timers.delete(id); }
        });
        const app = {
            workspace: { getLeavesOfType: () => [] },
            vault: {
                getFiles: () => [note, board],
                cachedRead: async (file: any) => texts.get(file) || "",
                process: async (file: any, update: (value: string) => string) => {
                    const next = update(texts.get(file) || "");
                    texts.set(file, next);
                    return next;
                }
            }
        };
        const plugin: any = {
            app,
            settings: { enableNativeTaskSync: true, tasks: [{ didaId: "abc123", title: "Draft" }], taskNoteSyncTargetBlockHeader: "> [!todo]" },
            t: (key: string) => key,
            taskNoteSyncManager: { editorFor: () => undefined },
            applyLinkedStatus: async (id: string, status: number) => { intents.push([id, status]); },
            saveLinkedTask: async (_task: any, patch: any) => { edits.push(patch); }
        };
        const manager = new NativeTaskSyncManager(plugin);
        manager.remember(note, texts.get(note));
        manager.remember(board, texts.get(board));
        manager.observe(board, texts.get(board).replace(lineTask, lineTask.replace("[ ]", "[x]")));
        for (const invoke of timers.values()) invoke();
        timers.clear();
        assert.deepEqual(intents, [["abc123", 2]]);

        // Pasting another reference or rewriting the line count must not toggle.
        manager.observe(note, `${lineTask}\n${lineTask}\n`);
        assert.equal(timers.size, 0);

        // Projecting status to all references updates markdown and every card.
        assert.ok(await manager.projectStatuses(new Map([["abc123", 2]])) > 0);
        assert.match(texts.get(note)!, /- \[x\] Draft/);
        assert.deepEqual(textsOf(texts.get(board)!), [
            "- [x] Draft [🔗Dida](obsidian://dida-task?didaId=abc123)",
            "> - [x] Other [🔗Dida](obsidian://dida-task?didaId=abc123)"
        ]);
        assert.ok(await manager.projectStatuses(new Map([["abc123", 0]])) > 0);
        assert.match(texts.get(note)!, /- \[ \] Draft/);
        assert.ok(textsOf(texts.get(board)!).every((text) => text.includes("[ ]")));
    }

    // Local deletion protection for the last reference living on a Canvas board.
    {
        const board = new MockTFile("Plan.canvas");
        const contents = new Map<any, string>([[
            board,
            canvas(["- [ ] Linked [🔗Dida](obsidian://dida-task?didaId=remote-task)"])
        ]]);
        const app: any = {
            workspace: { getLeavesOfType: () => [] },
            vault: {
                getFiles: () => [board],
                getMarkdownFiles: () => [],
                getAbstractFileByPath: (path: string) => path === board.path ? board : null,
                cachedRead: async (file: any) => contents.get(file) || ""
            }
        };
        const plugin: any = {
            app,
            settings: {
                tasks: [{ id: "local", didaId: "remote-task", title: "Linked", projectId: "p1", status: 0 }],
                syncDeletionCandidates: [],
                detachedSyncEntities: [],
                nativeTaskLinkIndex: {},
                didaNoteSyncRecords: []
            },
            saveSettings: async () => { }
        };
        const tracker = new LocalDeletionTracker(app, plugin);
        await tracker.scan();
        assert.equal(plugin.settings.nativeTaskLinkIndex["remote-task"].path, "Plan.canvas");
        contents.set(board, canvas(["- [ ] normal"]));
        await tracker.scan();
        assert.equal(tracker.list()[0].path, "Plan.canvas");
        assert.equal(tracker.list()[0].reason, "local_task_line_missing");
    }

    // Moving a link from Markdown to a Canvas board is not a deletion.
    {
        const md = new MockTFile("Tasks.md");
        const board = new MockTFile("Board.canvas");
        const contents = new Map<any, string>([
            [md, "- [ ] Linked [🔗Dida](obsidian://dida-task?didaId=moved-task)\n"],
            [board, canvas(["- [ ] Linked [🔗Dida](obsidian://dida-task?didaId=moved-task)"])]
        ]);
        const app: any = {
            workspace: { getLeavesOfType: () => [] },
            vault: {
                getFiles: () => [md, board],
                getMarkdownFiles: () => [md],
                getAbstractFileByPath: (path: string) => [md, board].find((file) => file.path === path) || null,
                cachedRead: async (file: any) => contents.get(file) || ""
            }
        };
        const plugin: any = {
            app,
            settings: {
                tasks: [{ id: "local", didaId: "moved-task", title: "Moved", projectId: "p1", status: 0 }],
                syncDeletionCandidates: [],
                detachedSyncEntities: [],
                nativeTaskLinkIndex: {},
                didaNoteSyncRecords: []
            },
            saveSettings: async () => { }
        };
        const tracker = new LocalDeletionTracker(app, plugin);
        await tracker.scan();
        contents.set(md, "- [ ] normal\n");
        await tracker.scan();
        assert.equal(tracker.list().length, 0);
        assert.equal(plugin.settings.nativeTaskLinkIndex["moved-task"].path, "Board.canvas");
    }

    // Generated task-note block references are protected from deletion when a rolling range refreshes.
    {
        const md = new MockTFile("Today.md");
        const contents = new Map<any, string>([[
            md,
            [
                "> [!didafocus] Today",
                '> <!-- didafocus:config {"range":"2026-06-17"} -->',
                "> <!-- didafocus:start -->",
                "> - [ ] Linked [Dida](obsidian://dida-task?didaId=rolling-task)",
                "> <!-- didafocus:end -->"
            ].join("\n")
        ]]);
        const app: any = {
            workspace: { getLeavesOfType: () => [] },
            vault: {
                getFiles: () => [md],
                getMarkdownFiles: () => [md],
                getAbstractFileByPath: (path: string) => path === md.path ? md : null,
                cachedRead: async (file: any) => contents.get(file) || ""
            }
        };
        const plugin: any = {
            app,
            settings: {
                tasks: [{ id: "local", didaId: "rolling-task", title: "Rolling", projectId: "p1", status: 0 }],
                taskNoteSyncTargetBlockHeader: "> [!todo]",
                syncDeletionCandidates: [],
                detachedSyncEntities: [],
                nativeTaskLinkIndex: {},
                didaNoteSyncRecords: []
            },
            saveSettings: async () => { }
        };
        const tracker = new LocalDeletionTracker(app, plugin);
        await tracker.scan();
        assert.equal(plugin.settings.nativeTaskLinkIndex["rolling-task"], undefined);
        contents.set(md, "> [!didafocus] Today\n");
        await tracker.scan();
        assert.equal(tracker.list().length, 0);
    }

    console.log("Canvas task sync tests passed");
}

run()
    .finally(() => {
        (Module as any)._load = originalLoad;
    })
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });

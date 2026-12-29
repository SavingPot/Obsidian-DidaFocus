import assert from "node:assert/strict";
import Module from "node:module";

// TaskSchedulePicker 现在会间接引入 ../utils（其中运行时 import 了 obsidian），
// 因此这里和 TimeBlock/DateView 等测试一样，先给 obsidian 打桩再 require。
const originalLoad = (Module as any)._load;
const obsidianMock = {
    App: class { },
    ItemView: class { },
    Component: class { },
    MarkdownRenderChild: class { },
    WorkspaceLeaf: class { },
    Notice: class { },
    setIcon: () => { }
};
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") return obsidianMock;
    return originalLoad.call(this, request, parent, isMain);
};

const { ScopedPopup } = require("../src/modals/TaskSchedulePicker");
const { layerManager, LAYER_Z } = require("../src/layerManager");

class FakeElement {
    children: FakeElement[] = [];
    parent: FakeElement | null = null;
    className = "";
    styles: Record<string, string> = {};
    style: Record<string, string> = {};
    onclick: ((event?: unknown) => void) | null = null;
    listeners = new Map<string, Set<(event?: unknown) => void>>();

    addEventListener(type: string, listener: (event?: unknown) => void, _options?: unknown) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(listener);
    }

    removeEventListener(type: string, listener: (event?: unknown) => void) {
        this.listeners.get(type)?.delete(listener);
    }

    dispatch(type: string, event: unknown = {}) {
        for (const listener of this.listeners.get(type) || []) listener(event);
    }

    createDiv(className: string = "") {
        const child = new FakeElement();
        child.className = className;
        child.parent = this;
        this.children.push(child);
        return child;
    }

    setCssStyles(styles: Record<string, string>) {
        Object.assign(this.styles, styles);
    }

    getBoundingClientRect() {
        return { top: 0, left: 0, right: 400, bottom: 600, width: 400, height: 600 };
    }

    contains(target: FakeElement) {
        let current: FakeElement | null = target;
        while (current) {
            if (current === this) return true;
            current = current.parent;
        }
        return false;
    }

    closest(selector: string) {
        let current: FakeElement | null = this;
        const className = selector.startsWith(".") ? selector.slice(1) : selector;
        while (current) {
            if (current.className.split(/\s+/).includes(className)) return current;
            current = current.parent;
        }
        return null;
    }
    stopPropagation() { }

    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
        this.parent = null;
    }
}

const body = new FakeElement();
const listeners = new Map<string, Set<unknown>>();
const windowListeners = new Map<string, Set<unknown>>();
(globalThis as any).document = {
    body,
    visibilityState: "visible",
    addEventListener(type: string, listener: unknown) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: unknown) {
        listeners.get(type)?.delete(listener);
    }
};
(globalThis as any).window = {
    innerWidth: 400,
    innerHeight: 600,
    addEventListener(type: string, listener: unknown) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: unknown) {
        windowListeners.get(type)?.delete(listener);
    }
};
(globalThis as any).Element = FakeElement;

function emitDocument(type: string, event: unknown = {}) {
    for (const listener of listeners.get(type) || []) (listener as (event: unknown) => void)(event);
}

function emitWindow(type: string) {
    for (const listener of windowListeners.get(type) || []) (listener as () => void)();
}

const scope = new FakeElement();
const popup = new ScopedPopup(null, scope as any);
popup.open(container => {
    container.createDiv("calendar-content");
});
assert.ok(popup.container, "popup container should remain mounted after a successful render");
assert.equal(body.children.length, 1, "popup should mount without a dim overlay by default");
const inside = popup.container!.children[0];
emitDocument("pointerdown", { target: inside });
assert.ok(popup.container, "clicking inside the popup should keep it open");
// 嵌套的重复设置面板是更高层（由浮层管理器按层栈协调），点它里面不关选择器
const repeatOverlay = body.createDiv("dida-compact-repeat-overlay");
const repeatLayer = layerManager.open({
    kind: "repeat",
    zIndex: LAYER_Z.repeatOverlay,
    elements: () => [repeatOverlay],
    outsidePointer: "ignore",
    onDismiss: () => { }
});
emitDocument("pointerdown", { target: repeatOverlay });
assert.ok(popup.container, "clicking the related repeat popup should keep the schedule popup open");
repeatLayer.dispose();
repeatOverlay.remove();
emitDocument("pointerdown", { target: new FakeElement() });
assert.equal(body.children.length, 0, "clicking elsewhere in Obsidian should close both popup layers");

const overlayFreePopup = new ScopedPopup(null, scope as any, "", false);
overlayFreePopup.open(container => container.createDiv("calendar-content"));
assert.ok(overlayFreePopup.container, "an overlay-free popup should remain mounted after rendering");
assert.equal(body.children.length, 1, "an overlay-free popup should only mount its content layer");
emitDocument("pointerdown", { target: new FakeElement() });
assert.equal(body.children.length, 0, "an overlay-free popup should close when clicking elsewhere");

// 再次点击同一个触发按钮应折叠已打开的日期选择浮层，而不是重新打开
const trigger = new FakeElement();
const firstTogglePopup = new ScopedPopup(trigger as any, scope as any, "", false);
firstTogglePopup.open(container => container.createDiv("calendar-content"));
assert.equal(body.children.length, 1);
const secondTogglePopup = new ScopedPopup(trigger as any, scope as any, "", false);
secondTogglePopup.open(container => container.createDiv("calendar-content"));
assert.equal(body.children.length, 0, "clicking the same trigger should toggle the popup closed");

const blurredPopup = new ScopedPopup(null, scope as any);
blurredPopup.open(container => container.createDiv("calendar-content"));
emitWindow("blur");
assert.equal(body.children.length, 0, "clicking outside Obsidian should close the popup on window blur");

const hiddenPopup = new ScopedPopup(null, scope as any);
hiddenPopup.open(container => container.createDiv("calendar-content"));
(globalThis as any).document.visibilityState = "hidden";
emitDocument("visibilitychange");
assert.equal(body.children.length, 0, "hiding the Obsidian window should close the popup");
(globalThis as any).document.visibilityState = "visible";

const failingPopup = new ScopedPopup(null, scope as any);
assert.throws(() => failingPopup.open(() => {
    throw new Error("render failed");
}), /render failed/);
assert.equal(body.children.length, 0, "a failed render must not leave an overlay behind");
assert.equal(ScopedPopup.activePopup, null);
assert.equal(listeners.get("pointerdown")?.size || 0, 0, "outside-click listeners should be removed after close");
assert.equal(listeners.get("visibilitychange")?.size || 0, 0, "visibility listeners should be removed after close");
assert.equal(windowListeners.get("blur")?.size || 0, 0, "window blur listeners should be removed after close");

// 显式启用遮罩时，遮罩点按关闭（attachBackdropDismiss：touchstart 先 preventDefault 再关闭）
const backdropPopup = new ScopedPopup(null, scope as any, "", true);
backdropPopup.open(container => container.createDiv("calendar-content"));
const backdropEl = body.children[0] as FakeElement;
backdropEl.dispatch("touchstart", { preventDefault() { } });
assert.equal(body.children.length, 0, "tapping the overlay should close the popup");


// 可视视口缩小（手机键盘弹出）时重定位浮层而不是关闭
const visualViewportListeners = new Map<string, Set<unknown>>();
const visualViewport = {
    width: 400,
    height: 600,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
    addEventListener(type: string, listener: unknown) {
        if (!visualViewportListeners.has(type)) visualViewportListeners.set(type, new Set());
        visualViewportListeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: unknown) {
        visualViewportListeners.get(type)?.delete(listener);
    }
};
(globalThis as any).window.visualViewport = visualViewport;
const keyboardPopup = new ScopedPopup(null, scope as any);
keyboardPopup.open(container => container.createDiv("calendar-content"));
assert.ok(keyboardPopup.container);
visualViewport.height = 320;
for (const listener of visualViewportListeners.get("resize") || []) (listener as () => void)();
assert.ok(keyboardPopup.container, "visual viewport shrink should not close the schedule popup");
assert.equal(keyboardPopup.container!.styles.maxHeight, "304px", "popup height should follow the visible viewport");
keyboardPopup.close();
assert.equal(body.children.length, 0);
assert.equal(visualViewportListeners.get("resize")?.size || 0, 0, "visualViewport listeners should be removed after close");
assert.equal(windowListeners.get("resize")?.size || 0, 0, "window resize listeners should be removed after close");
delete (globalThis as any).window.visualViewport;

console.log("Task schedule popup tests passed");


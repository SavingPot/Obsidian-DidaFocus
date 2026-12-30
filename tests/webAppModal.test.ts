import assert from "node:assert/strict";
import Module from "node:module";

const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") {
        return {
            Modal: class { },
            Platform: { isMobile: false },
            setIcon: () => { },
            setTooltip: () => { },
            Notice: class { }
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

const { DidaWebAppModal } = require("../src/modals/DidaWebAppModal");

const backdrop = new EventTarget();
const classes = new Set<string>();
let popScopeCalls = 0;
let closedCalls = 0;
const modal = Object.create(DidaWebAppModal.prototype) as any;
modal.containerEl = {
    querySelector: (selector: string) => selector === ".modal-bg" ? backdrop : null,
    addClass: (name: string) => classes.add(name),
    removeClass: (name: string) => classes.delete(name)
};
modal.app = { keymap: { popScope: () => { popScopeCalls++; } } };
modal.scope = {};
modal.disposed = false;
modal.minimized = false;
modal.onClosed = () => { closedCalls++; };
modal.bindBackdropMinimize();

let originalBubbleListenerCalls = 0;
backdrop.addEventListener("click", () => { originalBubbleListenerCalls++; });
const event = new Event("click", { cancelable: true });
backdrop.dispatchEvent(event);

assert.equal(event.defaultPrevented, true, "遮罩默认关闭行为已被阻止");
assert.equal(originalBubbleListenerCalls, 0, "原生遮罩 bubble listener 不会继续执行");
assert.equal(modal.minimized, true, "点击遮罩进入最小化状态");
assert.equal(classes.has("dida-webapp-is-minimized"), true, "最小化样式已应用");
assert.equal(popScopeCalls, 1, "最小化退出 modal keymap scope");
assert.equal(closedCalls, 0, "最小化不会触发 onClosed");

backdrop.dispatchEvent(new Event("click", { cancelable: true }));
assert.equal(popScopeCalls, 1, "重复点击最小化遮罩不重复 popScope");
assert.equal(closedCalls, 0);

console.log("web app modal tests passed");

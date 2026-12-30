import assert from "node:assert/strict";
import { attachTaskDrag } from "../src/views/taskDragGesture";

function createFakeElementEnv() {
    const doc = new EventTarget() as any;
    const win = new EventTarget() as any;
    const el = new EventTarget() as any;

    win.defaultView = win;
    win.setTimeout = (fn: () => void, ms?: number) => {
        const timer = setTimeout(fn, ms) as any;
        timer.unref?.();
        return timer;
    };
    win.clearTimeout = (timer: any) => clearTimeout(timer as any);
    win.navigator = { vibrate: () => true };
    win.getSelection = () => ({ removeAllRanges: () => { } });
    doc.defaultView = win;
    doc.activeElement = null;

    const classes = new Set<string>();
    el.ownerDocument = doc;
    el.isConnected = true;
    el.dataset = {};
    el.classList = {
        add: (c: string) => { classes.add(c); },
        remove: (c: string) => { classes.delete(c); },
        contains: (c: string) => classes.has(c),
        toggle: (c: string, on?: boolean) => {
            const next = on === undefined ? !classes.has(c) : on;
            if (next) classes.add(c); else classes.delete(c);
            return next;
        }
    };
    return { doc, win, el, classes };
}

function mouseEvent(type: string, x = 10, y = 20): Event {
    const ev = new Event(type, { cancelable: true, bubbles: false }) as any;
    ev.button = 0;
    ev.clientX = x;
    ev.clientY = y;
    ev.key = type === "keydown" ? "Escape" : "";
    ev.keyCode = type === "keydown" ? 27 : 0;
    return ev;
}

function touchEvent(type: string, x = 10, y = 20): Event {
    const ev = new Event(type, { cancelable: true, bubbles: false }) as any;
    ev.touches = type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }];
    ev.changedTouches = [{ clientX: x, clientY: y }];
    return ev;
}

function touchcancelEvent(type: string, x = 10, y = 20): Event {
    return touchEvent(type, x, y);
}

async function run() {
    // 1. 鼠标拖拽进行中 abort：document mousemove/mouseup、window keydown 全部移除，cancel 只回调一次
    {
        const { doc, win, el } = createFakeElementEnv();
        const controller = new AbortController();
        let downCount = 0;
        let moveCount = 0;
        let upCount = 0;
        let cancelCount = 0;

        attachTaskDrag(el, {
            allow: () => true,
            down: () => { downCount++; },
            move: () => { moveCount++; },
            up: () => { upCount++; },
            cancel: () => { cancelCount++; }
        }, controller.signal);

        el.dispatchEvent(mouseEvent("mousedown", 10, 10));
        doc.dispatchEvent(mouseEvent("mousemove", 40, 10));
        assert.equal(downCount, 1);
        assert.equal(moveCount, 1, "拖拽中 mousemove 生效");

        controller.abort();
        assert.equal(cancelCount, 1, "abort 触发一次 cancel");
        assert.equal(upCount, 0, "abort 不当成正常松手提交");

        doc.dispatchEvent(mouseEvent("mousemove", 80, 10));
        doc.dispatchEvent(mouseEvent("mouseup", 80, 10));
        win.dispatchEvent(mouseEvent("keydown", 0, 0));
        assert.equal(moveCount, 1, "abort 后 document mousemove 不再触发 move");
        assert.equal(upCount, 0, "abort 后 document mouseup 不再触发 up");
        assert.equal(cancelCount, 1, "abort 后 window Escape 不再重复触发 cancel");

        // abort 后元素上的 mousedown 监听也随 signal 移除，不能重新进入手势
        el.dispatchEvent(mouseEvent("mousedown", 20, 20));
        assert.equal(downCount, 1);
    }

    // 2. 触摸长按计时器尚未触发时 abort：timer 被清除，window contextmenu/keydown 拦截被移除
    {
        const { win, el } = createFakeElementEnv();
        const controller = new AbortController();
        let downCount = 0;
        let cancelCount = 0;

        attachTaskDrag(el, {
            allow: () => true,
            longPressMs: 30,
            down: () => { downCount++; },
            move: () => { },
            up: () => { },
            cancel: () => { cancelCount++; }
        }, controller.signal);

        el.dispatchEvent(touchEvent("touchstart", 10, 10));
        assert.equal(downCount, 0, "长按未到期不应触发 down");
        controller.abort();
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(downCount, 0, "abort 后长按 timer 不再触发 down");
        assert.equal(cancelCount, 0, "未激活 down 的手势 abort 不需要 cancel");

        const ctx = new Event("contextmenu", { cancelable: true });
        win.dispatchEvent(ctx);
        assert.equal(ctx.defaultPrevented, false, "window contextmenu 拦截已移除");
    }

    // 3. 触摸长按已激活（down 已回调、window contextmenu 拦截中）后 abort：contextmenu 拦截移除且 cancel 回调一次
    {
        const { win, el, classes } = createFakeElementEnv();
        const controller = new AbortController();
        let downCount = 0;
        let cancelCount = 0;

        attachTaskDrag(el, {
            allow: () => true,
            longPressMs: 0,
            down: () => { downCount++; },
            move: () => { },
            up: () => { },
            cancel: () => { cancelCount++; }
        }, controller.signal);

        el.dispatchEvent(touchEvent("touchstart", 10, 10));
        assert.equal(downCount, 1);
        assert.equal(classes.has("is-block-drag-armed"), true);
        const ctxDuring = new Event("contextmenu", { cancelable: true });
        win.dispatchEvent(ctxDuring);
        assert.equal(ctxDuring.defaultPrevented, true, "激活期间 contextmenu 被拦截");

        controller.abort();
        assert.equal(cancelCount, 1);
        assert.equal(classes.has("is-block-drag-armed"), false, "is-block-drag-armed 样式清理");
        const ctxAfter = new Event("contextmenu", { cancelable: true });
        win.dispatchEvent(ctxAfter);
        assert.equal(ctxAfter.defaultPrevented, false, "abort 后 window contextmenu 不再被拦截");
    }

    // 4. 已 abort 的 signal 传入时不绑定任何监听
    {
        const { el } = createFakeElementEnv();
        const controller = new AbortController();
        controller.abort();
        let downCount = 0;
        attachTaskDrag(el, {
            allow: () => true,
            down: () => { downCount++; },
            move: () => { },
            up: () => { },
            cancel: () => { }
        }, controller.signal);
        el.dispatchEvent(mouseEvent("mousedown"));
        assert.equal(downCount, 0);
    }

    // 5. 不带 signal 的正常手势流程保持原语义（非 abort 行为不变）
    {
        const { doc, el } = createFakeElementEnv();
        let upDragged: boolean | null = null;
        attachTaskDrag(el, {
            allow: () => true,
            threshold: 5,
            down: () => { },
            move: () => { },
            up: (_point, dragged) => { upDragged = dragged; },
            cancel: () => { }
        });
        el.dispatchEvent(mouseEvent("mousedown", 0, 0));
        doc.dispatchEvent(mouseEvent("mousemove", 2, 0));
        assert.equal(upDragged, null);
        doc.dispatchEvent(mouseEvent("mousemove", 20, 0));
        doc.dispatchEvent(mouseEvent("mouseup", 20, 0));
        assert.equal(upDragged, true, "超过 threshold 后松手仍按 dragged=true 回调");
    }

    // 6. 触摸 activated 与 moved 区分：激活后不足阈值松手回调 up(point,false)，达到阈值才 move 与 up(point,true)
    {
        // 6a. longPressMs:0 轻点 handle（位移 1px < threshold 2）→ up(point, false)，不提交
        {
            const { el } = createFakeElementEnv();
            const calls = { down: 0, move: 0, up: [] as boolean[], cancel: 0 };
            attachTaskDrag(el, {
                allow: () => true,
                longPressMs: 0,
                threshold: 2,
                down: () => { calls.down++; },
                move: () => { calls.move++; },
                up: (_p, dragged) => { calls.up.push(dragged); },
                cancel: () => { calls.cancel++; }
            });
            el.dispatchEvent(touchEvent("touchstart", 10, 10));
            el.dispatchEvent(touchEvent("touchmove", 11, 10));
            el.dispatchEvent(touchEvent("touchend", 11, 10));
            assert.equal(calls.down, 1);
            assert.equal(calls.move, 0, "未达 threshold 不调用 move");
            assert.deepEqual(calls.up, [false], "激活但不足阈值松手调用 up(point, false)");
            assert.equal(calls.cancel, 0);
        }

        // 6b. longPressMs:0 达到阈值后才 move，之后持续 move，松手 up(point, true)
        {
            const { el } = createFakeElementEnv();
            const calls = { down: 0, move: [] as number[], up: [] as boolean[], cancel: 0 };
            attachTaskDrag(el, {
                allow: () => true,
                longPressMs: 0,
                threshold: 2,
                down: () => { calls.down++; },
                move: (p) => { calls.move.push(p.x); },
                up: (_p, dragged) => { calls.up.push(dragged); },
                cancel: () => { calls.cancel++; }
            });
            el.dispatchEvent(touchEvent("touchstart", 10, 10));
            el.dispatchEvent(touchEvent("touchmove", 11, 10)); // 1px < 2 仍不算 moved
            assert.equal(calls.move.length, 0);
            el.dispatchEvent(touchEvent("touchmove", 14, 10)); // 4px >= 2 进入 moved
            assert.deepEqual(calls.move, [14]);
            el.dispatchEvent(touchEvent("touchmove", 11, 10)); // 已 moved 后小位移也继续 move
            assert.deepEqual(calls.move, [14, 11]);
            el.dispatchEvent(touchEvent("touchend", 11, 10));
            assert.deepEqual(calls.up, [true], "达到阈值才 up(point, true)");
            assert.equal(calls.cancel, 0);
        }

        // 6c. body 长按（长按时长 timer 真实触发）但无位移 → 激活 down 后 up(point, false)，不提交也不 cancel
        {
            const { el, classes } = createFakeElementEnv();
            const calls = { down: 0, move: 0, up: [] as boolean[], cancel: 0 };
            attachTaskDrag(el, {
                allow: () => true,
                longPressMs: 20,
                threshold: 5,
                down: () => { calls.down++; },
                move: () => { calls.move++; },
                up: (_p, dragged) => { calls.up.push(dragged); },
                cancel: () => { calls.cancel++; }
            });
            el.dispatchEvent(touchEvent("touchstart", 10, 10));
            await new Promise(resolve => setTimeout(resolve, 45));
            assert.equal(calls.down, 1, "长按到期已激活并调用 down");
            assert.equal(classes.has("is-block-drag-armed"), true);
            el.dispatchEvent(touchEvent("touchend", 10, 10));
            assert.equal(calls.move, 0);
            assert.deepEqual(calls.up, [false], "长按无位移松手调用 up(false) 清理预览而不提交");
            assert.equal(calls.cancel, 0);
            assert.equal(classes.has("is-block-drag-armed"), false, "touchend 清理 armed 样式");
        }

        // 6d. 激活后未达阈值的 touchcancel / Esc 仍按 activated 调用 cancel（不调用 up）
        {
            const { el } = createFakeElementEnv();
            const calls = { up: 0, cancel: 0 };
            attachTaskDrag(el, {
                allow: () => true,
                longPressMs: 0,
                threshold: 5,
                down: () => { },
                move: () => { },
                up: () => { calls.up++; },
                cancel: () => { calls.cancel++; }
            });
            el.dispatchEvent(touchEvent("touchstart", 10, 10));
            el.dispatchEvent(touchcancelEvent("touchcancel", 12, 10));
            assert.equal(calls.up, 0);
            assert.equal(calls.cancel, 1, "touchcancel 按 activated 调 cancel");

            el.dispatchEvent(touchEvent("touchstart", 10, 10));
            const esc = new Event("keydown", { cancelable: true }) as any;
            esc.key = "Escape";
            esc.keyCode = 27;
            (el.ownerDocument.defaultView as any).dispatchEvent(esc);
            assert.equal(calls.up, 0);
            assert.equal(calls.cancel, 2, "Esc 按 activated 调 cancel");
        }
    }

    // 7. attachTaskDrag 返回幂等 dispose：移除元素/doc/win 监听、timer 与 signal abort listener，必要时 cancel 一次
    {
        // 7a. 活跃鼠标拖拽中手动 dispose（不 abort window signal）→ cancel 一次、监听从 signal 解绑、再次 dispose 无副作用
        const { doc, win, el } = createFakeElementEnv();
        const controller = new AbortController();
        let removeAbortListenerCalls = 0;
        const origSignalRemove = controller.signal.removeEventListener.bind(controller.signal);
        (controller.signal as any).removeEventListener = (type: string, listener: any, options?: any) => {
            if (type === "abort") removeAbortListenerCalls++;
            return origSignalRemove(type, listener, options);
        };
        let downCount = 0;
        let moveCount = 0;
        let cancelCount = 0;
        const dispose = attachTaskDrag(el, {
            allow: () => true,
            down: () => { downCount++; },
            move: () => { moveCount++; },
            up: () => { },
            cancel: () => { cancelCount++; }
        }, controller.signal);
        assert.equal(typeof dispose, "function");

        el.dispatchEvent(mouseEvent("mousedown", 10, 10));
        doc.dispatchEvent(mouseEvent("mousemove", 30, 10));
        assert.equal(moveCount, 1);

        dispose();
        assert.equal(cancelCount, 1, "dispose 对活跃手势回调一次 cancel");
        dispose();
        controller.abort();
        assert.equal(cancelCount, 1, "幂等 dispose 与后续 signal abort 都不重复 cancel");
        assert.ok(removeAbortListenerCalls >= 1, "dispose 从外部 signal 移除 abort listener");

        el.dispatchEvent(mouseEvent("mousedown", 20, 20));
        doc.dispatchEvent(mouseEvent("mousemove", 50, 20));
        assert.equal(downCount, 1, "dispose 后元素监听已移除，不再响应 mousedown");
        assert.equal(moveCount, 1, "dispose 后 document mousemove 监听已移除");

        // 7b. 已激活但未移动的触摸手势手动 dispose → cancel 一次，清理 window contextmenu 拦截与 armed 类
        const touchEnv = createFakeElementEnv();
        const touchDispose = attachTaskDrag(touchEnv.el, {
            allow: () => true,
            longPressMs: 0,
            down: () => { },
            move: () => { },
            up: () => { },
            cancel: () => { cancelCount++; }
        });
        const prevCancelBase = cancelCount;
        touchEnv.el.dispatchEvent(touchEvent("touchstart", 10, 10));
        touchDispose();
        assert.equal(cancelCount, prevCancelBase + 1);
        assert.equal(touchEnv.classes.has("is-block-drag-armed"), false);
        const ctx = new Event("contextmenu", { cancelable: true });
        touchEnv.win.dispatchEvent(ctx);
        assert.equal(ctx.defaultPrevented, false);

        // 7c. signal 本身 aborted 时返回的 dispose 也是安全函数
        const preAborted = new AbortController();
        preAborted.abort();
        const noopDispose = attachTaskDrag(createFakeElementEnv().el, {
            allow: () => true, down: () => { }, move: () => { }, up: () => { }, cancel: () => { }
        }, preAborted.signal);
        assert.equal(typeof noopDispose, "function");
        noopDispose();
    }

    console.log("task drag gesture tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exit(1);
});

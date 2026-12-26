import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const { resizeHandle } = await loadRendererLibModule("resize-handle");

function press(handle, key, modifiers = {}) {
  let prevented = false;
  let stopped = false;
  handle.onKeyDown({
    key,
    nativeEvent: {},
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
    ...modifiers
  });
  assert.equal(stopped, prevented);
  return prevented;
}

test("vertical splitter uses its own axis, allows fine adjustments and clamps resets", () => {
  const values = [];
  const handle = resizeHandle("vertical", "Sidebar", 218, n => values.push(n), {
    min: 216, max: 225, reset: 240, step: 16, unit: "px"
  });
  assert.equal(handle.role, "separator");
  assert.equal(handle["aria-valuetext"], "218px");
  assert.equal(handle.tabIndex, 0);
  assert.equal(press(handle, "ArrowUp"), false);
  assert.equal(press(handle, "ArrowLeft"), true);
  assert.equal(press(handle, "ArrowRight"), true);
  assert.equal(press(handle, "ArrowRight", { shiftKey: true }), true);
  assert.equal(press(handle, "Enter"), true);
  handle.onDoubleClick();
  assert.deepEqual(values, [216, 225, 219, 225, 225]);
});

test("horizontal splitter ignores shortcuts and IME, supports Home, End and Enter", () => {
  const values = [];
  const handle = resizeHandle("horizontal", "Chat", 40, n => values.push(n));
  assert.equal(handle["aria-valuetext"], "40%");
  for (const mod of [
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { nativeEvent: { isComposing: true } },
    { keyCode: 229, nativeEvent: { keyCode: 229 } },
    { key: "Process" }
  ]) {
    assert.equal(press(handle, mod.key ?? "ArrowUp", mod), false);
  }
  for (const key of ["ArrowUp", "ArrowDown", "Home", "End", "Enter"]) assert.equal(press(handle, key), true);
  assert.deepEqual(values, [35, 45, 12, 88, 50]);
});

test("hidden sidebar splitter cannot drag, reset or take keyboard input", () => {
  const fail = () => assert.fail("hidden sidebar should be inert");
  const handle = resizeHandle("vertical", "Sidebar", 240, fail, { hidden: true, onDragStart: fail });
  assert.equal(handle.tabIndex, -1);
  assert.equal(handle["aria-hidden"], true);
  assert.equal(press(handle, "ArrowRight"), false);
  handle.onDoubleClick();
  handle.onPointerDown({ button: 0 });
});

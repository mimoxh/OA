// 弹窗「没保存的改动」的判断：真改过才算，改回去、搜索框、异步填入的初始值、已移除的控件都不算
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { trackUnsavedInput, type UnsavedInput } from "@/components/ui/unsaved-input";

type Attrs = Record<string, string>;

/** 只实现 trackUnsavedInput 用到的 DOM：属性、value / checked、closest / matches、捕获阶段事件 */
class FakeElement {
  isConnected = true;
  value: string | undefined;
  checked = false;
  textContent = "";
  constructor(
    readonly tag: string,
    readonly attrs: Attrs = {},
    readonly parent: FakeElement | null = null,
  ) {
    if (tag !== "div" && tag !== "button") this.value = attrs.value ?? "";
  }
  get type() {
    return this.attrs.type ?? "";
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part.trim());
      if (!attr) return part.trim() === this.tag;
      return attr[2] === undefined ? attr[1] in this.attrs : this.attrs[attr[1]] === attr[2];
    });
  }
  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
}

class FakeRoot extends FakeElement {
  children: FakeElement[] = [];
  private listeners = new Map<string, Set<(event: Event) => void>>();
  add(tag: string, attrs: Attrs = {}, parent: FakeElement = this) {
    const el = new FakeElement(tag, attrs, parent);
    this.children.push(el);
    return el;
  }
  querySelectorAll(selector: string) {
    return this.children.filter((el) => el.isConnected && el.matches(selector));
  }
  addEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, target: FakeElement) {
    this.listeners.get(type)?.forEach((listener) => listener({ type, target } as unknown as Event));
  }
  get listenerCount() {
    return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}

describe("弹窗未保存改动的判断", () => {
  let root: FakeRoot;
  let input: UnsavedInput;
  beforeEach(() => {
    root = new FakeRoot("div");
    input = trackUnsavedInput(root as unknown as HTMLElement);
  });
  const type = (el: FakeElement, value: string) => {
    root.fire("focusin", el);
    root.fire("keydown", el);
    root.fire("beforeinput", el);
    el.value = value;
    root.fire("input", el);
  };
  const press = (el: FakeElement, change: () => void) => {
    root.fire("pointerdown", el);
    change();
    root.fire("click", el);
  };

  it("只打开、只聚焦不算；输入后算；改回原值不算", () => {
    const name = root.add("input", { value: "张伟" });
    root.fire("focusin", name);
    assert.equal(input.isDirty(), false);
    type(name, "张伟2");
    assert.equal(input.isDirty(), true);
    type(name, "张伟");
    assert.equal(input.isDirty(), false);
  });

  it("异步填入的初始值不是用户改动", () => {
    const name = root.add("input");
    const members = root.add("div", { "data-form-value": "" });
    root.fire("focusin", name);
    name.value = "服务端返回的名称";
    members.attrs["data-form-value"] = "u1";
    root.fire("pointerdown", name);
    assert.equal(input.isDirty(), false);
  });

  it("复选框、下拉框与 ARIA 开关", () => {
    const box = root.add("input", { type: "checkbox" });
    press(box, () => (box.checked = true));
    root.fire("change", box);
    assert.equal(input.isDirty(), true);
    press(box, () => (box.checked = false));
    assert.equal(input.isDirty(), false);

    const toggle = root.add("button", { role: "switch", "aria-checked": "false" });
    const icon = root.add("div", {}, toggle);
    press(icon, () => (toggle.attrs["aria-checked"] = "true"));
    assert.equal(input.isDirty(), true, "点在开关里的图标上也算");
  });

  it("自绘控件用 data-form-value 声明：弹出层里选的值也算", () => {
    const members = root.add("div", { "data-form-value": "" });
    root.fire("pointerdown", members);
    members.attrs["data-form-value"] = "u1,u2";
    assert.equal(input.isDirty(), true);
    members.attrs["data-form-value"] = "";
    assert.equal(input.isDirty(), false);
  });

  it("把文件拖进来也算（没有先点击）", () => {
    const files = root.add("div", { "data-form-value": "0" });
    root.fire("drop", files);
    files.attrs["data-form-value"] = "2";
    assert.equal(input.isDirty(), true);
  });

  it("搜索框、标了 data-form-ignore 的筛选与只读内容不算", () => {
    const filters = root.add("div", { "data-form-ignore": "" });
    for (const el of [root.add("input", { type: "search" }), root.add("input", {}, filters), root.add("textarea", { readonly: "" })]) type(el, "关键字");
    assert.equal(input.isDirty(), false);
  });

  it("控件被移除后不再拦截（提交后换成结果页）", () => {
    const name = root.add("input");
    type(name, "新任务");
    name.isConnected = false;
    assert.equal(input.isDirty(), false);
  });

  it("dispose 移除全部监听", () => {
    assert.ok(root.listenerCount > 0);
    input.dispose();
    assert.equal(root.listenerCount, 0);
  });
});

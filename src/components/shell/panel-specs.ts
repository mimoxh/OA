import type { PanelResize } from "./panel-resize";

const specs = new Map<string, PanelResize>();

/** 各模块左侧面板的拖宽规格：宽度按模块各记各的，默认 256。同一模块返回同一个对象，避免每次渲染重新量宽度 */
export function modulePanel(moduleKey: string, label: string): PanelResize {
  let spec = specs.get(moduleKey);
  if (!spec) {
    spec = {
      storageKey: `oa.panel.${moduleKey}.width`,
      label: `调整${label}面板宽度`,
      defaultWidth: 256,
      minWidth: 200,
      maxWidth: 480,
      minContentWidth: 480,
    };
    specs.set(moduleKey, spec);
  }
  return spec;
}

/** 通讯录的面板就是成员列表：比导航宽，右侧资料面板至少留 440 */
export const CONTACTS_PANEL: PanelResize = {
  storageKey: "oa.panel.contacts.width",
  label: "调整通讯录列表宽度",
  defaultWidth: 320,
  minWidth: 240,
  maxWidth: 480,
  minContentWidth: 440,
};

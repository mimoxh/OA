/** 内置浏览器共享前后端类型（纯类型定义，不引入任何 Node 或浏览器运行时依赖） */

export type WebResourceKind = "html" | "pdf" | "image" | "text" | "other";

export type WebProbeResult = {
  ok: boolean;
  url: string;
  finalUrl: string;
  hostname: string;
  title: string;
  faviconUrl: string | null;
  description: string | null;
  textSnippet: string | null;
  contentType: string | null;
  resourceKind: WebResourceKind;
  status: number | null;
  embeddableInIframe: boolean;
  blockReason: string | null;
  blockDetail: string | null;
  probedAt: number;
  cached?: boolean;
};

export type NativeWebviewBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type NativeBrowserCapabilities = {
  nativeWebview: boolean;
  maxKeepAlive: number;
};

export type NativeBrowserStateEvent = {
  tabId: string;
  url?: string;
  title?: string;
  loading?: boolean;
};

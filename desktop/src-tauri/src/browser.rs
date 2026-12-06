//! 原生多 WebView 真浏览器内核管理（Tauri v2 unstable multiwebview）：
//! - 在主窗口内按标签动态创建独立原生子 WebView，无视 X-Frame-Options / CSP frame-ancestors
//! - 最多保活 6 个活跃子 WebView，超出上限按 LRU 自动关闭释放系统内存
//! - 仅主 OA WebView（label == "main"）有权调用控制命令；第三方外部网页子 WebView 零管理权限
//! - 所有子 WebView 创建与操作命令均采用 async fn，避免 Windows WebView2 同步调用死锁

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    webview::{PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Position, Rect, Size, State, Url, Webview,
    WebviewUrl,
};

use crate::win;

pub const MAX_KEEP_ALIVE_TABS: usize = 6;

#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WebviewBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCapabilities {
    pub native_webview: bool,
    pub max_keep_alive: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct NativeBrowserStateEvent {
    tab_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    loading: Option<bool>,
}

struct ManagedTab {
    label: String,
    last_used_seq: u64,
}

#[derive(Default)]
struct Inner {
    tabs: HashMap<String, ManagedTab>,
    active_tab_id: Option<String>,
    seq: u64,
}

#[derive(Default)]
pub struct BrowserTabsState {
    inner: Mutex<Inner>,
}

fn ensure_main_caller(caller: &Webview) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("仅主 OA 视图可调用内置浏览器控制命令".into());
    }
    Ok(())
}

fn validate_external_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("网页地址长度无效".into());
    }
    let url = Url::parse(trimmed).map_err(|_| "网页地址格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("仅支持 http 或 https 网页地址".into());
    }
    Ok(url)
}

fn sanitize_tab_label(tab_id: &str) -> Result<String, String> {
    let clean: String = tab_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(48)
        .collect();
    if clean.is_empty() {
        return Err("标签 ID 无效".into());
    }
    Ok(format!("webtab-{clean}"))
}

fn sanitize_bounds(bounds: WebviewBounds) -> (LogicalPosition<f64>, LogicalSize<f64>, Rect) {
    let x = if bounds.x.is_finite() { bounds.x.max(0.0) } else { 0.0 };
    let y = if bounds.y.is_finite() { bounds.y.max(0.0) } else { 0.0 };
    let width = if bounds.width.is_finite() { bounds.width.max(1.0) } else { 1.0 };
    let height = if bounds.height.is_finite() { bounds.height.max(1.0) } else { 1.0 };
    let pos = LogicalPosition::new(x, y);
    let size = LogicalSize::new(width, height);
    let rect = Rect {
        position: Position::Logical(pos),
        size: Size::Logical(size),
    };
    (pos, size, rect)
}

fn emit_to_main(app: &AppHandle, payload: NativeBrowserStateEvent) {
    let _ = app.emit_to(
        EventTarget::Webview {
            label: "main".to_string(),
        },
        "oa-browser-state",
        payload,
    );
}

/// 隐藏全部原生子 WebView（切回 OA 原生模块、弹出菜单/弹窗或最小化到托盘时调用）
pub fn hide_all_webviews(app: &AppHandle) {
    let labels: Vec<String> = {
        let state = app.state::<BrowserTabsState>();
        let mut inner = state.inner.lock().unwrap();
        inner.active_tab_id = None;
        inner.tabs.values().map(|t| t.label.clone()).collect()
    };
    for label in labels {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.hide();
        }
    }
}

/// 销毁全部原生子 WebView（切回桌面启动页或切换工作空间服务器时调用）
pub fn close_all_webviews(app: &AppHandle) {
    let labels: Vec<String> = {
        let state = app.state::<BrowserTabsState>();
        let mut inner = state.inner.lock().unwrap();
        inner.active_tab_id = None;
        inner.tabs.drain().map(|(_, t)| t.label).collect()
    };
    for label in labels {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.close();
        }
    }
}

fn evict_lru_overflow(app: &AppHandle, state: &BrowserTabsState, keep_tab_id: &str) {
    let victims: Vec<String> = {
        let mut inner = state.inner.lock().unwrap();
        if inner.tabs.len() <= MAX_KEEP_ALIVE_TABS {
            return;
        }
        let mut candidates: Vec<(String, String, u64)> = inner
            .tabs
            .iter()
            .filter(|(id, _)| id.as_str() != keep_tab_id)
            .map(|(id, t)| (id.clone(), t.label.clone(), t.last_used_seq))
            .collect();
        candidates.sort_by_key(|(_, _, seq)| *seq);
        let excess = inner.tabs.len().saturating_sub(MAX_KEEP_ALIVE_TABS);
        let mut labels = Vec::new();
        for (id, label, _) in candidates.into_iter().take(excess) {
            inner.tabs.remove(&id);
            labels.push(label);
        }
        labels
    };
    for label in victims {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.close();
        }
    }
}

#[tauri::command]
pub fn browser_capabilities(webview: Webview) -> Result<BrowserCapabilities, String> {
    ensure_main_caller(&webview)?;
    Ok(BrowserCapabilities {
        native_webview: true,
        max_keep_alive: MAX_KEEP_ALIVE_TABS,
    })
}

#[tauri::command]
pub async fn browser_open_tab(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
    url: String,
    bounds: WebviewBounds,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let parsed_url = validate_external_url(&url)?;
    let label = sanitize_tab_label(&tab_id)?;
    let (pos, size, rect) = sanitize_bounds(bounds);

    // 隐藏其他已创建的子 WebView
    let (already_exists, others_to_hide): (bool, Vec<String>) = {
        let mut inner = state.inner.lock().unwrap();
        inner.seq += 1;
        let seq = inner.seq;
        let exists = if let Some(entry) = inner.tabs.get_mut(&tab_id) {
            entry.last_used_seq = seq;
            true
        } else {
            false
        };
        inner.active_tab_id = Some(tab_id.clone());
        let others = inner
            .tabs
            .iter()
            .filter(|(id, _)| id.as_str() != tab_id.as_str())
            .map(|(_, t)| t.label.clone())
            .collect();
        (exists, others)
    };

    for other_label in others_to_hide {
        if let Some(wv) = app.get_webview(&other_label) {
            let _ = wv.hide();
        }
    }

    if already_exists {
        if let Some(existing) = app.get_webview(&label) {
            let _ = existing.set_bounds(rect);
            let _ = existing.show();
            return Ok(());
        }
    }

    let window = app.get_window("main").ok_or("主窗口不存在")?;
    let app_for_load = app.clone();
    let tab_for_load = tab_id.clone();
    let app_for_title = app.clone();
    let tab_for_title = tab_id.clone();

    // 第三方外部网页子 WebView 不授予任何 Tauri 能力，且仅放行 http/https/about 协议跳转
    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(parsed_url))
        .disable_drag_drop_handler()
        .on_navigation(|target| matches!(target.scheme(), "http" | "https" | "about"))
        .on_page_load(move |_wv, payload| {
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            emit_to_main(
                &app_for_load,
                NativeBrowserStateEvent {
                    tab_id: tab_for_load.clone(),
                    url: Some(payload.url().to_string()),
                    title: None,
                    loading: Some(loading),
                },
            );
        })
        .on_document_title_changed(move |_wv, title| {
            emit_to_main(
                &app_for_title,
                NativeBrowserStateEvent {
                    tab_id: tab_for_title.clone(),
                    url: None,
                    title: Some(title),
                    loading: None,
                },
            );
        });

    window
        .add_child(builder, pos, size)
        .map_err(|e| format!("创建原生网页视图失败：{e}"))?;

    {
        let mut inner = state.inner.lock().unwrap();
        inner.seq += 1;
        let seq = inner.seq;
        inner.tabs.insert(
            tab_id.clone(),
            ManagedTab {
                label,
                last_used_seq: seq,
            },
        );
        inner.active_tab_id = Some(tab_id.clone());
    }

    evict_lru_overflow(&app, &state, &tab_id);
    Ok(())
}

#[tauri::command]
pub async fn browser_show_tab(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
    bounds: WebviewBounds,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let (_, _, rect) = sanitize_bounds(bounds);
    let (target_label, others): (Option<String>, Vec<String>) = {
        let mut inner = state.inner.lock().unwrap();
        inner.seq += 1;
        let seq = inner.seq;
        let label = inner.tabs.get_mut(&tab_id).map(|t| {
            t.last_used_seq = seq;
            t.label.clone()
        });
        inner.active_tab_id = label.as_ref().map(|_| tab_id.clone());
        let others = inner
            .tabs
            .iter()
            .filter(|(id, _)| id.as_str() != tab_id.as_str())
            .map(|(_, t)| t.label.clone())
            .collect();
        (label, others)
    };

    for other_label in others {
        if let Some(wv) = app.get_webview(&other_label) {
            let _ = wv.hide();
        }
    }

    if let Some(label) = target_label {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.set_bounds(rect);
            let _ = wv.show();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_hide_all(app: AppHandle, caller: Webview) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    hide_all_webviews(&app);
    Ok(())
}

#[tauri::command]
pub async fn browser_sync_bounds(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
    bounds: WebviewBounds,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let (_, _, rect) = sanitize_bounds(bounds);
    let label = {
        let inner = state.inner.lock().unwrap();
        inner.tabs.get(&tab_id).map(|t| t.label.clone())
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.set_bounds(rect);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_navigate(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
    url: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let parsed_url = validate_external_url(&url)?;
    let label = {
        let inner = state.inner.lock().unwrap();
        inner.tabs.get(&tab_id).map(|t| t.label.clone())
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            wv.navigate(parsed_url).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_reload(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let label = {
        let inner = state.inner.lock().unwrap();
        inner.tabs.get(&tab_id).map(|t| t.label.clone())
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            wv.reload().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_go_back(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let label = {
        let inner = state.inner.lock().unwrap();
        inner.tabs.get(&tab_id).map(|t| t.label.clone())
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            wv.eval("window.history.back()").map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_go_forward(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let label = {
        let inner = state.inner.lock().unwrap();
        inner.tabs.get(&tab_id).map(|t| t.label.clone())
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            wv.eval("window.history.forward()").map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_close_tab(
    app: AppHandle,
    caller: Webview,
    state: State<'_, BrowserTabsState>,
    tab_id: String,
) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let label = {
        let mut inner = state.inner.lock().unwrap();
        if inner.active_tab_id.as_deref() == Some(tab_id.as_str()) {
            inner.active_tab_id = None;
        }
        inner.tabs.remove(&tab_id).map(|t| t.label)
    };
    if let Some(label) = label {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.close();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn open_external_url(caller: Webview, url: String) -> Result<(), String> {
    ensure_main_caller(&caller)?;
    let parsed = validate_external_url(&url)?;
    win::open_external_url(parsed.as_str())
}

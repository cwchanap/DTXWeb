use crate::error::{DesktopError, Result};
use tauri::{AppHandle, Manager, Runtime};

/// The id of the app menu's Quit item that closes the window (see
/// `install_default_menu_with_close_request_quit`). Shared by the real menu
/// event handler and the debug E2E quit command so both key on one value.
#[cfg(any(target_os = "macos", all(feature = "e2e", debug_assertions)))]
pub(crate) const QUIT_CLOSE_WINDOW_ID: &str = "quit-close-window";

/// Single dispatch for menu activations: the macOS `on_menu_event` handler
/// and the debug-only E2E quit command both go through here, keyed by the
/// same item id, so the E2E path exercises exactly what a menu click runs.
#[cfg(any(target_os = "macos", all(feature = "e2e", debug_assertions)))]
pub(crate) fn dispatch_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<()> {
    if id == QUIT_CLOSE_WINDOW_ID {
        return quit_via_close_request(app);
    }
    Ok(())
}

/// Closes the main window through a close request — the code path the macOS
/// Quit menu item takes. The renderer's close prompt is reached before the
/// window goes away; after the prompt the renderer calls `destroy` itself,
/// which is why `core:window:allow-destroy` is granted. Shared by the menu
/// handler and the debug-only E2E quit command.
#[cfg_attr(
    not(any(target_os = "macos", all(feature = "e2e", debug_assertions))),
    allow(dead_code)
)]
pub(crate) fn quit_via_close_request<R: Runtime>(app: &AppHandle<R>) -> Result<()> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| DesktopError::Message("The main window is not available".to_string()))?;
    window.close()?;
    Ok(())
}

/// Rebuilds Tauri's default macOS menu with one change: the app menu's Quit
/// item is a normal menu item that closes the window (a close request), so
/// the renderer's unsaved-changes prompt is reached instead of the process
/// ending directly. The rest of the default structure is kept unchanged —
/// the Edit menu provides copy and paste in text fields.
#[cfg(target_os = "macos")]
pub(crate) fn install_default_menu_with_close_request_quit(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItem, SubmenuBuilder};

    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config
            .bundle
            .publisher
            .clone()
            .map(|publisher| vec![publisher]),
        ..Default::default()
    };

    let quit = MenuItem::with_id(app, QUIT_CLOSE_WINDOW_ID, "Quit", true, Some("CmdOrCtrl+Q"))?;

    let app_submenu = SubmenuBuilder::new(app, pkg_info.name.clone())
        .about(Some(about_metadata))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .separator()
        .item(&quit)
        .build()?;

    let file_submenu = SubmenuBuilder::new(app, "File").close_window().build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, "View").fullscreen().build()?;

    // Tauri's init_app_menu looks the Window and Help submenus up by these
    // exact IDs to register them as the native windows/help menus on macOS;
    // without them the Window menu loses its automatic window-switching
    // items. The constants are tauri's own public values.
    let window_submenu = SubmenuBuilder::with_id(app, tauri::menu::WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;

    let help_submenu =
        SubmenuBuilder::with_id(app, tauri::menu::HELP_SUBMENU_ID, "Help").build()?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ])
        .build()?;

    app.set_menu(menu)?;
    Ok(())
}

/// One entry of the installed menu's structure, as far as Tauri 2.12 exposes
/// it: submenu ids/titles and leaf item ids/titles. Predefined items (undo,
/// cut, paste…) carry an auto-generated id and — if the platform renders one
/// — their title; they never have an authored id.
#[cfg(all(target_os = "macos", feature = "e2e", debug_assertions))]
#[derive(serde::Serialize)]
pub(crate) struct E2eMenuEntry {
    pub id: String,
    pub title: String,
    pub children: Option<Vec<E2eMenuEntry>>,
}

/// Debug E2E seam: walks the installed app menu so the darwin-gated spec can
/// assert the Edit submenu and its items. macOS only — the menu is installed
/// there and nowhere else.
#[cfg(all(target_os = "macos", feature = "e2e", debug_assertions))]
pub(crate) fn installed_menu_structure(app: &AppHandle) -> Result<Vec<E2eMenuEntry>> {
    use tauri::menu::MenuItemKind;

    fn leaf(id: String, text: tauri::Result<String>) -> E2eMenuEntry {
        E2eMenuEntry {
            id,
            title: text.unwrap_or_default(),
            children: None,
        }
    }

    fn walk<R: Runtime>(kind: MenuItemKind<R>) -> E2eMenuEntry {
        let id = kind.id().as_ref().to_owned();
        match kind {
            MenuItemKind::Submenu(submenu) => E2eMenuEntry {
                title: submenu.text().unwrap_or_default(),
                children: Some(
                    submenu
                        .items()
                        .unwrap_or_default()
                        .into_iter()
                        .map(walk)
                        .collect(),
                ),
                id,
            },
            MenuItemKind::MenuItem(item) => leaf(id, item.text()),
            MenuItemKind::Check(item) => leaf(id, item.text()),
            MenuItemKind::Icon(item) => leaf(id, item.text()),
            MenuItemKind::Predefined(item) => leaf(id, item.text()),
        }
    }

    let menu = app
        .menu()
        .ok_or_else(|| DesktopError::Message("The app menu is not installed".to_string()))?;
    Ok(menu.items()?.into_iter().map(walk).collect())
}

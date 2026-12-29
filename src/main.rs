#![cfg_attr(all(not(debug_assertions), not(test)), windows_subsystem = "windows")]
//! Folio: a fast Markdown reader. Rust does the files; WebView2 (built into Windows) draws the page.
mod access;
mod api;
mod library;
mod setup;
mod single;
mod text;

use api::{App, UserEvent};
use include_dir::{include_dir, Dir};
use std::{borrow::Cow, sync::Arc};
use tao::{
    dpi::{PhysicalPosition, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, ResizeDirection, Theme, Window, WindowBuilder},
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, PrintToPdfCompletedHandler};
use windows::core::{Interface, HSTRING};
use wry::{
    http::{header, Request, Response},
    DragDropEvent, NewWindowResponse, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows,
};

static UI: Dir = include_dir!("$CARGO_MANIFEST_DIR/ui");
const HOME: &str = "http://folio.localhost/";
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; \
    img-src 'self' data: https: http:; connect-src 'self'; base-uri 'none'; form-action 'none'";

const PAPER: wry::RGBA = (255, 255, 255, 255);

type Reply = Response<Cow<'static, [u8]>>;

pub fn reply(status: u16, mime: &str, body: impl Into<Cow<'static, [u8]>>) -> Reply {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .body(body.into())
        .unwrap()
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "woff2" => "font/woff2",
        "svg" => "image/svg+xml",
        "png" | "apng" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn handle(app: &App, req: &Request<Vec<u8>>) -> Reply {
    let path = req.uri().path();
    if let Some(cmd) = path.strip_prefix("/api/") {
        let args = serde_json::from_slice(req.body()).unwrap_or_default();
        return match app.call(cmd, &args) {
            Ok(v) => reply(200, "application/json", v.to_string().into_bytes()),
            Err(e) => reply(400, "application/json", serde_json::to_vec(&e).unwrap()),
        };
    }
    if path == "/img" {
        return match app.image(req.uri().query().unwrap_or("")) {
            Some((p, bytes)) => reply(200, mime(&p), bytes),
            None => reply(404, "text/plain", &b"not found"[..]),
        };
    }
    let name = if path == "/" { "index.html" } else { &path[1..] };
    match UI.get_file(name) {
        Some(f) => reply(200, mime(name), f.contents()),
        None => reply(404, "text/plain", &b"not found"[..]),
    }
}

/// Writes the current page to a PDF using WebView2's own print engine.
fn print_pdf(web: &WebView, path: &str, letter: bool, done: Box<dyn FnOnce(Result<(), String>)>) {
    let done = std::rc::Rc::new(std::cell::RefCell::new(Some(done)));
    let finish = {
        let done = done.clone();
        move |r| {
            if let Some(f) = done.borrow_mut().take() {
                f(r)
            }
        }
    };
    let fail = finish.clone();
    let run = || -> windows::core::Result<()> {
        unsafe {
            let env: ICoreWebView2Environment6 = web.environment().cast()?;
            let s = env.CreatePrintSettings()?;
            let (w, h) = if letter { (8.5, 11.0) } else { (8.27, 11.69) };
            s.SetPageWidth(w)?;
            s.SetPageHeight(h)?;
            s.SetMarginTop(0.75)?;
            s.SetMarginBottom(0.75)?;
            s.SetMarginLeft(0.8)?;
            s.SetMarginRight(0.8)?;
            s.SetShouldPrintBackgrounds(true)?;
            s.SetShouldPrintHeaderAndFooter(false)?;
            let view: ICoreWebView2_7 = web.webview().cast()?;
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, ok| {
                finish(match hr {
                    Ok(()) if ok => Ok(()),
                    _ => Err("The PDF couldn't be written. If it's open in another program, close it and try again.".into()),
                });
                Ok(())
            }));
            view.PrintToPdf(&HSTRING::from(path), &s, &handler)
        }
    };
    if let Err(e) = run() {
        fail(Err(format!("The PDF couldn't be created: {}", e.message())));
    }
}

/// The page draws its own title bar (that's where the tabs are) and asks for moves and resizes here.
fn window_action(window: &Window, what: &str) {
    use ResizeDirection::*;
    let edge = match what {
        "move" => return drop(window.drag_window()),
        "min" => return window.set_minimized(true),
        "max" => return window.set_maximized(!window.is_maximized()),
        "n" => North,
        "s" => South,
        "e" => East,
        "w" => West,
        "ne" => NorthEast,
        "nw" => NorthWest,
        "se" => SouthEast,
        "sw" => SouthWest,
        _ => return,
    };
    let _ = window.drag_resize_window(edge);
}

/// Rounded corners, and a window edge that suits the theme.
fn dress(hwnd: isize, dark: bool, [r, g, b]: [u8; 3]) {
    use windows::Win32::{Foundation::HWND, Graphics::Dwm::*};
    let (dark, round) = (dark as i32, DWMWCP_ROUND.0);
    let color = u32::from_le_bytes([r, g, b, 0]);
    unsafe {
        let h = HWND(hwnd as _);
        let _ = DwmSetWindowAttribute(h, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark as *const _ as _, 4);
        let _ = DwmSetWindowAttribute(h, DWMWA_CAPTION_COLOR, &color as *const _ as _, 4);
        let _ = DwmSetWindowAttribute(h, DWMWA_BORDER_COLOR, &color as *const _ as _, 4);
        let _ = DwmSetWindowAttribute(h, DWMWA_WINDOW_CORNER_PREFERENCE, &round as *const _ as _, 4);
    }
}

fn main() {
    if let Some(code) = setup::run() {
        std::process::exit(code);
    }
    let file = std::env::args_os().nth(1).and_then(|f| dunce::canonicalize(f).ok());
    let Some(first) = single::claim(&api::data_dir(), file.as_deref()) else { return };
    let events = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let app = Arc::new(App::new(events.create_proxy(), file));
    let start = app.settings();

    let dark = start.ui.get("dark").and_then(|t| t.as_bool()) == Some(true);
    let mut wb = WindowBuilder::new()
        .with_title("Folio")
        .with_visible(false)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_min_inner_size(tao::dpi::LogicalSize::new(560.0, 420.0))
        .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 840.0))
        .with_theme(Some(if dark { Theme::Dark } else { Theme::Light }))
        .with_window_icon(Icon::from_resource(1, None).ok());
    if let Some([x, y, w, h]) = start.window {
        // Only restore a position that is still on a connected screen.
        let on_screen = events.available_monitors().any(|m| {
            let (p, s) = (m.position(), m.size());
            x + 80 >= p.x && x + 80 < p.x + s.width as i32 && y >= p.y - 10 && y + 40 < p.y + s.height as i32
        });
        if on_screen {
            wb = wb.with_position(PhysicalPosition::new(x, y)).with_inner_size(PhysicalSize::new(w.max(400), h.max(300)));
        }
    }
    let window = wb.with_maximized(start.maximized).build(&events).expect("window");
    let hwnd = window.hwnd();
    app.set_hwnd(hwnd);

    let mut ctx = WebContext::new(Some(app.data.join("webview")));
    let (a, drop_proxy, link_proxy) = (app.clone(), events.create_proxy(), events.create_proxy());
    let web = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_asynchronous_custom_protocol("folio".into(), move |_, req, responder| {
            let app = a.clone();
            std::thread::spawn(move || responder.respond(handle(&app, &req)));
        })
        .with_background_color(if dark { (14, 18, 19, 255) } else { (228, 235, 236, 255) })
        .with_browser_accelerator_keys(false)
        .with_hotkeys_zoom(false)
        .with_devtools(cfg!(debug_assertions))
        // The window only ever shows the app itself; web links go to the user's browser.
        .with_navigation_handler(|url| url.starts_with(HOME))
        .with_new_window_req_handler(move |url, _| {
            let _ = link_proxy.send_event(UserEvent::Link(url));
            NewWindowResponse::Deny
        })
        .with_drag_drop_handler(move |e| {
            match e {
                DragDropEvent::Enter { .. } => drop(drop_proxy.send_event(UserEvent::Js("Folio.dragging(true)".into()))),
                DragDropEvent::Leave => drop(drop_proxy.send_event(UserEvent::Js("Folio.dragging(false)".into()))),
                DragDropEvent::Drop { paths, .. } => drop(drop_proxy.send_event(UserEvent::Dropped(paths))),
                _ => {}
            }
            true
        })
        .with_url(HOME)
        .build(&window);
    let web = match web {
        Ok(w) => w,
        Err(e) => {
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title("Folio")
                .set_description(format!(
                    "Folio needs Microsoft Edge WebView2, which is normally part of Windows.\nInstall it from Microsoft's website and try again.\n\n{e}"
                ))
                .show();
            return;
        }
    };

    if let Some(first) = first {
        let app = app.clone();
        first.listen(move |file| app.handed(&file));
    }
    let mut was_max = None;
    events.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(e) => match e {
                UserEvent::Ready => {
                    let _ = web.evaluate_script(&format!("Folio.maximized({})", window.is_maximized()));
                    window.set_visible(true);
                    window.set_focus();
                    let _ = web.focus();
                }
                UserEvent::Title(t) => window.set_title(&t),
                UserEvent::Edge(dark, rgb) => dress(hwnd, dark, rgb),
                UserEvent::Window(what) => window_action(&window, &what),
                UserEvent::Focus => {
                    window.set_minimized(false);
                    window.set_focus();
                    let _ = web.focus();
                }
                UserEvent::Js(js) => drop(web.evaluate_script(&js)),
                UserEvent::Link(url) => api::open_link(&url),
                UserEvent::Dropped(paths) => {
                    let js = app.dropped(&paths);
                    let _ = web.evaluate_script(&js);
                }
                UserEvent::Print => {
                    let _ = web.set_background_color(PAPER);
                    let _ = web.print();
                }
                UserEvent::Pdf { path, letter, done } => {
                    // This colour shows in the page margins, so it has to be paper white.
                    let _ = web.set_background_color(PAPER);
                    print_pdf(&web, &path, letter, Box::new(move |r| drop(done.send(r))))
                }
            },
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                // The page may hold unsaved text, so it decides; it answers with the "quit" call.
                let js = "window.Folio ? Folio.closing() : fetch('/api/quit',{method:'POST',body:'{}'})";
                if web.evaluate_script(js).is_err() {
                    *flow = ControlFlow::Exit;
                }
            }
            Event::WindowEvent { event: WindowEvent::Resized(_), .. } => {
                let max = window.is_maximized();
                if was_max != Some(max) {
                    was_max = Some(max);
                    let _ = web.evaluate_script(&format!("window.Folio && Folio.maximized({max})"));
                }
            }
            _ => {}
        }
        if app.quitting() {
            let max = window.is_maximized();
            let rect = (!max && !window.is_minimized())
                .then(|| window.outer_position().ok())
                .flatten()
                .map(|p| [p.x, p.y, window.inner_size().width as i32, window.inner_size().height as i32]);
            app.remember_window(rect, max);
            *flow = ControlFlow::Exit;
        }
    });
}

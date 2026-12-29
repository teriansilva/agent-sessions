use crate::wire::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, Write};
use std::process::{ChildStdin, ChildStdout};
use std::sync::{
    atomic::{AtomicU32, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{
    http::{Request, Response},
    AppHandle, Manager,
};

type Message = (u8, Vec<u8>);
type Reply = Response<Vec<u8>>;
#[derive(Default)]
pub struct Pipe {
    output: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u32, mpsc::Sender<Message>>>,
    next: AtomicU32,
    cookie: Mutex<String>,
}

impl Pipe {
    pub fn attach(&self, stdin: ChildStdin) {
        *self.output.lock().unwrap() = Some(stdin);
    }
    pub fn detach(&self) {
        self.output.lock().unwrap().take();
        self.pending.lock().unwrap().clear();
        self.cookie.lock().unwrap().clear();
    }
    fn write(&self, data: &[u8]) -> io::Result<()> {
        let mut out = self.output.lock().unwrap();
        let writer = out.as_mut().ok_or(io::ErrorKind::NotConnected)?;
        writer.write_all(data)?;
        writer.flush()
    }
    fn send(&self, id: u32, k: u8, data: &[u8]) -> Option<()> {
        self.write(&encode(id, k, data).ok()?).ok()
    }
    pub fn browser(&self, data: &str) -> Option<()> {
        if data.len() > 90000 {
            return None;
        }
        let frame = from_browser(&STANDARD.decode(data).ok()?, &self.cookie.lock().unwrap())?;
        self.write(&frame).ok()
    }
    pub fn pump(&self, app: &AppHandle, mut stdout: ChildStdout) -> io::Result<()> {
        loop {
            let (id, k, body) = read(&mut stdout)?;
            if id & 1 == 1 {
                if let Some(window) = app.get_webview_window("main") {
                    let data = STANDARD.encode(encode(id, k, &body)?);
                    let _ = window.eval(format!("window.__battlelabFrame?.('{data}')"));
                }
            } else if let Some(sender) = self.pending.lock().unwrap().get(&id) {
                let _ = sender.send((k, body));
            }
        }
    }
    pub fn respond(self: &Arc<Self>, req: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
        let id = self.next.fetch_add(2, Ordering::Relaxed).wrapping_add(2);
        let (tx, rx) = mpsc::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= 64 || id == 0 {
                responder.respond(error(503));
                return;
            }
            pending.insert(id, tx);
        }
        let pipe = Arc::clone(self);
        std::thread::spawn(move || {
            let reply = pipe.request(id, req, rx);
            pipe.pending.lock().unwrap().remove(&id);
            if reply.is_none() {
                pipe.send(id, RESET, &[0]);
            }
            responder.respond(reply.unwrap_or_else(|| error(502)));
        });
    }
    fn request(
        &self,
        id: u32,
        req: Request<Vec<u8>>,
        rx: mpsc::Receiver<Message>,
    ) -> Option<Reply> {
        let uri = req.uri();
        if uri.host() != Some("localhost")
            || uri.port().is_some()
            || uri.path() == "/sw.js"
            || uri.path().starts_with("//")
        {
            return Some(error(403));
        }
        if req.body().len() > 32 * 1024 * 1024 {
            return Some(error(413));
        }
        let mut headers = HashMap::new();
        for name in [
            "accept",
            "content-type",
            "range",
            "x-csrf-token",
            "if-none-match",
        ] {
            if let Some(value) = req.headers().get(name) {
                headers.insert(name, value.to_str().ok()?.to_string());
            }
        }
        let cookie = self.cookie.lock().unwrap().clone();
        if !cookie.is_empty() {
            headers.insert("cookie", cookie);
        }
        let open = json!({"k":"http","path":uri.path_and_query()?.as_str(),"method":req.method().as_str(),"headers":headers});
        self.send(id, OPEN, &serde_json::to_vec(&open).ok()?)?;
        let deadline = Instant::now() + Duration::from_secs(125);
        let receive = || {
            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .ok()
        };
        let mut credit = 256 * 1024usize;
        for chunk in req.body().chunks(16384) {
            while credit < chunk.len() {
                let (k, data) = receive()?;
                if k != WINDOW {
                    return None;
                }
                credit = credit.checked_add(u32::from_be_bytes(data.try_into().ok()?) as usize)?;
            }
            self.send(id, DATA, chunk)?;
            credit -= chunk.len();
        }
        self.send(id, END, &[])?;
        let mut raw = Vec::new();
        loop {
            let (k, b) = receive()?;
            match k {
                DATA => {
                    if raw.len() + b.len() > 34 * 1024 * 1024 {
                        return None;
                    }
                    raw.extend(&b);
                    self.send(id, WINDOW, &(b.len() as u32).to_be_bytes())?;
                }
                WINDOW => (),
                END => break,
                _ => return None,
            }
        }
        let n = u32::from_be_bytes(raw.get(..4)?.try_into().ok()?) as usize;
        let meta: Value = serde_json::from_slice(raw.get(4..4 + n)?).ok()?;
        let mut res = Response::builder().status(u16::try_from(meta["status"].as_u64()?).ok()?);
        for pair in meta["headers"].as_array()? {
            let k = pair[0].as_str()?;
            let v = pair[1].as_str()?;
            if matches!(
                k,
                "content-encoding" | "transfer-encoding" | "content-length"
            ) {
                continue;
            }
            if k == "set-cookie" && v.starts_with("agent_sessions=") {
                let attr = |s: &str| {
                    v.split(';')
                        .skip(1)
                        .any(|a| a.trim().eq_ignore_ascii_case(s))
                };
                if !attr("httponly") || !attr("secure") {
                    return None;
                }
                *self.cookie.lock().unwrap() = v.split(';').next()?.to_string();
            }
            res = res.header(k, v);
        }
        res.body(raw.split_off(4 + n)).ok()
    }
}

pub fn error(status: u16) -> Reply {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain")
        .body(
            b"BattleLab could not load this request. Check WSL or restart BattleLab from the tray."
                .to_vec(),
        )
        .unwrap()
}

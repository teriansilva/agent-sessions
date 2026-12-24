//! Home Free mux framing. Browser WebSockets own odd IDs, native HTTP owns even IDs.
use std::io::{self, Read};

pub const OPEN: u8 = 1;
pub const DATA: u8 = 2;
pub const END: u8 = 3;
pub const RESET: u8 = 4;
pub const WINDOW: u8 = 5;
pub const MAX_FRAME: usize = 65536;

pub fn encode(id: u32, kind: u8, payload: &[u8]) -> io::Result<Vec<u8>> {
    if payload.len() > MAX_FRAME || id == 0 || !matches!(kind, OPEN | DATA | END | RESET | WINDOW) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut frame = Vec::with_capacity(8 + payload.len());
    frame.extend(id.to_be_bytes());
    frame.push(kind);
    frame.extend(&(payload.len() as u32).to_be_bytes()[1..]);
    frame.extend(payload);
    Ok(frame)
}

pub fn read(reader: &mut impl Read) -> io::Result<(u32, u8, Vec<u8>)> {
    let mut header = [0u8; 8];
    reader.read_exact(&mut header)?;
    let id = u32::from_be_bytes(header[..4].try_into().unwrap());
    let size = u32::from_be_bytes([0, header[5], header[6], header[7]]) as usize;
    if size > MAX_FRAME || id == 0 || !(OPEN..=WINDOW).contains(&header[4]) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = vec![0; size];
    reader.read_exact(&mut bytes)?;
    Ok((id, header[4], bytes))
}

/// The turns whose progress the page reads live, the one HTTP the page may send on its own channel.
/// `agent_sessions/desktop.py` (`LIVE_TURN`) streams exactly these.
fn live_turn(path: &str) -> bool {
    ["/api/ask/conversations/", "/api/missions/"]
        .iter()
        .filter_map(|p| path.strip_prefix(p)?.strip_suffix("/message/stream"))
        .any(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

/// A web page for the system browser. The caller passes a parsed URL's own text, so it is ASCII
/// already. Anything else, a login in the address or the app's own address stays refused.
pub fn external(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty()
        && !host.contains('@')
        && host.split(':').next() != Some("battlelab.localhost")
        && url.len() <= 8192
        && url.bytes().all(|b| b.is_ascii_graphic() && b != b'"')
}

pub fn from_browser(mut frame: &[u8], cookie: &str) -> Option<Vec<u8>> {
    let (id, kind, mut body) = read(&mut frame).ok()?;
    if id & 1 == 0 || !frame.is_empty() {
        return None;
    }
    if kind == OPEN {
        let v: serde_json::Value = serde_json::from_slice(&body).ok()?;
        let path = v["path"].as_str()?;
        let mut headers = serde_json::json!({"Cookie":cookie});
        let open = if v["k"] == "http" {
            if v["method"] != "POST" || !live_turn(path) {
                return None;
            }
            for name in ["content-type", "x-csrf-token"] {
                if let Some(value) = v["headers"][name].as_str() {
                    headers[name] = value.into();
                }
            }
            serde_json::json!({"k":"http","method":"POST","path":path,"headers":headers})
        } else {
            if v["k"] != "ws" || !path.starts_with("/ws/") || path.contains("://") {
                return None;
            }
            serde_json::json!({"k":"ws","path":path,"headers":headers})
        };
        body = serde_json::to_vec(&open).ok()?;
    }
    encode(id, kind, &body).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn bytes(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
    #[test]
    fn shared_vectors() {
        let doc: serde_json::Value =
            serde_json::from_str(include_str!("../../../web/src/homefree/mux.vectors.json"))
                .unwrap();
        for v in doc["frames"].as_array().unwrap() {
            let wire = bytes(v["frame_hex"].as_str().unwrap());
            let (id, k, b) = read(&mut &wire[..]).unwrap();
            assert_eq!(id, v["stream_id"].as_u64().unwrap() as u32);
            assert_eq!(k, v["type"].as_u64().unwrap() as u8);
            assert_eq!(b, bytes(v["payload_hex"].as_str().unwrap()));
            assert_eq!(encode(id, k, &b).unwrap(), wire);
        }
    }
    #[test]
    fn a_live_turn_is_the_only_page_http() {
        let ask = |path: &str, method: &str| {
            let open = serde_json::json!({"k":"http","method":method,"path":path,
                "headers":{"x-csrf-token":"t","content-type":"application/json","cookie":"evil","x-battlelab-desktop":"0"}});
            from_browser(
                &encode(1, OPEN, &serde_json::to_vec(&open).unwrap()).unwrap(),
                "host",
            )
        };
        for path in [
            "/api/ask/conversations/ask_1-a/message/stream",
            "/api/missions/msn_1/message/stream",
        ] {
            let info: serde_json::Value =
                serde_json::from_slice(&ask(path, "POST").unwrap()[8..]).unwrap();
            assert_eq!(
                info["headers"],
                serde_json::json!({"Cookie":"host","x-csrf-token":"t","content-type":"application/json"})
            );
            assert!(ask(path, "GET").is_none());
        }
        for path in [
            "/api/config",
            "/api/missions//message/stream",
            "/api/missions/a/b/message/stream",
            "/api/missions/../message/stream",
            "/api/missions/a/message/stream?x=1",
        ] {
            assert!(ask(path, "POST").is_none(), "{path}");
        }
    }
    #[test]
    fn only_a_web_page_leaves_for_the_browser() {
        for ok in [
            "https://claude.ai/oauth/authorize?a=1&b=http%3A%2F%2Fx",
            "http://127.0.0.1:1455/cb",
        ] {
            assert!(external(ok), "{ok}");
        }
        for no in [
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "ms-settings:",
            "https://",
            "https://user:pw@example.com/",
            "https://battlelab.localhost/dashboard",
            "https://example.com/\" /x",
            "https://example.com/a b",
        ] {
            assert!(!external(no), "{no}");
        }
    }
    #[test]
    fn isolate_browser() {
        let ws = br#"{"k":"ws","path":"/ws/test","headers":{"X-BattleLab-Desktop":"0"}}"#;
        assert!(from_browser(&encode(2, OPEN, ws).unwrap(), "").is_none());
        let reply = from_browser(&encode(1, OPEN, ws).unwrap(), "host").unwrap();
        let info: serde_json::Value = serde_json::from_slice(&reply[8..]).unwrap();
        assert_eq!(info["headers"], serde_json::json!({"Cookie":"host"}));
        assert!(
            from_browser(&encode(1, OPEN, br#"{"k":"http","path":"/"}"#).unwrap(), "").is_none()
        );
        assert!(from_browser(&[0, 0, 0, 1, 1, 255, 255, 255], "").is_none());
        assert!(from_browser(&[0, 0, 0, 1, 3, 0, 0, 0, 1], "").is_none());
    }
}

//! `mindmap login`。ブラウザで許可してもらい、自分のトークンを受け取る。
//! OAuth の認可コード + PKCE の形で、返事は 127.0.0.1 の空いているポートで受ける（RFC 8252）。
//! サーバー側は src/auth.ts、許可の画面は public/index.html の showCliLogin。

use crate::{config_dir, config_file, env_var, outln, setting, str_of, Api, Res};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{
    digest::{digest, SHA256},
    rand::{SecureRandom, SystemRandom},
};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// つなぎ先を決めていない人が login するサーバー。
const DEPLOYED_URL: &str = "https://mindmap.tomoya-12.workers.dev";
const TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// --no-browser のときの戻り先。ページ（&manual=1）はここへ飛ばさず、貼り付ける文字を出す。
const MANUAL_REDIRECT: &str = "http://127.0.0.1:9/callback";

// ---------- 保存 ----------

pub struct Credentials {
    pub url: String,
    pub token: String,
}

fn credentials_file() -> PathBuf {
    config_dir().join("credentials.json")
}

pub fn load() -> Option<Credentials> {
    let v: Value = serde_json::from_str(&fs::read_to_string(credentials_file()).ok()?).ok()?;
    let (url, token) = (str_of(&v["url"]).to_string(), str_of(&v["token"]).to_string());
    (!url.is_empty() && !token.is_empty()).then_some(Credentials { url, token })
}

/// 本人だけが読めるファイルに書く。書きかけを残さないよう、隣に作ってから置き換える。
fn save(c: &Credentials) -> Res<()> {
    let file = credentials_file();
    let write = || -> io::Result<()> {
        fs::create_dir_all(config_dir())?;
        let tmp = file.with_extension("json.tmp");
        let _ = fs::remove_file(&tmp);
        let mut o = fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        writeln!(o.open(&tmp)?, "{:#}", json!({ "url": c.url, "token": c.token }))?;
        fs::rename(&tmp, &file)
    };
    write().map_err(|e| format!("{} に書けません: {e}", file.display()))
}

// ---------- コマンド ----------

fn random() -> Res<String> {
    let mut b = [0u8; 32];
    SystemRandom::new().fill(&mut b).map_err(|_| "乱数を作れません".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(b))
}

pub fn login(no_browser: bool) -> Res<()> {
    // ここでは前の login より env ファイルを先に見る（つなぎ先を変えて login し直せるように）
    let base = setting("MINDMAP_URL", &config_file());
    let base = if !base.is_empty() { base } else { load().map(|c| c.url).unwrap_or_else(|| DEPLOYED_URL.to_string()) };
    let api = Api::with(base.trim_end_matches('/').to_string(), String::new(), String::new());
    if api.get("/api/auth/me", &[])?["authenticated"] == Value::Bool(true) {
        return Err(format!("{} は認証なしで動いているので、ログインは要りません", api.base));
    }

    let (state, verifier) = (random()?, random()?);
    let challenge = URL_SAFE_NO_PAD.encode(digest(&SHA256, verifier.as_bytes()));
    let listener = match no_browser {
        true => None,
        false => Some(TcpListener::bind("127.0.0.1:0").map_err(|e| format!("127.0.0.1 で待てません: {e}"))?),
    };
    let redirect = match &listener {
        Some(l) => format!("http://127.0.0.1:{}/callback", l.local_addr().map_err(|e| e.to_string())?.port()),
        None => MANUAL_REDIRECT.to_string(),
    };
    let page = format!(
        "{}/?cli_login=1&redirect_uri={}&state={state}&code_challenge={challenge}&device={}{}",
        api.base,
        encode(&redirect),
        encode(&device()),
        if no_browser { "&manual=1" } else { "" }
    );
    outln(&format!("ブラウザで次の URL を開いて、「許可する」を押してください。\n\n{page}\n"));

    // コードをトークンに替えて保存する。結果の一文を返す
    let finish = |target: &str| -> Res<String> {
        let code = code_from(target, &state)?;
        let res = api.call(
            "POST",
            "/api/auth/cli/token",
            &[],
            Some(json!({ "code": code, "code_verifier": verifier, "redirect_uri": redirect })),
        )?;
        let old = load();
        save(&Credentials { url: api.base.clone(), token: str_of(&res["token"]).to_string() })?;
        // 前のログインのトークンは、もう使わないので失効させる（できなくても、使わなければ切れる）
        if let Some(old) = old {
            let _ = Api::with(old.url, old.token, String::new()).call("POST", "/api/auth/cli/revoke", &[], Some(json!({})));
        }
        Ok(format!("ログインしました: {}（{}）", str_of(&res["email"]), api.base))
    };

    let done = match listener {
        Some(l) => {
            open_browser(&page);
            outln("許可を待っています…（5分で切れます）");
            let (target, stream) = wait(&l, &state)?;
            let result = finish(&target);
            respond(stream, result.is_ok(), result.as_ref().map_or_else(|e| e.as_str(), |s| s.as_str()));
            result?
        }
        None => {
            outln("許可すると出てくる文字を、ここに貼り付けてください。");
            let mut line = String::new();
            io::stdin().read_line(&mut line).map_err(|e| format!("標準入力が読めません: {e}"))?;
            finish(&format!("/callback?{}", line.trim()))?
        }
    };
    outln(&done);
    if env_var("MINDMAP_TOKEN").is_some() {
        outln("注意: 環境変数 MINDMAP_TOKEN があるので、そちらが優先されます。このログインを使うには外してください");
    }
    Ok(())
}

pub fn logout(all: bool) -> Res<()> {
    let Some(c) = load() else {
        outln("mindmap login でログインしていません");
        return Ok(());
    };
    let api = Api::with(c.url, c.token, String::new());
    let revoked = api.call("POST", "/api/auth/cli/revoke", &[], Some(json!({ "all": all })));
    // --all は、ほかの端末を止められていないのに終わったことにしない
    if let (true, Err(e)) = (all, &revoked) {
        return Err(format!("ほかの端末をログアウトできませんでした: {e}"));
    }
    fs::remove_file(credentials_file()).map_err(|e| format!("{} を消せません: {e}", credentials_file().display()))?;
    match revoked {
        Ok(_) if all => outln("ログアウトしました（すべての端末の CLI）"),
        Ok(_) => outln("ログアウトしました"),
        Err(e) => outln(&format!("この端末のログインは消しましたが、サーバー側では失効できませんでした: {e}")),
    }
    Ok(())
}

pub fn whoami() -> Res<()> {
    let api = Api::new(String::new());
    let me = api.get("/api/auth/me", &[])?;
    if me["authenticated"] != Value::Bool(true) {
        return Err(format!("{} にログインしていません。mindmap login を実行してください", api.base));
    }
    outln(&format!("{}\t{}", str_of(&me["email"]), api.base));
    Ok(())
}

// ---------- ブラウザと、返事の受け取り ----------

/// 許可の画面に出す、この端末の名前。
fn device() -> String {
    let name = Command::new("hostname").stderr(Stdio::null()).output().ok().filter(|o| o.status.success());
    let name = name.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
    let name = name.split('.').next().unwrap_or("");
    if name.is_empty() { "このコンピューター".to_string() } else { name.chars().take(40).collect() }
}

/// 既定のブラウザで開く。開けなくても URL は端末に出してある。
fn open_browser(url: &str) {
    let mut cmd = match env::consts::OS {
        "macos" => Command::new("open"),
        "windows" => {
            let mut c = Command::new("rundll32");
            c.arg("url.dll,FileProtocolHandler");
            c
        }
        _ => Command::new("xdg-open"),
    };
    let _ = cmd.arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

/// この login の返事（state が合う /callback）が来るまで待つ。ほかの接続には 404 を返して待ち続ける。
fn wait(listener: &TcpListener, state: &str) -> Res<(String, TcpStream)> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        let Ok((stream, _)) = listener.accept() else {
            thread::sleep(Duration::from_millis(100));
            continue;
        };
        if let Some(target) = read_target(&stream) {
            if target.starts_with("/callback?") && param(&target, "state").as_deref() == Some(state) {
                return Ok((target, stream));
            }
            respond(stream, false, "このログインの返事ではありません");
        }
    }
    Err("時間切れです。mindmap login をもう一度実行してください".into())
}

/// リクエストの1行目（GET <パス> HTTP/1.1）のパス。ブラウザは何も送らない接続を先に開くことがあるので、短く待って諦める。
fn read_target(stream: &TcpStream) -> Option<String> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
    let mut lines = BufReader::new(io::Read::take(stream, 16 * 1024)).lines();
    let first = lines.next()?.ok()?;
    // 残りのヘッダーも読む。読み残して閉じると、返事が届く前に切れることがある
    for line in lines {
        if line.ok()?.is_empty() {
            break;
        }
    }
    let mut parts = first.split(' ');
    (parts.next() == Some("GET")).then(|| parts.next().map(str::to_string)).flatten()
}

fn respond(mut stream: TcpStream, ok: bool, message: &str) {
    let message = message.replace('&', "&amp;").replace('<', "&lt;");
    let hint = if ok { "このタブは閉じてかまいません。" } else { "ターミナルに戻って確かめてください。" };
    let body = format!(
        "<!doctype html><html lang=\"ja\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\">\
         <meta name=\"color-scheme\" content=\"light dark\"><title>Mind Map CLI</title>\
         <body style=\"font-family:system-ui,sans-serif;margin:15vh auto;max-width:28em;padding:0 1em;text-align:center\">\
         <p>{message}</p><p>{hint}</p></body></html>"
    );
    let status = if ok { "200 OK" } else { "404 Not Found" };
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

/// 返事のパスから、1回きりのコードを取り出す。
fn code_from(target: &str, state: &str) -> Res<String> {
    if !target.starts_with("/callback?") || param(target, "state").as_deref() != Some(state) {
        return Err("このログインの返事ではありません。mindmap login をもう一度実行してください".into());
    }
    match (param(target, "error").as_deref(), param(target, "code")) {
        (None, Some(code)) => Ok(code),
        _ => Err("許可されませんでした".into()),
    }
}

/// クエリの値。返ってくる値（コード・state・error）は URL でそのまま使える文字だけなので、%XX は戻さない。
fn param(target: &str, key: &str) -> Option<String> {
    let query = target.split_once('?')?.1;
    query.split('&').find_map(|kv| kv.split_once('=').filter(|(k, _)| *k == key).map(|(_, v)| v.to_string()))
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_needs_matching_state() {
        assert_eq!(code_from("/callback?state=abc&code=xyz", "abc").unwrap(), "xyz");
        assert!(code_from("/callback?state=other&code=xyz", "abc").is_err());
        assert!(code_from("/callback?code=xyz", "abc").is_err());
        assert!(code_from("/other?state=abc&code=xyz", "abc").is_err());
    }

    #[test]
    fn denied_is_an_error() {
        assert_eq!(code_from("/callback?state=abc&error=access_denied", "abc").unwrap_err(), "許可されませんでした");
    }

    #[test]
    fn encodes_device_names() {
        assert_eq!(encode("Mac の 1&2"), "Mac%20%E3%81%AE%201%262");
    }
}

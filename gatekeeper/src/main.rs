//! jeffi-gatekeeper: the only process that holds the Docker socket on behalf of the server's browser tool.
//!
//! Protocol (one request per connection on a Unix stream socket, one newline-terminated line, one JSON line back):
//!   `start <session> <timezone> <language>\n` -> {"ok":true}   start the session's browser container (idempotent)
//!   `stop <session>\n`   -> {"ok":true}                         stop and remove it (idempotent)
//!   `list\n`             -> {"ok":true,"sessions":["..."]}      sessions with a live container
//!   anything else        -> {"ok":false,"error":"<fixed string>"}
//! `<session>` is ^[a-z0-9]{8,40}$, checked byte by byte. It reaches Docker only as part of the container name, a label
//! value and the two volume subpaths `<session>/run` and `<session>/files`. `<timezone>` (an IANA name) and `<language>`
//! (a BCP 47 tag) are checked to the exact shape of a real value (locale.rs) and reach Docker only as the container's
//! TZ and BROWSER_LANG variables: the owner's clock and language, so pages show local times.
//!
//! Threat model. The gatekeeper is root-equivalent (it holds /var/run/docker.sock). Its caller, the server, is a
//! model-driven process and is assumed possibly compromised. A fully compromised server can, through this socket:
//! start up to GK_MAX_SESSIONS browser containers of the one fixed shape below (image, command, user, the browser
//! network (an ordinary IPv4 bridge, containers cannot reach each other), no
//! capabilities, no-new-privileges, read-only root, seccomp, limits, mounts: all from the gatekeeper's environment,
//! read once at start), each removed after GK_LIFETIME_S whatever the server does; stop them; and list them. It cannot
//! choose the image, command, mounts, user, privileges, network or limits; cannot touch any container that lacks this
//! gatekeeper's instance label AND its exact generated name; cannot read Docker's error bodies (only a category comes
//! back); and cannot reach the Docker socket. Mount sources are always subpaths of one dedicated named volume
//! (GK_VOLUME): Docker resolves a volume subpath inside the volume and refuses one that escapes it (an absolute or
//! `..` symlink planted by the server), so a mount can only ever show what the server could already read and write.
//! Callers are authenticated by SO_PEERCRED (uid == GK_ALLOW_UID) on a socket in a directory the gatekeeper owns.
//! See docs/REFERENCE.md, "The gatekeeper".
use serde_json::{json, Value};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, path::Path, process, thread};

mod locale;
use locale::Locale;

#[cfg(test)]
mod tests;

const API: &str = "/v1.45"; // the first Engine API with volume subpaths
const LABEL_OWNER: &str = "jeffi.gatekeeper";
const LABEL_SESSION: &str = "jeffi.session";
const NAME_PREFIX: &str = "jeffi-browser";
const BROWSER_NETWORK: &str = "jeffi-browser-net";
/// Label of an image that talks to the network itself (docker/browser/Dockerfile).
const IMAGE_NETWORK_LABEL: &str = "jeffi.browser.network";
const MAX_REQUEST: usize = 128; // "start " + 40 + " " + 40 + " " + 20 + "\n" is 109 bytes
const REQUEST_DEADLINE: Duration = Duration::from_secs(2);
const MAX_RESPONSE: u64 = 4 << 20;
const DOCKER_TIMEOUT: Duration = Duration::from_secs(60);
const SWEEP_EVERY: Duration = Duration::from_secs(10);
const SECCOMP_USERNS: &str = include_str!("seccomp-userns.json");

#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    socket: String,
    docker: String,
    allow_uid: u32,
    instance: String,
    image: String,
    volume: String,
    user: String,
    max_sessions: usize,
    lifetime_s: u64,
    memory: i64,
    nano_cpus: i64,
    pids: i64,
    width: u32,
    height: u32,
    sandbox: bool,
}

fn chars_ok(s: &str, min: usize, max: usize, ok: fn(u8) -> bool) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(ok)
}
fn lower_alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

pub fn valid_session(s: &[u8]) -> bool {
    (8..=40).contains(&s.len()) && s.iter().all(|&b| lower_alnum(b))
}

/// "512m", "1g", "1073741824" -> bytes.
fn parse_bytes(s: &str) -> Option<i64> {
    let (num, mul) = match s.as_bytes().last()? {
        b'k' | b'K' => (&s[..s.len() - 1], 1i64 << 10),
        b'm' | b'M' => (&s[..s.len() - 1], 1 << 20),
        b'g' | b'G' => (&s[..s.len() - 1], 1 << 30),
        _ => (s, 1),
    };
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) || num.len() > 12 {
        return None;
    }
    num.parse::<i64>().ok()?.checked_mul(mul)
}

/// "1.5" -> 1_500_000_000 (Docker NanoCpus), at most 3 decimals.
fn parse_cpus(s: &str) -> Option<i64> {
    let (whole, frac) = s.split_once('.').unwrap_or((s, ""));
    if whole.is_empty() || whole.len() > 3 || frac.len() > 3 || !(whole.bytes().chain(frac.bytes())).all(|b| b.is_ascii_digit()) {
        return None;
    }
    let frac_n: i64 = format!("{frac:0<3}").parse().ok()?;
    Some(whole.parse::<i64>().ok()? * 1_000_000_000 + frac_n * 1_000_000)
}

/// Defaults of the GK_* variables that have no safe built-in value elsewhere (see Config::load).
pub const DEFAULT_IMAGE: &str = "jeffi-browser:1";
pub const DEFAULT_VOLUME: &str = "jeffi-browser-sessions";
pub const DEFAULT_USER: &str = "1000:1000";
pub const DEFAULT_ALLOW_UID: u64 = 1000;

impl Config {
    /// Read and validate the configuration once (GK_* variables). Nothing here can change afterwards. Every variable has
    /// a default that fits the repo's docker-compose.yml (image jeffi-browser:1, volume jeffi-browser-sessions,
    /// browser user 1000:1000, the server's uid 1000); set one only to differ.
    pub fn load(get: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let var = |k: &str, default: Option<&str>| -> Result<String, String> {
            get(k).or(default.map(String::from)).ok_or(format!("{k} is required"))
        };
        let num = |k: &str, default: u64, min: u64, max: u64| -> Result<u64, String> {
            let v = var(k, Some(&default.to_string()))?;
            match v.parse::<u64>() {
                Ok(n) if (min..=max).contains(&n) && v.bytes().all(|b| b.is_ascii_digit()) => Ok(n),
                _ => Err(format!("{k} must be an integer in {min}..={max}")),
            }
        };
        let path = |k: &str, default: &str| -> Result<String, String> {
            let v = var(k, Some(default))?;
            let ok = v.starts_with('/')
                && v.len() < 100
                && !v.split('/').any(|p| p == "..")
                && chars_ok(&v, 2, 99, |b| b.is_ascii_alphanumeric() || b"/._-".contains(&b));
            if ok {
                Ok(v)
            } else {
                Err(format!("{k} must be a short absolute path"))
            }
        };
        let image = var("GK_IMAGE", Some(DEFAULT_IMAGE))?;
        if !chars_ok(&image, 1, 200, |b| b.is_ascii_alphanumeric() || b"._-/:@".contains(&b))
            || !image.as_bytes()[0].is_ascii_alphanumeric()
        {
            return Err("GK_IMAGE is not a valid image reference".into());
        }
        let volume = var("GK_VOLUME", Some(DEFAULT_VOLUME))?;
        if !chars_ok(&volume, 2, 64, |b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)) || !volume.as_bytes()[0].is_ascii_alphanumeric()
        {
            return Err("GK_VOLUME is not a valid volume name".into());
        }
        let instance = var("GK_INSTANCE", Some("default"))?;
        if !chars_ok(&instance, 1, 16, lower_alnum) {
            return Err("GK_INSTANCE must match ^[a-z0-9]{1,16}$".into());
        }
        let user = var("GK_USER", Some(DEFAULT_USER))?;
        let ids: Vec<&str> = user.split(':').collect();
        if ids.len() != 2 || ids.iter().any(|id| id.parse::<u32>().map_or(true, |n| n == 0 || !id.bytes().all(|b| b.is_ascii_digit()))) {
            return Err("GK_USER must be uid:gid, numeric and not root".into());
        }
        let memory =
            parse_bytes(&var("GK_MEMORY", Some("1g"))?).filter(|&m| m >= 64 << 20).ok_or("GK_MEMORY must be at least 64m (e.g. 1g)")?;
        let nano_cpus = parse_cpus(&var("GK_CPUS", Some("1.5"))?)
            .filter(|&c| (100_000_000..=64_000_000_000).contains(&c))
            .ok_or("GK_CPUS must be 0.1..64")?;
        let sandbox = match var("GK_CHROMIUM_SANDBOX", Some("1"))?.as_str() {
            "1" => true,
            "0" => false,
            _ => return Err("GK_CHROMIUM_SANDBOX must be 1 or 0".into()),
        };
        Ok(Config {
            socket: path("GK_SOCKET", "/run/gatekeeper/gatekeeper.sock")?,
            docker: path("GK_DOCKER", "/var/run/docker.sock")?,
            allow_uid: num("GK_ALLOW_UID", DEFAULT_ALLOW_UID, 0, u32::MAX as u64)? as u32,
            instance,
            image,
            volume,
            user,
            max_sessions: num("GK_MAX_SESSIONS", 2, 1, 32)? as usize,
            lifetime_s: num("GK_LIFETIME_S", 7200, 10, 86_400)?,
            memory,
            nano_cpus,
            pids: num("GK_PIDS_LIMIT", 512, 64, 32_768)? as i64,
            width: num("GK_WIDTH", 1280, 320, 2560)? as u32,
            height: num("GK_HEIGHT", 800, 240, 1600)? as u32,
            sandbox,
        })
    }
}

// ---------------------------------------------------------------------------------------------------- the protocol

#[derive(Debug, PartialEq)]
pub enum Cmd {
    Start(String, Locale),
    Stop(String),
    List,
}

/// One request line, without its newline. Exactly `list`, `start <session> <timezone> <language>` or `stop <session>`; nothing else.
pub fn parse(line: &[u8]) -> Option<Cmd> {
    if line == b"list" {
        return Some(Cmd::List);
    }
    if let Some(rest) = line.strip_prefix(b"start ") {
        let parts: Vec<&[u8]> = rest.split(|&b| b == b' ').collect();
        let [id, tz, lang] = parts[..] else { return None };
        if !valid_session(id) {
            return None;
        }
        return Some(Cmd::Start(String::from_utf8(id.to_vec()).ok()?, Locale::parse(tz, lang)?));
    }
    let id = line.strip_prefix(b"stop ")?;
    if !valid_session(id) {
        return None;
    }
    Some(Cmd::Stop(String::from_utf8(id.to_vec()).ok()?))
}

/// Read one line: at most MAX_REQUEST bytes, terminated by the only `\n`, within REQUEST_DEADLINE in total.
pub fn read_request(r: &mut impl Read, deadline: Instant) -> Result<Vec<u8>, &'static str> {
    let mut buf = Vec::with_capacity(MAX_REQUEST);
    let mut chunk = [0u8; MAX_REQUEST];
    loop {
        if Instant::now() > deadline {
            return Err("timeout");
        }
        match r.read(&mut chunk) {
            Ok(0) => return Err("bad request"),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => continue,
            Err(_) => return Err("bad request"),
        }
        if buf.len() > MAX_REQUEST {
            return Err("bad request");
        }
        if let Some(i) = buf.iter().position(|&b| b == b'\n') {
            if i + 1 != buf.len() {
                return Err("bad request");
            }
            buf.pop();
            return Ok(buf);
        }
    }
}

pub fn container_name(cfg: &Config, session: &str) -> String {
    format!("{NAME_PREFIX}-{}-{session}", cfg.instance)
}

/// The whole container, built here. GK_LIFETIME_S is enforced by sweep(); the in-container timer (+60 s) is a backstop.
/// The session id appears only in the name (query string), a label and two subpaths.
pub fn create_body(cfg: &Config, session: &str, locale: &Locale) -> Value {
    create_body_for_image(cfg, session, locale, &cfg.image)
}

pub fn create_body_for_image(cfg: &Config, session: &str, locale: &Locale, image: &str) -> Value {
    let mut security = vec![json!("no-new-privileges")];
    if cfg.sandbox {
        security.push(json!(format!("seccomp={SECCOMP_USERNS}")));
    }
    let mount = |sub: &str, target: &str| {
        json!({"Type": "volume", "Source": cfg.volume, "Target": target, "ReadOnly": false,
               "VolumeOptions": {"NoCopy": true, "Subpath": format!("{session}/{sub}")}})
    };
    json!({
        "Image": image,
        "Entrypoint": ["tini", "--", "/entrypoint.sh"],
        "Cmd": [],
        "User": cfg.user,
        "Env": [format!("WIDTH={}", cfg.width), format!("HEIGHT={}", cfg.height), format!("LIFETIME_S={}", cfg.lifetime_s + 60),
                format!("CHROMIUM_SANDBOX={}", if cfg.sandbox { 1 } else { 0 }), format!("TZ={}", locale.tz), format!("BROWSER_LANG={}", locale.lang)],
        "Labels": {LABEL_OWNER: cfg.instance, LABEL_SESSION: session},
        "HostConfig": {
            "NetworkMode": BROWSER_NETWORK,
            "Privileged": false,
            "CapDrop": ["ALL"],
            "CapAdd": [],
            "SecurityOpt": security,
            "ReadonlyRootfs": true,
            "Tmpfs": {"/tmp": "rw,nosuid,nodev,size=512m"},
            "Memory": cfg.memory,
            "MemorySwap": cfg.memory,
            "NanoCpus": cfg.nano_cpus,
            "PidsLimit": cfg.pids,
            "IpcMode": "private",
            "AutoRemove": true,
            "RestartPolicy": {"Name": "no"},
            "Mounts": [mount("run", "/run/jeffi"), mount("files", "/files")],
        }
    })
}

/// One of ours: our instance label, a valid session label, and exactly the name we would have generated for it.
#[derive(Debug, PartialEq)]
pub struct Own {
    pub id: String,
    pub session: String,
    pub live: bool,
    pub created: u64,
}

pub fn own_containers(cfg: &Config, list: &Value) -> Vec<Own> {
    let mut out = Vec::new();
    for c in list.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let labels = &c["Labels"];
        let (Some(id), Some(session)) = (c["Id"].as_str(), labels[LABEL_SESSION].as_str()) else { continue };
        if labels[LABEL_OWNER].as_str() != Some(cfg.instance.as_str()) || !valid_session(session.as_bytes()) {
            continue;
        }
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let name = format!("/{}", container_name(cfg, session));
        if !c["Names"].as_array().is_some_and(|n| n.iter().any(|x| x.as_str() == Some(&name))) {
            continue;
        }
        let state = c["State"].as_str().unwrap_or("");
        out.push(Own {
            id: id.into(),
            session: session.into(),
            live: matches!(state, "created" | "running" | "restarting" | "paused"),
            created: c["Created"].as_u64().unwrap_or(0),
        });
    }
    out
}

// ---------------------------------------------------------------------------------------------------- Docker

pub struct Resp {
    pub status: u16,
    pub body: Vec<u8>,
}

/// One HTTP/1.1 request on a fresh connection to the Docker socket (`Connection: close`, response capped).
fn docker(cfg: &Config, method: &str, path: &str, body: Option<&Value>) -> Result<Resp, ()> {
    let mut s = UnixStream::connect(&cfg.docker).map_err(|_| ())?;
    s.set_read_timeout(Some(DOCKER_TIMEOUT)).map_err(|_| ())?;
    s.set_write_timeout(Some(DOCKER_TIMEOUT)).map_err(|_| ())?;
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {API}{path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\nContent-Length: {}\r\n", payload.len());
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
    }
    req.push_str("\r\n");
    req.push_str(&payload);
    s.write_all(req.as_bytes()).map_err(|_| ())?;
    let mut raw = Vec::new();
    s.take(MAX_RESPONSE).read_to_end(&mut raw).map_err(|_| ())?;
    parse_response(&raw).ok_or(())
}

pub fn parse_response(raw: &[u8]) -> Option<Resp> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    let status = head.strip_prefix("HTTP/1.")?.get(2..5)?.parse().ok()?;
    let chunked = head.lines().any(|l| l.to_ascii_lowercase().replace(' ', "") == "transfer-encoding:chunked");
    let body = &raw[end + 4..];
    Some(Resp { status, body: if chunked { dechunk(body)? } else { body.to_vec() } })
}

pub fn dechunk(mut b: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let eol = b.windows(2).position(|w| w == b"\r\n")?;
        let size_text = std::str::from_utf8(&b[..eol]).ok()?.split(';').next()?.trim();
        let size = usize::from_str_radix(size_text, 16).ok()?;
        b = &b[eol + 2..];
        if size == 0 {
            return Some(out);
        }
        out.extend_from_slice(b.get(..size)?);
        b = b.get(size..)?.strip_prefix(b"\r\n")?;
    }
}

/// `%`-encode everything but unreserved characters (for the list filter in the query string).
fn query_escape(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Ensure the browser network exists: a dedicated, ordinary (not `--internal`) bridge with inter-container communication
/// off and no IPv6. The browser's network is open on purpose (Chromium resolves and connects itself,
/// WebRTC included); containers still cannot reach each other. The name is its own.
fn ensure_network(cfg: &Config) -> Result<(), &'static str> {
    let get = || docker(cfg, "GET", &format!("/networks/{BROWSER_NETWORK}"), None);
    let mut r = get().map_err(|_| "docker unavailable")?;
    if r.status == 404 {
        let create = json!({"Name": BROWSER_NETWORK, "Driver": "bridge", "Internal": false, "EnableIPv6": false, "CheckDuplicate": true,
                             "Options": {"com.docker.network.bridge.enable_icc": "false"}});
        // A concurrent start may have created it first: a duplicate is fine, the re-GET below still succeeds.
        let _ = docker(cfg, "POST", "/networks/create", Some(&create));
        r = get().map_err(|_| "docker unavailable")?;
    }
    if r.status != 200 {
        return Err("docker refused");
    }
    let info: Value = serde_json::from_slice(&r.body).map_err(|_| "docker refused")?;
    if network_shape_ok(&info) {
        Ok(())
    } else {
        Err("docker refused")
    }
}

/// The shape the browsers need: a bridge that is not internal, has no IPv6 and keeps containers apart.
pub fn network_shape_ok(info: &Value) -> bool {
    info["Driver"].as_str() == Some("bridge")
        && info["Internal"].as_bool() != Some(true)
        && info["EnableIPv6"].as_bool() != Some(true)
        && info["Options"]["com.docker.network.bridge.enable_icc"].as_str() == Some("false")
}

/// Does the created container's image carry the label of the open-network image? (Image labels are part of the
/// container's `Config.Labels`, also for a pinned `repo@sha256:` image.)
pub fn image_is_current(container: &Value) -> bool {
    container["Config"]["Labels"][IMAGE_NETWORK_LABEL].as_str() == Some("open")
}

fn list_own(cfg: &Config) -> Result<Vec<Own>, &'static str> {
    let filter = json!({"label": [format!("{LABEL_OWNER}={}", cfg.instance)]}).to_string();
    let r =
        docker(cfg, "GET", &format!("/containers/json?all=1&filters={}", query_escape(&filter)), None).map_err(|_| "docker unavailable")?;
    if r.status != 200 {
        return Err("docker refused");
    }
    let v: Value = serde_json::from_slice(&r.body).map_err(|_| "docker refused")?;
    Ok(own_containers(cfg, &v))
}

/// Remove a container. When this answers `Ok`, Docker no longer lists it and its name is free.
fn remove(cfg: &Config, id: &str) -> Result<(), &'static str> {
    let mut gone = docker(cfg, "DELETE", &format!("/containers/{id}?force=1"), None);
    if matches!(&gone, Ok(r) if r.status == 409) {
        // It ended by itself and Docker is removing it already: wait until that is done.
        gone = docker(cfg, "POST", &format!("/containers/{id}/wait?condition=removed"), None);
    }
    match gone {
        Ok(r) if matches!(r.status, 200 | 204 | 404) => Ok(()),
        Ok(_) => Err("docker refused"),
        Err(_) => Err("docker unavailable"),
    }
}

/// Strip `:tag` (after any registry `:port/`) and `@digest` from an image reference.
pub fn image_repo(image: &str) -> &str {
    let base = image.split('@').next().unwrap_or(image);
    match base.rfind(':') {
        Some(colon) if !base[colon..].contains('/') => &base[..colon],
        _ => base,
    }
}

/// True only for `<configured>@sha256:<64 lowercase hex>` or `<repo(configured)>@sha256:<64 lowercase hex>`.
pub fn is_pinned_digest_for(candidate: &str, configured: &str) -> bool {
    let Some((prefix, hex)) = candidate.split_once("@sha256:") else { return false };
    hex.len() == 64
        && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && (prefix == configured || prefix == image_repo(configured))
}

/// Swarm's `browser-image` job pulls `repo:tag@sha256:...`; on hosts using Docker's containerd image store, no plain
/// `repo:tag` alias is created. Prefer the pinned image of the newest non-gatekeeper container (the Swarm job task).
pub fn pick_pinned_from_containers(configured: &str, list: &Value) -> Option<String> {
    list.as_array()?
        .iter()
        .filter(|c| !c["Labels"][LABEL_OWNER].is_string())
        .filter_map(|c| {
            let img = c["Image"].as_str()?;
            is_pinned_digest_for(img, configured).then(|| (c["Created"].as_i64().unwrap_or(0), img))
        })
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)))
        .map(|(_, img)| img.to_string())
}

/// Fallback when the Swarm job container was pruned: pick the newest local image matching `repo@sha256:...`.
pub fn pick_pinned_from_images(configured: &str, list: &Value) -> Option<String> {
    list.as_array()?
        .iter()
        .filter_map(|img| {
            let created = img["Created"].as_i64().unwrap_or(0);
            let digest = img["RepoDigests"].as_array()?.iter().filter_map(Value::as_str).find(|d| is_pinned_digest_for(d, configured))?;
            Some((created, digest))
        })
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)))
        .map(|(_, d)| d.to_string())
}

fn resolve_pinned_image(cfg: &Config) -> Option<String> {
    if cfg.image.contains('@') {
        return None;
    }
    if let Ok(r) = docker(cfg, "GET", "/containers/json?all=1", None) {
        if r.status == 200 {
            if let Ok(v) = serde_json::from_slice::<Value>(&r.body) {
                if let Some(pinned) = pick_pinned_from_containers(&cfg.image, &v) {
                    return Some(pinned);
                }
            }
        }
    }
    let r = docker(cfg, "GET", "/images/json", None).ok().filter(|r| r.status == 200)?;
    let v = serde_json::from_slice::<Value>(&r.body).ok()?;
    pick_pinned_from_images(&cfg.image, &v)
}

fn start(cfg: &Config, session: &str, locale: &Locale) -> Result<(), &'static str> {
    let own = list_own(cfg)?;
    if let Some(c) = own.iter().find(|c| c.session == session) {
        if c.live {
            return Ok(()); // idempotent
        }
        remove(cfg, &c.id)?;
    }
    if own.iter().filter(|c| c.live && c.session != session).count() >= cfg.max_sessions {
        return Err("too many sessions");
    }
    ensure_network(cfg)?;
    let path = format!("/containers/create?name={}", container_name(cfg, session));
    let mut r = docker(cfg, "POST", &path, Some(&create_body(cfg, session, locale))).map_err(|_| "docker unavailable")?;
    if r.status == 404 {
        if let Some(pinned) = resolve_pinned_image(cfg) {
            r = docker(cfg, "POST", &path, Some(&create_body_for_image(cfg, session, locale, &pinned)))
                .map_err(|_| "docker unavailable")?;
        }
    }
    match r.status {
        201 => {}
        404 => return Err("image missing"),
        409 => return Err("name in use"),
        _ => return Err(category(&r.body, "docker refused")),
    }
    let id = serde_json::from_slice::<Value>(&r.body)
        .ok()
        .and_then(|v| v["Id"].as_str().map(String::from))
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("docker refused")?;
    // An image without the label is not Jeffi's browser: refuse it by name.
    let current = docker(cfg, "GET", &format!("/containers/{id}/json"), None)
        .ok()
        .filter(|r| r.status == 200)
        .and_then(|r| serde_json::from_slice::<Value>(&r.body).ok())
        .is_some_and(|v| image_is_current(&v));
    if !current {
        let _ = remove(cfg, &id);
        return Err("not a Jeffi browser image");
    }
    match docker(cfg, "POST", &format!("/containers/{id}/start"), None) {
        Ok(r) if matches!(r.status, 204 | 304) => Ok(()),
        result => {
            let _ = remove(cfg, &id);
            Err(result.map_or("start failed", |r| category(&r.body, "start failed")))
        }
    }
}

/// Docker's error text is never passed on: only whether it is about the session's directories (Docker checks volume
/// subpaths when the container starts: missing, or a symlink escaping the volume) or something else.
pub fn category(body: &[u8], other: &'static str) -> &'static str {
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    let dir = ["subpath", "no such file", "cannot access path", "escapes the base", "not a directory"].iter().any(|k| text.contains(k));
    if dir {
        "session directory missing or invalid"
    } else {
        other
    }
}

fn stop(cfg: &Config, session: &str) -> Result<(), &'static str> {
    for c in list_own(cfg)?.iter().filter(|c| c.session == session) {
        remove(cfg, &c.id)?;
    }
    Ok(())
}

pub fn reply(result: Result<Option<Vec<String>>, &'static str>) -> String {
    let v = match result {
        Ok(None) => json!({"ok": true}),
        Ok(Some(sessions)) => json!({"ok": true, "sessions": sessions}),
        Err(e) => json!({"ok": false, "error": e}),
    };
    format!("{v}\n")
}

fn handle(cfg: &Config, cmd: &Cmd) -> Result<Option<Vec<String>>, &'static str> {
    match cmd {
        Cmd::Start(s, locale) => start(cfg, s, locale).map(|_| None),
        Cmd::Stop(s) => stop(cfg, s).map(|_| None),
        Cmd::List => list_own(cfg).map(|own| Some(own.into_iter().filter(|c| c.live).map(|c| c.session).collect())),
    }
}

/// Remove every one of our containers older than the lifetime cap (Docker's own creation time), forever.
fn sweep(cfg: &Config) {
    loop {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        for c in list_own(cfg).unwrap_or_default() {
            if c.created + cfg.lifetime_s <= now && remove(cfg, &c.id).is_ok() {
                eprintln!("gatekeeper: lifetime: removed {}", c.session);
            }
        }
        thread::sleep(SWEEP_EVERY);
    }
}

// ---------------------------------------------------------------------------------------------------- the socket

#[repr(C)]
struct UCred {
    pid: i32,
    uid: u32,
    gid: u32,
}
extern "C" {
    fn getsockopt(fd: i32, level: i32, name: i32, value: *mut UCred, len: *mut u32) -> i32;
    fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    fn _exit(code: i32) -> !;
    fn geteuid() -> u32;
    fn getegid() -> u32;
}
const SOL_SOCKET: i32 = 1;
const SO_PEERCRED: i32 = 17; // x86_64 and aarch64

/// The connecting process's uid as the kernel reports it (SO_PEERCRED, fixed at connect time).
fn peer_uid(s: &UnixStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    let mut cred = UCred { pid: 0, uid: u32::MAX, gid: u32::MAX };
    let mut len = std::mem::size_of::<UCred>() as u32;
    // SAFETY: a valid fd and a correctly sized out-buffer.
    let rc = unsafe { getsockopt(s.as_raw_fd(), SOL_SOCKET, SO_PEERCRED, &mut cred, &mut len) };
    (rc == 0 && len as usize == std::mem::size_of::<UCred>()).then_some(cred.uid)
}

extern "C" fn on_term(_: i32) {
    // SAFETY: _exit is async-signal-safe. Containers are left to their lifetime; the next start reaps them.
    unsafe { _exit(0) }
}

/// The socket directory: ours (not a symlink, owned by our uid), mode 0710; a stale socket is replaced, nothing else.
fn bind(cfg: &Config) -> Result<UnixListener, String> {
    let path = Path::new(&cfg.socket);
    let dir = path.parent().ok_or("GK_SOCKET has no directory")?;
    if fs::symlink_metadata(dir).is_err() {
        fs::create_dir(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { geteuid() };
    if !meta.is_dir() || meta.uid() != me {
        return Err(format!("{} must be a directory owned by uid {me}", dir.display()));
    }
    // Group: our own gid (run as user "0:<the server's gid>"), which needs no capability; the server may traverse, not list.
    // SAFETY: getegid has no preconditions.
    std::os::unix::fs::chown(dir, None, Some(unsafe { getegid() })).map_err(|e| e.to_string())?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o710)).map_err(|e| e.to_string())?;
    if let Ok(m) = fs::symlink_metadata(path) {
        if !m.file_type().is_socket() {
            return Err(format!("{} exists and is not a socket", path.display()));
        }
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    let listener = UnixListener::bind(path).map_err(|e| format!("bind {}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660)).map_err(|e| e.to_string())?;
    Ok(listener)
}

fn serve(cfg: &Config, mut s: UnixStream) {
    let _ = s.set_write_timeout(Some(REQUEST_DEADLINE));
    let _ = s.set_read_timeout(Some(Duration::from_millis(250)));
    if peer_uid(&s) != Some(cfg.allow_uid) {
        eprintln!("gatekeeper: refused a connection from uid {:?}", peer_uid(&s));
        // The line is read (bounded, briefly) and dropped unparsed, only so the refusal reaches the caller.
        let _ = read_request(&mut s, Instant::now() + Duration::from_millis(250));
        let _ = s.write_all(reply(Err("not allowed")).as_bytes());
        return;
    }
    let out = match read_request(&mut s, Instant::now() + REQUEST_DEADLINE) {
        Err(e) => Err(e),
        Ok(line) => match parse(&line) {
            None => Err("bad request"),
            Some(cmd) => {
                let result = handle(cfg, &cmd);
                eprintln!("gatekeeper: {cmd:?}: {}", result.as_ref().map_or_else(|e| *e, |_| "ok"));
                result
            }
        },
    };
    if let Err(e) = &out {
        if matches!(*e, "bad request" | "timeout") {
            eprintln!("gatekeeper: rejected a request ({e})");
        }
    }
    let _ = s.write_all(reply(out).as_bytes());
}

fn main() {
    let cfg = Config::load(|k| env::var(k).ok()).unwrap_or_else(|e| {
        eprintln!("gatekeeper: config: {e}");
        process::exit(2)
    });
    // SAFETY: installs an async-signal-safe handler.
    unsafe {
        signal(15, on_term);
        signal(2, on_term);
    }
    let leftovers = list_own(&cfg).unwrap_or_else(|e| {
        eprintln!("gatekeeper: {e} ({})", cfg.docker);
        process::exit(1)
    });
    for c in &leftovers {
        let _ = remove(&cfg, &c.id);
    }
    let listener = bind(&cfg).unwrap_or_else(|e| {
        eprintln!("gatekeeper: {e}");
        process::exit(1)
    });
    eprintln!(
        "gatekeeper: listening on {} for uid {}; image {}, volume {}, max {} sessions, lifetime {} s, chromium sandbox {}; removed {} leftover(s)",
        cfg.socket, cfg.allow_uid, cfg.image, cfg.volume, cfg.max_sessions, cfg.lifetime_s, if cfg.sandbox { "on" } else { "off" }, leftovers.len()
    );
    let sweeper = cfg.clone();
    thread::spawn(move || sweep(&sweeper));
    // One connection at a time: every request is bounded by REQUEST_DEADLINE to read and DOCKER_TIMEOUT per Docker call.
    for s in listener.incoming().flatten() {
        serve(&cfg, s);
    }
}

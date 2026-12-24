use super::*;
use std::collections::HashMap;
use std::io::Cursor;

fn cfg_with(extra: &[(&str, &str)]) -> Config {
    // Nothing is required: the defaults are the compose file's values.
    let mut env: HashMap<String, String> = HashMap::new();
    for (k, v) in extra {
        env.insert(k.to_string(), v.to_string());
    }
    Config::load(|k| env.get(k).cloned()).unwrap()
}

fn utc() -> Locale {
    Locale { tz: "UTC".into(), lang: "en-US".into() }
}

fn cfg() -> Config {
    cfg_with(&[("GK_CHROMIUM_SANDBOX", "0")])
}

#[test]
fn accepts_exactly_three_commands() {
    assert_eq!(parse(b"list"), Some(Cmd::List));
    assert_eq!(parse(b"start c0000005 UTC en-US"), Some(Cmd::Start("c0000005".into(), utc())));
    assert_eq!(parse(b"stop abcdefgh12345678"), Some(Cmd::Stop("abcdefgh12345678".into())));
    let forty = "a".repeat(40);
    assert_eq!(parse(format!("start {forty} UTC en-US").as_bytes()), Some(Cmd::Start(forty, utc())));
    for bad in [
        &b""[..],
        b"LIST",
        b"list ",
        b" list",
        b"list x",
        b"start",
        b"start ",
        b"stop",
        b"start  c0000005",
        b"start c0000005 ",
        b"start c0000005 extra",
        b"start\tc0000005",
        b"Start c0000005",
        b"run c0000005",
        b"rm c0000005",
        b"inspect c0000005",
        b"start c000000 UTC en-US",
        b"start C0000005 UTC en-US",
        b"start c0000005\r UTC en-US",
        b"list\r",
        b"start c00000-5 UTC en-US",
        b"start c0000_05 UTC en-US",
        b"start ../../etc UTC en-US",
        b"start c0000/05 UTC en-US",
        b"start c0000\x0005 UTC en-US",
        b"start \xc3\xa9c000005 UTC en-US",
        b"start c0000005\x00 UTC en-US",
    ] {
        assert_eq!(parse(bad), None, "{:?}", String::from_utf8_lossy(bad));
    }
    assert_eq!(parse(format!("start {} UTC en-US", "a".repeat(41)).as_bytes()), None);
}

#[test]
fn start_takes_exactly_a_timezone_name_and_a_language_tag() {
    let ok = |tz: &str, lang: &str| parse(format!("start c0000005 {tz} {lang}").as_bytes()).is_some();
    for (tz, lang) in [
        ("Europe/Amsterdam", "nl-NL"),
        ("UTC", "en"),
        ("America/Argentina/Buenos_Aires", "es-AR"),
        ("America/Port-au-Prince", "fr-HT"),
        ("Etc/GMT+5", "en-US"),
        ("Asia/Kolkata", "zh-Hant-TW"),
    ] {
        assert!(ok(tz, lang), "{tz} {lang}");
    }
    for tz in [
        "",
        "..",
        "../../etc/passwd",
        "/etc/localtime",
        "Europe/",
        "/Amsterdam",
        "Europe//Amsterdam",
        "Europe/Amsterdam/Extra/More",
        "1Europe",
        "Europe/Amsterdam.",
        "Europe Amsterdam",
        "Europe/Amster;dam",
        "A$(id)",
        "Europe/Am\u{e9}",
        &"a".repeat(41),
    ] {
        assert!(!ok(tz, "en-US"), "tz {tz:?}");
    }
    for lang in [
        "",
        "e",
        "EN",
        "en_US",
        "en-",
        "-US",
        "en-U",
        "en-US-x-y",
        "english",
        "en-US\"",
        "en US",
        "en-US,fr",
        "en-\u{e9}\u{e9}",
        &"a".repeat(21),
    ] {
        assert!(!ok("UTC", lang), "lang {lang:?}");
    }
    assert_eq!(parse(b"start c0000005 UTC"), None);
    assert_eq!(parse(b"start c0000005 UTC en-US extra"), None);
}

#[test]
fn the_longest_start_line_fits_one_request() {
    let line = format!(
        "start {} {} {}",
        "a".repeat(40),
        "A/".to_string() + &"b".repeat(37),
        "abc-".to_string() + &"d".repeat(8) + "-" + &"e".repeat(5)
    );
    assert!(line.len() < MAX_REQUEST);
    assert!(parse(line.as_bytes()).is_some());
}

#[test]
fn session_pattern_byte_by_byte() {
    for b in 0u8..=255 {
        let mut id = b"abcdefg".to_vec();
        id.push(b);
        assert_eq!(valid_session(&id), b.is_ascii_lowercase() || b.is_ascii_digit(), "byte {b}");
    }
    assert!(!valid_session(b"abcdefg"));
    assert!(valid_session(b"abcdefgh"));
}

#[test]
fn reads_one_bounded_line() {
    let far = Instant::now() + Duration::from_secs(5);
    assert_eq!(read_request(&mut Cursor::new(b"list\n".to_vec()), far), Ok(b"list".to_vec()));
    // Unterminated, oversized, extra bytes after the newline, two lines, already past the deadline.
    assert_eq!(read_request(&mut Cursor::new(b"list".to_vec()), far), Err("bad request"));
    assert_eq!(read_request(&mut Cursor::new(vec![b'a'; 10_000]), far), Err("bad request"));
    assert_eq!(read_request(&mut Cursor::new(b"list\nlist\n".to_vec()), far), Err("bad request"));
    assert_eq!(read_request(&mut Cursor::new(b"list\nx".to_vec()), far), Err("bad request"));
    assert_eq!(read_request(&mut Cursor::new(b"list\n".to_vec()), Instant::now() - Duration::from_millis(1)), Err("timeout"));
    // CRLF and NUL survive reading but not parsing.
    let crlf = read_request(&mut Cursor::new(b"list\r\n".to_vec()), far).unwrap();
    assert_eq!(parse(&crlf), None);
    let nul = read_request(&mut Cursor::new(b"start c00\x0000005\n".to_vec()), far).unwrap();
    assert_eq!(parse(&nul), None);
}

/// A reader that trickles one byte per call and never finishes the line (slow-loris).
struct Trickle;
impl Read for Trickle {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        thread::sleep(Duration::from_millis(20));
        buf[0] = b'a';
        Ok(1)
    }
}

#[test]
fn slow_loris_hits_the_deadline_or_the_size_cap() {
    let t = Instant::now();
    assert!(read_request(&mut Trickle, Instant::now() + Duration::from_millis(300)).is_err());
    assert!(t.elapsed() < Duration::from_secs(2));
}

#[test]
fn create_body_golden() {
    let body = create_body(&cfg(), "c0000005", &utc());
    let expected = json!({
        "Image": "jeffi-browser:1",
        "Entrypoint": ["tini", "--", "/entrypoint.sh"],
        "Cmd": [],
        "User": "1000:1000",
        "Env": ["WIDTH=1280", "HEIGHT=800", "LIFETIME_S=7260", "CHROMIUM_SANDBOX=0", "TZ=UTC", "BROWSER_LANG=en-US"],
        "Labels": {"jeffi.gatekeeper": "default", "jeffi.session": "c0000005"},
        "HostConfig": {
            "NetworkMode": "jeffi-browser-net",
            "Privileged": false,
            "CapDrop": ["ALL"],
            "CapAdd": [],
            "SecurityOpt": ["no-new-privileges"],
            "ReadonlyRootfs": true,
            "Tmpfs": {"/tmp": "rw,nosuid,nodev,size=512m"},
            "Memory": 1073741824i64,
            "MemorySwap": 1073741824i64,
            "NanoCpus": 1500000000i64,
            "PidsLimit": 512,
            "IpcMode": "private",
            "AutoRemove": true,
            "RestartPolicy": {"Name": "no"},
            "Mounts": [
                {"Type": "volume", "Source": "jeffi-browser-sessions", "Target": "/run/jeffi", "ReadOnly": false, "VolumeOptions": {"NoCopy": true, "Subpath": "c0000005/run"}},
                {"Type": "volume", "Source": "jeffi-browser-sessions", "Target": "/files", "ReadOnly": false, "VolumeOptions": {"NoCopy": true, "Subpath": "c0000005/files"}}
            ]
        }
    });
    assert_eq!(body, expected);
    // In the body the session id appears only in the label and the two subpaths (the name goes in the query string).
    let text = body.to_string();
    assert_eq!(text.matches("c0000005").count(), 3);
    assert_eq!(container_name(&cfg(), "c0000005"), "jeffi-browser-default-c0000005");
}

#[test]
fn sandbox_adds_only_the_embedded_seccomp_profile() {
    let on = create_body(&cfg_with(&[]), "c0000005", &utc());
    let off = create_body(&cfg(), "c0000005", &utc());
    let opts = on["HostConfig"]["SecurityOpt"].as_array().unwrap();
    assert_eq!(opts.len(), 2);
    assert_eq!(opts[0], "no-new-privileges");
    let profile: Value = serde_json::from_str(opts[1].as_str().unwrap().strip_prefix("seccomp=").unwrap()).unwrap();
    assert_eq!(profile["defaultAction"], "SCMP_ACT_ERRNO");
    let last = profile["syscalls"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["names"], json!(["clone", "unshare", "chroot"]));
    // Everything else is identical.
    let mut a = on.clone();
    let mut b = off.clone();
    a["HostConfig"]["SecurityOpt"] = json!(null);
    b["HostConfig"]["SecurityOpt"] = json!(null);
    a["Env"][3] = json!(null);
    b["Env"][3] = json!(null);
    assert_eq!(a, b);
    assert_eq!(on["Env"][3], "CHROMIUM_SANDBOX=1");
}

#[test]
fn config_is_validated() {
    let base = [("GK_ALLOW_UID", "1000"), ("GK_IMAGE", "img:1"), ("GK_VOLUME", "vol"), ("GK_USER", "1000:1000")];
    let load = |extra: &[(&str, &str)], drop: &str| {
        let mut env: HashMap<&str, &str> = base.iter().cloned().filter(|(k, _)| *k != drop).collect();
        env.extend(extra.iter().cloned());
        Config::load(|k| env.get(k).map(|v| v.to_string()))
    };
    assert!(load(&[], "").is_ok());
    // Every variable has a working default.
    let none = Config::load(|_| None).unwrap();
    assert_eq!(
        (none.image.as_str(), none.volume.as_str(), none.user.as_str(), none.allow_uid),
        ("jeffi-browser:1", "jeffi-browser-sessions", "1000:1000", 1000)
    );
    assert_eq!((none.instance.as_str(), none.max_sessions, none.sandbox), ("default", 2, true));
    for dropped in ["GK_ALLOW_UID", "GK_IMAGE", "GK_VOLUME", "GK_USER"] {
        assert!(load(&[], dropped).is_ok(), "{dropped}");
    }
    for bad in [
        ("GK_USER", "0:0"),
        ("GK_USER", "1000:0"),
        ("GK_USER", "root"),
        ("GK_USER", "1000"),
        ("GK_USER", "+1000:1000"),
        ("GK_IMAGE", "-x"),
        ("GK_IMAGE", "a b"),
        ("GK_VOLUME", "/var/lib"),
        ("GK_VOLUME", "../x"),
        ("GK_INSTANCE", "a-b"),
        ("GK_INSTANCE", ""),
        ("GK_SOCKET", "relative.sock"),
        ("GK_SOCKET", "/a/../b"),
        ("GK_MAX_SESSIONS", "0"),
        ("GK_MAX_SESSIONS", "100"),
        ("GK_LIFETIME_S", "5"),
        ("GK_MEMORY", "1x"),
        ("GK_MEMORY", "1m"),
        ("GK_CPUS", "0"),
        ("GK_CPUS", "1.2345"),
        ("GK_CPUS", "-1"),
        ("GK_CHROMIUM_SANDBOX", "yes"),
        ("GK_ALLOW_UID", "-1"),
        ("GK_PIDS_LIMIT", "1"),
    ] {
        assert!(load(&[bad], "").is_err(), "{bad:?}");
    }
    let c = load(&[("GK_MEMORY", "512m"), ("GK_CPUS", "0.25"), ("GK_LIFETIME_S", "600")], "").unwrap();
    assert_eq!((c.memory, c.nano_cpus, c.lifetime_s), (512 << 20, 250_000_000, 600));
}

#[test]
fn only_our_label_and_our_exact_name_count() {
    let c = cfg();
    let id = |n: u8| format!("{:064x}", n);
    let entry = |n: u8, name: &str, labels: Value, state: &str| json!({"Id": id(n), "Names": [name], "Labels": labels, "State": state, "Created": 100});
    let ours = json!({"jeffi.gatekeeper": "default", "jeffi.session": "c0000005"});
    let list = json!([
        entry(1, "/jeffi-browser-default-c0000005", ours.clone(), "running"),
        // Spoofed label, other name.
        entry(2, "/my-database", ours.clone(), "running"),
        // Similar name, no label.
        entry(3, "/jeffi-browser-default-c0000006", json!({}), "running"),
        // Our name, another instance.
        entry(4, "/jeffi-browser-default-c0000007", json!({"jeffi.gatekeeper": "other", "jeffi.session": "c0000007"}), "running"),
        // Label says one session, name another.
        entry(5, "/jeffi-browser-default-c0000009", json!({"jeffi.gatekeeper": "default", "jeffi.session": "c0000008"}), "running"),
        // An invalid session label.
        entry(6, "/jeffi-browser-default-../x", json!({"jeffi.gatekeeper": "default", "jeffi.session": "../x"}), "running"),
        // Exited: ours but not live.
        entry(7, "/jeffi-browser-default-c0000010", json!({"jeffi.gatekeeper": "default", "jeffi.session": "c0000010"}), "exited"),
        // A malformed id.
        json!({"Id": "../../x", "Names": ["/jeffi-browser-default-c0000011"], "Labels": {"jeffi.gatekeeper": "default", "jeffi.session": "c0000011"}, "State": "running"}),
    ]);
    let own = own_containers(&c, &list);
    assert_eq!(
        own,
        vec![
            Own { id: id(1), session: "c0000005".into(), live: true, created: 100 },
            Own { id: id(7), session: "c0000010".into(), live: false, created: 100 },
        ]
    );
    assert!(own_containers(&c, &json!({"message": "x"})).is_empty());
}

#[test]
fn mounts_are_volume_subpaths_of_the_validated_id_only() {
    // The path-safety logic on this side: an id that passed valid_session cannot express a path (no '/', '.', NUL),
    // so the two subpaths are always exactly `<id>/run` and `<id>/files` of the configured volume. Symlinks inside the
    // volume are resolved by Docker within the volume (an escape is refused); see the integration tests.
    for id in ["c0000005", "zzzzzzzz", &"9".repeat(40)] {
        let body = create_body(&cfg(), id, &utc());
        let mounts = body["HostConfig"]["Mounts"].as_array().unwrap();
        assert_eq!(mounts.len(), 2);
        for (m, sub) in mounts.iter().zip(["run", "files"]) {
            assert_eq!(m["Type"], "volume");
            assert_eq!(m["Source"], "jeffi-browser-sessions");
            assert_eq!(m["VolumeOptions"]["Subpath"], format!("{id}/{sub}"));
        }
        assert!(body["HostConfig"].get("Binds").is_none());
    }
    for evil in ["..", "../../etc", "a/b", "/etc", ".", "c0000005/..", "c0000005\0"] {
        assert!(parse(format!("start {evil} UTC en-US").as_bytes()).is_none(), "{evil}");
    }
}

#[test]
fn http_responses_plain_and_chunked() {
    let r = parse_response(b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\n\r\n{\"Id\":\"x\"}").unwrap();
    assert_eq!((r.status, r.body.as_slice()), (201, &b"{\"Id\":\"x\"}"[..]));
    let r =
        parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n[1,2\r\n2;x=y\r\n,3\r\n1\r\n]\r\n0\r\n\r\n").unwrap();
    assert_eq!(r.body, b"[1,2,3]");
    assert!(parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n").is_none());
    assert!(parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nffff\r\nab").is_none());
    assert!(parse_response(b"garbage").is_none());
    assert_eq!(query_escape("{\"label\":[\"a=b\"]}"), "%7B%22label%22%3A%5B%22a%3Db%22%5D%7D");
}

#[test]
fn replies_are_one_json_line_with_fixed_errors() {
    assert_eq!(reply(Ok(None)), "{\"ok\":true}\n");
    assert_eq!(reply(Ok(Some(vec!["c0000005".into()]))), "{\"ok\":true,\"sessions\":[\"c0000005\"]}\n");
    assert_eq!(reply(Err("too many sessions")), "{\"error\":\"too many sessions\",\"ok\":false}\n");
}

#[test]
fn resolves_swarm_containerd_pinned_digest_for_configured_image_only() {
    let configured = "registry.example.com/jeffi/browser:2";
    let old_hex = "a".repeat(64);
    let new_hex = "9".repeat(64);
    let pinned_tag = format!("{configured}@sha256:{new_hex}");
    let pinned_repo = format!("registry.example.com/jeffi/browser@sha256:{new_hex}");
    let old_repo = format!("registry.example.com/jeffi/browser@sha256:{old_hex}");

    assert_eq!(image_repo("registry.example.com:5000/org/browser:2"), "registry.example.com:5000/org/browser");
    assert_eq!(image_repo("registry.example.com:5000/org/browser"), "registry.example.com:5000/org/browser");
    assert!(is_pinned_digest_for(&pinned_tag, configured));
    assert!(is_pinned_digest_for(&pinned_repo, configured));
    assert!(!is_pinned_digest_for(&format!("registry.gitlab.com/other/browser:2@sha256:{new_hex}"), configured));
    assert!(!is_pinned_digest_for(&format!("{configured}@sha256:not64hex"), configured));
    assert!(!is_pinned_digest_for(&format!("{configured}@sha256:{}", "A".repeat(64)), configured));

    let containers = json!([
        {"Created": 100, "Image": format!("{configured}@sha256:{old_hex}"), "Labels": {}},
        // Newer own browser container is ignored so a stale session cannot shadow a fresh Swarm job task.
        {"Created": 300, "Image": format!("{configured}@sha256:{old_hex}"), "Labels": {"jeffi.gatekeeper": "default"}},
        {"Created": 200, "Image": pinned_tag, "Labels": {"com.docker.swarm.service.name": "remote-browser_browser-image"}},
    ]);
    assert_eq!(pick_pinned_from_containers(configured, &containers).as_deref(), Some(pinned_tag.as_str()));

    let images = json!([
        {"Created": 100, "RepoDigests": [old_repo]},
        {"Created": 250, "RepoDigests": ["registry.gitlab.com/other/browser@sha256:".to_owned() + &new_hex, pinned_repo.clone()]},
    ]);
    assert_eq!(pick_pinned_from_images(configured, &images).as_deref(), Some(pinned_repo.as_str()));
}

#[test]
fn network_shape_is_a_plain_ipv4_bridge_without_icc() {
    let ok =
        json!({"Driver": "bridge", "Internal": false, "EnableIPv6": false, "Options": {"com.docker.network.bridge.enable_icc": "false"}});
    assert!(network_shape_ok(&ok));
    // An --internal network, one with IPv6, one with icc on, another driver: all refused.
    let mut internal = ok.clone();
    internal["Internal"] = json!(true);
    assert!(!network_shape_ok(&internal));
    let mut v6 = ok.clone();
    v6["EnableIPv6"] = json!(true);
    assert!(!network_shape_ok(&v6));
    let mut icc = ok.clone();
    icc["Options"]["com.docker.network.bridge.enable_icc"] = json!("true");
    assert!(!network_shape_ok(&icc));
    let mut overlay = ok.clone();
    overlay["Driver"] = json!("overlay");
    assert!(!network_shape_ok(&overlay));
}

#[test]
fn only_an_image_with_the_open_network_label_is_current() {
    assert!(image_is_current(&json!({"Config": {"Labels": {"jeffi.browser.network": "open"}}})));
    assert!(!image_is_current(&json!({"Config": {"Labels": {"jeffi.image": "browser"}}})));
    assert!(!image_is_current(&json!({})));
}

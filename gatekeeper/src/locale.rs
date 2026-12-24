//! The owner's clock and language, as the server sends them with `start`: an IANA timezone name and a BCP 47 language tag.
//! They reach the container only as the environment variables TZ and BROWSER_LANG, so each is held to the exact shape
//! of a real value (no dots, no spaces, no quotes, bounded length): nothing else can get into the container's Env.

#[derive(Debug, Clone, PartialEq)]
pub struct Locale {
    pub tz: String,
    pub lang: String,
}

fn segments_ok(s: &[u8], max_segments: usize, first: fn(&[u8]) -> bool, rest: fn(u8) -> bool, sep: u8) -> bool {
    let parts: Vec<&[u8]> = s.split(|&b| b == sep).collect();
    parts.len() <= max_segments && parts.iter().all(|p| !p.is_empty() && p.iter().all(|&b| rest(b))) && first(parts[0])
}

/// `Europe/Amsterdam`, `America/Port-au-Prince`, `Etc/GMT+5`, `UTC`: 1-3 `/`-separated names of [A-Za-z0-9_+-], at most 40 bytes, starting with a letter.
pub fn valid_time_zone(s: &[u8]) -> bool {
    s.len() <= 40 && segments_ok(s, 3, |p| p[0].is_ascii_alphabetic(), |b| b.is_ascii_alphanumeric() || b"_+-".contains(&b), b'/')
}

/// `nl`, `nl-NL`, `zh-Hant-TW`: a 2-3 letter lowercase language, then up to two `-` subtags of 2-8 letters or digits, at most 20 bytes.
pub fn valid_language(s: &[u8]) -> bool {
    let subtag = |p: &[u8]| (2..=8).contains(&p.len());
    s.len() <= 20
        && segments_ok(
            s,
            3,
            |p| (2..=3).contains(&p.len()) && p.iter().all(|b| b.is_ascii_lowercase()),
            |b| b.is_ascii_alphanumeric(),
            b'-',
        )
        && s.split(|&b| b == b'-').skip(1).all(subtag)
}

impl Locale {
    pub fn parse(tz: &[u8], lang: &[u8]) -> Option<Locale> {
        if !valid_time_zone(tz) || !valid_language(lang) {
            return None;
        }
        Some(Locale { tz: String::from_utf8(tz.to_vec()).ok()?, lang: String::from_utf8(lang.to_vec()).ok()? })
    }
}

use crate::path_guard;
use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::DirEntry;
use memchr::memmem::Finder;
use regex_automata::meta::Regex as AutoRegex;
use regex_automata::util::syntax;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub struct CancelRegistry {
    active: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

pub struct CancelGuard {
    registry: CancelRegistry,
    id: String,
    flag: Arc<AtomicBool>,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.active.lock() {
            if map
                .get(&self.id)
                .is_some_and(|cur| Arc::ptr_eq(cur, &self.flag))
            {
                map.remove(&self.id);
            }
        }
    }
}

impl CancelRegistry {
    pub fn register(
        &self,
        cancel_id: Option<&str>,
    ) -> (Option<Arc<AtomicBool>>, Option<CancelGuard>) {
        let Some(raw) = cancel_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return (None, None);
        };
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.active.lock() {
            map.insert(raw.to_string(), Arc::clone(&flag));
        }
        let guard = CancelGuard {
            registry: self.clone(),
            id: raw.to_string(),
            flag: Arc::clone(&flag),
        };
        (Some(flag), Some(guard))
    }

    pub fn cancel(&self, cancel_id: &str) -> bool {
        let key = cancel_id.trim();
        if key.is_empty() {
            return false;
        }
        self.active
            .lock()
            .ok()
            .and_then(|m| m.get(key).cloned())
            .is_some_and(|flag| {
                flag.store(true, Ordering::SeqCst);
                true
            })
    }

    pub fn cancel_all(&self) {
        if let Ok(map) = self.active.lock() {
            for flag in map.values() {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcCancelParams {
    pub cancel_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcCancelResult {
    pub cancelled: bool,
    pub cancel_id: String,
}

pub fn rpc_cancel(registry: &CancelRegistry, params: RpcCancelParams) -> RpcCancelResult {
    let key = params.cancel_id.trim().to_string();
    RpcCancelResult {
        cancelled: registry.cancel(&key),
        cancel_id: key,
    }
}

pub(super) enum PatternMatcher {
    LiteralExact {
        needle: Vec<u8>,
        finder: Box<Finder<'static>>,
    },
    LiteralAsciiCase {
        ac: AhoCorasick,
    },
    Regex(AutoRegex),
}

impl PatternMatcher {
    pub(super) fn compile(pattern: &str, literal: bool, ignore_case: bool) -> Result<Self, String> {
        if pattern.is_empty() {
            return Err("Pattern must not be empty".to_string());
        }
        if literal && !ignore_case {
            let needle = pattern.as_bytes().to_vec();
            let finder = Box::new(Finder::new(&needle).into_owned());
            return Ok(Self::LiteralExact { needle, finder });
        }
        if literal && ignore_case && pattern.is_ascii() {
            let ac = AhoCorasickBuilder::new()
                .ascii_case_insensitive(true)
                .build([pattern.as_bytes()])
                .map_err(|e| format!("Invalid literal pattern: {}", e))?;
            return Ok(Self::LiteralAsciiCase { ac });
        }
        let effective = if literal {
            escape_regex_literal(pattern)
        } else {
            pattern.to_string()
        };
        let regex = AutoRegex::builder()
            .syntax(
                syntax::Config::new()
                    .case_insensitive(ignore_case)
                    .multi_line(true)
                    .crlf(true),
            )
            .build(&effective)
            .map_err(|e| format!("Invalid regex pattern '{}': {}", pattern, e))?;
        Ok(Self::Regex(regex))
    }

    pub(super) fn prefilter_file(&self, bytes: &[u8]) -> bool {
        match self {
            Self::LiteralExact { finder, needle } => {
                !needle.is_empty() && finder.find(bytes).is_some()
            }
            Self::LiteralAsciiCase { ac } => ac.is_match(bytes),
            Self::Regex(re) => re.is_match(bytes),
        }
    }

    pub(super) fn matches_line(&self, line: &[u8]) -> bool {
        match self {
            Self::LiteralExact { finder, .. } => finder.find(line).is_some(),
            Self::LiteralAsciiCase { ac } => ac.is_match(line),
            Self::Regex(re) => re.is_match(line),
        }
    }
}

fn escape_regex_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for ch in raw.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn canonicalize_policy_segments(value: &str) -> Vec<String> {
    let mut norm = value.replace('\\', "/").to_lowercase();
    let b = norm.as_bytes();
    if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && (b[2] == b'/' || b.len() == 2)
    {
        norm = format!("{}:{}", b[1] as char, &norm[2..]);
    }
    let mut stack: Vec<String> = Vec::new();
    for raw in norm.split('/') {
        if raw.is_empty() {
            continue;
        }
        let mut s = raw;
        let sb = s.as_bytes();
        if sb.len() >= 2 && sb[0].is_ascii_alphabetic() && sb[1] == b':' {
            s = &s[2..];
        }
        if let Some(colon) = s.find(':') {
            s = &s[..colon];
        }
        let trimmed = s.trim_end_matches(' ');
        if trimmed.is_empty() || trimmed == "." {
            continue;
        }
        if trimmed == ".." {
            if matches!(stack.last(), Some(last) if last != "..") {
                stack.pop();
            } else {
                stack.push("..".to_string());
            }
            continue;
        }
        let part = trimmed.trim_end_matches('.');
        if !part.is_empty() {
            stack.push(part.to_string());
        }
    }
    stack
}

fn is_env_template_segment(part: &str) -> bool {
    matches!(part, ".env.example" | ".env.sample" | ".env.template")
        || part.ends_with(".env.example")
        || part.ends_with(".env.sample")
        || part.ends_with(".env.template")
}

pub(super) fn matches_excluded_path(rel_path: &str, patterns: &[String]) -> bool {
    if patterns.is_empty() {
        return false;
    }
    if rel_path.contains('\0') {
        return true;
    }
    let parts = canonicalize_policy_segments(rel_path);
    if parts.is_empty() {
        return false;
    }
    let normalized = parts.join("/");
    patterns.iter().any(|raw| {
        let p = raw.replace('\\', "/").to_lowercase();
        let p = p.strip_prefix("./").unwrap_or(&p);
        if let Some(ext_body) = p.strip_prefix("*.") {
            let ext = format!(".{}", ext_body);
            return parts
                .iter()
                .any(|seg| seg != "." && seg != ".." && seg.ends_with(&ext));
        }
        let lit_parts = canonicalize_policy_segments(p);
        if lit_parts.is_empty() {
            return false;
        }
        let lit = lit_parts.join("/");
        if lit == ".env" {
            return parts.iter().any(|seg| {
                (seg == ".env" || seg.starts_with(".env.")) && !is_env_template_segment(seg)
            });
        }
        if lit.contains('/') {
            return normalized == lit
                || normalized.starts_with(&format!("{}/", lit))
                || normalized.contains(&format!("/{}/", lit))
                || normalized.ends_with(&format!("/{}", lit));
        }
        parts.iter().any(|seg| seg == &lit)
    })
}

pub(super) fn normalize_glob_pattern(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let (neg, mut body) = if let Some(rest) = trimmed.strip_prefix('!') {
        ("!", rest)
    } else {
        ("", trimmed)
    };
    while let Some(next) = body.strip_prefix("./") {
        body = next;
    }
    Some(format!("{}{}", neg, body))
}

pub(super) fn build_overrides(
    root_dir: &Path,
    glob_opt: Option<&str>,
) -> Result<Option<ignore::overrides::Override>, String> {
    let Some(glob) = glob_opt else {
        return Ok(None);
    };
    if glob.contains('\0') || glob.contains('\n') || glob.contains('\r') {
        return Err("Invalid glob pattern".to_string());
    }
    let mut builder = OverrideBuilder::new(root_dir);
    builder
        .add(glob)
        .map_err(|e| format!("Invalid glob pattern '{}': {}", glob, e))?;
    builder
        .build()
        .map(Some)
        .map_err(|e| format!("Failed to compile glob '{}': {}", glob, e))
}

pub(super) fn should_skip_walk_entry(
    entry: &DirEntry,
    canon_root: &Path,
    excludes: &[String],
) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    if entry.file_name() == ".git" {
        return true;
    }
    let is_reparse = entry.path_is_symlink()
        || fs::symlink_metadata(entry.path())
            .ok()
            .is_some_and(|m| path_guard::is_symlink_or_reparse(&m));
    if is_reparse {
        match path_guard::canonical_path(entry.path()) {
            Ok(canon) if path_guard::is_within_root(canon_root, &canon) => {}
            _ => return true,
        }
    }
    if !excludes.is_empty() {
        if let Some(rel_buf) = path_guard::relative_path_within_root(canon_root, entry.path()) {
            let rel = path_guard::normalize_rel_slashes(&rel_buf);
            if !rel.is_empty() && matches_excluded_path(&rel, excludes) {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Command,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use std::path::Path;

#[cfg(target_os = "windows")]
use std::{env, os::windows::process::CommandExt};

use super::providers::{disconnected, ProviderUsage, UsageWindow};
use std::sync::RwLock;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;
const LS_SERVICE: &str = "exa.language_server_pb.LanguageServerService";

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct AntigravityInstanceInfo {
    pub slot_id: String,
    pub email: Option<String>,
    pub state_root: PathBuf,
}

static DISCOVERED_INSTANCES: RwLock<Vec<AntigravityInstanceInfo>> = RwLock::new(Vec::new());

/// Account folder → the Antigravity process that owns its window, from the last scan.
static WINDOW_OWNERS: std::sync::Mutex<Option<HashMap<PathBuf, u32>>> = std::sync::Mutex::new(None);

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn remember_window_owner(root: &Path, pid: u32) {
    if let Ok(mut guard) = WINDOW_OWNERS.lock() {
        guard.get_or_insert_with(HashMap::new).insert(root.to_path_buf(), pid);
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn window_owner_for(slot_id: &str) -> Option<u32> {
    let root = get_antigravity_instances().into_iter().find(|instance| instance.slot_id == slot_id)?.state_root;
    WINDOW_OWNERS.lock().ok()?.as_ref()?.get(&root).copied()
}

/// Brings the Antigravity window of this account to the front, for "use this
/// account now". False when its window is not open or Windows refuses.
#[tauri::command]
pub fn focus_antigravity_window(slot_id: String) -> bool {
    #[cfg(target_os = "windows")]
    {
        let Some(pid) = window_owner_for(&slot_id) else { return false };
        focus_window_of(pid)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = slot_id;
        false
    }
}

#[cfg(target_os = "windows")]
fn focus_window_of(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, GW_OWNER,
        SW_RESTORE,
    };

    struct Search {
        pid: u32,
        found: HWND,
    }

    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> i32 {
        // SAFETY: data is the &mut Search passed to EnumWindows below, alive for the whole call.
        let search = unsafe { &mut *(data as *mut Search) };
        let mut owner = 0u32;
        // SAFETY: hwnd comes from EnumWindows; the out pointer is a live u32.
        unsafe { GetWindowThreadProcessId(hwnd, &mut owner) };
        // SAFETY: plain queries on a window handle EnumWindows gave us.
        let top_level = unsafe { IsWindowVisible(hwnd) != 0 && GetWindow(hwnd, GW_OWNER).is_null() };
        if owner == search.pid && top_level {
            search.found = hwnd;
            return 0;
        }
        1
    }

    let mut search = Search { pid, found: std::ptr::null_mut() };
    // SAFETY: visit only reads the handle and writes into `search`, which outlives the call.
    unsafe { EnumWindows(Some(visit), &mut search as *mut Search as LPARAM) };
    if search.found.is_null() {
        return false;
    }
    // SAFETY: the handle was just found visible; a stale handle only makes the calls fail.
    unsafe {
        if IsIconic(search.found) != 0 {
            ShowWindow(search.found, SW_RESTORE);
        }
        SetForegroundWindow(search.found) != 0
    }
}

pub fn detect_profile_slot(root: Option<&PathBuf>) -> (String, String) {
    let Some(r) = root else {
        return ("antigravity".into(), "Principal".into());
    };
    let s = r.to_string_lossy();

    // Look for Conta{N} or Account{N} with optional space or hyphen
    if let Ok(re) = Regex::new(r#"(?i)(?:conta|account)[-_ ]?(\d+)"#) {
        if let Some(cap) = re.captures(&s) {
            if let Some(num_str) = cap.get(1) {
                if let Ok(num) = num_str.as_str().parse::<u32>() {
                    return (format!("antigravity-{}", num), format!("Conta {}", num));
                }
            }
        }
    }

    if let Some(home) = dirs::home_dir() {
        if r.starts_with(&home) {
            return ("antigravity".into(), "Principal".into());
        }
    }

    ("antigravity".into(), "Principal".into())
}


pub fn format_antigravity_name(slot_id: &str, has_multiple: bool) -> String {
    if !has_multiple {
        return "Antigravity".to_string();
    }
    match slot_id {
        "antigravity" => "Antigravity · Conta 1 (Principal)".to_string(),
        "antigravity-openbot" => "Antigravity · OpenBot".to_string(),
        other if other.starts_with("antigravity-openbot") => {
            format!("Antigravity · OpenBot {}", &other["antigravity-openbot".len()..])
        }
        other => {
            if let Some(num) = other.strip_prefix("antigravity-") {
                format!("Antigravity · Conta {num}")
            } else {
                format!("Antigravity · {other}")
            }
        }
    }
}

fn slot_numeric_order(id: &str) -> u32 {
    if id == "antigravity" {
        return 1;
    }
    if let Some(rest) = id.strip_prefix("antigravity-openbot") {
        return 500 + rest.parse::<u32>().unwrap_or(1);
    }
    if let Some(num_str) = id.strip_prefix("antigravity-") {
        if let Ok(n) = num_str.parse::<u32>() {
            return n;
        }
    }
    999
}

/// The email Antigravity itself reported for this account earlier in this run.
/// AI Dock never reads the account's credential files to find it.
fn known_email(slot_id: &str) -> Option<String> {
    DISCOVERED_INSTANCES
        .read()
        .ok()?
        .iter()
        .find(|item| item.slot_id == slot_id)
        .and_then(|item| item.email.clone())
}

pub fn get_antigravity_instances() -> Vec<AntigravityInstanceInfo> {
    let mut all_instances = Vec::new();
    let mut seen_slots = std::collections::HashSet::new();

    // 1. Primary instance candidate
    if let Some(home) = dirs::home_dir() {
        let root = home.join(".gemini").join("antigravity");
        if root.is_dir() {
            let email = known_email("antigravity").or_else(|| read_account_pin(&root));
            seen_slots.insert("antigravity".to_string());
            all_instances.push(AntigravityInstanceInfo {
                slot_id: "antigravity".into(),
                email,
                state_root: root,
            });
        }
    }

    // 2. Secondary profile candidates 2..=16
    for i in 2..=16 {
        let mut candidates = Vec::new();
        #[cfg(target_os = "windows")]
        {
            // All accounts in one folder: `D:\Antigravity\Conta2`, `D:\Antigravity\Conta3`...
            candidates.push(PathBuf::from(format!(r"D:\Antigravity\Conta{i}")));
            candidates.push(PathBuf::from(format!(r"C:\Antigravity\Conta{i}")));
            candidates.push(PathBuf::from(format!(r"D:\Antigravity-Conta{i}\.gemini\antigravity")));
            candidates.push(PathBuf::from(format!(r"C:\Antigravity-Conta{i}\.gemini\antigravity")));
            candidates.push(PathBuf::from(format!(r"D:\Antigravity-Account{i}\.gemini\antigravity")));
            candidates.push(PathBuf::from(format!(r"C:\Antigravity-Account{i}\.gemini\antigravity")));
            candidates.push(PathBuf::from(format!(r"D:\Antigravity-Conta{i}")));
            candidates.push(PathBuf::from(format!(r"C:\Antigravity-Conta{i}")));
        }
        if let Some(ref home) = dirs::home_dir() {
            candidates.push(home.join("Antigravity").join(format!("Conta{i}")));
            candidates.push(home.join(format!("Antigravity-Conta{i}")).join(".gemini").join("antigravity"));
            candidates.push(home.join(format!("Antigravity-Account{i}")).join(".gemini").join("antigravity"));
            candidates.push(home.join(format!(".antigravity-conta{i}")).join(".gemini").join("antigravity"));
            candidates.push(home.join(format!(".antigravity-account{i}")).join(".gemini").join("antigravity"));
            candidates.push(home.join(format!("Antigravity-Conta{i}")));
            candidates.push(home.join(format!("Antigravity-Account{i}")));
        }
        for cand in candidates {
            if cand.is_dir() {
                let actual_root = if cand.join(".gemini").join("antigravity").is_dir() {
                    cand.join(".gemini").join("antigravity")
                } else {
                    cand
                };
                let slot_id = format!("antigravity-{i}");
                if seen_slots.insert(slot_id.clone()) {
                    // A closed account is still known by the email its launcher bound it to.
                    let email = known_email(&slot_id).or_else(|| read_account_pin(&actual_root));
                    all_instances.push(AntigravityInstanceInfo {
                        slot_id,
                        email,
                        state_root: actual_root,
                    });
                }
                break;
            }
        }
    }

    // 3. Merge running instances from DISCOVERED_INSTANCES (e.g. ad-hoc paths)
    if let Ok(cached) = DISCOVERED_INSTANCES.read() {
        for item in cached.iter() {
            if seen_slots.insert(item.slot_id.clone()) {
                all_instances.push(item.clone());
            }
        }
    }

    all_instances.sort_by_key(|inst| slot_numeric_order(&inst.slot_id));
    all_instances
}

/// The slot an Antigravity window belongs to. The account folder it runs from
/// decides it: an email can move between folders (a window signed in with the
/// wrong account), so it only places windows whose folder names no account.
fn slot_for_snapshot(root: Option<&PathBuf>, email: Option<&str>, known: &[AntigravityInstanceInfo]) -> String {
    let (detected, _) = detect_profile_slot(root);
    if detected != "antigravity" {
        return detected;
    }
    let is_home_root = root.is_none_or(|r| dirs::home_dir().is_some_and(|home| r.starts_with(home.join(".gemini"))));
    if is_home_root {
        return detected;
    }
    email
        .and_then(|em| known.iter().find(|ki| ki.email.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(em))))
        .map(|ki| ki.slot_id.clone())
        .unwrap_or(detected)
}

/// File the account launcher writes in each account folder, holding only the
/// email that account is bound to. It is not a credential.
const ACCOUNT_PIN_FILE: &str = ".conta_vinculada";

/// The account folder holds the pin; `state_root` is that folder, or its
/// `.gemini` or `.gemini/antigravity` subfolder.
fn read_account_pin(state_root: &Path) -> Option<String> {
    state_root
        .ancestors()
        .take(3)
        .find_map(|dir| std::fs::read_to_string(dir.join(ACCOUNT_PIN_FILE)).ok())
        .map(|text| text.trim().to_lowercase())
        .filter(|email| email.contains('@') && !email.contains(char::is_whitespace))
}

/// Slot id to the email its launcher bound it to. The dock compares it with the
/// email Antigravity reports, to warn when a window opened with another account.
#[tauri::command]
pub fn get_antigravity_account_pins() -> HashMap<String, String> {
    get_antigravity_instances()
        .into_iter()
        .filter(|instance| !instance.slot_id.starts_with("antigravity-openbot"))
        .filter_map(|instance| read_account_pin(&instance.state_root).map(|pin| (instance.slot_id, pin)))
        .collect()
}

/// OpenBot account folder to the dock slot it was matched to, kept for the run so
/// activity can light the right slot between quota refreshes.
static OPENBOT_SLOTS: Mutex<Option<HashMap<PathBuf, String>>> = Mutex::new(None);

/// `<config dir>/OpenBot/provider-accounts`, where OpenBot keeps one folder per account.
fn openbot_accounts_dir() -> Option<PathBuf> {
    let path = dirs::config_dir()?.join("OpenBot").join("provider-accounts");
    path.is_dir().then_some(path)
}

/// The Antigravity folder of each OpenBot account, in a stable order.
pub(crate) fn openbot_account_roots() -> Vec<PathBuf> {
    let Some(dir) = openbot_accounts_dir() else { return vec![] };
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut roots: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path().join("antigravity-acp"))
        .filter(|path| path.is_dir())
        .collect();
    roots.sort();
    roots
}

/// Which Antigravity slot each account was shown in, by a SHA-256 fingerprint of
/// its e-mail. The e-mail itself is never written; the fingerprint only lets a later
/// run tell that an OpenBot server belongs to an account the dock already shows.
fn fingerprints_path() -> Option<PathBuf> {
    Some(dirs::config_dir()?.join("app.aidock.desktop").join("antigravity-accounts.json"))
}

fn email_fingerprint(email: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(email.trim().to_lowercase().as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Slot id to fingerprint.
fn saved_fingerprints() -> HashMap<String, String> {
    fingerprints_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn slot_for_fingerprint(saved: &HashMap<String, String>, fingerprint: &str) -> Option<String> {
    let mut slots: Vec<&String> = saved
        .iter()
        .filter(|(_, saved)| saved.as_str() == fingerprint)
        .map(|(slot, _)| slot)
        .collect();
    // An Antigravity window wins over an earlier OpenBot-only slot for the same account.
    slots.sort_by_key(|slot| slot_numeric_order(slot));
    slots.first().map(|slot| (*slot).clone())
}

/// Merges this run's slot e-mails into the saved fingerprints. Written only on change.
fn save_fingerprints(instances: &[AntigravityInstanceInfo]) {
    let Some(path) = fingerprints_path() else { return };
    let mut saved = saved_fingerprints();
    let before = saved.clone();
    for instance in instances {
        if let Some(email) = instance.email.as_deref().filter(|email| !email.trim().is_empty()) {
            saved.insert(instance.slot_id.clone(), email_fingerprint(email));
        }
    }
    if saved == before {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(&saved) {
        let _ = std::fs::write(path, text);
    }
}

/// `~/.gemini/antigravity-acp`: the folder OpenBot's long-running Antigravity
/// server writes to (it starts with `--gemini-dir=~/.gemini --app-data-dir=antigravity-acp`).
fn shared_acp_root() -> Option<PathBuf> {
    let path = dirs::home_dir()?.join(".gemini").join("antigravity-acp");
    path.is_dir().then_some(path)
}

/// Every folder an OpenBot server may log to: the shared one first, then each account's.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn openbot_log_roots() -> Vec<PathBuf> {
    shared_acp_root().into_iter().chain(openbot_account_roots()).collect()
}

/// Slot for an OpenBot account no Antigravity window shows: `antigravity-openbot`,
/// then `antigravity-openbot2`, by folder order.
fn openbot_slot_id(root: &Path) -> String {
    let index = openbot_account_roots().iter().position(|item| item == root).unwrap_or(0);
    openbot_slot_for_index(index)
}

fn openbot_slot_for_index(index: usize) -> String {
    if index == 0 {
        "antigravity-openbot".into()
    } else {
        format!("antigravity-openbot{}", index + 1)
    }
}

/// `openbot-slots.json` in the dock's config folder: OpenBot folder → slot, so an
/// account whose server is stopped is still known in the next run. Paths only.
fn openbot_slots_path() -> Option<PathBuf> {
    Some(dirs::config_dir()?.join("app.aidock.desktop").join("openbot-slots.json"))
}

fn load_openbot_slots(map: &mut Option<HashMap<PathBuf, String>>) {
    if map.is_some() {
        return;
    }
    let saved: HashMap<String, String> = openbot_slots_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    *map = Some(saved.into_iter().map(|(root, slot)| (PathBuf::from(root), slot)).collect());
}

fn remembered_openbot_slot(root: &Path) -> Option<String> {
    let mut guard = OPENBOT_SLOTS.lock().ok()?;
    load_openbot_slots(&mut guard);
    guard.as_ref()?.get(root).cloned()
}

fn remember_openbot_slot(root: &Path, slot_id: &str) {
    let Ok(mut guard) = OPENBOT_SLOTS.lock() else { return };
    load_openbot_slots(&mut guard);
    let map = guard.get_or_insert_with(HashMap::new);
    if map.get(root).map(String::as_str) == Some(slot_id) {
        return;
    }
    map.insert(root.to_path_buf(), slot_id.to_string());
    let saved: HashMap<String, &String> = map.iter().map(|(root, slot)| (root.to_string_lossy().into_owned(), slot)).collect();
    if let (Some(path), Ok(text)) = (openbot_slots_path(), serde_json::to_string_pretty(&saved)) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, text);
    }
}

/// One OpenBot bot, as the dock shows it. OpenBot is a set of bots, each with its
/// own job, model and account; they come from OpenBot's own database, read-only.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpenBotBot {
    name: String,
    /// The engine it runs on: "antigravity", "grok", ...
    provider: String,
    model: String,
    /// The dock slot of the Antigravity account it runs on, when known.
    account: Option<String>,
    /// OpenBot's folder id of that account, to group bots under their account.
    account_id: Option<String>,
    /// Its avatar color in OpenBot (0–360).
    hue: i64,
    running: bool,
    /// When the turn it is running started (ISO time), while it runs.
    since: Option<String>,
}

fn openbot_db_path() -> Option<PathBuf> {
    let path = dirs::config_dir()?.join("OpenBot").join("openbot.db");
    path.is_file().then_some(path)
}

/// Every bot in OpenBot's order, with the turn it is running right now if any.
fn read_openbot_bots(db: &Path, account_slot: impl Fn(&str) -> Option<String>) -> Vec<OpenBotBot> {
    use rusqlite::{Connection, OpenFlags};
    let Ok(conn) = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) else {
        return vec![];
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(250));
    let Ok(mut stmt) = conn.prepare(
        "SELECT a.agent_json, \
           (SELECT u.started_at FROM projection_threads t \
              JOIN projection_turns u ON u.turn_id = t.active_turn_id \
             WHERE t.agent_id = a.agent_id AND u.status = 'running' \
             ORDER BY u.started_at DESC LIMIT 1) \
         FROM projection_agents a ORDER BY a.sort_order",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))) else {
        return vec![];
    };
    rows.flatten()
        .filter_map(|(json, started)| {
            let agent: Value = serde_json::from_str(&json).ok()?;
            let name = agent["name"].as_str()?.trim().to_string();
            Some(OpenBotBot {
                name,
                provider: agent["provider"].as_str().unwrap_or_default().to_string(),
                model: agent["model"].as_str().unwrap_or_default().to_string(),
                account: agent["providerAccountId"].as_str().and_then(&account_slot),
                account_id: agent["providerAccountId"].as_str().map(str::to_string),
                hue: agent["avatarHue"].as_i64().unwrap_or(250),
                running: started.is_some(),
                since: started,
            })
        })
        .collect()
}

/// What OpenBot holds, for its one summary in the dock: the slots its Antigravity
/// accounts were matched to (OpenBot-only slots and app windows of the same
/// account) and the other AIs it has installed, by runtime folder name only.
#[derive(serde::Serialize, Debug, Default, PartialEq)]
pub struct OpenBotOverview {
    slots: Vec<String>,
    runtimes: Vec<String>,
    /// Every Antigravity account folder OpenBot has (the shared one first), with
    /// its dock slot when known. A stopped account the dock never saw has none.
    accounts: Vec<OpenBotAccount>,
    bots: Vec<OpenBotBot>,
}

/// One account folder of OpenBot: its folder id (none for the shared folder)
/// and the dock slot it was matched to.
#[derive(serde::Serialize, Debug, Default, PartialEq)]
pub struct OpenBotAccount {
    id: Option<String>,
    slot: Option<String>,
}

/// Runtime folder names worth showing: not hidden, not the JS engine OpenBot
/// ships, not Antigravity (its accounts are listed apart).
fn openbot_runtime_names(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut names: Vec<String> = names
        .into_iter()
        .filter(|name| !name.starts_with('.') && name != "bun" && name != "antigravity")
        .collect();
    names.sort();
    names.dedup();
    names
}

#[tauri::command]
pub fn get_openbot_overview() -> OpenBotOverview {
    let known: HashMap<PathBuf, String> = OPENBOT_SLOTS
        .lock()
        .ok()
        .map(|mut guard| {
            load_openbot_slots(&mut guard);
            guard.clone().unwrap_or_default()
        })
        .unwrap_or_default();
    let mut slots: Vec<String> = known.values().cloned().collect();
    slots.sort_by_key(|slot| slot_numeric_order(slot));
    slots.dedup();
    let runtimes = dirs::config_dir()
        .map(|dir| dir.join("OpenBot").join("provider-runtimes"))
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .map(|entries| {
            openbot_runtime_names(
                entries
                    .flatten()
                    .filter(|entry| entry.path().is_dir())
                    .filter_map(|entry| entry.file_name().to_str().map(str::to_string)),
            )
        })
        .unwrap_or_default();
    let shared = shared_acp_root();
    let accounts = openbot_log_roots()
        .into_iter()
        .map(|root| OpenBotAccount {
            id: if Some(&root) == shared.as_ref() {
                None
            } else {
                root.parent().and_then(|dir| dir.file_name()).map(|name| name.to_string_lossy().into_owned())
            },
            slot: known.get(&root).cloned(),
        })
        .collect();
    let accounts_dir = openbot_accounts_dir();
    let bots = openbot_db_path()
        .map(|db| {
            read_openbot_bots(&db, |account_id| {
                let root = accounts_dir.as_ref()?.join(account_id).join("antigravity-acp");
                known.get(&root).cloned()
            })
        })
        .unwrap_or_default();
    OpenBotOverview { slots, runtimes, accounts, bots }
}

/// OpenBot folders whose work belongs to this slot.
pub(crate) fn openbot_roots_for(slot_id: &str) -> Vec<PathBuf> {
    let Ok(guard) = OPENBOT_SLOTS.lock() else { return vec![] };
    let Some(map) = guard.as_ref() else { return vec![] };
    let mut roots: Vec<PathBuf> = map
        .iter()
        .filter(|(_, slot)| slot.as_str() == slot_id)
        .map(|(root, _)| root.clone())
        .collect();
    roots.sort();
    roots
}

/// OpenBot names each server's log after its process id:
/// `<account>/antigravity-acp/log/acp-server-<date>-<pid>.log`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn openbot_root_for_pid(roots: &[PathBuf], pid: u32) -> Option<PathBuf> {
    let suffix = format!("-{pid}.log");
    roots
        .iter()
        .find(|root| {
            std::fs::read_dir(root.join("log")).is_ok_and(|entries| {
                entries.flatten().any(|entry| {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    name.starts_with("acp-server-") && name.ends_with(&suffix)
                })
            })
        })
        .cloned()
}

/// OpenBot starts `antigravity.exe acp` from its own runtime folder.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_openbot_server(lower_executable: &str, lower_command: &str) -> bool {
    let runtime = lower_executable.contains("openbot") || lower_command.contains("openbot");
    runtime && lower_command.split_whitespace().any(|word| word == "acp")
}

#[derive(Default)]
struct Discovery {
    installed: bool,
    app_running: bool,
    servers: Vec<LanguageServer>,
}

type Endpoint = (String, u16, String);

/// The language server that last answered for each account, so activity can ask it without a new discovery.
static ENDPOINTS: Mutex<Option<HashMap<String, Endpoint>>> = Mutex::new(None);
/// Model id to label, with the time it was read. The list changes only when Antigravity updates.
static MODEL_LABELS: Mutex<Option<(Instant, HashMap<String, String>)>> = Mutex::new(None);
const LABELS_MAX_AGE: Duration = Duration::from_secs(10 * 60);

struct LanguageServer {
    ports: Vec<u16>,
    extension_port: Option<u16>,
    csrf_token: String,
    extension_csrf_token: String,
    state_root: Option<PathBuf>,
    /// The OpenBot account folder (`…/provider-accounts/<id>/antigravity-acp`) this
    /// server belongs to. OpenBot runs its own Antigravity server per account.
    openbot: Option<PathBuf>,
}

pub(crate) async fn usage() -> Vec<ProviderUsage> {
    let discovery = tauri::async_runtime::spawn_blocking(discover)
        .await
        .unwrap_or_default();

    let mut snapshots: Vec<Snapshot> = Vec::new();
    let mut openbot_snapshots: Vec<Snapshot> = Vec::new();
    for server in &discovery.servers {
        if let Some(snapshot) = try_language_server(server).await {
            if snapshot.openbot.is_some() {
                openbot_snapshots.push(snapshot);
                continue;
            }
            let is_duplicate = snapshots
                .iter()
                .any(|other| other.root.is_some() && other.root == snapshot.root);
            if !is_duplicate {
                snapshots.push(snapshot);
            }
        }
    }

    let known_instances = get_antigravity_instances();
    let has_multiple_profiles =
        known_instances.len() > 1 || snapshots.len() + openbot_snapshots.len() > 1;

    let mut active_by_slot: HashMap<String, (ProviderUsage, Option<String>, PathBuf)> = HashMap::new();
    let mut endpoints = HashMap::new();

    for Snapshot { mut usage, email, root, endpoint, .. } in snapshots {
        let slot_id = slot_for_snapshot(root.as_ref(), email.as_deref(), &known_instances);

        let effective_email = email.or_else(|| {
            known_instances
                .iter()
                .find(|ki| ki.slot_id == slot_id)
                .and_then(|ki| ki.email.clone())
        });

        usage.id = slot_id.clone();
        usage.email = effective_email.clone();
        usage.name = format_antigravity_name(&slot_id, has_multiple_profiles);
        endpoints.insert(slot_id.clone(), endpoint);

        if let Some(r) = root {
            active_by_slot.insert(slot_id, (usage, effective_email, r));
        }
    }

    // OpenBot servers last: an account the Antigravity app already shows keeps that
    // reading, and OpenBot only adds its folder so its work lights the same slot.
    for Snapshot { mut usage, email, endpoint, openbot, .. } in openbot_snapshots {
        let Some(openbot_root) = openbot else { continue };
        let known = email.as_ref().and_then(|em| {
            known_instances
                .iter()
                .find(|ki| ki.email.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(em)))
        });
        let live_slot = email.as_ref().and_then(|em| {
            active_by_slot
                .iter()
                .find(|(_, (_, live_email, _))| live_email.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(em)))
                .map(|(slot, _)| slot.clone())
        });
        // An account seen in an earlier run is matched by its saved fingerprint, so
        // OpenBot lands on the right slot even while the Antigravity app's server is down.
        let saved_slot = email
            .as_deref()
            .and_then(|em| slot_for_fingerprint(&saved_fingerprints(), &email_fingerprint(em)));
        let mut slot_id = known
            .map(|ki| ki.slot_id.clone())
            .or(live_slot)
            .or(saved_slot)
            .or_else(|| remembered_openbot_slot(&openbot_root))
            .unwrap_or_else(|| openbot_slot_id(&openbot_root));
        // Two accounts never share a slot: a slot an older run gave to this folder may
        // now hold another account (a new OpenBot folder took its place in the order).
        // The second one used to be dropped; it gets the next free OpenBot slot instead.
        let taken_by_other = active_by_slot.get(&slot_id).is_some_and(|(_, other, _)| match (other, &email) {
            (Some(other), Some(mine)) => !other.eq_ignore_ascii_case(mine),
            _ => false,
        });
        if taken_by_other {
            slot_id = (0..)
                .map(openbot_slot_for_index)
                .find(|slot| !active_by_slot.contains_key(slot) && !known_instances.iter().any(|ki| &ki.slot_id == slot))
                .expect("an unbounded range always has a free slot");
        }
        remember_openbot_slot(&openbot_root, &slot_id);
        if active_by_slot.contains_key(&slot_id) {
            continue;
        }
        let state_root = known_instances
            .iter()
            .find(|ki| ki.slot_id == slot_id)
            .map(|ki| ki.state_root.clone())
            .unwrap_or(openbot_root);
        usage.id = slot_id.clone();
        usage.email = email.clone();
        usage.name = format_antigravity_name(&slot_id, has_multiple_profiles);
        endpoints.insert(slot_id.clone(), endpoint);
        active_by_slot.insert(slot_id, (usage, email, state_root));
    }

    remember_endpoints(endpoints);

    if active_by_slot.is_empty() && known_instances.is_empty() {
        if discovery.app_running {
            return vec![disconnected(
                "antigravity",
                "Antigravity",
                "Antigravity foi detectado e está aberto, mas esta sessão não expôs uma quota local legível. Clique em Atualizar depois que a tela principal terminar de carregar.",
            )];
        }

        if discovery.installed {
            return vec![disconnected(
                "antigravity",
                "Antigravity",
                "Antigravity foi encontrado neste PC. Abra o Antigravity, aguarde alguns segundos e clique em Atualizar.",
            )];
        }

        return vec![disconnected(
            "antigravity",
            "Antigravity",
            missing_install_message(),
        )];
    }

    let mut usages = Vec::new();
    let mut updated_instances = Vec::new();
    let mut processed_slots = std::collections::HashSet::new();

    // 1. Build usages from known instances on disk
    for info in &known_instances {
        processed_slots.insert(info.slot_id.clone());
        if let Some((active_usage, live_email, live_root)) = active_by_slot.remove(&info.slot_id) {
            updated_instances.push(AntigravityInstanceInfo {
                slot_id: info.slot_id.clone(),
                email: live_email.or_else(|| info.email.clone()),
                state_root: live_root,
            });
            usages.push(active_usage);
        } else {
            // Instance configured on disk but not currently running
            let email = info.email.clone();
            let name = format_antigravity_name(&info.slot_id, has_multiple_profiles);
            updated_instances.push(AntigravityInstanceInfo {
                slot_id: info.slot_id.clone(),
                email: email.clone(),
                state_root: info.state_root.clone(),
            });
            usages.push(ProviderUsage {
                id: info.slot_id.clone(),
                name,
                connected: false,
                plan: None,
                email,
                windows: vec![],
                error: Some("Antigravity fechado".into()),
            });
        }
    }

    // 2. Include any active instances not part of static candidate paths
    for (slot_id, (mut active_usage, live_email, live_root)) in active_by_slot {
        if !processed_slots.contains(&slot_id) {
            active_usage.name = format_antigravity_name(&slot_id, has_multiple_profiles);
            updated_instances.push(AntigravityInstanceInfo {
                slot_id,
                email: live_email,
                state_root: live_root,
            });
            usages.push(active_usage);
        }
    }

    usages.sort_by_key(|u| slot_numeric_order(&u.id));

    save_fingerprints(&updated_instances);
    if let Ok(mut lock) = DISCOVERED_INSTANCES.write() {
        *lock = updated_instances;
    }

    usages
}

#[cfg(target_os = "windows")]
fn missing_install_message() -> &'static str {
    "Antigravity não foi encontrado em %LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe."
}

#[cfg(target_os = "macos")]
fn missing_install_message() -> &'static str {
    "Antigravity não foi encontrado em /Applications/Antigravity.app."
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn missing_install_message() -> &'static str {
    "Antigravity não foi encontrado neste computador."
}

#[cfg(target_os = "windows")]
fn install_root() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|path| path.join("Programs").join("antigravity"))
}

#[cfg(target_os = "windows")]
fn antigravity_exe() -> Option<PathBuf> {
    let root = install_root()?;
    for name in ["Antigravity.exe", "antigravity.exe"] {
        let candidate = root.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn run_hidden(program: &str, args: &[&str]) -> Option<String> {
    let mut command = Command::new(program);
    command.args(args);
    #[cfg(target_os = "windows")]
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command.output().ok()?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn command_flag(command_line: &str, flag: &str) -> Option<String> {
    let escaped = regex::escape(flag);
    let pattern = format!(r#"(?i)(?:^|\s)--{escaped}(?:=|\s+)(?:\"([^\"]+)\"|([^\s]+))"#);
    let regex = Regex::new(&pattern).ok()?;
    let captures = regex.captures(command_line)?;
    captures
        .get(1)
        .or_else(|| captures.get(2))
        .map(|value| value.as_str().trim_matches('"').to_string())
}

#[cfg(target_os = "windows")]
fn discover() -> Discovery {
    let installed = antigravity_exe().is_some();
    let script = r#"
$installRoot = Join-Path $env:LOCALAPPDATA 'Programs\antigravity'
$all = @(Get-CimInstance Win32_Process)
$roots = @($all | Where-Object {
  $_.Name -ieq 'Antigravity.exe' -and (
    -not $_.ExecutablePath -or $_.ExecutablePath.StartsWith($installRoot, [System.StringComparison]::OrdinalIgnoreCase)
  )
})
$ids = New-Object 'System.Collections.Generic.HashSet[int]'
$frontier = @($roots | ForEach-Object { [int]$_.ProcessId })
foreach ($id in $frontier) { [void]$ids.Add($id) }
while ($frontier.Count -gt 0) {
  $next = @()
  foreach ($proc in $all) {
    if ($ids.Contains([int]$proc.ParentProcessId) -and -not $ids.Contains([int]$proc.ProcessId)) {
      [void]$ids.Add([int]$proc.ProcessId)
      $next += [int]$proc.ProcessId
    }
  }
  $frontier = $next
}
$all | Where-Object {
  $ids.Contains([int]$_.ProcessId) -or
  $_.Name -match '^(language_server|language-server|agy)' -or
  ($_.CommandLine -and $_.CommandLine -match '(?i)antigravity')
} | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress
"#;

    let Some(raw) = run_hidden(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", script],
    ) else {
        return Discovery { installed, ..Default::default() };
    };

    if raw.trim().is_empty() {
        return Discovery { installed, ..Default::default() };
    }

    let Ok(parsed) = serde_json::from_str::<Value>(raw.trim()) else {
        return Discovery { installed, ..Default::default() };
    };
    let processes = match parsed {
        Value::Array(items) => items,
        object @ Value::Object(_) => vec![object],
        _ => vec![],
    };

    // OpenBot's own `antigravity.exe acp` is not the Antigravity app.
    let app_running = processes.iter().any(|process| {
        let is_app = process
            .get("Name")
            .and_then(Value::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("Antigravity.exe"));
        let path = process.get("ExecutablePath").and_then(Value::as_str).unwrap_or_default();
        is_app && !path.to_lowercase().contains("openbot")
    });
    let openbot_roots = openbot_log_roots();

    let netstat = run_hidden("netstat.exe", &["-ano", "-p", "TCP"]).unwrap_or_default();
    let install_marker = install_root()
        .map(|path| path.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut servers = vec![];

    for process in &processes {
        let command_line = process
            .get("CommandLine")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let executable = process
            .get("ExecutablePath")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let name = process.get("Name").and_then(Value::as_str).unwrap_or_default();
        let pid = process
            .get("ProcessId")
            .and_then(Value::as_u64)
            .unwrap_or_default() as u32;
        if pid == 0 || command_line.is_empty() {
            continue;
        }

        let lower_command = command_line.to_lowercase();
        let lower_executable = executable.to_lowercase();
        let lower_name = name.to_lowercase();
        let app_data = command_flag(command_line, "app_data_dir")
            .unwrap_or_default()
            .to_lowercase();
        let ide_name = command_flag(command_line, "ide_name")
            .or_else(|| command_flag(command_line, "override_ide_name"))
            .unwrap_or_default()
            .to_lowercase();

        if is_openbot_server(&lower_executable, &lower_command) {
            // The account itself is told by the e-mail the server reports; the folder
            // only says where its conversations are written.
            let Some(account) = openbot_root_for_pid(&openbot_roots, pid).or_else(shared_acp_root) else {
                continue;
            };
            servers.push(LanguageServer {
                ports: local_ports(&netstat, pid),
                extension_port: None,
                // Its server answers on loopback without a token.
                csrf_token: String::new(),
                extension_csrf_token: String::new(),
                state_root: None,
                openbot: Some(account),
            });
            continue;
        }

        let looks_like_server = lower_name.starts_with("language_server")
            || lower_name.starts_with("language-server")
            || lower_name == "agy.exe"
            || lower_command.contains("language_server")
            || lower_command.contains("language-server");
        let belongs_to_antigravity = app_data.contains("antigravity")
            || ide_name.contains("antigravity")
            || lower_command.contains("antigravity")
            || (!install_marker.is_empty() && lower_executable.starts_with(&install_marker));

        if !looks_like_server || !belongs_to_antigravity {
            continue;
        }

        let csrf_token = command_flag(command_line, "csrf_token")
            .or_else(|| command_flag(command_line, "csrf-token"))
            .unwrap_or_default();
        let extension_csrf_token = command_flag(command_line, "extension_server_csrf_token")
            .or_else(|| command_flag(command_line, "extension-server-csrf-token"))
            .unwrap_or_else(|| csrf_token.clone());
        let extension_port = command_flag(command_line, "extension_server_port")
            .or_else(|| command_flag(command_line, "extension-server-port"))
            .and_then(|value| value.parse::<u16>().ok());

        let ports = local_ports(&netstat, pid);

        let ppid = process
            .get("ParentProcessId")
            .and_then(Value::as_u64)
            .unwrap_or_default() as u32;

        let mut current_pid = ppid;
        let mut user_data_dir = None;
        for _ in 0..10 {
            if current_pid == 0 {
                break;
            }
            if let Some(p) = processes.iter().find(|pr| pr.get("ProcessId").and_then(Value::as_u64) == Some(current_pid as u64)) {
                if let Some(cmd) = p.get("CommandLine").and_then(Value::as_str) {
                    if let Some(udd) = command_flag(cmd, "user-data-dir") {
                        user_data_dir = Some(udd);
                        break;
                    }
                }
                current_pid = p.get("ParentProcessId").and_then(Value::as_u64).unwrap_or(0) as u32;
            } else {
                break;
            }
        }

        // The topmost Antigravity.exe above the server owns the account's window.
        let mut window_owner = 0u32;
        let mut walk = ppid;
        for _ in 0..12 {
            let Some(p) = processes.iter().find(|pr| pr.get("ProcessId").and_then(Value::as_u64) == Some(walk as u64)) else {
                break;
            };
            if p.get("Name").and_then(Value::as_str).is_some_and(|name| name.eq_ignore_ascii_case("Antigravity.exe")) {
                window_owner = walk;
            }
            walk = p.get("ParentProcessId").and_then(Value::as_u64).unwrap_or(0) as u32;
            if walk == 0 {
                break;
            }
        }

        let state_root = state_root_from(user_data_dir);
        if let (Some(root), true) = (state_root.as_ref(), window_owner != 0) {
            remember_window_owner(root, window_owner);
        }
        let (csrf_token, extension_csrf_token) =
            with_daemon_token(csrf_token, extension_csrf_token, state_root.as_deref(), pid);
        servers.push(LanguageServer {
            ports,
            extension_port,
            csrf_token,
            extension_csrf_token,
            state_root,
            openbot: None,
        });
    }

    sort_default_first(&mut servers);
    Discovery {
        installed,
        app_running,
        servers,
    }
}

/// Loopback ports a process listens on, from `netstat -ano -p TCP`.
#[cfg(target_os = "windows")]
fn local_ports(netstat: &str, pid: u32) -> Vec<u16> {
    let pid = pid.to_string();
    let mut ports: Vec<u16> = netstat
        .lines()
        .filter(|line| line.contains("LISTENING"))
        .filter(|line| line.split_whitespace().last() == Some(pid.as_str()))
        .filter_map(|line| {
            let local = line.split_whitespace().nth(1)?;
            let (address, port) = local.rsplit_once(':')?;
            if matches!(address, "127.0.0.1" | "0.0.0.0" | "[::1]" | "[::]") {
                port.parse::<u16>().ok()
            } else {
                None
            }
        })
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

/// Antigravity 2.34 stopped passing the server token on the command line: the
/// server writes it, with its pid and ports, to `daemon/hub_<port>.json` in the
/// account's state folder. The token only opens that local server.
fn with_daemon_token(csrf: String, extension_csrf: String, state_root: Option<&Path>, pid: u32) -> (String, String) {
    if !csrf.is_empty() {
        return (csrf, extension_csrf);
    }
    let Some(token) = state_root.and_then(|root| daemon_token(&root.join("daemon"), pid)) else {
        return (csrf, extension_csrf);
    };
    let extension = if extension_csrf.is_empty() { token.clone() } else { extension_csrf };
    (token, extension)
}

fn daemon_token(daemon_dir: &Path, pid: u32) -> Option<String> {
    std::fs::read_dir(daemon_dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("hub_"))
        .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
        .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
        .find(|doc| doc.get("pid").and_then(Value::as_u64) == Some(pid as u64))
        .and_then(|doc| doc.get("csrfToken").and_then(Value::as_str).map(str::to_string))
        .filter(|token| !token.is_empty())
}

/// The `.gemini/antigravity` folder of the account an app instance runs with. An
/// instance started with `--user-data-dir` keeps its state next to that folder;
/// one started without it uses the home folder.
fn state_root_from(user_data_dir: Option<String>) -> Option<PathBuf> {
    user_data_dir
        .map(|udd| {
            let path = PathBuf::from(&udd);
            if let Some(parent_dir) = path.parent() {
                let cand = parent_dir.join(".gemini").join("antigravity");
                if cand.is_dir() {
                    return cand;
                }
                if parent_dir.is_dir() {
                    return parent_dir.to_path_buf();
                }
            }
            let cand = path.join(".gemini").join("antigravity");
            if cand.is_dir() {
                return cand;
            }
            path
        })
        .or_else(|| dirs::home_dir().map(|h| h.join(".gemini").join("antigravity")))
}

/// The main account (state under the home folder) comes first.
fn sort_default_first(servers: &mut [LanguageServer]) {
    servers.sort_by_key(|s| {
        let is_default = s
            .state_root
            .as_ref()
            .is_some_and(|r| dirs::home_dir().is_some_and(|h| r.starts_with(&h)));
        if is_default { 0 } else { 1 }
    });
}

#[cfg(target_os = "linux")]
fn antigravity_exe() -> Option<PathBuf> {
    let direct = PathBuf::from("/usr/bin/antigravity");
    if direct.is_file() {
        return Some(direct);
    }
    if let Some(found) = named_executable(std::path::Path::new("/opt/Antigravity")) {
        return Some(found);
    }
    dirs::home_dir().and_then(|home| named_executable(&home.join(".local")))
}

/// The installers drop the binary in a shallow directory. A full walk of
/// ~/.local would wander into unrelated caches.
#[cfg(target_os = "linux")]
fn named_executable(root: &std::path::Path) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    for name in ["antigravity", "Antigravity"] {
        let candidate = root.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        for nested in ["bin", "share", "opt"] {
            let candidate = root.join(nested).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn discover() -> Discovery {
    let installed = antigravity_exe().is_some();
    let Some(listing) = run_hidden("ps", &["-eo", "pid=,ppid=,args="]) else {
        return Discovery { installed, ..Default::default() };
    };
    let processes: Vec<(u32, u32, String)> = listing
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse::<u32>().ok()?;
            let ppid = fields.next()?.parse::<u32>().ok()?;
            let args = fields.collect::<Vec<_>>().join(" ");
            if pid == 0 || args.is_empty() {
                return None;
            }
            Some((pid, ppid, args))
        })
        .filter(|(_, _, args)| args.to_lowercase().contains("antigravity"))
        .collect();
    if processes.is_empty() {
        return Discovery { installed, ..Default::default() };
    }

    let app_running = processes.iter().any(|(_, _, args)| {
        let lower = args.to_lowercase();
        lower.contains("antigravity")
            && !lower.contains("language_server")
            && !lower.contains("language-server")
    });
    let sockets = run_hidden("ss", &["-H", "-ltnp"]).unwrap_or_default();
    let mut servers = vec![];
    for (pid, ppid, command_line) in &processes {
        let (pid, command_line) = (*pid, command_line.as_str());
        let lower_command = command_line.to_lowercase();
        let looks_like_server = lower_command.contains("language_server") || lower_command.contains("language-server");
        let belongs_to_antigravity = lower_command.contains("antigravity");
        if !looks_like_server || !belongs_to_antigravity {
            continue;
        }

        let csrf_token = command_flag(command_line, "csrf_token")
            .or_else(|| command_flag(command_line, "csrf-token"))
            .unwrap_or_default();
        let extension_csrf_token = command_flag(command_line, "extension_server_csrf_token")
            .or_else(|| command_flag(command_line, "extension-server-csrf-token"))
            .unwrap_or_else(|| csrf_token.clone());
        let extension_port = command_flag(command_line, "extension_server_port")
            .or_else(|| command_flag(command_line, "extension-server-port"))
            .and_then(|value| value.parse::<u16>().ok());
        let mut ports = listening_ports(&sockets, pid);
        ports.sort_unstable();
        ports.dedup();
        if ports.is_empty() && extension_port.is_none() {
            continue;
        }
        // The account's data folder is a flag of the app process that started this server.
        let mut parent = *ppid;
        let mut user_data_dir = None;
        for _ in 0..10 {
            let Some((_, next, args)) = processes.iter().find(|(id, _, _)| *id == parent) else { break };
            if let Some(dir) = command_flag(args, "user-data-dir") {
                user_data_dir = Some(dir);
                break;
            }
            parent = *next;
        }
        let state_root = state_root_from(user_data_dir);
        let (csrf_token, extension_csrf_token) =
            with_daemon_token(csrf_token, extension_csrf_token, state_root.as_deref(), pid);
        servers.push(LanguageServer {
            ports,
            extension_port,
            csrf_token,
            extension_csrf_token,
            state_root,
            openbot: None,
        });
    }

    sort_default_first(&mut servers);
    Discovery {
        installed,
        app_running,
        servers,
    }
}

/// `ss -ltnp` lists listeners as `127.0.0.1:port` with `pid=N` when the
/// caller can see the process. Ports on other addresses are not the local quota API.
#[cfg(target_os = "linux")]
fn listening_ports(ss_output: &str, pid: u32) -> Vec<u16> {
    let marker = format!("pid={pid}");
    ss_output
        .lines()
        .filter(|line| line.contains(&marker))
        .filter_map(|line| {
            let local = line.split_whitespace().nth(3)?;
            let (address, port) = local.rsplit_once(':')?;
            let address = address.trim_matches(|ch| ch == '[' || ch == ']');
            if matches!(address, "127.0.0.1" | "0.0.0.0" | "::1" | "::" | "*") {
                port.parse::<u16>().ok()
            } else {
                None
            }
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn discover() -> Discovery {
    let mut installed = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| home.join("Applications").join("Antigravity.app"))
        .is_some_and(|path| path.is_dir())
        || PathBuf::from("/Applications/Antigravity.app").is_dir();

    let Some(raw) = run_hidden("/bin/ps", &["-axww", "-o", "pid=,ppid=,command="]) else {
        return Discovery { installed, ..Default::default() };
    };
    let processes: Vec<(u32, u32, String)> = raw
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse::<u32>().ok()?;
            let ppid = fields.next()?.parse::<u32>().ok()?;
            let command = fields.collect::<Vec<_>>().join(" ");
            (pid != 0 && !command.is_empty()).then_some((pid, ppid, command))
        })
        .collect();

    let mut app_running = false;
    let mut servers = vec![];
    for (pid, ppid, command) in &processes {
        let (pid, command) = (*pid, command.as_str());
        let lower = command.to_lowercase();
        if lower.contains("antigravity.app") || lower.contains("/antigravity") {
            app_running = true;
        }
        let looks_like_server = lower.contains("language_server") || lower.contains("language-server");
        if !looks_like_server || !lower.contains("antigravity") {
            continue;
        }
        let csrf_token = command_flag(command, "csrf_token")
            .or_else(|| command_flag(command, "csrf-token"))
            .unwrap_or_default();
        let extension_csrf_token = command_flag(command, "extension_server_csrf_token")
            .or_else(|| command_flag(command, "extension-server-csrf-token"))
            .unwrap_or_else(|| csrf_token.clone());
        let extension_port = command_flag(command, "extension_server_port")
            .or_else(|| command_flag(command, "extension-server-port"))
            .and_then(|value| value.parse::<u16>().ok());
        let lsof = run_hidden(
            "/usr/sbin/lsof",
            &["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", &pid.to_string()],
        )
        .unwrap_or_default();
        let mut ports = Vec::new();
        for row in lsof.lines() {
            if !row.contains("(LISTEN)") {
                continue;
            }
            if let Some(port) = row.split_whitespace().find_map(|part| {
                let (address, port) = part.rsplit_once(':')?;
                if address.contains('.') || address.contains(':') {
                    port.parse::<u16>().ok()
                } else {
                    None
                }
            }) {
                ports.push(port);
            }
        }
        ports.sort_unstable();
        ports.dedup();
        if ports.is_empty() && extension_port.is_none() {
            continue;
        }
        // The account's data folder is a flag of the app process that started this server.
        let mut parent = *ppid;
        let mut user_data_dir = None;
        for _ in 0..10 {
            let Some((_, next, args)) = processes.iter().find(|(id, _, _)| *id == parent) else { break };
            if let Some(dir) = command_flag(args, "user-data-dir") {
                user_data_dir = Some(dir);
                break;
            }
            parent = *next;
        }
        let state_root = state_root_from(user_data_dir);
        let (csrf_token, extension_csrf_token) =
            with_daemon_token(csrf_token, extension_csrf_token, state_root.as_deref(), pid);
        servers.push(LanguageServer {
            ports,
            extension_port,
            csrf_token,
            extension_csrf_token,
            state_root,
            openbot: None,
        });
    }
    if app_running {
        installed = true;
    }
    sort_default_first(&mut servers);
    Discovery {
        installed,
        app_running,
        servers,
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
fn discover() -> Discovery {
    Discovery::default()
}

fn local_client() -> reqwest::Client {
    reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn metadata_body() -> Value {
    json!({
        "metadata": {
            "ideName": "antigravity",
            "extensionName": "antigravity",
            "ideVersion": "unknown",
            "locale": "en"
        }
    })
}

/// Request bodies for a method, preferred first. The quota summary is cached by
/// the language server and only the group in use goes stale, so it is asked to
/// refresh (as CodexBar does); older servers that reject the field get the plain body.
fn request_bodies(method: &str) -> Vec<Value> {
    if method == "RetrieveUserQuotaSummary" {
        let mut with_metadata = metadata_body();
        with_metadata["forceRefresh"] = json!(true);
        vec![with_metadata, json!({ "forceRefresh": true }), metadata_body()]
    } else {
        vec![metadata_body()]
    }
}

async fn ls_call(scheme: &str, port: u16, csrf: &str, method: &str) -> Option<Value> {
    let url = format!("{scheme}://127.0.0.1:{port}/{LS_SERVICE}/{method}");
    for body in request_bodies(method) {
        let mut request = local_client()
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Connect-Protocol-Version", "1")
            .json(&body);
        if !csrf.is_empty() {
            request = request.header("X-Codeium-Csrf-Token", csrf);
        }
        // A connection error means the port is wrong: no other body will help.
        let response = request.send().await.ok()?;
        if response.status().is_success() {
            return response.json::<Value>().await.ok();
        }
    }
    None
}

/// `remainingFraction` comes plain, nested under `remaining`, or as a protobuf
/// oneof `{ "case": "remainingFraction", "value": 0.6 }`.
///
/// Protobuf JSON leaves a zero out, so a used-up quota comes with its reset time
/// and no fraction at all. Skipping it made a spent account look full: a bucket
/// with a reset time and no fraction is 0.
fn remaining_fraction(bucket: &Value) -> Option<f64> {
    if let Some(value) = bucket.get("remainingFraction").and_then(Value::as_f64) {
        return Some(value);
    }
    let remaining = bucket.get("remaining");
    if let Some(remaining) = remaining {
        if let Some(value) = remaining.get("remainingFraction").and_then(Value::as_f64) {
            return Some(value);
        }
        let case = remaining.get("case").and_then(Value::as_str).unwrap_or_default();
        if case.eq_ignore_ascii_case("remainingFraction") {
            return Some(remaining.get("value").and_then(Value::as_f64).unwrap_or(0.0));
        }
    }
    let has_reset = bucket.get("resetTime").is_some() || remaining.is_some_and(|remaining| remaining.get("resetTime").is_some());
    has_reset.then_some(0.0)
}

struct Snapshot {
    usage: ProviderUsage,
    email: Option<String>,
    root: Option<PathBuf>,
    endpoint: Endpoint,
    openbot: Option<PathBuf>,
}

async fn try_language_server(server: &LanguageServer) -> Option<Snapshot> {
    let mut attempts: Vec<(&str, u16, &str)> = vec![];
    for port in &server.ports {
        attempts.push(("https", *port, &server.csrf_token));
        attempts.push(("http", *port, &server.csrf_token));
    }
    if let Some(port) = server.extension_port {
        attempts.push(("http", port, &server.extension_csrf_token));
    }

    for (scheme, port, token) in attempts {
        if let Some(document) = ls_call(scheme, port, token, "RetrieveUserQuotaSummary").await {
            let payload = document.get("response").unwrap_or(&document);
            let windows = parse_quota_summary(payload);
            if !windows.is_empty() {
                let user_status = ls_call(scheme, port, token, "GetUserStatus").await;
                if let Some(status) = &user_status {
                    remember_labels(status);
                }
                let plan = user_status.as_ref().and_then(|doc| extract_plan(doc));
                let email = user_status.as_ref().and_then(|doc| extract_email(doc));
                return Some(Snapshot {
                    usage: connected(plan, email.clone(), windows),
                    email,
                    root: server.state_root.clone(),
                    endpoint: (scheme.to_string(), port, token.to_string()),
                    openbot: server.openbot.clone(),
                });
            }
        }

        for method in ["GetUserStatus", "GetCommandModelConfigs", "GetCascadeModelConfigData"] {
            if let Some(document) = ls_call(scheme, port, token, method).await {
                let windows = parse_legacy_model_quotas(&document);
                if !windows.is_empty() {
                    let plan = extract_plan(&document);
                    let email = extract_email(&document);
                    return Some(Snapshot {
                        usage: connected(plan, email.clone(), windows),
                        email,
                        root: server.state_root.clone(),
                        endpoint: (scheme.to_string(), port, token.to_string()),
                        openbot: server.openbot.clone(),
                    });
                }
            }
        }
    }

    None
}

fn remember_endpoints(endpoints: HashMap<String, Endpoint>) {
    if let Ok(mut guard) = ENDPOINTS.lock() {
        *guard = Some(endpoints);
    }
}

/// Quota pools ("gemini", "claude-gpt", "argon") of the other conversations this
/// account's language server reports as running and recently changed. `active` is the
/// conversation the caller already named from its own files. None when the server
/// cannot be asked or names no other model.
pub(crate) async fn running_pools(slot_id: &str, active: Option<&str>) -> Option<Vec<&'static str>> {
    let (scheme, port, csrf) = ENDPOINTS.lock().ok()?.as_ref()?.get(slot_id)?.clone();
    let Some(trajectories) = ls_call(&scheme, port, &csrf, "GetAllCascadeTrajectories").await else {
        // A restarted Antigravity listens on a new port; the next quota refresh finds it.
        if let Ok(mut guard) = ENDPOINTS.lock() {
            if let Some(endpoints) = guard.as_mut() {
                endpoints.remove(slot_id);
            }
        }
        return None;
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    let running = running_models(&trajectories, active, now);
    debug_log(slot_id, active, &trajectories);
    if running.is_empty() {
        return None;
    }

    // The selected model is only needed for a conversation without a finished step.
    let cached = if running.iter().all(Option::is_some) {
        cached_labels(&running)
    } else {
        None
    };
    let (labels, selected) = match cached {
        Some(labels) => (labels, None),
        None => {
            let status = ls_call(&scheme, port, &csrf, "GetUserStatus").await?;
            (remember_labels(&status), selected_model(&status))
        }
    };

    let mut pools = vec![];
    for model in running {
        // A conversation's first turn has no finished step yet: it runs on the model picked in the UI.
        let Some(model) = model.or_else(|| selected.clone()) else { continue };
        if let Some(pool) = pool_for_model(&model, &labels) {
            if !pools.contains(&pool) {
                pools.push(pool);
            }
        }
    }
    (!pools.is_empty()).then_some(pools)
}

/// Development builds write what the language server reported, without credentials,
/// so a wrong pool can be traced. Release builds write nothing.
fn debug_log(slot_id: &str, active: Option<&str>, trajectories: &Value) {
    if !cfg!(debug_assertions) {
        return;
    }
    let Some(folder) = dirs::data_local_dir().map(|dir| dir.join("AI Dock")) else { return };
    let mut lines = vec![format!("slot={slot_id} active={active:?}")];
    if let Some(summaries) = trajectories.get("trajectorySummaries").and_then(Value::as_object) {
        for (id, summary) in summaries {
            let model = |key: &str| {
                summary
                    .pointer(&format!("/{key}/step/metadata/requestedModel/model"))
                    .or_else(|| summary.pointer(&format!("/{key}/step/metadata/generatorModel")))
                    .and_then(Value::as_str)
                    .unwrap_or("-")
                    .to_string()
            };
            lines.push(format!(
                "{id} status={} modified={} notify={} task={}",
                summary.get("status").and_then(Value::as_str).unwrap_or("-"),
                summary.get("lastModifiedTime").and_then(Value::as_str).unwrap_or("-"),
                model("latestNotifyUserStep"),
                model("latestTaskBoundaryStep"),
            ));
        }
    }
    if let Ok(guard) = MODEL_LABELS.lock() {
        if let Some((_, labels)) = guard.as_ref() {
            let mut known: Vec<_> = labels.iter().map(|(id, label)| format!("{id}={label}")).collect();
            known.sort();
            lines.push(format!("labels: {}", known.join(", ")));
        }
    }
    let _ = std::fs::create_dir_all(&folder);
    let _ = std::fs::write(folder.join(format!("antigravity-{slot_id}.log")), lines.join("\n") + "\n");
}

/// Keeps the model labels from a GetUserStatus answer, so conversation files can be
/// named from the first quota refresh on.
fn remember_labels(status: &Value) -> HashMap<String, String> {
    let labels = model_labels(status);
    if !labels.is_empty() {
        if let Ok(mut guard) = MODEL_LABELS.lock() {
            *guard = Some((Instant::now(), labels.clone()));
        }
    }
    labels
}

fn cached_labels(models: &[Option<String>]) -> Option<HashMap<String, String>> {
    let guard = MODEL_LABELS.lock().ok()?;
    let (read_at, labels) = guard.as_ref()?;
    let known = models.iter().flatten().all(|model| labels.contains_key(model));
    (read_at.elapsed() < LABELS_MAX_AGE && known).then(|| labels.clone())
}

/// A conversation still marked running but untouched for this long is stuck (for
/// example, after its quota ran out) and is not working now.
const RUNNING_MAX_IDLE_SECS: i64 = 120;

/// Model of each running conversation other than `active`, from its latest finished
/// step. None for a conversation that has no such step yet.
fn running_models(document: &Value, active: Option<&str>, now: i64) -> Vec<Option<String>> {
    let Some(summaries) = document.get("trajectorySummaries").and_then(Value::as_object) else {
        return vec![];
    };
    summaries
        .iter()
        .filter(|(id, _)| Some(id.as_str()) != active)
        .map(|(_, summary)| summary)
        .filter(|summary| summary.get("status").and_then(Value::as_str) == Some("CASCADE_RUN_STATUS_RUNNING"))
        .filter(|summary| {
            summary
                .get("lastModifiedTime")
                .and_then(Value::as_str)
                .and_then(super::costs::parse_epoch)
                .map_or(true, |modified| now - modified <= RUNNING_MAX_IDLE_SECS)
        })
        .map(|summary| {
            ["latestNotifyUserStep", "latestTaskBoundaryStep"].iter().find_map(|key| {
                let metadata = summary.get(*key)?.pointer("/step/metadata")?;
                metadata
                    .pointer("/requestedModel/model")
                    .or_else(|| metadata.get("generatorModel"))
                    .and_then(Value::as_str)
                    .filter(|model| !model.is_empty())
                    .map(str::to_string)
            })
        })
        .collect()
}

fn model_configs(document: &Value) -> Option<&Value> {
    ["/userStatus/cascadeModelConfigData", "/response/userStatus/cascadeModelConfigData", "/cascadeModelConfigData"]
        .iter()
        .find_map(|pointer| document.pointer(pointer))
}

/// Model ids are placeholders such as `MODEL_PLACEHOLDER_M26` that Antigravity renumbers,
/// so the server's own list turns them into labels.
fn model_labels(document: &Value) -> HashMap<String, String> {
    model_configs(document)
        .and_then(|data| data.get("clientModelConfigs"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|config| {
            let model = config.pointer("/modelOrAlias/model").and_then(Value::as_str)?;
            let label = config.get("label").and_then(Value::as_str)?;
            Some((model.to_string(), label.to_string()))
        })
        .collect()
}

fn selected_model(document: &Value) -> Option<String> {
    model_configs(document)?
        .pointer("/defaultOverrideModelConfig/modelOrAlias/model")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Pool of a model id seen in a conversation file, named through the labels the
/// language server reported last. None while those labels are unknown.
pub(crate) fn pool_for_known_model(model: &str) -> Option<&'static str> {
    let guard = MODEL_LABELS.lock().ok()?;
    let (_, labels) = guard.as_ref()?;
    pool_for_model(model, labels)
}

fn pool_for_model(model: &str, labels: &HashMap<String, String>) -> Option<&'static str> {
    let name = labels.get(model).map(String::as_str).unwrap_or(model).to_lowercase();
    if name.contains("argon") {
        Some("argon")
    } else if name.contains("gemini") {
        Some("gemini")
    } else if name.contains("claude") || name.contains("gpt") {
        Some("claude-gpt")
    } else {
        None
    }
}

fn connected(plan: Option<String>, email: Option<String>, windows: Vec<UsageWindow>) -> ProviderUsage {
    ProviderUsage {
        id: "antigravity".into(),
        name: "Antigravity".into(),
        connected: true,
        plan,
        email,
        windows,
        error: None,
    }
}

fn parse_quota_summary(document: &Value) -> Vec<UsageWindow> {
    let groups = document
        .get("groups")
        .or_else(|| document.pointer("/response/groups"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut windows = vec![];

    for group in groups {
        let group_name = group
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_lowercase();
        let family = if group_name.contains("argon") {
            "Argon"
        } else if group_name.contains("gemini") {
            "Gemini"
        } else if group_name.contains("claude") || group_name.contains("gpt") {
            "Claude + GPT"
        } else {
            continue;
        };

        let buckets = group
            .get("buckets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for bucket in buckets {
            if bucket.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let bucket_id = bucket
                .get("bucketId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_lowercase();
            let bucket_name = bucket
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_lowercase();
            let cadence = format!("{bucket_id} {bucket_name}");
            let (cadence_id, cadence_label) = if cadence.contains("week") {
                ("weekly", "semanal")
            } else if cadence.contains("5h")
                || cadence.contains("5-hour")
                || cadence.contains("five hour")
                || cadence.contains("session")
            {
                ("session", "5h")
            } else {
                continue;
            };

            let Some(remaining) = remaining_fraction(&bucket) else { continue };
            let reset_at = bucket
                .get("resetTime")
                .and_then(Value::as_str)
                .or_else(|| bucket.pointer("/remaining/resetTime").and_then(Value::as_str))
                .map(str::to_string);
            let prefix = if family == "Argon" {
                "argon"
            } else if family == "Gemini" {
                "gemini"
            } else {
                "claude-gpt"
            };
            upsert_window(
                &mut windows,
                UsageWindow {
                    id: format!("{prefix}-{cadence_id}"),
                    label: format!("{family} · {cadence_label}"),
                    remaining_percent: (remaining * 100.0).clamp(0.0, 100.0),
                    reset_at,
                    amount: None,
                },
            );
        }
    }

    sort_windows(&mut windows);
    windows
}

fn parse_legacy_model_quotas(document: &Value) -> Vec<UsageWindow> {
    let pointers = [
        "/userStatus/cascadeModelConfigData/clientModelConfigs",
        "/response/userStatus/cascadeModelConfigData/clientModelConfigs",
        "/cascadeModelConfigData/clientModelConfigs",
        "/response/cascadeModelConfigData/clientModelConfigs",
        "/clientModelConfigs",
        "/response/clientModelConfigs",
    ];
    let configs = pointers
        .iter()
        .find_map(|pointer| document.pointer(pointer).and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();

    let mut gemini: Option<(f64, Option<String>)> = None;
    let mut claude_gpt: Option<(f64, Option<String>)> = None;
    let mut argon: Option<(f64, Option<String>)> = None;

    for config in configs {
        let label = config
            .get("label")
            .or_else(|| config.get("modelLabel"))
            .or_else(|| config.get("modelId"))
            .or_else(|| config.get("name"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        let lower = label.to_lowercase();
        if lower.contains("image") || lower.contains("autocomplete") || lower.contains("lite") {
            continue;
        }
        let remaining = config
            .pointer("/quotaInfo/remainingFraction")
            .and_then(Value::as_f64)
            .or_else(|| config.pointer("/quota/remainingFraction").and_then(Value::as_f64))
            .or_else(|| config.get("remainingFraction").and_then(Value::as_f64))
            // Protobuf JSON leaves a zero out: a quota with a reset time and no fraction is used up.
            .or_else(|| {
                ["/quotaInfo/resetTime", "/quota/resetTime", "/resetTime"]
                    .iter()
                    .any(|pointer| config.pointer(pointer).is_some())
                    .then_some(0.0)
            });
        let Some(remaining) = remaining else { continue };
        let reset_at = config
            .pointer("/quotaInfo/resetTime")
            .and_then(Value::as_str)
            .or_else(|| config.pointer("/quota/resetTime").and_then(Value::as_str))
            .or_else(|| config.get("resetTime").and_then(Value::as_str))
            .map(str::to_string);
        let value = (remaining * 100.0).clamp(0.0, 100.0);

        let slot = if lower.contains("argon") {
            &mut argon
        } else if lower.contains("gemini") {
            &mut gemini
        } else if lower.contains("claude") || lower.contains("gpt") {
            &mut claude_gpt
        } else {
            continue;
        };

        if slot.as_ref().is_none_or(|(current, _)| value < *current) {
            *slot = Some((value, reset_at));
        }
    }

    let mut windows = vec![];
    if let Some((remaining_percent, reset_at)) = gemini {
        windows.push(UsageWindow {
            id: "gemini-session".into(),
            label: "Gemini · 5h".into(),
            remaining_percent,
            reset_at,
            amount: None,
        });
    }
    if let Some((remaining_percent, reset_at)) = claude_gpt {
        windows.push(UsageWindow {
            id: "claude-gpt-session".into(),
            label: "Claude + GPT · 5h".into(),
            remaining_percent,
            reset_at,
            amount: None,
        });
    }
    if let Some((remaining_percent, reset_at)) = argon {
        windows.push(UsageWindow {
            id: "argon-session".into(),
            label: "Argon · 5h".into(),
            remaining_percent,
            reset_at,
            amount: None,
        });
    }
    sort_windows(&mut windows);
    windows
}

fn upsert_window(windows: &mut Vec<UsageWindow>, item: UsageWindow) {
    if let Some(existing) = windows.iter_mut().find(|window| window.id == item.id) {
        if item.remaining_percent < existing.remaining_percent {
            *existing = item;
        }
    } else {
        windows.push(item);
    }
}

fn sort_windows(windows: &mut [UsageWindow]) {
    windows.sort_by_key(|item| match item.id.as_str() {
        "gemini-session" => 0,
        "gemini-weekly" => 1,
        "claude-gpt-session" => 2,
        "claude-gpt-weekly" => 3,
        "argon-session" => 4,
        "argon-weekly" => 5,
        _ => 6,
    });
}

fn extract_plan(document: &Value) -> Option<String> {
    document
        .pointer("/userStatus/userTier/name")
        .or_else(|| document.pointer("/response/userStatus/userTier/name"))
        .or_else(|| document.pointer("/userStatus/planStatus/planInfo/planName"))
        .or_else(|| document.pointer("/response/userStatus/planStatus/planInfo/planName"))
        .and_then(Value::as_str)
        .map(|value| value.trim_start_matches("Google AI ").to_string())
}

fn extract_email(document: &Value) -> Option<String> {
    document
        .pointer("/userStatus/email")
        .or_else(|| document.pointer("/response/userStatus/email"))
        .or_else(|| document.pointer("/userStatus/name"))
        .or_else(|| document.pointer("/response/userStatus/name"))
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_openbot_acp_servers_count_as_openbot() {
        let exe = r"c:\users\ana\appdata\roaming\openbot\provider-runtimes\antigravity\win32-x64\1.5.7\bin\antigravity.exe";
        assert!(is_openbot_server(exe, &format!("{exe} acp --gemini-dir=c:\\users\\ana\\.gemini")));
        assert!(!is_openbot_server(exe, &format!("{exe} --version")));
        let ide = r"c:\users\ana\appdata\local\programs\antigravity\antigravity.exe";
        assert!(!is_openbot_server(ide, &format!("{ide} acp")));
    }

    #[test]
    fn the_server_token_comes_from_the_daemon_file_of_the_same_pid() {
        let root = std::env::temp_dir().join(format!("ai-dock-daemon-{}", std::process::id()));
        let daemon = root.join("daemon");
        std::fs::create_dir_all(&daemon).unwrap();
        std::fs::write(daemon.join("hub_1.json"), r#"{"pid":11,"httpsPort":1,"httpPort":2,"csrfToken":"old"}"#).unwrap();
        std::fs::write(daemon.join("hub_3.json"), r#"{"pid":22,"httpsPort":3,"httpPort":4,"csrfToken":"live"}"#).unwrap();
        std::fs::write(daemon.join("notes.json"), r#"{"pid":22,"csrfToken":"wrong"}"#).unwrap();

        let (csrf, ext) = with_daemon_token(String::new(), String::new(), Some(&root), 22);
        assert_eq!((csrf.as_str(), ext.as_str()), ("live", "live"));
        // A token on the command line still wins.
        let (csrf, _) = with_daemon_token("flag".into(), "flag".into(), Some(&root), 22);
        assert_eq!(csrf, "flag");
        // No file for the pid: nothing is guessed.
        let (csrf, _) = with_daemon_token(String::new(), String::new(), Some(&root), 33);
        assert!(csrf.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_account_folder_decides_the_slot_even_with_a_remembered_email() {
        let known = vec![
            AntigravityInstanceInfo {
                slot_id: "antigravity-2".into(),
                email: Some("bia@example.com".into()),
                state_root: PathBuf::from(r"D:\Antigravity-Conta2\.gemini\antigravity"),
            },
            AntigravityInstanceInfo {
                slot_id: "antigravity-4".into(),
                email: Some("bia@example.com".into()),
                state_root: PathBuf::from(r"D:\Antigravity-Conta4\.gemini\antigravity"),
            },
        ];
        // Account 4's window stays in slot 4 although slot 2 once reported the same email.
        let conta4 = PathBuf::from(r"D:\Antigravity-Conta4\.gemini\antigravity");
        assert_eq!(slot_for_snapshot(Some(&conta4), Some("bia@example.com"), &known), "antigravity-4");
        // A folder that names no account still finds its slot by email.
        let other = PathBuf::from(r"E:\Perfis\Trabalho\.gemini\antigravity");
        assert_eq!(slot_for_snapshot(Some(&other), Some("BIA@example.com"), &known), "antigravity-2");
        assert_eq!(slot_for_snapshot(Some(&other), Some("ana@example.com"), &known), "antigravity");
    }

    #[test]
    fn the_account_pin_is_found_from_any_state_folder_of_the_account() {
        let account = std::env::temp_dir().join(format!("ai-dock-pin-{}", std::process::id()));
        let state = account.join(".gemini").join("antigravity");
        std::fs::create_dir_all(&state).unwrap();
        assert_eq!(read_account_pin(&state), None);

        std::fs::write(account.join(ACCOUNT_PIN_FILE), " Ana@Example.com \r\n").unwrap();
        assert_eq!(read_account_pin(&state).as_deref(), Some("ana@example.com"));
        assert_eq!(read_account_pin(&account).as_deref(), Some("ana@example.com"));

        std::fs::write(account.join(ACCOUNT_PIN_FILE), "not an email").unwrap();
        assert_eq!(read_account_pin(&state), None);
        let _ = std::fs::remove_dir_all(&account);
    }

    #[test]
    fn a_saved_fingerprint_finds_the_slot_without_keeping_the_email() {
        let fingerprint = email_fingerprint(" Ana@Example.com ");
        assert_eq!(fingerprint, email_fingerprint("ana@example.com"));
        assert_eq!(fingerprint.len(), 64);
        assert!(!fingerprint.contains("ana"));
        let saved = HashMap::from([
            ("antigravity-openbot".to_string(), fingerprint.clone()),
            ("antigravity".to_string(), fingerprint.clone()),
            ("antigravity-2".to_string(), email_fingerprint("bia@example.com")),
        ]);
        assert_eq!(slot_for_fingerprint(&saved, &fingerprint).as_deref(), Some("antigravity"));
        assert_eq!(slot_for_fingerprint(&saved, &email_fingerprint("other@example.com")), None);
    }

    #[test]
    fn openbot_accounts_get_their_own_slots_and_names() {
        assert_eq!(openbot_slot_for_index(0), "antigravity-openbot");
        assert_eq!(openbot_slot_for_index(2), "antigravity-openbot3");
        assert_eq!(format_antigravity_name("antigravity-openbot", true), "Antigravity · OpenBot");
        assert_eq!(format_antigravity_name("antigravity-openbot3", true), "Antigravity · OpenBot 3");
        assert!(slot_numeric_order("antigravity-4") < slot_numeric_order("antigravity-openbot"));
        assert!(slot_numeric_order("antigravity-openbot") < slot_numeric_order("antigravity-openbot2"));
    }

    #[test]
    fn an_openbot_server_is_tied_to_its_account_by_the_log_name() {
        let base = std::env::temp_dir().join(format!("ai-dock-openbot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let first = base.join("a1").join("antigravity-acp");
        let second = base.join("b2").join("antigravity-acp");
        std::fs::create_dir_all(first.join("log")).unwrap();
        std::fs::create_dir_all(second.join("log")).unwrap();
        std::fs::write(first.join("log").join("acp-server-20261112_180506-21360.log"), "").unwrap();
        std::fs::write(second.join("log").join("acp-server-20261112_180526-1360.log"), "").unwrap();
        let roots = vec![first.clone(), second.clone()];
        let found = openbot_root_for_pid(&roots, 1360);
        let first_found = openbot_root_for_pid(&roots, 21360);
        let missing = openbot_root_for_pid(&roots, 99);
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(found, Some(second));
        assert_eq!(first_found, Some(first));
        assert_eq!(missing, None);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn loopback_ports_match_the_whole_process_id() {
        let netstat = "  TCP    127.0.0.1:57326        0.0.0.0:0              LISTENING       1360\n\
                       \x20 TCP    127.0.0.1:57327        0.0.0.0:0              LISTENING       21360\n\
                       \x20 TCP    10.0.0.2:5000          0.0.0.0:0              LISTENING       1360\n";
        assert_eq!(local_ports(netstat, 1360), vec![57326]);
        assert_eq!(local_ports(netstat, 21360), vec![57327]);
    }

    fn trajectory(status: &str, model: Option<&str>) -> Value {
        let mut summary = json!({ "status": status, "stepCount": 4 });
        if let Some(model) = model {
            summary["latestTaskBoundaryStep"] =
                json!({ "step": { "metadata": { "requestedModel": { "model": model } } } });
        }
        summary
    }

    #[test]
    fn only_running_conversations_name_a_model() {
        let document = json!({
            "trajectorySummaries": {
                "a": trajectory("CASCADE_RUN_STATUS_RUNNING", Some("MODEL_PLACEHOLDER_M26")),
                "b": trajectory("CASCADE_RUN_STATUS_IDLE", Some("MODEL_PLACEHOLDER_M16")),
                "c": trajectory("CASCADE_RUN_STATUS_RUNNING", None)
            }
        });
        let mut models = running_models(&document, None, 0);
        models.sort();
        assert_eq!(models, vec![None, Some("MODEL_PLACEHOLDER_M26".to_string())]);
        assert!(running_models(&json!({}), None, 0).is_empty());
    }

    #[test]
    fn stuck_and_active_conversations_are_left_out() {
        let mut stuck = trajectory("CASCADE_RUN_STATUS_RUNNING", Some("MODEL_PLACEHOLDER_M417"));
        stuck["lastModifiedTime"] = json!("2026-10-22T10:00:00Z");
        let mut fresh = trajectory("CASCADE_RUN_STATUS_RUNNING", Some("MODEL_PLACEHOLDER_M26"));
        fresh["lastModifiedTime"] = json!("2026-10-22T11:59:30.250Z");
        let active = trajectory("CASCADE_RUN_STATUS_RUNNING", Some("MODEL_PLACEHOLDER_M16"));
        let document = json!({ "trajectorySummaries": { "stuck": stuck, "fresh": fresh, "active": active } });
        let noon = super::super::costs::parse_epoch("2026-10-22T12:00:00Z").unwrap();
        assert_eq!(
            running_models(&document, Some("active"), noon),
            vec![Some("MODEL_PLACEHOLDER_M26".to_string())]
        );
    }

    #[test]
    fn the_notify_step_and_generator_model_also_name_the_model() {
        let document = json!({
            "trajectorySummaries": {
                "a": {
                    "status": "CASCADE_RUN_STATUS_RUNNING",
                    "latestNotifyUserStep": { "step": { "metadata": { "generatorModel": "MODEL_PLACEHOLDER_M71" } } },
                    "latestTaskBoundaryStep": { "step": { "metadata": { "requestedModel": { "model": "MODEL_PLACEHOLDER_M16" } } } }
                }
            }
        });
        assert_eq!(running_models(&document, None, 0), vec![Some("MODEL_PLACEHOLDER_M71".to_string())]);
    }

    #[test]
    fn placeholder_ids_map_to_pools_through_the_server_labels() {
        let status = json!({
            "userStatus": {
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        { "label": "Gemini 3.1 Pro (High)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M16" } },
                        { "label": "Claude Sonnet 4.6 (Thinking)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M35" } },
                        { "label": "GPT-OSS 120B (Medium)", "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M40" } }
                    ],
                    "defaultOverrideModelConfig": { "modelOrAlias": { "model": "MODEL_PLACEHOLDER_M35" } }
                }
            }
        });
        let labels = model_labels(&status);
        assert_eq!(pool_for_model("MODEL_PLACEHOLDER_M16", &labels), Some("gemini"));
        assert_eq!(pool_for_model("MODEL_PLACEHOLDER_M35", &labels), Some("claude-gpt"));
        assert_eq!(pool_for_model("MODEL_PLACEHOLDER_M40", &labels), Some("claude-gpt"));
        assert_eq!(pool_for_model("MODEL_PLACEHOLDER_M99", &labels), None);
        assert_eq!(pool_for_model("gemini-3.6-flash", &labels), Some("gemini"));
        assert_eq!(pool_for_model("argon-high", &labels), Some("argon"));
        assert_eq!(selected_model(&status).as_deref(), Some("MODEL_PLACEHOLDER_M35"));
    }

    fn by_id<'a>(windows: &'a [UsageWindow], id: &str) -> &'a UsageWindow {
        windows
            .iter()
            .find(|window| window.id == id)
            .unwrap_or_else(|| panic!("missing usage window {id}"))
    }

    fn assert_percent(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-9,
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn parses_grouped_session_and_weekly_windows() {
        let document = json!({
            "groups": [
                {
                    "displayName": "Gemini",
                    "buckets": [
                        {
                            "bucketId": "session",
                            "displayName": "5-hour",
                            "remainingFraction": 0.75,
                            "resetTime": "2026-09-23T12:00:00Z"
                        },
                        {
                            "bucketId": "weekly",
                            "displayName": "week",
                            "remaining": {
                                "remainingFraction": 0.40,
                                "resetTime": "2026-09-29T12:00:00Z"
                            }
                        },
                        {
                            "bucketId": "disabled-weekly",
                            "displayName": "week",
                            "remainingFraction": 0.05,
                            "disabled": true
                        }
                    ]
                },
                {
                    "displayName": "Claude + GPT",
                    "buckets": [
                        {
                            "bucketId": "session",
                            "displayName": "session",
                            "remainingFraction": 0.55
                        },
                        {
                            "bucketId": "weekly",
                            "displayName": "weekly",
                            "remainingFraction": 0.20
                        }
                    ]
                },
                {
                    "displayName": "Gemini 4 Argon",
                    "buckets": [
                        {
                            "bucketId": "gemini-argon-wtu-weekly",
                            "displayName": "Gemini 4 Argon Weekly Limit",
                            "remainingFraction": 0.85,
                            "resetTime": "2026-10-24T04:19:12Z"
                        }
                    ]
                }
            ]
        });

        let windows = parse_quota_summary(&document);

        assert_eq!(
            windows.iter().map(|window| window.id.as_str()).collect::<Vec<_>>(),
            vec![
                "gemini-session",
                "gemini-weekly",
                "claude-gpt-session",
                "claude-gpt-weekly",
                "argon-weekly"
            ]
        );
        assert_percent(by_id(&windows, "gemini-session").remaining_percent, 75.0);
        assert_percent(by_id(&windows, "gemini-weekly").remaining_percent, 40.0);
        assert_eq!(
            by_id(&windows, "gemini-weekly").reset_at.as_deref(),
            Some("2026-09-29T12:00:00Z")
        );
        assert_percent(by_id(&windows, "claude-gpt-session").remaining_percent, 55.0);
        assert_percent(by_id(&windows, "claude-gpt-weekly").remaining_percent, 20.0);
        assert_percent(by_id(&windows, "argon-weekly").remaining_percent, 85.0);
        assert_eq!(
            by_id(&windows, "argon-weekly").reset_at.as_deref(),
            Some("2026-10-24T04:19:12Z")
        );
    }

    #[test]
    fn used_up_bucket_without_fraction_reads_as_zero() {
        // Protobuf JSON drops a zero: a spent quota comes with only its reset time.
        let document = json!({
            "groups": [
                {
                    "displayName": "Gemini",
                    "buckets": [
                        { "bucketId": "session", "displayName": "5-hour", "resetTime": "2026-12-03T15:00:00Z" },
                        { "bucketId": "weekly", "displayName": "week", "remaining": { "resetTime": "2026-12-08T00:00:00Z" } }
                    ]
                },
                {
                    "displayName": "Claude + GPT",
                    "buckets": [
                        { "bucketId": "session", "displayName": "session", "remaining": { "case": "remainingFraction" }, "resetTime": "2026-12-03T15:00:00Z" },
                        { "bucketId": "weekly", "displayName": "weekly", "remainingFraction": 0.6 },
                        { "bucketId": "no-data-weekly", "displayName": "week" }
                    ]
                }
            ]
        });

        let windows = parse_quota_summary(&document);

        assert_percent(by_id(&windows, "gemini-session").remaining_percent, 0.0);
        assert_percent(by_id(&windows, "gemini-weekly").remaining_percent, 0.0);
        assert_percent(by_id(&windows, "claude-gpt-session").remaining_percent, 0.0);
        // A bucket with nothing at all stays out and does not pull the week down.
        assert_percent(by_id(&windows, "claude-gpt-weekly").remaining_percent, 60.0);
    }

    #[test]
    fn legacy_used_up_model_without_fraction_reads_as_zero() {
        let document = json!({
            "clientModelConfigs": [
                { "label": "Gemini 4 Carbon", "quotaInfo": { "resetTime": "2026-12-03T15:00:00Z" } },
                { "label": "Gemini 4 Flash", "quotaInfo": { "remainingFraction": 1.0, "resetTime": "2026-12-03T15:00:00Z" } },
                { "label": "Claude Sonnet 5.5", "quotaInfo": { "remainingFraction": 0.5 } }
            ]
        });

        let windows = parse_legacy_model_quotas(&document);

        assert_percent(by_id(&windows, "gemini-session").remaining_percent, 0.0);
        assert_percent(by_id(&windows, "claude-gpt-session").remaining_percent, 50.0);
    }

    #[test]
    fn grouped_duplicate_window_keeps_the_most_conservative_remaining_value() {
        let document = json!({
            "groups": [{
                "displayName": "Gemini",
                "buckets": [
                    {
                        "bucketId": "session-a",
                        "displayName": "session",
                        "remainingFraction": 0.80
                    },
                    {
                        "bucketId": "session-b",
                        "displayName": "5-hour",
                        "remainingFraction": 0.35,
                        "resetTime": "2026-09-23T13:00:00Z"
                    }
                ]
            }]
        });

        let windows = parse_quota_summary(&document);

        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].id, "gemini-session");
        assert_percent(windows[0].remaining_percent, 35.0);
        assert_eq!(
            windows[0].reset_at.as_deref(),
            Some("2026-09-23T13:00:00Z")
        );
    }

    #[test]
    fn legacy_model_quotas_ignore_non_chat_models_and_keep_lowest_family_value() {
        let document = json!({
            "clientModelConfigs": [
                {
                    "label": "Gemini 2.5 Pro",
                    "quotaInfo": {"remainingFraction": 0.90}
                },
                {
                    "label": "Gemini 2.5 Flash",
                    "quotaInfo": {
                        "remainingFraction": 0.40,
                        "resetTime": "2026-09-23T14:00:00Z"
                    }
                },
                {
                    "label": "Gemini Image",
                    "quotaInfo": {"remainingFraction": 0.05}
                },
                {
                    "label": "Claude Sonnet",
                    "quotaInfo": {"remainingFraction": 0.60}
                },
                {
                    "label": "GPT",
                    "quotaInfo": {"remainingFraction": 0.30}
                }
            ]
        });

        let windows = parse_legacy_model_quotas(&document);

        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].id, "gemini-session");
        assert_percent(windows[0].remaining_percent, 40.0);
        assert_eq!(windows[1].id, "claude-gpt-session");
        assert_percent(windows[1].remaining_percent, 30.0);
    }

    #[test]
    fn quota_summary_request_asks_for_a_fresh_reading_first() {
        let bodies = request_bodies("RetrieveUserQuotaSummary");
        assert_eq!(bodies[0]["forceRefresh"], json!(true));
        assert_eq!(bodies[0]["metadata"]["ideName"], json!("antigravity"));
        assert_eq!(bodies[1], json!({ "forceRefresh": true }));
        assert!(bodies[2].get("forceRefresh").is_none());

        let status = request_bodies("GetUserStatus");
        assert_eq!(status.len(), 1);
        assert!(status[0].get("forceRefresh").is_none());
    }

    #[test]
    fn reads_remaining_fraction_in_every_shape() {
        assert_eq!(remaining_fraction(&json!({ "remainingFraction": 0.63 })), Some(0.63));
        assert_eq!(remaining_fraction(&json!({ "remaining": { "remainingFraction": 0.34 } })), Some(0.34));
        assert_eq!(
            remaining_fraction(&json!({ "remaining": { "case": "remainingFraction", "value": 0.5 } })),
            Some(0.5)
        );
        assert_eq!(remaining_fraction(&json!({ "remaining": { "case": "other", "value": 0.5 } })), None);
        // A reset time with no fraction is a used-up quota: protobuf JSON leaves the zero out.
        assert_eq!(remaining_fraction(&json!({ "resetTime": "2026-09-27T00:00:00Z" })), Some(0.0));
        assert_eq!(remaining_fraction(&json!({ "bucketId": "5h" })), None);
    }

    #[test]
    fn parses_group_and_bucket_names_documented_by_codexbar() {
        let document = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        { "bucketId": "gemini-weekly", "displayName": "Weekly Limit", "remaining": { "remainingFraction": 0.53 } },
                        { "bucketId": "gemini-5h", "displayName": "Five Hour Limit", "remaining": { "remainingFraction": 0.0 } }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        { "bucketId": "3p-weekly", "displayName": "Weekly Limit", "remaining": { "remainingFraction": 0.34 } },
                        { "bucketId": "3p-5h", "displayName": "Five Hour Limit", "remaining": { "remainingFraction": 0.63 } }
                    ]
                }
            ]
        });

        let windows = parse_quota_summary(&document);
        assert_percent(by_id(&windows, "gemini-weekly").remaining_percent, 53.0);
        assert_percent(by_id(&windows, "gemini-session").remaining_percent, 0.0);
        assert_percent(by_id(&windows, "claude-gpt-weekly").remaining_percent, 34.0);
        assert_percent(by_id(&windows, "claude-gpt-session").remaining_percent, 63.0);
    }

    #[test]
    fn detect_profile_slot_maps_roots_deterministically() {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from(r"C:\Users\Example"));
        let p_home = home.join(".gemini").join("antigravity");
        assert_eq!(detect_profile_slot(Some(&p_home)), ("antigravity".into(), "Principal".into()));

        let c2 = PathBuf::from(r"E:\Antigravity-Conta2\.gemini\antigravity");
        assert_eq!(detect_profile_slot(Some(&c2)), ("antigravity-2".into(), "Conta 2".into()));

        let c3 = PathBuf::from(r"C:\Users\Example\Antigravity-Conta3\.gemini\antigravity");
        assert_eq!(detect_profile_slot(Some(&c3)), ("antigravity-3".into(), "Conta 3".into()));

        let c4 = PathBuf::from(r"F:\Antigravity-Conta4");
        assert_eq!(detect_profile_slot(Some(&c4)), ("antigravity-4".into(), "Conta 4".into()));

        let acc4 = PathBuf::from(r"C:\Antigravity-Account4");
        assert_eq!(detect_profile_slot(Some(&acc4)), ("antigravity-4".into(), "Conta 4".into()));
    }

    #[test]
    fn format_antigravity_name_produces_consistent_labels() {
        assert_eq!(format_antigravity_name("antigravity", false), "Antigravity");
        assert_eq!(format_antigravity_name("antigravity", true), "Antigravity · Conta 1 (Principal)");
        assert_eq!(format_antigravity_name("antigravity-2", true), "Antigravity · Conta 2");
        assert_eq!(format_antigravity_name("antigravity-3", true), "Antigravity · Conta 3");
        assert_eq!(format_antigravity_name("antigravity-4", true), "Antigravity · Conta 4");
    }

    #[test]
    fn openbot_bots_come_from_its_database_with_what_runs_now() {
        let db = std::env::temp_dir().join(format!("aidock-openbot-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&db);
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE projection_agents (agent_id TEXT, sort_order INTEGER, agent_json TEXT);
             CREATE TABLE projection_threads (thread_id TEXT, agent_id TEXT, active_turn_id TEXT);
             CREATE TABLE projection_turns (turn_id TEXT, status TEXT, started_at TEXT);
             INSERT INTO projection_agents VALUES
               ('a', 1, '{\"name\":\"KRZ · Flow\",\"provider\":\"antigravity\",\"model\":\"gemini-4\",\"providerAccountId\":\"acc1\",\"avatarHue\":120}'),
               ('b', 2, '{\"name\":\" Nicholas \",\"provider\":\"grok\",\"model\":\"grok-4.7\"}');
             INSERT INTO projection_threads VALUES ('ta', 'a', 'turn1'), ('tb', 'b', 'turn2');
             INSERT INTO projection_turns VALUES ('turn1', 'running', '2026-11-24T14:54:21Z'), ('turn2', 'completed', '2026-11-24T10:00:00Z');",
        )
        .unwrap();
        drop(conn);

        let bots = read_openbot_bots(&db, |id| (id == "acc1").then(|| "antigravity-openbot".to_string()));
        assert_eq!(bots.len(), 2);
        assert_eq!(bots[0].name, "KRZ · Flow");
        assert_eq!(bots[0].account.as_deref(), Some("antigravity-openbot"));
        assert!(bots[0].running);
        assert_eq!(bots[0].since.as_deref(), Some("2026-11-24T14:54:21Z"));
        assert_eq!(bots[1].name, "Nicholas");
        assert_eq!(bots[1].provider, "grok");
        assert!(!bots[1].running);
        let _ = std::fs::remove_file(&db);
    }

    #[test]
    fn openbot_runtimes_skip_hidden_engine_and_antigravity() {
        let names = ["grok", ".downloads", "bun", "antigravity", "claude", "opencode", "claude"].map(String::from);
        assert_eq!(openbot_runtime_names(names), vec!["claude", "grok", "opencode"]);
    }

    #[test]
    fn slot_numeric_order_sorts_correctly() {
        let mut slots = vec!["antigravity-4", "antigravity", "antigravity-3", "antigravity-2"];
        slots.sort_by_key(|s| slot_numeric_order(s));
        assert_eq!(slots, vec!["antigravity", "antigravity-2", "antigravity-3", "antigravity-4"]);
    }
}


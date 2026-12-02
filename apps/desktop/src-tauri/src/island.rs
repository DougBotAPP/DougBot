//! What the notch's island says about the person's workspaces, beside what the agents do on this Mac
//! (`notch.rs`): an agent's new message to them, a question, an approval waiting or a run that failed. It comes two
//! ways: at once from the site open in the window, which hears it live and hands it over (`this_mac` `island`,
//! `from_page`), and, for the other servers or with the window closed, read with the window's own session the way the
//! phone app asks (`workspaces::with_session`) when a workspace's unread count grows (`workspaces::refresh`). Only
//! while the notch is on and the window isn't in front (the site shows it there), each notification once.
//! A reply written on the island is the person's own message, posted through the server's message route as the site
//! posts it; an approval is decided on the island only when the server calls it routine (`only: "routine"` on
//! `…/approvals/decide`, which decides nothing else), refused there always. No key is ever here.

use std::collections::VecDeque;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Url};

use crate::workspaces::{good_id, with_session, ServerWorkspaces};
use crate::{main_window, notch, servers};

/// The event the notch window listens to.
pub const MESSAGE_EVENT: &str = "notch-message";
/// The note's notification was read elsewhere (the chat, the phone, the inbox): the notch lets it go, as the lab's
/// island does with a read reply. Carries the notification's id.
pub const READ_EVENT: &str = "notch-message-read";
/// A reply's length (the server's own limit is the one people are told).
const REPLY_MAX: usize = 4000;
/// What the island shows of the message.
const TEXT_MAX: usize = 600;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandAgent {
    pub id: String,
    pub name: String,
    /// Its look as the server keeps it (`appearance`), for the shared face engine.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub look: Option<Value>,
}

/// An approval waiting, as the island decides it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandApproval {
    pub id: String,
    /// The server calls it routine (`Approval.routine`): Aprovar and Recusar on the island; otherwise the chat.
    pub routine: bool,
    /// What it does ("Comentar na issue #42"), when read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// One notification for the island.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandMessage {
    pub server: String,
    pub org_id: String,
    pub org_name: String,
    pub id: String,
    /// `message` (a reply, a DM, a mention: answered on the island), `question`, `approval` or `failed`.
    pub mode: &'static str,
    pub agent: Option<IslandAgent>,
    pub text: String,
    /// The conversation's name, when the server gave one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub at: String,
    /// Where a reply goes; absent: none on the island (only "Open chat").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// The conversation at the message, a path of the site (`/org/…`).
    pub link: String,
    pub unread: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<IslandApproval>,
}

/// The workspaces of the window's own account whose unread count grew, with the new count. One seen for the first
/// time tells nothing; the server open in the window counts too (the island shows only while the window is behind).
pub fn grew(before: &[ServerWorkspaces], after: &[ServerWorkspaces]) -> Vec<(String, String, String, u64)> {
    let mut out = Vec::new();
    for now in after.iter().filter(|s| s.signed_in && s.offline_since.is_none()) {
        let Some(old) = before.iter().find(|s| s.server == now.server && s.signed_in) else { continue };
        for org in &now.orgs {
            if let Some(was) = old.orgs.iter().find(|o| o.id == org.id) {
                if org.unread > was.unread {
                    out.push((now.server.clone(), org.id.clone(), org.name.clone(), org.unread));
                }
            }
        }
    }
    out
}

fn text(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn id(v: Option<&Value>) -> Option<String> {
    text(v).filter(|s| good_id(s)).map(str::to_string)
}

fn mode_of(kind: &str) -> Option<&'static str> {
    match kind {
        "agent_reply" | "dm" | "mention" | "thread_reply" => Some("message"),
        "agent_question" => Some("question"),
        "approval" => Some("approval"),
        "run_failed" => Some("failed"),
        _ => None,
    }
}

/// The conversation at the message, as the site's notifications open it (`openTarget` with `inConversation`).
fn link_of(org: &str, source: &Value, agent: Option<&str>) -> Option<String> {
    let at = id(source.get("messageId")).map(|m| format!("?m={m}")).unwrap_or_default();
    if let Some(thread) = id(source.get("threadId")) {
        return Some(format!("/org/{org}/threads/{thread}{at}"));
    }
    if let (Some(_), Some(agent)) = (id(source.get("dmId")), agent) {
        return Some(format!("/org/{org}/dm/agent/{agent}{at}"));
    }
    if let Some(channel) = id(source.get("channelId")) {
        return Some(format!("/org/{org}/c/{channel}{at}"));
    }
    agent.map(|a| format!("/org/{org}/dm/agent/{a}"))
}

/// The newest unread notification from an agent that the island can show, out of `GET …/notifications`.
pub fn pick(body: &Value, server: &str, org_id: &str, org_name: &str, unread: u64) -> Option<IslandMessage> {
    let items = body.get("items")?.as_array()?;
    let mut best: Option<(&str, IslandMessage)> = None;
    for item in items {
        if !item.get("readAt").is_none_or(Value::is_null) || !item.get("doneAt").is_none_or(Value::is_null) {
            continue;
        }
        let Some(mode) = text(item.get("kind")).and_then(mode_of) else { continue };
        let Some(nid) = id(item.get("id")) else { continue };
        let agent = item
            .get("actors")
            .and_then(Value::as_array)
            .and_then(|a| a.iter().find(|x| text(x.get("type")) == Some("agent")))
            .and_then(|a| id(a.get("id")));
        // A person's message isn't the island's: the site and the phone tell those.
        let Some(agent) = agent else { continue };
        let source = item.get("source").cloned().unwrap_or(Value::Null);
        let latest = item.get("latest").cloned().unwrap_or(Value::Null);
        let words = text(latest.get("text")).or_else(|| text(latest.get("title"))).unwrap_or("");
        let at = text(item.get("updatedAt")).or_else(|| text(item.get("createdAt"))).unwrap_or("");
        let Some(link) = link_of(org_id, &source, Some(&agent)) else { continue };
        let channel_id = id(source.get("channelId")).filter(|_| mode == "message");
        let message = IslandMessage {
            server: server.to_string(),
            org_id: org_id.to_string(),
            org_name: org_name.to_string(),
            id: nid,
            mode,
            agent: Some(IslandAgent { id: agent, name: String::new(), look: None }),
            text: words.chars().take(TEXT_MAX).collect(),
            label: text(source.get("label")).map(|l| l.chars().take(80).collect()),
            at: at.to_string(),
            thread_id: channel_id.as_ref().and_then(|_| id(source.get("threadId"))),
            channel_id,
            link,
            unread,
            approval: id(source.get("approvalId"))
                .filter(|_| mode == "approval")
                .map(|id| IslandApproval { id, routine: false, title: None }),
        };
        // ISO times sort as text.
        if best.as_ref().is_none_or(|(when, _)| at > *when) {
            best = Some((at, message));
        }
    }
    best.map(|(_, m)| m)
}

/// The agent's name and look, out of `GET …/agents`.
pub fn agent_in(body: &Value, agent_id: &str) -> Option<IslandAgent> {
    let a = body.get("agents")?.as_array()?.iter().find(|a| text(a.get("id")) == Some(agent_id))?;
    Some(IslandAgent {
        id: agent_id.to_string(),
        name: text(a.get("name"))?.chars().take(80).collect(),
        look: a.get("appearance").filter(|v| v.is_object()).cloned(),
    })
}

fn window_in_front(app: &AppHandle) -> bool {
    app.get_window(main_window::LABEL).and_then(|w| w.is_focused().ok()).unwrap_or(false)
}

/// Notifications already shown (each shows once, whichever way it came first).
static TOLD: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
const TOLD_KEPT: usize = 200;

/// Whether `id` is new to the island, marking it seen.
fn first_time(id: &str) -> bool {
    let mut told = TOLD.lock().unwrap_or_else(|e| e.into_inner());
    if told.iter().any(|t| t == id) {
        return false;
    }
    told.push_back(id.to_string());
    if told.len() > TOLD_KEPT {
        told.pop_front();
    }
    true
}

/// Whether the island would show anything now: on, and the window behind.
fn listening(app: &AppHandle) -> bool {
    app.get_webview_window(notch::LABEL).is_some() && !window_in_front(app)
}

/// The agent's name and look, and an approval's own facts (routine, what it does), read from its server. Blocking.
fn enrich(app: &AppHandle, message: &mut IslandMessage) {
    let missing_name = message.agent.as_ref().is_some_and(|a| a.name.is_empty());
    if let (true, Some(agent_id)) = (missing_name, message.agent.as_ref().map(|a| a.id.clone())) {
        let path = format!("/api/app/organizations/{}/agents", message.org_id);
        let found = with_session(app, &message.server, "GET", &path, None)
            .ok()
            .filter(|a| a.status == 200)
            .and_then(|a| serde_json::from_str::<Value>(&a.body).ok())
            .and_then(|body| agent_in(&body, &agent_id));
        if let Some(agent) = found {
            message.agent = Some(agent);
        }
    }
    if let Some(approval) = message.approval.as_mut() {
        let path = format!("/api/app/organizations/{}/approvals/{}", message.org_id, approval.id);
        let read = with_session(app, &message.server, "GET", &path, None)
            .ok()
            .filter(|a| a.status == 200)
            .and_then(|a| serde_json::from_str::<Value>(&a.body).ok());
        if let Some(body) = read {
            *approval = approval_of(&body, &approval.id);
        }
    }
}

/// An approval as `GET …/approvals/{id}` returns it: routine only while still waiting and the server says so.
pub fn approval_of(body: &Value, approval_id: &str) -> IslandApproval {
    let waiting = text(body.get("status")) == Some("pending");
    IslandApproval {
        id: approval_id.to_string(),
        routine: waiting && body.get("routine").and_then(Value::as_bool) == Some(true),
        title: text(body.get("title")).map(|t| t.chars().take(160).collect()),
    }
}

fn show(app: &AppHandle, message: IslandMessage) {
    if listening(app) && first_time(&message.id) {
        *SHOWN.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((message.server.clone(), message.org_id.clone(), message.id.clone()));
        let _ = app.emit_to(notch::LABEL, MESSAGE_EVENT, message);
    }
}

/// The note the notch holds now (server, workspace, notification), until it is read.
static SHOWN: Mutex<Option<(String, String, String)>> = Mutex::new(None);

/// Whether the notch holds a note that may get read elsewhere.
pub fn holds_note() -> bool {
    SHOWN.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// Whether notification `id` is still unread in `GET …/notifications`. Gone from the list counts as read (it is old,
/// or the server resolved it).
pub fn still_unread(body: &Value, id: &str) -> bool {
    let Some(items) = body.get("items").and_then(Value::as_array) else { return true };
    items.iter().find(|i| text(i.get("id")) == Some(id)).is_some_and(|i| {
        i.get("readAt").is_none_or(Value::is_null) && i.get("doneAt").is_none_or(Value::is_null)
    })
}

/// The held note read since: the notch is told to let it go. Blocking (the refresh's own thread).
fn check_read(app: &AppHandle) {
    let Some((server, org_id, id)) = SHOWN.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return };
    let path = format!("/api/app/organizations/{org_id}/notifications");
    let Ok(answer) = with_session(app, &server, "GET", &path, None) else { return };
    if answer.status != 200 {
        return;
    }
    let Ok(body) = serde_json::from_str::<Value>(&answer.body) else { return };
    if still_unread(&body, &id) {
        return;
    }
    let mut shown = SHOWN.lock().unwrap_or_else(|e| e.into_inner());
    if shown.as_ref().is_some_and(|(_, _, s)| s == &id) {
        *shown = None;
    }
    drop(shown);
    let _ = app.emit_to(notch::LABEL, READ_EVENT, id);
}

/// After a refresh: the newest of what grew, told to the island. Blocking (the refresh's own thread).
pub fn tell(app: &AppHandle, before: &[ServerWorkspaces], after: &[ServerWorkspaces]) {
    check_read(app);
    if !listening(app) {
        return;
    }
    let mut newest: Option<IslandMessage> = None;
    for (server, org_id, org_name, unread) in grew(before, after) {
        let path = format!("/api/app/organizations/{org_id}/notifications");
        let Ok(answer) = with_session(app, &server, "GET", &path, None) else { continue };
        if answer.status != 200 {
            continue;
        }
        let Ok(body) = serde_json::from_str::<Value>(&answer.body) else { continue };
        if let Some(m) = pick(&body, &server, &org_id, &org_name, unread) {
            if newest.as_ref().is_none_or(|n| m.at > n.at) {
                newest = Some(m);
            }
        }
    }
    let Some(mut message) = newest else { return };
    enrich(app, &mut message);
    show(app, message);
}

/// What the site open in the window heard live (`this_mac` `island`, checked by `main_window::checked`): one
/// notification of the page's own server, with the agent's name and look as the page knows them.
pub fn from_page(server: &str, org_name: &str, unread: u64, request: &Value) -> Option<IslandMessage> {
    let org_id = text(request.get("orgId")).filter(|o| good_id(o))?;
    let body = serde_json::json!({ "items": [request.get("notification")?] });
    let mut message = pick(&body, server, org_id, org_name, unread)?;
    if let (Some(agent), Some(sent)) = (message.agent.as_mut(), request.get("agent")) {
        if let Some(name) = text(sent.get("name")) {
            agent.name = name.chars().take(80).collect();
        }
        agent.look = sent.get("appearance").filter(|v| v.is_object()).cloned();
    }
    Some(message)
}

/// `from_page`'s message, shown at once (an approval's facts and a missing name read first). Off the caller's thread.
pub fn tell_from_page(app: &AppHandle, message: IslandMessage) {
    if !listening(app) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut message = message;
        enrich(&app, &mut message);
        show(&app, message);
    });
}

/// The JSON body of a decision from the island: an approval only as routine, a refusal as is.
pub fn decide_body(approval_id: &str, approve: bool) -> Result<String, String> {
    if !good_id(approval_id) {
        return Err("bad_approval".into());
    }
    let mut body = serde_json::json!({ "ids": [approval_id], "decision": if approve { "approve" } else { "refuse" } });
    if approve {
        body["only"] = Value::String("routine".into());
    }
    Ok(body.to_string())
}

/// Aprovar or Recusar on the island: `decided`, or `skipped` (not routine after all, already decided, not theirs:
/// the chat then).
#[tauri::command]
pub async fn notch_decide(
    app: AppHandle,
    window: tauri::Window,
    server: String,
    org_id: String,
    approval_id: String,
    approve: bool,
) -> Result<String, String> {
    if window.label() != notch::LABEL {
        return Err("only the notch asks this".into());
    }
    if !good_id(&org_id) {
        return Err("bad_conversation".into());
    }
    let body = decide_body(&approval_id, approve)?;
    let path = format!("/api/app/organizations/{org_id}/approvals/decide");
    let answer = tauri::async_runtime::spawn_blocking(move || with_session(&app, &server, "POST", &path, Some(&body)))
        .await
        .map_err(|e| e.to_string())??;
    if answer.status != 200 {
        return Err(format!("status {}", answer.status));
    }
    let skipped = serde_json::from_str::<Value>(&answer.body)
        .ok()
        .and_then(|b| b.get("skipped").and_then(Value::as_array).map(|s| s.iter().any(|x| x.as_str() == Some(&approval_id))))
        .unwrap_or(true);
    Ok(if skipped { "skipped" } else { "decided" }.into())
}

/// The JSON body of a reply: the person's message in that conversation.
pub fn reply_body(text: &str, thread_id: Option<&str>) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > REPLY_MAX {
        return Err("bad_reply".into());
    }
    let mut body = serde_json::json!({ "body": text });
    if let Some(thread) = thread_id {
        if !good_id(thread) {
            return Err("bad_thread".into());
        }
        body["threadId"] = Value::String(thread.to_string());
    }
    Ok(body.to_string())
}

/// The island's reply: posted with the window's session for that server, as the site posts a message.
#[tauri::command]
pub async fn notch_reply(
    app: AppHandle,
    window: tauri::Window,
    server: String,
    org_id: String,
    channel_id: String,
    thread_id: Option<String>,
    text: String,
) -> Result<(), String> {
    if window.label() != notch::LABEL {
        return Err("only the notch asks this".into());
    }
    if !good_id(&org_id) || !good_id(&channel_id) {
        return Err("bad_conversation".into());
    }
    let body = reply_body(&text, thread_id.as_deref())?;
    let path = format!("/api/app/organizations/{org_id}/channels/{channel_id}/messages");
    let answer = tauri::async_runtime::spawn_blocking(move || with_session(&app, &server, "POST", &path, Some(&body)))
        .await
        .map_err(|e| e.to_string())??;
    if (200..300).contains(&answer.status) {
        Ok(())
    } else {
        Err(format!("status {}", answer.status))
    }
}

/// A conversation's path of the site (`/org/…`, the island's `link`), on a server of the app's list.
pub fn open_url(servers: &[String], server: &str, link: &str) -> Option<Url> {
    if !servers.iter().any(|s| s == server) || !link.starts_with("/org/") || link.contains("//") || link.len() > 400 {
        return None;
    }
    let url: Url = format!("{server}{link}").parse().ok()?;
    (url.origin().ascii_serialization() == server.trim_end_matches('/')).then_some(url)
}

/// "Abrir chat": the window, right at that conversation.
#[tauri::command]
pub async fn notch_open(app: AppHandle, window: tauri::Window, server: String, link: String) -> Result<(), String> {
    if window.label() != notch::LABEL {
        return Err("only the notch asks this".into());
    }
    let url = open_url(&servers::get(&app).servers, &server, &link).ok_or("not a conversation of this app")?;
    main_window::open(&app, Some(url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspaces::Org;
    use serde_json::json;

    const ORG: &str = "0b7a1c9e-0000-4000-8000-000000000001";
    const AGENT: &str = "0b7a1c9e-0000-4000-8000-0000000000a1";
    const CH: &str = "0b7a1c9e-0000-4000-8000-0000000000c1";
    const TH: &str = "0b7a1c9e-0000-4000-8000-0000000000d1";
    const MSG: &str = "0b7a1c9e-0000-4000-8000-0000000000e1";

    fn ws(unread: u64) -> ServerWorkspaces {
        ServerWorkspaces {
            server: "https://app.example".into(),
            signed_in: true,
            orgs: vec![Org { id: ORG.into(), name: "Acme".into(), unread, ..Default::default() }],
            ..Default::default()
        }
    }

    fn note(id: &str, kind: &str, at: &str, source: Value) -> Value {
        json!({
            "id": id, "kind": kind, "waiting": false, "count": 1,
            "actors": [{ "type": "agent", "id": AGENT }],
            "source": source, "latest": { "text": "Pronto: o plano de mídia está no Drive." },
            "readAt": null, "doneAt": null, "snoozedUntil": null, "createdAt": at, "updatedAt": at
        })
    }

    #[test]
    fn a_note_read_or_gone_is_no_longer_unread() {
        let id = "0b7a1c9e-0000-4000-8000-000000000101";
        let unread = json!({ "items": [note(id, "agent_reply", "2026-11-28T10:00:00Z", json!({ "channelId": CH }))] });
        assert!(still_unread(&unread, id));
        let mut read = unread.clone();
        read["items"][0]["readAt"] = json!("2026-11-28T10:05:00Z");
        assert!(!still_unread(&read, id));
        let mut done = unread.clone();
        done["items"][0]["doneAt"] = json!("2026-11-28T10:05:00Z");
        assert!(!still_unread(&done, id));
        assert!(!still_unread(&json!({ "items": [] }), id));
        // An answer that isn't the list says nothing.
        assert!(still_unread(&json!({ "error": "x" }), id));
    }

    #[test]
    fn only_a_grown_count_of_a_workspace_seen_before() {
        assert_eq!(grew(&[ws(2)], &[ws(5)]), vec![("https://app.example".into(), ORG.into(), "Acme".into(), 5)]);
        assert!(grew(&[ws(5)], &[ws(5)]).is_empty());
        assert!(grew(&[ws(5)], &[ws(1)]).is_empty());
        assert!(grew(&[], &[ws(5)]).is_empty());
    }

    #[test]
    fn the_newest_agent_message_with_where_to_reply_and_open() {
        let body = json!({ "items": [
            note("0b7a1c9e-0000-4000-8000-000000000101", "agent_reply", "2026-11-28T10:00:00Z",
                json!({ "channelId": CH, "messageId": MSG })),
            note("0b7a1c9e-0000-4000-8000-000000000102", "thread_reply", "2026-11-28T11:00:00Z",
                json!({ "channelId": CH, "threadId": TH, "messageId": MSG, "label": "Plano" })),
        ]});
        let m = pick(&body, "https://app.example", ORG, "Acme", 20).unwrap();
        assert_eq!(m.mode, "message");
        assert_eq!(m.channel_id.as_deref(), Some(CH));
        assert_eq!(m.thread_id.as_deref(), Some(TH));
        assert_eq!(m.link, format!("/org/{ORG}/threads/{TH}?m={MSG}"));
        assert_eq!(m.label.as_deref(), Some("Plano"));
        assert_eq!(m.unread, 20);
    }

    #[test]
    fn read_ones_people_and_other_kinds_are_left_out() {
        let mut read = note("0b7a1c9e-0000-4000-8000-000000000103", "dm", "2026-11-28T10:00:00Z", json!({ "channelId": CH }));
        read["readAt"] = json!("2026-11-28T10:01:00Z");
        let mut person = note("0b7a1c9e-0000-4000-8000-000000000104", "dm", "2026-11-28T10:00:00Z", json!({ "channelId": CH }));
        person["actors"] = json!([{ "type": "user", "id": AGENT }]);
        let other = note("0b7a1c9e-0000-4000-8000-000000000105", "reaction", "2026-11-28T10:00:00Z", json!({ "channelId": CH }));
        assert!(pick(&json!({ "items": [read, person, other] }), "https://app.example", ORG, "Acme", 1).is_none());
    }

    #[test]
    fn an_approval_opens_its_conversation_and_takes_no_reply() {
        let body = json!({ "items": [note("0b7a1c9e-0000-4000-8000-000000000106", "approval", "2026-11-28T10:00:00Z",
            json!({ "channelId": CH, "dmId": CH, "messageId": MSG }))]});
        let m = pick(&body, "https://app.example", ORG, "Acme", 1).unwrap();
        assert_eq!(m.mode, "approval");
        assert_eq!(m.channel_id, None);
        assert_eq!(m.link, format!("/org/{ORG}/dm/agent/{AGENT}?m={MSG}"));
    }

    #[test]
    fn an_approval_keeps_its_id_for_the_island_to_decide() {
        let body = json!({ "items": [note("0b7a1c9e-0000-4000-8000-000000000107", "approval", "2026-11-28T10:00:00Z",
            json!({ "channelId": CH, "approvalId": TH }))]});
        let m = pick(&body, "https://app.example", ORG, "Acme", 1).unwrap();
        assert_eq!(m.approval, Some(IslandApproval { id: TH.into(), routine: false, title: None }));
        // Only an approval carries one.
        let reply = json!({ "items": [note("0b7a1c9e-0000-4000-8000-000000000108", "agent_reply", "2026-11-28T10:00:00Z",
            json!({ "channelId": CH, "approvalId": TH }))]});
        assert_eq!(pick(&reply, "https://app.example", ORG, "Acme", 1).unwrap().approval, None);
    }

    #[test]
    fn routine_only_while_waiting_and_as_the_server_says() {
        let a = approval_of(&json!({ "status": "pending", "routine": true, "title": "Comentar na issue #42" }), TH);
        assert!(a.routine);
        assert_eq!(a.title.as_deref(), Some("Comentar na issue #42"));
        assert!(!approval_of(&json!({ "status": "pending", "routine": false }), TH).routine);
        assert!(!approval_of(&json!({ "status": "approved", "routine": true }), TH).routine);
        assert!(!approval_of(&json!({ "status": "pending" }), TH).routine);
    }

    #[test]
    fn approving_on_the_island_is_routine_only_refusing_is_plain() {
        assert_eq!(
            decide_body(TH, true).unwrap(),
            json!({ "ids": [TH], "decision": "approve", "only": "routine" }).to_string()
        );
        assert_eq!(decide_body(TH, false).unwrap(), json!({ "ids": [TH], "decision": "refuse" }).to_string());
        assert!(decide_body("x/../y", true).is_err());
    }

    #[test]
    fn what_the_page_heard_with_the_name_it_knows() {
        let request = json!({
            "orgId": ORG,
            "notification": note("0b7a1c9e-0000-4000-8000-000000000109", "agent_reply", "2026-11-28T10:00:00Z",
                json!({ "channelId": CH, "messageId": MSG })),
            "agent": { "name": "Estrategista de Mídia", "appearance": { "color": "violet" } }
        });
        let m = from_page("https://app.example", "Acme", 20, &request).unwrap();
        assert_eq!(m.agent.as_ref().map(|a| a.name.as_str()), Some("Estrategista de Mídia"));
        assert_eq!(m.agent.and_then(|a| a.look), Some(json!({ "color": "violet" })));
        assert_eq!(m.link, format!("/org/{ORG}/c/{CH}?m={MSG}"));
        assert_eq!(m.unread, 20);
        assert!(from_page("https://app.example", "Acme", 0, &json!({ "orgId": "../x", "notification": {} })).is_none());
    }

    #[test]
    fn each_notification_shows_once() {
        let id = "0b7a1c9e-0000-4000-8000-0000000001ff";
        assert!(first_time(id));
        assert!(!first_time(id));
    }

    #[test]
    fn the_agent_by_its_id() {
        let body = json!({ "agents": [{ "id": AGENT, "name": "Estrategista de Mídia", "appearance": { "color": "amber" } }] });
        let a = agent_in(&body, AGENT).unwrap();
        assert_eq!(a.name, "Estrategista de Mídia");
        assert_eq!(a.look, Some(json!({ "color": "amber" })));
        assert!(agent_in(&body, ORG).is_none());
    }

    #[test]
    fn a_reply_is_a_plain_message_body() {
        assert_eq!(reply_body("  ok, manda  ", None).unwrap(), json!({ "body": "ok, manda" }).to_string());
        assert_eq!(reply_body("sim", Some(TH)).unwrap(), json!({ "body": "sim", "threadId": TH }).to_string());
        assert!(reply_body("   ", None).is_err());
        assert!(reply_body("sim", Some("../x")).is_err());
        assert!(reply_body(&"a".repeat(REPLY_MAX + 1), None).is_err());
    }

    #[test]
    fn open_only_a_conversation_of_a_listed_server() {
        let list = vec!["https://app.example".to_string()];
        let link = format!("/org/{ORG}/c/{CH}");
        assert_eq!(open_url(&list, "https://app.example", &link).unwrap().as_str(), format!("https://app.example{link}"));
        assert!(open_url(&list, "https://evil.example", &link).is_none());
        assert!(open_url(&list, "https://app.example", "/settings").is_none());
        assert!(open_url(&list, "https://app.example", "/org//evil.example").is_none());
    }
}

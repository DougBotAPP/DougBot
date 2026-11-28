//! What the notch's island says about the person's workspaces, beside what the agents do on this Mac
//! (`notch.rs`): an agent's new message to them, a question, an approval waiting or a run that failed, read with
//! the main window's own session the way the phone app asks (`workspaces::with_session`), when the unread count of a
//! workspace grows (`workspaces::refresh`, every minute and when the window comes to the front). Only while the
//! notch is on and the window isn't in front (the site shows it there). A reply written on the island is the
//! person's own message, posted through the server's message route as the site posts it; no key is ever here.

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Url};

use crate::workspaces::{good_id, with_session, ServerWorkspaces};
use crate::{main_window, notch, servers};

/// The event the notch window listens to.
pub const MESSAGE_EVENT: &str = "notch-message";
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

/// After a refresh: the newest of what grew, told to the island. Blocking (the refresh's own thread).
pub fn tell(app: &AppHandle, before: &[ServerWorkspaces], after: &[ServerWorkspaces]) {
    if app.get_webview_window(notch::LABEL).is_none() || window_in_front(app) {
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
    if let Some(agent_id) = message.agent.as_ref().map(|a| a.id.clone()) {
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
    let _ = app.emit_to(notch::LABEL, MESSAGE_EVENT, message);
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

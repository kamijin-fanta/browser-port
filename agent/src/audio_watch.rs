//! Read-only, capture-scoped PCM on a native loopback WebSocket.
use crate::{ConnId, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use tokio::{
    net::TcpStream,
    sync::{broadcast, RwLock},
    time::{sleep_until, timeout, Duration, Instant},
};
use tokio_tungstenite::{
    tungstenite::{Bytes, Message},
    WebSocketStream,
};

pub(crate) const PATH: &str = "/audio-watch-v1";
const CAPACITY: usize = 16;
const CHOOSE: Duration = Duration::from_secs(30);
const SEND: Duration = Duration::from_millis(250);
const MAX_WATCH: Duration = Duration::from_secs(22);
// Explicit captures have the same seven-second startup margin as the
// legacy watch. The separately negotiated continuous mode is bounded,
// with no renewal, transport, or fallback to a different source.
const MAX_PAIR_WATCH: Duration = Duration::from_secs(38);
const MAX_LONG_WATCH: Duration = Duration::from_secs(70);
const CONTINUOUS_MIN_SECONDS: u32 = 60;
const CONTINUOUS_MAX_SECONDS: u32 = 383;
const CONTINUOUS_MARGIN_SECONDS: u64 = 7;
const CONTINUOUS_BIND: &str = "audio-bind-continuous-v1";
const CONTINUOUS_BOUND: &str = "audio-bound-continuous-v1";
const PCM_GAP: Duration = Duration::from_millis(1500);
const ACTIVE: u8 = 0;
const RETIRED: u8 = 1;
const CLOCK_DISCONTINUITY: u8 = 2;
const CLOCK_DETAIL: &str = "sample-clock-discontinuity";

pub(crate) struct Registry {
    instance: String,
    players: [Option<Source>; 4],
    generation: u64,
}

struct Source {
    owner: ConnId,
    generation: u64,
    title: String,
    media_identity: Option<String>,
    stopped: Arc<AtomicU8>,
    events: broadcast::Sender<Packet>,
}

#[derive(Clone)]
enum Packet {
    Playback(String),
    Pcm(Bytes),
}

impl Drop for Source {
    fn drop(&mut self) {
        // Preserve an explicitly reported clock fault for this generation.
        let _ =
            self.stopped
                .compare_exchange(ACTIVE, RETIRED, Ordering::Release, Ordering::Relaxed);
    }
}

struct Selected {
    stopped: Arc<AtomicU8>,
    events: broadcast::Receiver<Packet>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EndReason {
    SourceRetired,
    SubscriberLagged,
    PcmTimeout,
    WatchDeadline,
}

impl EndReason {
    fn label(self) -> &'static str {
        match self {
            Self::SourceRetired => "source-retired",
            Self::SubscriberLagged => "subscriber-lagged",
            Self::PcmTimeout => "pcm-timeout",
            Self::WatchDeadline => "watch-deadline",
        }
    }
}

impl Selected {
    async fn next(&mut self) -> Result<Packet, EndReason> {
        if self.stopped.load(Ordering::Acquire) != ACTIVE {
            return Err(EndReason::SourceRetired);
        }
        // Lag closes the scope: never hide packet loss by skipping forward.
        let packet = self.events.recv().await;
        if self.stopped.load(Ordering::Acquire) != ACTIVE {
            return Err(EndReason::SourceRetired);
        }
        match packet {
            Ok(packet) => Ok(packet),
            Err(broadcast::error::RecvError::Lagged(_)) => Err(EndReason::SubscriberLagged),
            Err(broadcast::error::RecvError::Closed) => Err(EndReason::SourceRetired),
        }
    }
}

fn index(player: u32) -> Option<usize> {
    let n = player.checked_sub(1)? as usize;
    (n < 4).then_some(n)
}

#[cfg(test)]
impl Default for Registry {
    fn default() -> Self {
        Self::new(
            crate::video_watch::Registry::default()
                .instance()
                .to_owned(),
        )
    }
}

impl Registry {
    pub(crate) fn new(instance: String) -> Self {
        Self {
            instance,
            players: Default::default(),
            generation: 0,
        }
    }

    pub(crate) fn instance(&self) -> &str {
        &self.instance
    }

    #[cfg(test)]
    pub(crate) fn start(&mut self, player: u32, owner: ConnId, title: &str) {
        self.start_with_media(player, owner, title, None);
    }

    pub(crate) fn start_with_media(
        &mut self,
        player: u32,
        owner: ConnId,
        title: &str,
        key: Option<&str>,
    ) {
        let Some(i) = index(player) else { return };
        let Some(next) = self.generation.checked_add(1) else {
            return;
        };
        self.generation = next;
        let (events, _) = broadcast::channel(CAPACITY);
        self.players[i] = Some(Source {
            owner,
            generation: next,
            title: title.chars().filter(|c| !c.is_control()).take(96).collect(),
            media_identity: crate::watch_media_identity(owner, key),
            stopped: Arc::new(AtomicU8::new(ACTIVE)),
            events,
        });
    }

    pub(crate) fn stop(&mut self, player: u32, owner: ConnId, detail: Option<&str>) {
        if let Some(i) = index(player) {
            if let Some(source) = self.players[i].as_ref().filter(|s| s.owner == owner) {
                // Never forward arbitrary publisher strings. This is only
                // a diagnostic for the source owned by this connection.
                if detail == Some(CLOCK_DETAIL) {
                    source.stopped.store(CLOCK_DISCONTINUITY, Ordering::Release);
                }
                self.players[i] = None;
            }
        }
    }

    pub(crate) fn disconnect(&mut self, owner: ConnId) {
        for slot in &mut self.players {
            if slot.as_ref().is_some_and(|s| s.owner == owner) {
                *slot = None;
            }
        }
    }

    pub(crate) fn playback(&mut self, player: u32, owner: ConnId, value: &Value) {
        let Some(i) = index(player) else { return };
        let Some(source) = self.players[i].as_ref().filter(|s| s.owner == owner) else {
            return;
        };
        let pos = value["currentTime"]
            .as_f64()
            .filter(|p| (0.0..=604800.0).contains(p));
        let rate = value["playbackRate"].as_f64();
        let duration = value["duration"].as_f64();
        let Some(position) = pos.filter(|position| {
            duration.is_some_and(|d| (*position..=604800.0).contains(&d))
                && value["paused"] == false
                && value["seeking"] == false
                // Older publishers omit ended. A reported terminal state
                // must retire even if paused has not caught up yet.
                && value.get("ended").is_none_or(|ended| ended == false)
                && rate.is_some_and(|r| (r - 1.0).abs() <= 0.001)
        }) else {
            self.players[i] = None;
            return;
        };
        if source.events.receiver_count() != 0 {
            // Omit URL, title and all other extension-supplied metadata.
            let body = json!({"type":"playback","playerId":player,"currentTime":position,
                "playbackRate":1.0,"paused":false,"seeking":false,"duration":duration});
            let _ = source.events.send(Packet::Playback(body.to_string()));
        }
    }

    pub(crate) fn pcm(&mut self, player: u32, owner: ConnId, payload: &[u8]) {
        let Some(i) = index(player) else { return };
        let Some(source) = self.players[i].as_ref().filter(|s| s.owner == owner) else {
            return;
        };
        if !valid_pcm(payload) {
            self.players[i] = None;
            return;
        }
        if source.events.receiver_count() != 0 {
            let _ = source
                .events
                .send(Packet::Pcm(Bytes::copy_from_slice(payload)));
        }
    }

    pub(super) fn list(&self) -> Vec<Value> {
        self.players.iter().enumerate().filter_map(|(i, slot)| {
            let source = slot.as_ref()?;
            let mut row = json!({"playerId":i+1,"generation":source.generation.to_string(),"title":source.title});
            if let Some(identity) = &source.media_identity {
                row["mediaIdentity"] = json!(identity);
            }
            Some(row)
        }).collect()
    }

    fn select(&self, player: u32, generation: &str) -> Option<Selected> {
        let source = self.players[index(player)?].as_ref()?;
        if source.generation.to_string() != generation {
            return None;
        }
        Some(Selected {
            stopped: source.stopped.clone(),
            events: source.events.subscribe(),
        })
    }
}

fn valid_pcm(bytes: &[u8]) -> bool {
    if bytes.len() < 28 || bytes[..4] != [2, 1, 0, 0] {
        return false;
    }
    let payload = u32::from_le_bytes(bytes[16..20].try_into().unwrap()) as usize;
    let rate = u32::from_le_bytes(bytes[20..24].try_into().unwrap());
    let channels = u16::from_le_bytes(bytes[24..26].try_into().unwrap()) as usize;
    let frames = u16::from_le_bytes(bytes[26..28].try_into().unwrap()) as usize;
    let timestamp = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
    timestamp <= 604_800_000_000
        && (16_000..=96_000).contains(&rate)
        && (1..=2).contains(&channels)
        && (1..=8192).contains(&frames)
        && payload == 8 + frames * channels * 4
        && bytes.len() == 20 + payload
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum WatchMode {
    Single,
    Pair,
    Long,
    Continuous(u32),
}

impl WatchMode {
    fn limit(self) -> Duration {
        match self {
            Self::Single => MAX_WATCH,
            Self::Pair => MAX_PAIR_WATCH,
            Self::Long => MAX_LONG_WATCH,
            Self::Continuous(seconds) => {
                Duration::from_secs(u64::from(seconds) + CONTINUOUS_MARGIN_SECONDS)
            }
        }
    }

    fn capture_seconds(self) -> Option<u32> {
        match self {
            Self::Single => None,
            Self::Pair => Some(31),
            Self::Long => Some(63),
            Self::Continuous(seconds) => Some(seconds),
        }
    }
}

fn reviewed_request<'a>(choice: &'a Value, list: &[Value]) -> Option<(u32, &'a str, WatchMode)> {
    let kind = choice["type"].as_str()?;
    if kind != "audio-bind-v1" && kind != CONTINUOUS_BIND {
        return None;
    }
    let player = u32::try_from(choice["playerId"].as_u64()?).ok()?;
    let generation = choice["generation"].as_str()?;
    let row = list
        .iter()
        .find(|row| row["playerId"] == player && row["generation"] == generation)?;
    if kind == CONTINUOUS_BIND {
        // A new message type prevents an older Agent from silently
        // interpreting the request as a legacy single or 63-second bind.
        let seconds = u32::try_from(choice["captureSeconds"].as_u64()?).ok()?;
        let reviewed_identity = row["mediaIdentity"].as_str()?;
        if !(CONTINUOUS_MIN_SECONDS..=CONTINUOUS_MAX_SECONDS).contains(&seconds)
            || choice["mediaIdentity"].as_str() != Some(reviewed_identity)
        {
            return None;
        }
        return Some((player, generation, WatchMode::Continuous(seconds)));
    }
    let mode = match choice.get("captureSeconds") {
        None => WatchMode::Single,
        Some(value) if value.as_u64() == Some(31) && row["mediaIdentity"].is_string() => {
            WatchMode::Pair
        }
        Some(value) if value.as_u64() == Some(63) && row["mediaIdentity"].is_string() => {
            WatchMode::Long
        }
        _ => return None,
    };
    Some((player, generation, mode))
}

pub(crate) async fn serve(
    mut ws: WebSocketStream<TcpStream>,
    registry: Arc<RwLock<Registry>>,
) -> anyhow::Result<()> {
    let (list, instance) = {
        let registry = registry.read().await;
        (registry.list(), registry.instance().to_owned())
    };
    let hello = json!({"type":"audio-sources-v1","protocolVersion":PROTOCOL_VERSION,"instance":instance,"pairedCaptureV1":true,"longCaptureV1":true,
        "continuousCaptureV1":{"minSeconds":CONTINUOUS_MIN_SECONDS,"maxSeconds":CONTINUOUS_MAX_SECONDS},
        "endReasonV1":true,"sources":list});
    timeout(SEND, ws.send(Message::Text(hello.to_string().into()))).await??;
    let choice = match timeout(CHOOSE, ws.next()).await {
        Ok(Some(Ok(Message::Text(text)))) if text.len() <= 256 => {
            serde_json::from_str::<Value>(&text).ok()
        }
        _ => None,
    };
    let request = choice
        .as_ref()
        .and_then(|choice| reviewed_request(choice, &list));
    let selected = match request {
        Some((player, generation, mode)) => registry
            .read()
            .await
            .select(player, generation)
            .map(|selected| (selected, player, generation, mode)),
        None => None,
    };
    let Some((mut selected, player, generation, mode)) = selected else {
        let end = json!({"type":"audio-ended-v1","reason":"selection no longer available"});
        let _ = timeout(SEND, ws.send(Message::Text(end.to_string().into()))).await;
        let _ = timeout(SEND, ws.close(None)).await;
        return Ok(());
    };
    let mut bound = json!({"type":"audio-bound-v1","playerId":player,"generation":generation});
    if matches!(mode, WatchMode::Continuous(_)) {
        // Echo the exact identity the client reviewed. The immutable
        // generation selected above pins it until the socket ends.
        bound["type"] = json!(CONTINUOUS_BOUND);
        bound["mediaIdentity"] = choice.as_ref().unwrap()["mediaIdentity"].clone();
    }
    if let Some(seconds) = mode.capture_seconds() {
        bound["captureSeconds"] = json!(seconds);
    }
    // Only opted-in bound clients receive an extra terminal control.
    // This conveys a fixed category, not source data or new authority.
    let end_reason = choice
        .as_ref()
        .is_some_and(|row| row["endReasonV1"] == true);
    if end_reason {
        bound["endReasonV1"] = json!(true);
    }
    timeout(SEND, ws.send(Message::Text(bound.to_string().into()))).await??;
    let end = Instant::now() + mode.limit();
    let mut last_pcm = Instant::now();
    let reason = loop {
        let gap_deadline = last_pcm + PCM_GAP;
        let deadline = end.min(gap_deadline);
        let packet = tokio::select! {
            biased;
            _ = sleep_until(deadline) => break Some(if end <= gap_deadline {
                EndReason::WatchDeadline
            } else {
                EndReason::PcmTimeout
            }),
            _ = ws.next() => break None, // No further input, control or targets.
            packet = selected.next() => packet,
        };
        let packet = match packet {
            Ok(packet) => packet,
            Err(reason) => break Some(reason),
        };
        if selected.stopped.load(Ordering::Acquire) != ACTIVE {
            break Some(EndReason::SourceRetired);
        }
        let outgoing = match packet {
            Packet::Playback(body) => Message::Text(body.into()),
            Packet::Pcm(bytes) => {
                last_pcm = Instant::now();
                Message::Binary(bytes)
            }
        };
        timeout(SEND, ws.send(outgoing)).await??;
    };
    if let Some(reason) = reason.filter(|_| end_reason) {
        let mut terminal = json!({"type":"audio-ended-v1","playerId":player,
            "generation":generation,"reason":reason.label()});
        if reason == EndReason::SourceRetired
            && selected.stopped.load(Ordering::Acquire) == CLOCK_DISCONTINUITY
        {
            terminal["sourceDetail"] = json!(CLOCK_DETAIL);
        }
        let _ = timeout(SEND, ws.send(Message::Text(terminal.to_string().into()))).await;
    }
    let _ = timeout(SEND, ws.close(None)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{handle_connection, OutputProcessManager, SharedState};
    use std::sync::{
        atomic::{AtomicBool, AtomicU64},
        Mutex,
    };
    use tokio::net::TcpListener;
    use tokio_tungstenite::{
        connect_async, tungstenite::client::IntoClientRequest, MaybeTlsStream,
    };

    type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

    fn pcm(player: u32, tag: f32) -> Vec<u8> {
        let mut bytes = vec![2, 1, 0, 0];
        bytes.extend(player.to_le_bytes());
        bytes.extend(8_000_000_u64.to_le_bytes());
        bytes.extend(12_u32.to_le_bytes());
        bytes.extend(48_000_u32.to_le_bytes());
        bytes.extend(1_u16.to_le_bytes());
        bytes.extend(1_u16.to_le_bytes());
        bytes.extend(tag.to_le_bytes());
        bytes
    }

    #[test]
    fn watch_duration_is_explicit_bounded_and_requires_correlated_media() {
        let mut choice = json!({"type":"audio-bind-v1","playerId":1,"generation":"1"});
        let row = json!({"playerId":1,"generation":"1","mediaIdentity":"1:reviewed"});
        let list = [row.clone()];
        assert_eq!(
            reviewed_request(&choice, &list),
            Some((1, "1", WatchMode::Single))
        );
        assert_eq!(WatchMode::Single.limit(), Duration::from_secs(22));
        choice["captureSeconds"] = json!(31);
        assert_eq!(
            reviewed_request(&choice, &list),
            Some((1, "1", WatchMode::Pair))
        );
        assert_eq!(WatchMode::Pair.limit(), Duration::from_secs(38));
        assert!(reviewed_request(&choice, &[json!({"playerId":1,"generation":"1"})]).is_none());
        choice["captureSeconds"] = json!(63);
        assert_eq!(
            reviewed_request(&choice, &list),
            Some((1, "1", WatchMode::Long))
        );
        assert_eq!(WatchMode::Long.limit(), Duration::from_secs(70));
        assert_eq!(WatchMode::Long.capture_seconds(), Some(63));
        assert!(reviewed_request(&choice, &[json!({"playerId":1,"generation":"1"})]).is_none());
        for invalid in [
            json!(0),
            json!(15),
            json!(30),
            json!(32),
            json!(62),
            json!(64),
            json!("63"),
            json!(63.5),
            json!(9999),
            json!("31"),
            json!(null),
            json!(31.5),
        ] {
            choice["captureSeconds"] = invalid;
            assert!(reviewed_request(&choice, &list).is_none());
        }
        choice["captureSeconds"] = json!(63);
        choice["generation"] = json!("2");
        assert!(reviewed_request(&choice, &list).is_none());
    }

    #[test]
    fn end_reason_opt_in_fits_existing_bind_limit_at_maximum_identity() {
        let owner = u64::MAX;
        let generation = u64::MAX.to_string();
        let media = format!("{owner}:aabbccdd-1111-4444-8888-123456789abc");
        let list = [json!({"playerId":4,"generation":generation,"mediaIdentity":media})];
        let choice = json!({"type":CONTINUOUS_BIND,"playerId":4,
            "generation":generation,"mediaIdentity":media,"captureSeconds":383,"endReasonV1":true});
        assert!(choice.to_string().len() <= 256);
        assert_eq!(
            reviewed_request(&choice, &list),
            Some((4, generation.as_str(), WatchMode::Continuous(383)))
        );
    }

    #[test]
    fn continuous_watch_has_separate_exact_media_and_duration_negotiation() {
        let source = json!({"playerId":1,"generation":"8","mediaIdentity":"1:reviewed"});
        let list = [source.clone()];
        let mut choice = json!({"type":CONTINUOUS_BIND,"playerId":1,"generation":"8",
            "mediaIdentity":"1:reviewed","captureSeconds":60});
        for seconds in [60, 63, 127, 191, 383] {
            choice["captureSeconds"] = json!(seconds);
            let mode = WatchMode::Continuous(seconds);
            assert_eq!(reviewed_request(&choice, &list), Some((1, "8", mode)));
            assert_eq!(mode.capture_seconds(), Some(seconds));
            assert_eq!(mode.limit(), Duration::from_secs(u64::from(seconds) + 7));
        }
        for invalid in [
            json!(0),
            json!(31),
            json!(59),
            json!(384),
            json!(700),
            json!("191"),
            json!(191.5),
            json!(null),
            json!(u64::MAX),
        ] {
            choice["captureSeconds"] = invalid;
            assert!(reviewed_request(&choice, &list).is_none());
        }
        choice["captureSeconds"] = json!(191);
        assert!(reviewed_request(&choice, &[json!({"playerId":1,"generation":"8"})]).is_none());
        choice["mediaIdentity"] = json!("1:other");
        assert!(reviewed_request(&choice, &list).is_none());
        choice["mediaIdentity"] = json!("1:reviewed");
        choice["generation"] = json!("9");
        assert!(reviewed_request(&choice, &list).is_none());
        choice["generation"] = json!("8");
        choice["playerId"] = json!(2);
        assert!(reviewed_request(&choice, &list).is_none());
        choice["playerId"] = json!(1);
        // No old message type may request an arbitrary duration.
        choice["type"] = json!("audio-bind-v1");
        assert!(reviewed_request(&choice, &list).is_none());
        // Explicit legacy 63-second mode remains unchanged.
        choice["captureSeconds"] = json!(63);
        assert_eq!(
            reviewed_request(&choice, &list),
            Some((1, "8", WatchMode::Long))
        );
    }

    #[tokio::test]
    async fn explicit_ended_clock_retires_only_its_audio_watch() {
        for ended in [json!(true), json!("false"), json!(null)] {
            let mut registry = Registry::default();
            registry.start(1, 10, "A");
            registry.start(2, 20, "B");
            let mut a = registry.select(1, "1").unwrap();
            let mut b = registry.select(2, "2").unwrap();
            let mut clock = json!({"currentTime":59.9,"duration":60.0,
                "paused":false,"seeking":false,"playbackRate":1.0,"ended":false});
            registry.playback(1, 10, &clock);
            assert!(matches!(a.next().await, Ok(Packet::Playback(_))));
            registry.playback(2, 20, &clock);
            assert!(matches!(b.next().await, Ok(Packet::Playback(_))));
            clock["currentTime"] = json!(60.0);
            clock["ended"] = ended;
            // A different publisher cannot retire the selected scope.
            registry.playback(1, 20, &clock);
            assert!(registry.select(1, "1").is_some());
            registry.playback(1, 10, &clock);
            registry.pcm(1, 10, &pcm(1, 0.25));
            assert!(matches!(a.next().await, Err(EndReason::SourceRetired)));
            assert!(registry.select(1, "1").is_none());
            registry.pcm(2, 20, &pcm(2, -0.25));
            assert!(
                matches!(b.next().await, Ok(Packet::Pcm(data)) if data.as_ref() == pcm(2, -0.25))
            );
        }
    }

    #[tokio::test]
    async fn wrong_owner_cannot_write_clock_or_pcm_and_malformed_pcm_is_terminal() {
        let mut r = Registry::default();
        r.start(1, 10, "same title");
        r.start(2, 20, "same title");
        let mut a = r.select(1, "1").unwrap();
        let mut b = r.select(2, "2").unwrap();
        let play = json!({"currentTime":8.0,"duration":60.0,"paused":false,"seeking":false,"playbackRate":1.0,"url":"private"});
        r.pcm(1, 20, &pcm(1, 1.0));
        r.playback(1, 20, &play);
        assert!(matches!(
            a.events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        r.playback(1, 10, &play);
        let Ok(Packet::Playback(play)) = a.next().await else {
            panic!("expected clock")
        };
        assert!(!play.contains("private"));
        r.pcm(1, 10, &pcm(1, 0.25));
        r.pcm(2, 20, &pcm(2, -0.25));
        assert!(matches!(a.next().await, Ok(Packet::Pcm(data)) if data.as_ref() == pcm(1, 0.25)));
        r.pcm(1, 10, &pcm(1, 0.5)[..29]);
        assert!(matches!(a.next().await, Err(EndReason::SourceRetired)));
        assert!(r.select(1, "1").is_none());
        assert!(matches!(b.next().await, Ok(Packet::Pcm(data)) if data.as_ref() == pcm(2, -0.25)));
        r.playback(
            2,
            20,
            &json!({"currentTime":8.0,"paused":true,"seeking":false,"playbackRate":1.0}),
        );
        assert!(matches!(b.next().await, Err(EndReason::SourceRetired)));
    }

    #[tokio::test]
    async fn stalled_consumer_fails_instead_of_skipping() {
        let mut r = Registry::default();
        r.start(1, 10, "test");
        let mut a = r.select(1, "1").unwrap();
        for _ in 0..=CAPACITY {
            r.pcm(1, 10, &pcm(1, 0.25));
        }
        assert!(matches!(a.next().await, Err(EndReason::SubscriberLagged)));
    }

    async fn receive(ws: &mut Client) -> Message {
        timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }

    async fn send(ws: &mut Client, value: Value) {
        ws.send(Message::Text(value.to_string().into()))
            .await
            .unwrap();
    }

    async fn pong(ws: &mut Client) {
        send(ws, json!({"type":"ping"})).await;
        loop {
            let text = receive(ws).await;
            let msg: Value = serde_json::from_str(text.to_text().unwrap()).unwrap();
            if msg["type"] == "pong" {
                break;
            }
        }
    }

    async fn publisher(url: &str) -> Client {
        let (mut ws, _) = connect_async(url).await.unwrap();
        send(
            &mut ws,
            json!({"type":"hello","role":"browser-port-extension","protocolVersion":1}),
        )
        .await;
        let response: Value =
            serde_json::from_str(receive(&mut ws).await.to_text().unwrap()).unwrap();
        assert_eq!(response["capabilities"]["audioWatchV1"], true);
        ws
    }

    #[tokio::test]
    async fn retirement_detail_is_closed_and_generation_local() {
        let mut registry = Registry::default();
        registry.start(1, 1, "synthetic");
        let generation = registry.list()[0]["generation"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut selected = registry.select(1, &generation).unwrap();
        registry.stop(1, 2, Some(CLOCK_DETAIL));
        assert_eq!(selected.stopped.load(Ordering::Acquire), ACTIVE);
        registry.stop(1, 1, Some("arbitrary peer text"));
        assert_eq!(selected.next().await.err(), Some(EndReason::SourceRetired));
        assert_eq!(selected.stopped.load(Ordering::Acquire), RETIRED);
        registry.start(1, 1, "new");
        let next = registry.list()[0]["generation"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(next, generation);
        let mut fresh = registry.select(1, &next).unwrap();
        registry.stop(1, 1, Some(CLOCK_DETAIL));
        assert_eq!(fresh.next().await.err(), Some(EndReason::SourceRetired));
        assert_eq!(fresh.stopped.load(Ordering::Acquire), CLOCK_DISCONTINUITY);
        assert_eq!(selected.stopped.load(Ordering::Acquire), RETIRED);
    }

    #[tokio::test]
    async fn loopback_watch_never_follows_same_player_replacement() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let bind = address.to_string();
            let state = Arc::new(RwLock::new(SharedState::default()));
            let stop = Arc::new(AtomicBool::new(false));
            let next = Arc::new(AtomicU64::new(1));
            let outputs = Arc::new(Mutex::new(OutputProcessManager::new(&bind)));
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let (state, stop, next, outputs, bind) = (
                    state.clone(),
                    stop.clone(),
                    next.clone(),
                    outputs.clone(),
                    bind.clone(),
                );
                tokio::spawn(async move {
                    let _ = handle_connection(socket, state, next, &bind, stop, outputs).await;
                });
            }
        });
        let base = format!("ws://{address}/");
        let endpoint = format!("ws://{address}{PATH}");
        let mut req = endpoint.as_str().into_client_request().unwrap();
        req.headers_mut()
            .insert("origin", "https://example.invalid".parse().unwrap());
        assert!(matches!(connect_async(req).await.unwrap_err(),
            tokio_tungstenite::tungstenite::Error::Http(resp) if resp.status().as_u16() == 403));
        let mut a = publisher(&base).await;
        let mut b = publisher(&base).await;
        let announce = |player| {
            json!({"type":"audio-source-v1","state":"start","playerId":player,"title":"same",
            "mediaKey":"aabbccdd-1111-4444-8888-123456789abc"})
        };
        send(&mut a, announce(1)).await;
        pong(&mut a).await;
        send(&mut b, announce(2)).await;
        pong(&mut b).await;
        let (mut listen, _) = connect_async(&endpoint).await.unwrap();
        let list: Value =
            serde_json::from_str(receive(&mut listen).await.to_text().unwrap()).unwrap();
        assert_eq!(list["type"], "audio-sources-v1");
        assert_eq!(list["pairedCaptureV1"], true);
        assert_eq!(list["longCaptureV1"], true);
        assert_eq!(list["endReasonV1"], true);
        assert_eq!(
            list["continuousCaptureV1"],
            json!({"minSeconds":60,"maxSeconds":383})
        );
        assert_eq!(list["sources"].as_array().unwrap().len(), 2);
        let choice = json!({"type":"audio-bind-v1","playerId":1,"generation":list["sources"][0]["generation"]});
        send(&mut listen, choice.clone()).await;
        let bound: Value =
            serde_json::from_str(receive(&mut listen).await.to_text().unwrap()).unwrap();
        assert_eq!(bound["type"], "audio-bound-v1");
        assert!(bound.get("captureSeconds").is_none());
        assert!(bound.get("endReasonV1").is_none());
        let (mut paired, _) = connect_async(&endpoint).await.unwrap();
        let _: Value = serde_json::from_str(receive(&mut paired).await.to_text().unwrap()).unwrap();
        let mut pair_choice = choice.clone();
        pair_choice["captureSeconds"] = json!(31);
        send(&mut paired, pair_choice).await;
        let pair_bound: Value =
            serde_json::from_str(receive(&mut paired).await.to_text().unwrap()).unwrap();
        assert_eq!(pair_bound["type"], "audio-bound-v1");
        assert_eq!(pair_bound["captureSeconds"], 31);
        assert_eq!(pair_bound["generation"], bound["generation"]);
        let (mut long, _) = connect_async(&endpoint).await.unwrap();
        let _: Value = serde_json::from_str(receive(&mut long).await.to_text().unwrap()).unwrap();
        let mut long_choice = choice.clone();
        long_choice["captureSeconds"] = json!(63);
        send(&mut long, long_choice.clone()).await;
        let long_bound: Value =
            serde_json::from_str(receive(&mut long).await.to_text().unwrap()).unwrap();
        assert_eq!(long_bound["type"], "audio-bound-v1");
        assert_eq!(long_bound["captureSeconds"], 63);
        assert_eq!(long_bound["generation"], bound["generation"]);
        let (mut continuous, _) = connect_async(&endpoint).await.unwrap();
        let _ = receive(&mut continuous).await;
        let mut full_choice = choice.clone();
        full_choice["type"] = json!(CONTINUOUS_BIND);
        full_choice["captureSeconds"] = json!(383);
        full_choice["mediaIdentity"] = list["sources"][0]["mediaIdentity"].clone();
        full_choice["endReasonV1"] = json!(true);
        send(&mut continuous, full_choice.clone()).await;
        let full_bound: Value =
            serde_json::from_str(receive(&mut continuous).await.to_text().unwrap()).unwrap();
        assert_eq!(full_bound["type"], CONTINUOUS_BOUND);
        assert_eq!(full_bound["captureSeconds"], 383);
        assert_eq!(full_bound["endReasonV1"], true);
        assert_eq!(full_bound["generation"], bound["generation"]);
        assert_eq!(full_bound["mediaIdentity"], full_choice["mediaIdentity"]);
        let (mut wrong_identity, _) = connect_async(&endpoint).await.unwrap();
        let _ = receive(&mut wrong_identity).await;
        let mut wrong_choice = full_choice;
        wrong_choice["mediaIdentity"] = list["sources"][1]["mediaIdentity"].clone();
        send(&mut wrong_identity, wrong_choice).await;
        let denied: Value =
            serde_json::from_str(receive(&mut wrong_identity).await.to_text().unwrap()).unwrap();
        assert_eq!(denied["type"], "audio-ended-v1");

        let (mut other, _) = connect_async(&endpoint).await.unwrap();
        let _: Value = serde_json::from_str(receive(&mut other).await.to_text().unwrap()).unwrap();
        let other_choice = json!({"type":"audio-bind-v1","playerId":2,
            "generation":list["sources"][1]["generation"],"captureSeconds":63,"endReasonV1":true});
        send(&mut other, other_choice).await;
        let other_bound: Value =
            serde_json::from_str(receive(&mut other).await.to_text().unwrap()).unwrap();
        assert_eq!(other_bound["captureSeconds"], 63);
        assert_eq!(other_bound["endReasonV1"], true);
        b.send(Message::Binary(pcm(1, 1.0).into())).await.unwrap();
        b.send(Message::Binary(pcm(2, 1.0).into())).await.unwrap();
        pong(&mut b).await;
        send(
            &mut a,
            json!({"type":"playback","playerId":1,"currentTime":8.0,"duration":60.0,
            "paused":false,"seeking":false,"playbackRate":1.0,"title":"private"}),
        )
        .await;
        a.send(Message::Binary(pcm(1, 0.25).into())).await.unwrap();
        let clock = receive(&mut listen).await;
        assert!(!clock.to_text().unwrap().contains("private"));
        assert_eq!(
            receive(&mut listen).await.into_data().as_ref(),
            pcm(1, 0.25)
        );
        assert_eq!(receive(&mut paired).await, clock);
        assert_eq!(
            receive(&mut paired).await.into_data().as_ref(),
            pcm(1, 0.25)
        );
        assert_eq!(receive(&mut continuous).await, clock);
        assert_eq!(
            receive(&mut continuous).await.into_data().as_ref(),
            pcm(1, 0.25)
        );
        assert_eq!(receive(&mut long).await, clock);
        assert_eq!(receive(&mut long).await.into_data().as_ref(), pcm(1, 0.25));
        assert_eq!(receive(&mut other).await.into_data().as_ref(), pcm(2, 1.0));
        let (mut stale, _) = connect_async(&endpoint).await.unwrap();
        let _ = receive(&mut stale).await;
        send(&mut a, announce(1)).await;
        pong(&mut a).await;
        a.send(Message::Binary(pcm(1, -0.25).into())).await.unwrap();
        assert!(receive(&mut listen).await.is_close());
        assert!(receive(&mut paired).await.is_close());
        assert!(receive(&mut long).await.is_close());
        let terminal: Value =
            serde_json::from_str(receive(&mut continuous).await.to_text().unwrap()).unwrap();
        assert_eq!(
            terminal,
            json!({"type":"audio-ended-v1","playerId":1,
            "generation":full_bound["generation"],"reason":"source-retired"})
        );
        assert!(receive(&mut continuous).await.is_close());
        b.send(Message::Binary(pcm(2, -0.5).into())).await.unwrap();
        assert_eq!(receive(&mut other).await.into_data().as_ref(), pcm(2, -0.5));
        // A subsequent bind is still not permission to follow a new source.
        send(&mut stale, long_choice).await;
        let ended: Value =
            serde_json::from_str(receive(&mut stale).await.to_text().unwrap()).unwrap();
        assert_eq!(ended["type"], "audio-ended-v1");
        // A reported clock fault is attributable only to the new A
        // generation's owning publisher. Legacy clients still only close.
        let (mut clock_watch, _) = connect_async(&endpoint).await.unwrap();
        let fresh: Value =
            serde_json::from_str(receive(&mut clock_watch).await.to_text().unwrap()).unwrap();
        let generation = fresh["sources"][0]["generation"].clone();
        let (mut legacy_clock_watch, _) = connect_async(&endpoint).await.unwrap();
        let _ = receive(&mut legacy_clock_watch).await;
        let choice = json!({"type":"audio-bind-v1","playerId":1,"generation":generation});
        send(&mut legacy_clock_watch, choice.clone()).await;
        let _ = receive(&mut legacy_clock_watch).await;
        let mut opted = choice;
        opted["endReasonV1"] = json!(true);
        send(&mut clock_watch, opted).await;
        let bound: Value =
            serde_json::from_str(receive(&mut clock_watch).await.to_text().unwrap()).unwrap();
        assert_eq!(bound["generation"], generation);
        let stop = json!({"type":"audio-source-v1","state":"stop","playerId":1,"sourceDetail":CLOCK_DETAIL});
        send(&mut b, stop.clone()).await;
        pong(&mut b).await;
        a.send(Message::Binary(pcm(1, 0.75).into())).await.unwrap();
        assert_eq!(
            receive(&mut clock_watch).await.into_data().as_ref(),
            pcm(1, 0.75)
        );
        assert_eq!(
            receive(&mut legacy_clock_watch).await.into_data().as_ref(),
            pcm(1, 0.75)
        );
        send(&mut a, stop).await;
        let terminal: Value =
            serde_json::from_str(receive(&mut clock_watch).await.to_text().unwrap()).unwrap();
        assert_eq!(
            terminal,
            json!({"type":"audio-ended-v1","playerId":1,"generation":generation,
            "reason":"source-retired","sourceDetail":CLOCK_DETAIL})
        );
        assert!(receive(&mut clock_watch).await.is_close());
        assert!(receive(&mut legacy_clock_watch).await.is_close());
        b.send(Message::Binary(pcm(2, 0.75).into())).await.unwrap();
        assert_eq!(receive(&mut other).await.into_data().as_ref(), pcm(2, 0.75));
        // Other deck kept delivering; its own PCM deadline still terminates
        // without borrowing the retired A generation or extending the watch.
        let terminal: Value =
            serde_json::from_str(receive(&mut other).await.to_text().unwrap()).unwrap();
        assert_eq!(
            terminal,
            json!({"type":"audio-ended-v1","playerId":2,
            "generation":other_bound["generation"],"reason":"pcm-timeout"})
        );
        assert!(receive(&mut other).await.is_close());
        server.abort();
    }
}

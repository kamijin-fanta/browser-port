use crate::{ConnId, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::{
    net::TcpStream,
    sync::{broadcast, mpsc, oneshot, RwLock},
    time::{timeout, Duration, Instant},
};
use tokio_tungstenite::{
    tungstenite::{Bytes, Message},
    WebSocketStream,
};

pub(crate) const PATH: &str = "/video-watch-v1";
pub(crate) const CONTROL_PATH: &str = "/video-control-v1";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(2);
const PLAYBACK_FRESH: Duration = Duration::from_millis(750);
const PLAYER_COUNT: usize = 4;
const CAPACITY: usize = 4;
const MAX_FRAME: usize = 4 * 1024 * 1024 + 20;
const RESPONSE: Duration = Duration::from_secs(30);
const SEND: Duration = Duration::from_millis(250);

pub(crate) struct Registry {
    instance: String,
    players: [Option<Source>; PLAYER_COUNT],
    generation: u64,
    request_id: u64,
    diagnostics: bool,
}

impl Default for Registry {
    fn default() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let boot = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            instance: format!(
                "{}-{}-{}",
                std::process::id(),
                boot.as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ),
            players: Default::default(),
            generation: 0,
            request_id: 0,
            diagnostics: std::env::var("BROWSER_PORT_VIDEO_WATCH_DIAGNOSTICS").as_deref()
                == Ok("1"),
        }
    }
}

struct Source {
    owner: ConnId,
    generation: u64,
    title: String,
    media_identity: Option<String>,
    youtube_page_video_id: Option<String>,
    controls: Option<Controls>,
    stopped: Arc<AtomicBool>,
    frames: broadcast::Sender<VideoFrame>,
    ingress: Option<Arc<Mutex<IngressTiming>>>,
}

// No additional media allocation. The diagnostic timestamp is local to this
// Agent and is absent when diagnostics are off.
#[derive(Clone)]
struct VideoFrame {
    payload: Bytes,
    enqueued: Option<Instant>,
}

#[derive(Default)]
struct IngressTiming {
    count: u64,
    last: Option<Instant>,
    min_gap: Option<Duration>,
    max_gap: Duration,
}

impl IngressTiming {
    fn record(&mut self, now: Instant) {
        self.count = self.count.saturating_add(1);
        if let Some(previous) = self.last.replace(now) {
            let gap = now.saturating_duration_since(previous);
            self.min_gap = Some(self.min_gap.map_or(gap, |old| old.min(gap)));
            self.max_gap = self.max_gap.max(gap);
        }
    }
    fn summary(&self, now: Instant) -> String {
        format!(
            "source_enqueued={} source_min_gap_us={:?} source_max_gap_us={} source_last_age_us={:?}",
            self.count,
            self.min_gap.map(|d| d.as_micros()),
            self.max_gap.as_micros(),
            self.last.map(|at| now.saturating_duration_since(at).as_micros())
        )
    }
}

struct Controls {
    token: String,
    rate_allowed: bool,
    loop_allowed: bool,
    sender: mpsc::UnboundedSender<Message>,
    pending: Option<(String, oneshot::Sender<&'static str>)>,
    playback: Option<PlaybackState>,
}

/// A receipt clock is local to this Agent. The extension's wall clock or
/// capture PTS is not a trustworthy age estimate for browser media time.
struct PlaybackState {
    at: Instant,
    current_time: f64,
    duration: f64,
    rate: f64,
    paused: bool,
    seeking: bool,
    ended: bool,
    looping: Option<bool>,
    seek_epoch: Option<u64>,
    guarded_play: bool,
}

impl PlaybackState {
    fn parse(value: &Value, at: Instant) -> Option<Self> {
        let duration = value["duration"]
            .as_f64()
            .filter(|d| *d > 0.0 && *d <= 604_800.0)?;
        let current_time = value["currentTime"]
            .as_f64()
            .filter(|t| (0.0..=duration).contains(t))?;
        let rate = value["playbackRate"]
            .as_f64()
            .filter(|r| (0.25..=4.0).contains(r))?;
        Some(Self {
            at,
            current_time,
            duration,
            rate,
            paused: value["paused"].as_bool()?,
            seeking: value["seeking"].as_bool()?,
            ended: value["ended"].as_bool()?,
            seek_epoch: match value.get("seekEpoch") {
                Some(v) => Some(v.as_u64().filter(|n| *n <= 9_007_199_254_740_991)?),
                None => None,
            },
            guarded_play: value["guardedPlayV1"] == true,
            looping: match value.get("loop") {
                Some(v) => Some(v.as_bool()?),
                None => None,
            },
        })
    }

    fn fresh(&self, now: Instant) -> Option<Value> {
        let age = now.checked_duration_since(self.at)?;
        if age >= PLAYBACK_FRESH {
            return None;
        }
        let mut state = json!({
            "currentTime":self.current_time, "duration":self.duration, "playbackRate":self.rate,
            "paused":self.paused, "seeking":self.seeking, "ended":self.ended,
            "ageMs":u64::try_from(age.as_millis()).ok()?,
        });
        if let Some(epoch) = self.seek_epoch {
            state["seekEpoch"] = json!(epoch);
            if self.guarded_play {
                state["guardedPlayV1"] = json!(true);
            }
        }
        if let Some(looping) = self.looping {
            state["loop"] = json!(looping);
        }
        Some(state)
    }
}

struct Command {
    kind: String,
    player_id: u32,
    generation: String,
    token: String,
    action: String,
    time: Option<f64>,
    rate: Option<f64>,
    looping: Option<bool>,
    expected_seek_epoch: Option<u64>,
    expected_paused_position_cs: Option<u64>,
}

impl Command {
    fn parse(text: &str) -> Option<Self> {
        let json: Value = serde_json::from_str(text).ok()?;
        let fields = json.as_object()?;
        if fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "type"
                    | "playerId"
                    | "generation"
                    | "token"
                    | "action"
                    | "time"
                    | "rate"
                    | "loop"
                    | "expectedSeekEpoch"
                    | "expectedPausedPositionCs"
            )
        }) {
            return None;
        }
        Some(Self {
            kind: json["type"].as_str()?.into(),
            player_id: u32::try_from(json["playerId"].as_u64()?).ok()?,
            generation: json["generation"].as_str()?.into(),
            token: json["token"].as_str()?.into(),
            action: json["action"].as_str()?.into(),
            time: match fields.get("time") {
                Some(value) => Some(value.as_f64()?),
                None => None,
            },
            rate: match fields.get("rate") {
                Some(value) => Some(value.as_f64()?),
                None => None,
            },
            expected_seek_epoch: match fields.get("expectedSeekEpoch") {
                Some(v) => Some(v.as_u64().filter(|n| *n <= 9_007_199_254_740_991)?),
                None => None,
            },
            expected_paused_position_cs: match fields.get("expectedPausedPositionCs") {
                Some(v) => Some(v.as_u64().filter(|n| *n <= 60_480_000)?),
                None => None,
            },
            looping: match fields.get("loop") {
                Some(value) => Some(value.as_bool()?),
                None => None,
            },
        })
    }
}

fn valid_token(token: &str) -> bool {
    token.len() == 36
        && token.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

impl Drop for Source {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
    }
}

struct Selected {
    stopped: Arc<AtomicBool>,
    frames: broadcast::Receiver<VideoFrame>,
    ingress: Option<Arc<Mutex<IngressTiming>>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WatchEnd {
    SourceRetired,
    SubscriberLagged(u64),
    SourceChannelClosed,
    SubscriberClosed,
    SubscriberMessage,
    SubscriberReadError,
    SendTimeout,
    SendError,
}

impl WatchEnd {
    fn label(self) -> &'static str {
        match self {
            Self::SourceRetired => "source-retired",
            Self::SubscriberLagged(_) => "subscriber-lagged",
            Self::SourceChannelClosed => "source-channel-closed",
            Self::SubscriberClosed => "subscriber-closed",
            Self::SubscriberMessage => "subscriber-message",
            Self::SubscriberReadError => "subscriber-read-error",
            Self::SendTimeout => "send-timeout",
            Self::SendError => "send-error",
        }
    }

    fn report(self, enabled: bool, player: u32) {
        if enabled {
            // Only bounded numeric player and static reason; never titles,
            // generation IDs, endpoints, tokens, payloads or error strings.
            eprintln!(
                "BrowserPort video-watch ended player={player} reason={}",
                self.label()
            );
        }
    }
}

// Only enabled by the existing opt-in watch diagnostics. Keep bounded
// timing/counter metadata, independent of source identity or message bytes.
// A long gap before dequeue and a slow socket send have different remedies.
#[derive(Default)]
struct WatchTiming {
    last_dequeue: Option<Instant>,
    last_dequeue_gap: Duration,
    max_dequeue_gap: Duration,
    last_send: Duration,
    max_send: Duration,
    max_pending: usize,
    last_queue_age: Option<Duration>,
    max_queue_age: Option<Duration>,
    sent_count: u64,
}

impl WatchTiming {
    fn dequeued(&mut self, now: Instant, pending: usize, enqueued: Option<Instant>) {
        if let Some(previous) = self.last_dequeue.replace(now) {
            self.last_dequeue_gap = now.saturating_duration_since(previous);
            self.max_dequeue_gap = self.max_dequeue_gap.max(self.last_dequeue_gap);
        }
        self.max_pending = self.max_pending.max(pending);
        if let Some(at) = enqueued {
            let age = now.saturating_duration_since(at);
            self.last_queue_age = Some(age);
            self.max_queue_age = Some(self.max_queue_age.map_or(age, |old| old.max(age)));
        }
    }

    fn sent(&mut self, elapsed: Duration, flushed: bool) {
        self.last_send = elapsed;
        self.max_send = self.max_send.max(elapsed);
        self.sent_count = self.sent_count.saturating_add(u64::from(flushed));
    }

    fn summary(&self, now: Instant, reason: WatchEnd) -> String {
        let since_dequeue_us = self
            .last_dequeue
            .map(|at| now.saturating_duration_since(at).as_micros());
        let missed = match reason {
            WatchEnd::SubscriberLagged(missed) => missed,
            _ => 0,
        };
        format!(
            "sent={} missed={} max_pending={} last_dequeue_gap_us={} max_dequeue_gap_us={} since_dequeue_us={:?} last_send_us={} max_send_us={}",
            self.sent_count, missed, self.max_pending, self.last_dequeue_gap.as_micros(),
            self.max_dequeue_gap.as_micros(), since_dequeue_us, self.last_send.as_micros(),
            self.max_send.as_micros()
        )
    }
}

impl Selected {
    #[cfg(test)]
    async fn next(&mut self) -> Result<Bytes, WatchEnd> {
        self.next_frame().await.map(|frame| frame.payload)
    }

    async fn next_frame(&mut self) -> Result<VideoFrame, WatchEnd> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(WatchEnd::SourceRetired);
        }
        let received = self.frames.recv().await;
        // Retirement wins even if a previously queued packet or lag was
        // reported. Do not deliver a packet from the invalid generation.
        if self.stopped.load(Ordering::Acquire) {
            return Err(WatchEnd::SourceRetired);
        }
        received.map_err(|error| match error {
            broadcast::error::RecvError::Lagged(missed) => WatchEnd::SubscriberLagged(missed),
            broadcast::error::RecvError::Closed => WatchEnd::SourceChannelClosed,
        })
    }
}

fn index(player: u32) -> Option<usize> {
    usize::try_from(player.checked_sub(1)?)
        .ok()
        .filter(|i| *i < PLAYER_COUNT)
}

impl Registry {
    pub(crate) fn instance(&self) -> &str {
        &self.instance
    }

    #[cfg(test)]
    pub(crate) fn start(&mut self, player: u32, owner: ConnId, title: &str) {
        self.start_with_media(player, owner, title, None, None);
    }

    pub(crate) fn start_with_media(
        &mut self,
        player: u32,
        owner: ConnId,
        title: &str,
        key: Option<&str>,
        youtube_page_video_id: Option<&str>,
    ) {
        let Some(idx) = index(player) else { return };
        let Some(generation) = self.generation.checked_add(1) else {
            return;
        };
        self.generation = generation;
        let (frames, _) = broadcast::channel(CAPACITY);
        self.players[idx] = Some(Source {
            owner,
            generation,
            title: title.chars().take(96).filter(|c| !c.is_control()).collect(),
            media_identity: crate::watch_media_identity(owner, key),
            youtube_page_video_id: youtube_page_video_id
                .filter(|id| {
                    id.len() == 11
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                })
                .map(str::to_owned),
            controls: None,
            stopped: Arc::new(AtomicBool::new(false)),
            frames,
            ingress: self
                .diagnostics
                .then(|| Arc::new(Mutex::new(IngressTiming::default()))),
        });
    }

    pub(crate) fn stop(&mut self, player: u32, owner: ConnId) {
        let Some(slot) = index(player).map(|i| &mut self.players[i]) else {
            return;
        };
        if slot.as_ref().is_some_and(|s| s.owner == owner) {
            *slot = None;
        }
    }

    pub(crate) fn disconnect(&mut self, owner: ConnId) {
        for slot in &mut self.players {
            if slot.as_ref().is_some_and(|s| s.owner == owner) {
                *slot = None;
            }
        }
    }

    pub(crate) fn send(&self, player: u32, owner: ConnId, payload: &Bytes) -> bool {
        let Some(source) = index(player).and_then(|i| self.players[i].as_ref()) else {
            return false;
        };
        if source.owner == owner
            && source.frames.receiver_count() != 0
            && payload.len() <= MAX_FRAME
        {
            // The complete immutable WebSocket message is already owned.
            let enqueued = source.ingress.as_ref().map(|ingress| {
                let now = Instant::now();
                if let Ok(mut timing) = ingress.lock() {
                    timing.record(now);
                }
                now
            });
            return source
                .frames
                .send(VideoFrame {
                    payload: payload.clone(),
                    enqueued,
                })
                .is_ok();
        }
        false
    }

    pub(super) fn list(&self) -> Vec<Value> {
        self.players
            .iter()
            .enumerate()
            .filter_map(|(i, source)| {
                let source = source.as_ref()?;
                let mut row = json!({
                    "playerId": i + 1,
                    "generation": source.generation.to_string(),
                    "title": source.title
                });
                if let Some(identity) = &source.media_identity {
                    row["mediaIdentity"] = json!(identity);
                }
                if let Some(id) = &source.youtube_page_video_id {
                    row["youtubePageVideoId"] = json!(id);
                }
                Some(row)
            })
            .collect()
    }

    pub(crate) fn grant(
        &mut self,
        player: u32,
        owner: ConnId,
        token: Option<&str>,
        rate_allowed: bool,
        loop_allowed: bool,
        sender: &mpsc::UnboundedSender<Message>,
    ) {
        let Some(source) = index(player).and_then(|i| self.players[i].as_mut()) else {
            return;
        };
        if source.owner != owner {
            return;
        }
        source.controls = token
            .filter(|token| valid_token(token))
            .map(|token| Controls {
                token: token.into(),
                rate_allowed,
                loop_allowed,
                sender: sender.clone(),
                pending: None,
                playback: None,
            });
    }

    pub(crate) fn observe_playback(&mut self, player: u32, owner: ConnId, value: &Value) {
        self.observe_playback_at(player, owner, value, Instant::now());
    }

    fn observe_playback_at(&mut self, player: u32, owner: ConnId, value: &Value, now: Instant) {
        let Some(source) = index(player).and_then(|i| self.players[i].as_mut()) else {
            return;
        };
        if source.owner != owner {
            return;
        }
        let Some(grant) = source.controls.as_mut() else {
            return;
        };
        if value["token"] != grant.token
            || grant
                .pending
                .as_ref()
                .is_some_and(|(_, tx)| !tx.is_closed())
        {
            return;
        }
        // An invalid sample from the current grant makes it unavailable,
        // rather than extending the previous position across unknown media.
        grant.playback = PlaybackState::parse(value, now);
    }

    pub(crate) fn resolve(&mut self, player: u32, owner: ConnId, value: &Value) {
        let Some(source) = index(player).and_then(|i| self.players[i].as_mut()) else {
            return;
        };
        if source.owner != owner {
            return;
        }
        let Some(grant) = source.controls.as_mut() else {
            return;
        };
        if value["token"] != grant.token
            || !grant
                .pending
                .as_ref()
                .is_some_and(|(id, _)| value["requestId"] == *id)
        {
            return;
        }
        let status = match value["status"].as_str() {
            Some("accepted") => "accepted",
            Some("not-seekable") => "not-seekable",
            Some("rejected") => "rejected",
            _ => return,
        };
        if let Some((_, response)) = grant.pending.take() {
            let _ = response.send(status);
        }
    }

    fn list_controls(&self) -> Vec<Value> {
        self.list_controls_at(Instant::now())
    }

    fn list_controls_at(&self, now: Instant) -> Vec<Value> {
        self.players
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let source = s.as_ref()?;
                let grant = source.controls.as_ref()?;
                let mut row = json!({
                    "playerId": i + 1, "generation": source.generation.to_string(),
                    "title": source.title, "token": grant.token
                });
                // Do not widen old grants: absence means rate is not allowed.
                if grant.rate_allowed {
                    row["rateAllowed"] = json!(true);
                }
                if grant.loop_allowed {
                    row["loopAllowed"] = json!(true);
                }
                if let Some(playback) = grant
                    .playback
                    .as_ref()
                    .filter(|_| {
                        !grant
                            .pending
                            .as_ref()
                            .is_some_and(|(_, tx)| !tx.is_closed())
                    })
                    .and_then(|sample| sample.fresh(now))
                {
                    row["playback"] = playback;
                }
                Some(row)
            })
            .collect()
    }

    fn dispatch(&mut self, cmd: Command) -> Option<oneshot::Receiver<&'static str>> {
        if cmd.kind != "video-control-v1" || !valid_token(&cmd.token) {
            return None;
        }
        match (cmd.action.as_str(), cmd.time, cmd.rate, cmd.looping) {
            ("play" | "pause", None, None, None) => {}
            ("seek", Some(time), None, None) if (0.0..=604_800.0).contains(&time) => {}
            ("rate", None, Some(rate), None) if (0.5..=2.0).contains(&rate) => {}
            ("loop", None, None, Some(_)) => {}
            _ => return None,
        }
        // A guarded play is a separate opt-in command shape. Both exact
        // paused position and seek epoch are mandatory; legacy Play is unchanged.
        let guarded_play = cmd.action == "play"
            && cmd.expected_paused_position_cs.is_some()
            && cmd.expected_seek_epoch.is_some();
        if (cmd.expected_paused_position_cs.is_some() && !guarded_play)
            || (cmd.expected_seek_epoch.is_some()
                && !guarded_play
                && !matches!(cmd.action.as_str(), "seek" | "rate"))
        {
            return None;
        }
        let source = self.players[index(cmd.player_id)?].as_mut()?;
        if cmd.generation != source.generation.to_string() {
            return None;
        }
        let grant = source.controls.as_mut()?;
        if cmd.token != grant.token
            || (cmd.action == "rate" && !grant.rate_allowed)
            || (cmd.action == "loop" && !grant.loop_allowed)
            || cmd.expected_seek_epoch.is_some_and(|epoch| {
                !grant.playback.as_ref().is_some_and(|p| {
                    p.seek_epoch == Some(epoch)
                        && !p.seeking
                        && !p.ended
                        && p.fresh(Instant::now()).is_some()
                        && (!guarded_play
                            || (p.guarded_play
                                && p.paused
                                && (p.rate - 1.0).abs() <= 0.000_001
                                && p.current_time < p.duration
                                && Some((p.current_time * 100.0).round() as u64)
                                    == cmd.expected_paused_position_cs))
                })
            })
            || grant
                .pending
                .as_ref()
                .is_some_and(|(_, tx)| !tx.is_closed())
        {
            return None;
        }
        // Route via the capture owner's connection, never the mutable player route.
        // Expiry is also checked by the extension immediately before touching media.
        let expiry = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .checked_add(COMMAND_TIMEOUT)?;
        self.request_id = self.request_id.checked_add(1)?;
        let id = self.request_id.to_string();
        let (response, receiver) = oneshot::channel();
        let mut payload = json!({
            "type":"video-control-command-v1", "playerId":cmd.player_id, "token":grant.token,
            "requestId": id, "action": cmd.action, "expiresMs": u64::try_from(expiry.as_millis()).ok()?,
        });
        if let Some(time) = cmd.time {
            payload["time"] = json!(time);
        }
        if let Some(rate) = cmd.rate {
            payload["rate"] = json!(rate);
        }
        if let Some(looping) = cmd.looping {
            payload["loop"] = json!(looping);
        }
        if let Some(epoch) = cmd.expected_seek_epoch {
            payload["expectedSeekEpoch"] = json!(epoch);
        }
        if let Some(position) = cmd.expected_paused_position_cs {
            payload["expectedPausedPositionCs"] = json!(position);
        }
        // A command can change media time/state even if its reply is lost.
        grant.playback = None;
        grant
            .sender
            .send(Message::Text(payload.to_string().into()))
            .ok()?;
        grant.pending = Some((id, response));
        Some(receiver)
    }

    fn select(&self, player: u32, generation: &str) -> Option<Selected> {
        let source = self.players[index(player)?].as_ref()?;
        if generation != source.generation.to_string() {
            return None;
        }
        Some(Selected {
            stopped: Arc::clone(&source.stopped),
            frames: source.frames.subscribe(),
            ingress: source.ingress.clone(),
        })
    }
}

pub(crate) async fn serve(
    mut ws: WebSocketStream<TcpStream>,
    registry: Arc<RwLock<Registry>>,
) -> anyhow::Result<()> {
    let (list, instance) = {
        let r = registry.read().await;
        (r.list(), r.instance.clone())
    };
    let hello = json!({"type":"video-sources-v1", "protocolVersion":PROTOCOL_VERSION,
        "instance":instance, "sources": list});
    timeout(SEND, ws.send(Message::Text(hello.to_string().into()))).await??;
    let choice = match timeout(RESPONSE, ws.next()).await {
        Ok(Some(Ok(Message::Text(text)))) if text.len() <= 256 => {
            serde_json::from_str::<Value>(&text).ok()
        }
        _ => None,
    };
    let request = choice.as_ref().and_then(|choice| {
        if choice["type"] != "video-bind-v1" {
            return None;
        }
        let player = u32::try_from(choice["playerId"].as_u64()?).ok()?;
        let generation = choice["generation"].as_str()?;
        list.iter()
            .any(|source| source["playerId"] == player && source["generation"] == generation)
            .then_some((player, generation))
    });
    let selected = match request {
        Some((player, generation)) => registry
            .read()
            .await
            .select(player, generation)
            .map(|sender| (sender, player, generation)),
        None => None,
    };
    let Some((mut selected, player, generation)) = selected else {
        let error = json!({"type":"video-ended-v1","reason":"selection no longer available"});
        let _ = timeout(SEND, ws.send(Message::Text(error.to_string().into()))).await;
        let _ = timeout(SEND, ws.close(None)).await;
        return Ok(());
    };
    let bound = json!({"type":"video-bound-v1","playerId":player,"generation":generation});
    timeout(SEND, ws.send(Message::Text(bound.to_string().into()))).await??;
    let diagnostics = selected.ingress.is_some();
    let mut timing = diagnostics.then(WatchTiming::default);
    let reason = loop {
        let frame = tokio::select! {
            biased;
            // This socket is read-only after the explicit selection. Preserve
            // old fail-closed behavior for every inbound message.
            inbound = ws.next() => break match inbound {
                None | Some(Ok(Message::Close(_))) => WatchEnd::SubscriberClosed,
                Some(Ok(_)) => WatchEnd::SubscriberMessage,
                Some(Err(_)) => WatchEnd::SubscriberReadError,
            },
            frame = selected.next_frame() => frame,
        };
        let frame = match frame {
            Ok(frame) => frame,
            Err(reason) => break reason,
        };
        if selected.stopped.load(Ordering::Acquire) {
            break WatchEnd::SourceRetired;
        }
        let before_send = timing.as_mut().map(|timing| {
            let now = Instant::now();
            timing.dequeued(now, selected.frames.len(), frame.enqueued);
            now
        });
        let result = timeout(SEND, ws.send(Message::Binary(frame.payload))).await;
        if let (Some(timing), Some(before_send)) = (timing.as_mut(), before_send) {
            timing.sent(before_send.elapsed(), matches!(result, Ok(Ok(()))));
        }
        match result {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                report_watch_end(
                    diagnostics,
                    player,
                    timing.as_ref(),
                    selected.ingress.as_deref(),
                    WatchEnd::SendError,
                );
                return Err(err.into());
            }
            Err(err) => {
                report_watch_end(
                    diagnostics,
                    player,
                    timing.as_ref(),
                    selected.ingress.as_deref(),
                    WatchEnd::SendTimeout,
                );
                return Err(err.into());
            }
        }
    };
    report_watch_end(
        diagnostics,
        player,
        timing.as_ref(),
        selected.ingress.as_deref(),
        reason,
    );
    let _ = timeout(SEND, ws.close(None)).await;
    Ok(())
}

fn report_watch_end(
    enabled: bool,
    player: u32,
    timing: Option<&WatchTiming>,
    ingress: Option<&Mutex<IngressTiming>>,
    reason: WatchEnd,
) {
    // Keep the existing reason line stable for acceptance tools.
    reason.report(enabled, player);
    if let Some(timing) = timing {
        eprintln!(
            "BrowserPort video-watch timing player={player} {}",
            timing.summary(Instant::now(), reason)
        );
        // Source-generation aggregates include enqueues not received by this
        // watcher, including packets lost to a slow receiver. This is not
        // sender wall-time or a media-clock measurement.
        let source_summary = ingress.and_then(|source| {
            source
                .lock()
                .ok()
                .map(|timing| timing.summary(Instant::now()))
        });
        if let Some(source_summary) = source_summary {
            eprintln!(
                "BrowserPort video-watch ingress player={player} {} last_queue_age_us={:?} max_queue_age_us={:?}",
                source_summary,
                timing.last_queue_age.map(|d| d.as_micros()),
                timing.max_queue_age.map(|d| d.as_micros())
            );
        }
    }
}

// This companion endpoint never subscribes to media or mutates a watch.
pub(crate) async fn serve_control(
    mut ws: WebSocketStream<TcpStream>,
    registry: Arc<RwLock<Registry>>,
) -> anyhow::Result<()> {
    let (choices, instance) = {
        let r = registry.read().await;
        (r.list_controls(), r.instance.clone())
    };
    let hello = json!({"type":"video-controls-v1","instance":instance,"sources":choices});
    timeout(SEND, ws.send(Message::Text(hello.to_string().into()))).await??;
    let request = match timeout(RESPONSE, ws.next()).await {
        Ok(Some(Ok(Message::Text(text)))) if text.len() <= 384 => Command::parse(&text),
        _ => None,
    };
    let response = match request {
        Some(cmd)
            if choices.iter().any(|source| {
                source["playerId"] == cmd.player_id
                    && source["generation"] == cmd.generation
                    && source["token"] == cmd.token
                    && (cmd.action != "rate" || source["rateAllowed"] == true)
                    && (cmd.action != "loop" || source["loopAllowed"] == true)
            }) =>
        {
            registry.write().await.dispatch(cmd)
        }
        _ => None,
    };
    let status = match response {
        Some(response) => match timeout(COMMAND_TIMEOUT, response).await {
            Ok(Ok(status)) => status,
            Ok(Err(_)) => "selection-ended",
            Err(_) => "unconfirmed",
        },
        None => "unavailable",
    };
    let result = json!({"type":"video-control-result-v1","status":status});
    let _ = timeout(SEND, ws.send(Message::Text(result.to_string().into()))).await;
    let _ = timeout(SEND, ws.close(None)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn youtube_page_hint_is_bounded_generation_scoped_and_not_a_control_grant() {
        let mut r = Registry::default();
        let a = "Abc123DEF_-";
        let b = "XYZ012abc_-";
        r.start_with_media(1, 10, "A", None, Some(a));
        r.start_with_media(2, 20, "B", None, Some(b));
        let old_a = r.list()[0]["generation"].clone();
        let old_b = r.list()[1]["generation"].clone();
        assert_eq!(r.list()[0]["youtubePageVideoId"], a);
        assert_eq!(r.list()[1]["youtubePageVideoId"], b);
        assert!(r.list_controls().is_empty());
        for invalid in [
            "",
            "short",
            "Abc123DEF_!",
            "Abc123DEF_日本",
            "https://youtu.be/Abc123DEF_-",
        ] {
            r.start_with_media(1, 11, "new A", None, Some(invalid));
            assert!(r.list()[0].get("youtubePageVideoId").is_none());
            assert_ne!(r.list()[0]["generation"], old_a);
            assert_eq!(r.list()[1]["generation"], old_b);
            assert_eq!(r.list()[1]["youtubePageVideoId"], b);
        }
        r.start_with_media(1, 11, "new A", None, Some(a));
        r.stop(1, 10);
        assert_eq!(r.list()[0]["youtubePageVideoId"], a);
        r.stop(1, 11);
        assert_eq!(r.list().len(), 1);
        assert_eq!(r.list()[0]["youtubePageVideoId"], b);
        r.disconnect(20);
        assert!(r.list().is_empty());
    }

    #[tokio::test]
    async fn tracks_are_independent_and_replacement_is_terminal() {
        let mut r = Registry::default();
        r.start(1, 10, "A");
        r.start(2, 20, "B");
        let mut a = r.select(1, "1").unwrap();
        let mut b = r.select(2, "2").unwrap();
        r.send(1, 10, &Bytes::from_static(b"A1"));
        r.send(2, 20, &Bytes::from_static(b"B1"));
        r.start(1, 10, "same connection, next video");
        assert!(r.select(1, "1").is_none());
        assert_eq!(
            a.next().await,
            Err(WatchEnd::SourceRetired),
            "do not drain retired frames"
        );
        assert_eq!(b.next().await.unwrap().as_ref(), b"B1");
        r.start(1, 11, "new connection");
        let mut new_a = r.select(1, "4").unwrap();
        r.stop(1, 10);
        r.send(1, 10, &Bytes::from_static(b"retired"));
        r.send(1, 11, &Bytes::from_static(b"A2"));
        assert_eq!(new_a.next().await.unwrap().as_ref(), b"A2");
        r.disconnect(11);
        assert_eq!(new_a.next().await, Err(WatchEnd::SourceRetired));
        r.send(2, 20, &Bytes::from_static(b"B2"));
        assert_eq!(b.next().await.unwrap().as_ref(), b"B2");
    }

    #[tokio::test]
    async fn scoped_watch_shares_ingress_allocation_until_retired() {
        let mut registry = Registry::default();
        registry.start(1, 10, "A");
        registry.start(2, 20, "B");
        assert!(!registry.send(1, 10, &Bytes::from_static(b"no watcher")));
        assert!(!registry.send(0, 10, &Bytes::from_static(b"invalid player")));
        let mut a = registry.select(1, "1").unwrap();
        let mut a_second = registry.select(1, "1").unwrap();
        let mut b = registry.select(2, "2").unwrap();
        let payload = Bytes::from(vec![0x35; 256 * 1024]);
        let address = payload.as_ptr();
        assert!(registry.send(1, 10, &payload));
        drop(payload);
        let first = a.next().await.unwrap();
        let second = a_second.next().await.unwrap();
        assert_eq!(first.as_ptr(), address);
        assert_eq!(second.as_ptr(), address);
        assert_eq!(first, second);
        assert!(b.frames.is_empty());
        assert!(!registry.send(1, 20, &Bytes::from_static(b"wrong owner")));
        assert!(a.frames.is_empty());
        registry.send(1, 10, &first);
        registry.start(1, 10, "replacement");
        assert_eq!(a.next().await, Err(WatchEnd::SourceRetired));
        assert_eq!(a_second.next().await, Err(WatchEnd::SourceRetired));
        registry.send(2, 20, &Bytes::from_static(b"B still live"));
        assert_eq!(b.next().await.unwrap().as_ref(), b"B still live");
        assert_eq!(first[0], 0x35);
    }

    #[tokio::test]
    async fn watch_diagnostics_distinguish_closed_channel_from_retirement() {
        let (sender, frames) = broadcast::channel(CAPACITY);
        let mut selected = Selected {
            stopped: Arc::new(AtomicBool::new(false)),
            frames,
            ingress: None,
        };
        drop(sender);
        assert_eq!(selected.next().await, Err(WatchEnd::SourceChannelClosed));
        selected.stopped.store(true, Ordering::Release);
        assert_eq!(selected.next().await, Err(WatchEnd::SourceRetired));
        assert_eq!(WatchEnd::SubscriberLagged(1).label(), "subscriber-lagged");
        assert_eq!(WatchEnd::SendTimeout.label(), "send-timeout");
    }

    #[test]
    fn watch_timing_reports_lag_separately_from_socket_send() {
        let start = Instant::now();
        let mut timing = WatchTiming::default();
        timing.dequeued(start, 0, Some(start));
        timing.sent(Duration::from_micros(100), true);
        timing.dequeued(
            start + Duration::from_millis(40),
            3,
            Some(start + Duration::from_millis(15)),
        );
        timing.sent(Duration::from_millis(2), true);
        timing.dequeued(
            start + Duration::from_millis(100),
            1,
            Some(start + Duration::from_millis(90)),
        );
        timing.sent(Duration::from_micros(200), true);
        let now = start + Duration::from_millis(420);
        assert_eq!(timing.last_queue_age, Some(Duration::from_millis(10)));
        assert_eq!(timing.max_queue_age, Some(Duration::from_millis(25)));
        assert_eq!(
            timing.summary(now, WatchEnd::SubscriberLagged(5)),
            "sent=3 missed=5 max_pending=3 last_dequeue_gap_us=60000 max_dequeue_gap_us=60000 since_dequeue_us=Some(320000) last_send_us=200 max_send_us=2000"
        );
        timing.sent(Duration::from_millis(250), false);
        assert_eq!(
            timing.summary(now, WatchEnd::SendTimeout),
            "sent=3 missed=0 max_pending=3 last_dequeue_gap_us=60000 max_dequeue_gap_us=60000 since_dequeue_us=Some(320000) last_send_us=250000 max_send_us=250000"
        );
    }

    #[tokio::test]
    async fn ingress_timing_is_opt_in_and_includes_frames_lost_to_a_slow_watch() {
        let mut registry = Registry {
            diagnostics: false,
            ..Registry::default()
        };
        registry.start(1, 10, "A");
        let mut off = registry.select(1, "1").unwrap();
        registry.send(1, 10, &Bytes::from_static(b"A"));
        assert!(off.next_frame().await.unwrap().enqueued.is_none());
        assert!(off.ingress.is_none());

        registry.diagnostics = true;
        registry.start(1, 10, "new A");
        registry.start(2, 20, "B");
        let mut a = registry.select(1, "2").unwrap();
        let mut b = registry.select(2, "3").unwrap();
        registry.send(1, 20, &Bytes::from_static(b"wrong owner"));
        for _ in 0..CAPACITY + 3 {
            registry.send(1, 10, &Bytes::from_static(b"frame"));
        }
        registry.send(2, 20, &Bytes::from_static(b"B"));
        assert!(matches!(
            a.next_frame().await,
            Err(WatchEnd::SubscriberLagged(3))
        ));
        let frame = b.next_frame().await.unwrap();
        assert!(frame.enqueued.is_some());
        assert_eq!(frame.payload.as_ref(), b"B");
        let first = a.ingress.as_ref().unwrap().lock().unwrap();
        assert_eq!(first.count, (CAPACITY + 3) as u64);
        assert!(first.min_gap.is_some());
        assert_eq!(b.ingress.as_ref().unwrap().lock().unwrap().count, 1);
        drop(first);
        registry.start(1, 10, "replacement");
        let replacement = registry.select(1, "4").unwrap();
        assert_eq!(
            replacement.ingress.as_ref().unwrap().lock().unwrap().count,
            0
        );
        assert!(matches!(a.next_frame().await, Err(WatchEnd::SourceRetired)));
    }

    #[test]
    fn ingress_gap_summary_distinguishes_burst_from_producer_pause() {
        let start = Instant::now();
        let mut source = IngressTiming::default();
        source.record(start);
        source.record(start + Duration::from_millis(70));
        source.record(start + Duration::from_millis(71));
        assert_eq!(
            source.summary(start + Duration::from_millis(80)),
            "source_enqueued=3 source_min_gap_us=Some(1000) source_max_gap_us=70000 source_last_age_us=Some(9000)"
        );
    }

    #[tokio::test]
    async fn a_slow_watch_ends_instead_of_skipping_compressed_frames() {
        let mut r = Registry::default();
        r.start(1, 10, "A");
        let mut a = r.select(1, "1").unwrap();
        r.start(2, 20, "B");
        let mut b = r.select(2, "2").unwrap();
        for _ in 0..CAPACITY + 3 {
            r.send(1, 10, &Bytes::from_static(b"frame"));
        }
        r.send(2, 20, &Bytes::from_static(b"B fresh"));
        assert_eq!(a.next().await, Err(WatchEnd::SubscriberLagged(3)));
        assert_eq!(b.next().await.unwrap().as_ref(), b"B fresh");
    }
    #[tokio::test]
    async fn rate_permission_is_separate_exact_and_clears_the_clock() {
        const A: &str = "10000000-0000-4000-8000-000000000001";
        const B: &str = "10000000-0000-4000-8000-000000000002";
        const NEW: &str = "10000000-0000-4000-8000-000000000003";
        let (ta, mut a) = mpsc::unbounded_channel();
        let (tb, mut b) = mpsc::unbounded_channel();
        let mut registry = Registry::default();
        registry.start(1, 10, "same title");
        registry.start(2, 20, "same title");
        let rate = |player: u32, generation: &str, token: &str, value: Value| {
            Command::parse(
                &json!({"type":"video-control-v1","playerId":player,
                "generation":generation,"token":token,"action":"rate","rate":value})
                .to_string(),
            )
        };
        registry.grant(1, 10, Some(A), false, false, &ta); // old extension or old toolbar grant
        registry.grant(2, 20, Some(B), false, false, &tb);
        assert!(registry.list_controls()[0]["rateAllowed"].is_null());
        assert!(registry
            .dispatch(rate(1, "1", A, json!(1.04)).unwrap())
            .is_none());
        registry.grant(1, 20, Some(NEW), true, false, &tb); // wrong owner
        assert!(registry.list_controls()[0]["rateAllowed"].is_null());
        registry.grant(1, 10, Some(NEW), true, false, &ta);
        let rows = registry.list_controls();
        assert_eq!(rows[0]["rateAllowed"], true);
        assert!(rows[1]["rateAllowed"].is_null());
        assert!(registry
            .dispatch(rate(1, "1", A, json!(1.04)).unwrap())
            .is_none());
        assert!(registry
            .dispatch(rate(1, "2", NEW, json!(1.04)).unwrap())
            .is_none());
        assert!(registry
            .dispatch(rate(2, "2", B, json!(1.04)).unwrap())
            .is_none());
        for value in [json!(-1), json!(0.49), json!(2.01), json!(10)] {
            assert!(registry
                .dispatch(rate(1, "1", NEW, value).unwrap())
                .is_none());
        }
        for value in [json!("1.04"), Value::Null, json!({})] {
            assert!(rate(1, "1", NEW, value).is_none());
        }
        for action in ["play", "pause", "seek", "rate"] {
            let command = Command::parse(
                &json!({"type":"video-control-v1","playerId":1,
                "generation":"1","token":NEW,"action":action,"time":1.0,"rate":1.04})
                .to_string(),
            )
            .unwrap();
            assert!(registry.dispatch(command).is_none());
        }
        let now = Instant::now();
        let sample = |token: &str, rate: f64| {
            json!({"token":token,"currentTime":5.0,"duration":90.0,
            "playbackRate":rate,"paused":false,"seeking":false,"ended":false})
        };
        registry.observe_playback_at(1, 10, &sample(NEW, 1.0), now);
        registry.observe_playback_at(2, 20, &sample(B, 1.0), now);
        let mut pending = registry
            .dispatch(rate(1, "1", NEW, json!(1.04)).unwrap())
            .unwrap();
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        assert_eq!(
            registry.list_controls_at(now)[1]["playback"]["playbackRate"],
            1.0
        );
        assert!(registry
            .dispatch(rate(1, "1", NEW, json!(1.05)).unwrap())
            .is_none());
        let message: Value =
            serde_json::from_str(a.try_recv().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(message["action"], "rate");
        assert_eq!(message["rate"], 1.04);
        assert!(message["time"].is_null());
        assert!(b.try_recv().is_err());
        registry.observe_playback_at(1, 10, &sample(NEW, 1.04), now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        let ack = json!({"token":NEW,"requestId":message["requestId"],"status":"accepted"});
        registry.resolve(1, 20, &ack);
        assert!(matches!(
            pending.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        registry.resolve(1, 10, &ack);
        assert_eq!(pending.await.unwrap(), "accepted");
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(NEW, 1.04), now);
        assert_eq!(
            registry.list_controls_at(now)[0]["playback"]["playbackRate"],
            1.04
        );
        registry.start(1, 10, "same title");
        assert!(registry
            .dispatch(rate(1, "1", NEW, json!(1.05)).unwrap())
            .is_none());
        assert_eq!(registry.list_controls().len(), 1);
        assert_eq!(registry.list_controls()[0]["playerId"], 2);
    }

    #[tokio::test]
    async fn loop_permission_is_separate_exact_and_reports_fresh_state() {
        const A: &str = "10000000-0000-4000-8000-000000000001";
        const B: &str = "10000000-0000-4000-8000-000000000002";
        const NEW: &str = "10000000-0000-4000-8000-000000000003";
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut registry = Registry::default();
        registry.start(1, 10, "A");
        registry.start(2, 20, "B");
        registry.grant(1, 10, Some(A), true, false, &tx);
        registry.grant(2, 20, Some(B), false, false, &tx);
        let cmd = |player: u32, generation: &str, token: &str, value: Value| {
            Command::parse(&json!({
           "type":"video-control-v1","playerId":player,"generation":generation,"token":token,"action":"loop","loop":value
        }).to_string())
        };
        assert!(registry
            .dispatch(cmd(1, "1", A, json!(true)).unwrap())
            .is_none());
        registry.grant(1, 10, Some(NEW), false, true, &tx);
        let rows = registry.list_controls();
        assert_eq!(rows[0]["loopAllowed"], true);
        assert!(rows[0]["rateAllowed"].is_null() && rows[1]["loopAllowed"].is_null());
        assert!(registry
            .dispatch(cmd(1, "1", A, json!(true)).unwrap())
            .is_none());
        assert!(registry
            .dispatch(cmd(1, "2", NEW, json!(true)).unwrap())
            .is_none());
        assert!(registry
            .dispatch(cmd(2, "2", B, json!(true)).unwrap())
            .is_none());
        for bad in [json!(1), json!("true"), Value::Null] {
            assert!(cmd(1, "1", NEW, bad).is_none());
        }
        let invalid=Command::parse(&json!({"type":"video-control-v1","playerId":1,"generation":"1","token":NEW,"action":"loop","loop":true,"time":1.}).to_string()).unwrap();
        assert!(registry.dispatch(invalid).is_none());
        let invalid=Command::parse(&json!({"type":"video-control-v1","playerId":1,"generation":"1","token":NEW,"action":"play","loop":true}).to_string()).unwrap();
        assert!(registry.dispatch(invalid).is_none());
        let sample = |on| json!({"token":NEW,"currentTime":5.,"duration":20.,"playbackRate":1.,"paused":true,"seeking":false,"ended":false,"loop":on});
        registry.observe_playback(1, 10, &sample(false));
        assert_eq!(registry.list_controls()[0]["playback"]["loop"], false);
        let answer = registry
            .dispatch(cmd(1, "1", NEW, json!(true)).unwrap())
            .unwrap();
        let Message::Text(msg) = rx.recv().await.unwrap() else {
            panic!("command")
        };
        let payload: Value = serde_json::from_str(&msg).unwrap();
        assert_eq!(payload["action"], "loop");
        assert_eq!(payload["loop"], true);
        assert!(payload.get("time").is_none() && payload.get("rate").is_none());
        assert!(registry.list_controls()[0]["playback"].is_null());
        registry.resolve(
            1,
            10,
            &json!({"token":NEW,"requestId":payload["requestId"],"status":"accepted"}),
        );
        assert_eq!(answer.await.unwrap(), "accepted");
        registry.observe_playback(1, 10, &sample(true));
        assert_eq!(registry.list_controls()[0]["playback"]["loop"], true);
        registry.grant(1, 10, None, false, false, &tx);
        assert!(registry
            .dispatch(cmd(1, "1", NEW, json!(false)).unwrap())
            .is_none());
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn control_permission_is_exact_and_independent() {
        const A: &str = "10000000-0000-4000-8000-000000000001";
        const B: &str = "10000000-0000-4000-8000-000000000002";
        let (sender_a, mut a) = mpsc::unbounded_channel();
        let (sender_b, mut b) = mpsc::unbounded_channel();
        let mut registry = Registry::default();
        registry.start(1, 10, "same title");
        registry.start(2, 20, "same title");
        let cmd = |player: u32, token: &str, action: &str, time: Option<f64>| Command {
            kind: "video-control-v1".into(),
            player_id: player,
            generation: player.to_string(),
            token: token.into(),
            action: action.into(),
            time,
            rate: None,
            looping: None,
            expected_seek_epoch: None,
            expected_paused_position_cs: None,
        };
        assert!(registry.list_controls().is_empty());
        registry.grant(1, 20, Some(A), false, false, &sender_b);
        assert!(registry.list_controls().is_empty());
        registry.grant(1, 10, Some(A), false, false, &sender_a);
        registry.grant(2, 20, Some(B), false, false, &sender_b);
        assert!(registry.dispatch(cmd(1, B, "play", None)).is_none());
        assert!(registry.dispatch(cmd(1, A, "search", None)).is_none());
        assert!(registry.dispatch(cmd(1, A, "seek", Some(-1.0))).is_none());
        assert!(registry.dispatch(cmd(1, A, "pause", Some(3.0))).is_none());
        let mut result = registry.dispatch(cmd(1, A, "seek", Some(62.5))).unwrap();
        assert!(registry.dispatch(cmd(1, A, "play", None)).is_none());
        let msg = a.try_recv().unwrap();
        let message: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert_eq!(message["time"], 62.5);
        assert!(b.try_recv().is_err());
        let ack = json!({"token":A,"requestId":message["requestId"],"status":"accepted"});
        registry.resolve(1, 20, &ack);
        assert!(matches!(
            result.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        registry.resolve(1, 10, &ack);
        assert_eq!(result.await.unwrap(), "accepted");
        let pending = registry.dispatch(cmd(1, A, "pause", None)).unwrap();
        registry.start(1, 10, "same title");
        assert!(pending.await.is_err());
        assert!(registry.dispatch(cmd(1, A, "seek", Some(1.0))).is_none());
        assert!(registry.dispatch(cmd(2, B, "play", None)).is_some());
        assert!(b.try_recv().is_ok());
    }

    #[tokio::test]
    async fn playback_clock_is_fresh_current_grant_only_and_cleared_by_commands() {
        let mut registry = Registry::default();
        let (tx, mut wire) = mpsc::unbounded_channel();
        let a = "10000000-0000-4000-8000-000000000001";
        let b = "10000000-0000-4000-8000-000000000002";
        let now = Instant::now();
        let sample = |token: &str, at: f64| {
            json!({
                "type":"video-control-state-v1","playerId":1,"token":token,
                "currentTime":at,"duration":90.0,"playbackRate":1.0,
                "paused":true,"seeking":false,"ended":false
            })
        };
        registry.start(1, 10, "A");
        registry.start(2, 20, "B");
        registry.observe_playback_at(1, 10, &sample(a, 12.0), now);
        assert!(registry.list_controls_at(now).is_empty());
        registry.grant(1, 10, Some(a), false, false, &tx);
        registry.grant(2, 20, Some(b), false, false, &tx);
        registry.observe_playback_at(1, 20, &sample(a, 20.0), now);
        registry.observe_playback_at(1, 10, &sample(b, 20.0), now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(a, 12.0), now);
        let list = registry.list_controls_at(now + Duration::from_millis(100));
        assert_eq!(list[0]["playback"]["currentTime"], 12.0);
        assert_eq!(list[0]["playback"]["ageMs"], 100);
        assert!(list[0]["playback"].get("seekEpoch").is_none());
        let mut moved = sample(a, 12.0);
        moved["seekEpoch"] = json!(2);
        registry.observe_playback_at(1, 10, &moved, now);
        assert_eq!(
            registry.list_controls_at(now)[0]["playback"]["seekEpoch"],
            2
        );
        moved["seekEpoch"] = json!(-1);
        registry.observe_playback_at(1, 10, &moved, now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(a, 12.0), now);
        assert!(list[1]["playback"].is_null());
        assert!(registry.list_controls_at(now + PLAYBACK_FRESH)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(a, 100.0), now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(a, 12.0), now);
        let stale = json!({"type":"video-control-v1","playerId":1,"generation":"1",
            "token":a,"action":"seek","time":45.0,"expectedSeekEpoch":0});
        assert!(registry
            .dispatch(Command::parse(&stale.to_string()).unwrap())
            .is_none());
        assert!(wire.try_recv().is_err());
        let mut current = sample(a, 12.0);
        current["seekEpoch"] = json!(2);
        registry.observe_playback_at(1, 10, &current, Instant::now());
        assert!(registry
            .dispatch(Command::parse(&stale.to_string()).unwrap())
            .is_none());
        assert!(wire.try_recv().is_err());
        let request = registry
            .dispatch(Command {
                kind: "video-control-v1".into(),
                player_id: 1,
                generation: "1".into(),
                token: a.into(),
                action: "seek".into(),
                time: Some(45.0),
                rate: None,
                looping: None,
                expected_seek_epoch: Some(2),
                expected_paused_position_cs: None,
            })
            .unwrap();
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.observe_playback_at(1, 10, &sample(a, 12.0), now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        let sent: Value =
            serde_json::from_str(wire.try_recv().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(sent["expectedSeekEpoch"], 2);
        registry.resolve(
            1,
            10,
            &json!({"token":a,"requestId":sent["requestId"],"status":"accepted"}),
        );
        assert_eq!(request.await.unwrap(), "accepted");
        registry.observe_playback_at(1, 10, &sample(a, 45.0), now);
        assert_eq!(
            registry.list_controls_at(now)[0]["playback"]["currentTime"],
            45.0
        );
        registry.grant(1, 10, Some(b), false, false, &tx);
        registry.observe_playback_at(1, 10, &sample(a, 45.0), now);
        assert!(registry.list_controls_at(now)[0]["playback"].is_null());
        registry.start(1, 10, "Replacement");
        registry.observe_playback_at(1, 10, &sample(b, 45.0), now);
        assert_eq!(registry.list_controls_at(now).len(), 1);
        assert_eq!(registry.list_controls_at(now)[0]["playerId"], 2);
    }

    #[tokio::test]
    async fn guarded_play_requires_supported_fresh_paused_exact_position_and_epoch() {
        const A: &str = "10000000-0000-4000-8000-000000000001";
        const B: &str = "10000000-0000-4000-8000-000000000002";
        let (tx_a, mut wire_a) = mpsc::unbounded_channel();
        let (tx_b, mut wire_b) = mpsc::unbounded_channel();
        let mut registry = Registry::default();
        registry.start(1, 10, "A");
        registry.start(2, 20, "B");
        registry.grant(1, 10, Some(A), false, false, &tx_a);
        registry.grant(2, 20, Some(B), false, false, &tx_b);
        let sample = json!({"token":A,"currentTime":12.0,"duration":90.0,
            "playbackRate":1.0,"paused":true,"seeking":false,"ended":false,
            "seekEpoch":7,"guardedPlayV1":true});
        let command = json!({"type":"video-control-v1","playerId":1,"generation":"1",
            "token":A,"action":"play","expectedSeekEpoch":7,"expectedPausedPositionCs":1200});
        let parse = |v: &Value| Command::parse(&v.to_string()).unwrap();
        for (field, value) in [
            ("guardedPlayV1", json!(false)),
            ("seekEpoch", json!(8)),
            ("currentTime", json!(12.02)),
            ("paused", json!(false)),
            ("playbackRate", json!(1.04)),
            ("seeking", json!(true)),
            ("ended", json!(true)),
            ("duration", json!(12.0)),
        ] {
            let mut changed = sample.clone();
            changed[field] = value;
            registry.observe_playback(1, 10, &changed);
            assert!(registry.dispatch(parse(&command)).is_none(), "{field}");
            assert!(wire_a.try_recv().is_err());
        }
        let stale_at = Instant::now() - PLAYBACK_FRESH;
        registry.observe_playback_at(1, 10, &sample, stale_at);
        assert!(registry.dispatch(parse(&command)).is_none());
        registry.observe_playback(1, 10, &sample);
        assert_eq!(
            registry.list_controls()[0]["playback"]["guardedPlayV1"],
            true
        );
        for missing in ["expectedSeekEpoch", "expectedPausedPositionCs"] {
            let mut incomplete = command.clone();
            incomplete.as_object_mut().unwrap().remove(missing);
            assert!(registry.dispatch(parse(&incomplete)).is_none(), "{missing}");
        }
        let mut fake = command.clone();
        fake["action"] = json!("pause");
        assert!(registry.dispatch(parse(&fake)).is_none());
        fake = command.clone();
        fake["expectedPausedPositionCs"] = json!(-1);
        assert!(Command::parse(&fake.to_string()).is_none());
        let pending = registry.dispatch(parse(&command)).unwrap();
        assert!(registry.dispatch(parse(&command)).is_none());
        assert!(registry.list_controls()[0]["playback"].is_null());
        let sent: Value =
            serde_json::from_str(wire_a.try_recv().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(sent["action"], "play");
        assert_eq!(sent["expectedPausedPositionCs"], 1200);
        assert_eq!(sent["expectedSeekEpoch"], 7);
        registry.resolve(
            1,
            10,
            &json!({"token":A,"requestId":sent["requestId"],"status":"accepted"}),
        );
        assert_eq!(pending.await.unwrap(), "accepted");
        assert!(wire_a.try_recv().is_err() && wire_b.try_recv().is_err());
        assert_eq!(registry.list_controls()[1]["token"], B);
    }

    #[tokio::test]
    async fn real_local_socket_binds_one_capture_and_disconnects_on_replacement() {
        use crate::{handle_connection, OutputProcessManager, SharedState};
        use std::sync::{atomic::AtomicU64, Mutex};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;

        async fn read<S>(ws: &mut WebSocketStream<S>) -> Message
        where
            S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
        {
            timeout(RESPONSE, ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
        }
        async fn send<S>(ws: &mut WebSocketStream<S>, message: Value)
        where
            S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
        {
            ws.send(Message::Text(message.to_string().into()))
                .await
                .unwrap();
        }
        async fn ack<S>(ws: &mut WebSocketStream<S>)
        where
            S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
        {
            send(ws, json!({"type":"ping"})).await;
            while read(ws).await.to_text().is_ok_and(|text| {
                serde_json::from_str::<Value>(text).is_ok_and(|row| row["type"] != "pong")
            }) {}
        }
        fn key(player: u32, byte: u8) -> Message {
            let mut bytes = vec![1, 1, 1, 0];
            bytes.extend(player.to_le_bytes());
            bytes.extend(0_u64.to_le_bytes());
            bytes.extend(1_u32.to_le_bytes());
            bytes.push(byte);
            Message::Binary(bytes.into())
        }

        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = local.local_addr().unwrap();
        let address_string = address.to_string();
        let task = tokio::spawn(async move {
            let stop = Arc::new(AtomicBool::new(false));
            let next = Arc::new(AtomicU64::new(1));
            let state = Arc::new(RwLock::new(SharedState::default()));
            let outputs = Arc::new(Mutex::new(OutputProcessManager::new(&address_string)));
            loop {
                let (socket, _) = local.accept().await.unwrap();
                let state = state.clone();
                let stop = stop.clone();
                let next = next.clone();
                let outputs = outputs.clone();
                let bind = address_string.clone();
                tokio::spawn(async move {
                    let _ = handle_connection(socket, state, next, &bind, stop, outputs).await;
                });
            }
        });
        let endpoint = format!("ws://{address}/");
        let watch = format!("ws://{address}{PATH}");
        let (mut publisher, _) = connect_async(&endpoint).await.unwrap();
        send(
            &mut publisher,
            json!({"type":"hello","role":"browser-port-extension","protocolVersion":1}),
        )
        .await;
        let hello = read(&mut publisher).await.into_text().unwrap();
        let hello: Value = serde_json::from_str(&hello).unwrap();
        assert_eq!(hello["capabilities"]["videoWatchV1"], true);
        assert_eq!(hello["capabilities"]["videoControlStateV1"], true);
        assert_eq!(hello["capabilities"]["videoControlRateV1"], true);
        assert_eq!(hello["capabilities"]["videoControlLoopV1"], true);
        for player in [1, 2] {
            send(
                &mut publisher,
                json!({"type":"video-source-v1","playerId":player,"state":"start","title":"Test","youtubePageVideoId":if player == 1 {"Abc123DEF_-"} else {"XYZ012abc_-"}}),
            )
            .await;
        }
        ack(&mut publisher).await;

        let control = format!("ws://{address}{CONTROL_PATH}");
        {
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let mut browser = control.as_str().into_client_request().unwrap();
            browser
                .headers_mut()
                .insert("origin", "https://example.com".parse().unwrap());
            let err = connect_async(browser).await.unwrap_err();
            assert!(
                matches!(err, tokio_tungstenite::tungstenite::Error::Http(reply) if reply.status().as_u16() == 403)
            );
        }
        let (mut native, _) = connect_async(&control).await.unwrap();
        let list: Value =
            serde_json::from_str(&read(&mut native).await.into_text().unwrap()).unwrap();
        assert_eq!(list["sources"], json!([]));
        let token = "10000000-0000-4000-8000-000000000001";
        send(
            &mut publisher,
            json!({"type":"video-control-grant-v1","playerId":1,"token":token}),
        )
        .await;
        send(&mut publisher,json!({"type":"video-control-state-v1","playerId":1,"token":token,
            "currentTime":12.0,"duration":90.0,"playbackRate":1.0,"paused":true,"seeking":false,"ended":false})).await;
        ack(&mut publisher).await;
        send(&mut native, json!({"type":"video-control-v1","playerId":1,"generation":"1","token":token,"action":"pause"})).await;
        let refusal: Value =
            serde_json::from_str(&read(&mut native).await.into_text().unwrap()).unwrap();
        assert_eq!(
            refusal["status"], "unavailable",
            "no implicit adoption after list"
        );
        let (mut native, _) = connect_async(&control).await.unwrap();
        let list: Value =
            serde_json::from_str(&read(&mut native).await.into_text().unwrap()).unwrap();
        assert_eq!(list["sources"].as_array().unwrap().len(), 1);
        let source = &list["sources"][0];
        assert_eq!(source["token"], token);
        assert_eq!(source["playback"]["currentTime"], 12.0);
        assert!(source["playback"]["ageMs"].as_u64().unwrap() < 750);
        send(
            &mut native,
            json!({"type":"video-control-v1","playerId":1,
            "generation":source["generation"],"token":token,"action":"seek","time":62.5}),
        )
        .await;
        let dispatched: Value =
            serde_json::from_str(&read(&mut publisher).await.into_text().unwrap()).unwrap();
        assert_eq!(dispatched["type"], "video-control-command-v1");
        assert_eq!(dispatched["time"], 62.5);
        send(
            &mut publisher,
            json!({"type":"video-control-result-v1","playerId":1,
            "token":token,"requestId":dispatched["requestId"],"status":"accepted"}),
        )
        .await;
        let result: Value =
            serde_json::from_str(&read(&mut native).await.into_text().unwrap()).unwrap();
        assert_eq!(result["status"], "accepted");

        // Actual socket-level old-grant denial, new capability, exact token,
        // wire command, result and post-result observed media clock.
        let (mut legacy, _) = connect_async(&control).await.unwrap();
        let old: Value =
            serde_json::from_str(&read(&mut legacy).await.into_text().unwrap()).unwrap();
        assert!(old["sources"][0]["rateAllowed"].is_null());
        send(&mut legacy,json!({"type":"video-control-v1","playerId":1,"generation":"1","token":token,"action":"rate","rate":1.04})).await;
        let denied: Value =
            serde_json::from_str(&read(&mut legacy).await.into_text().unwrap()).unwrap();
        assert_ne!(denied["status"], "accepted");
        let new_token = "10000000-0000-4000-8000-000000000002";
        send(&mut publisher,json!({"type":"video-control-grant-v1","playerId":1,"token":new_token,"rateAllowed":true})).await;
        send(&mut publisher,json!({"type":"video-control-state-v1","playerId":1,"token":new_token,
            "currentTime":12.0,"duration":90.0,"playbackRate":1.0,"paused":true,"seeking":false,"ended":false})).await;
        ack(&mut publisher).await;
        let (mut rate_client, _) = connect_async(&control).await.unwrap();
        let rate_list: Value =
            serde_json::from_str(&read(&mut rate_client).await.into_text().unwrap()).unwrap();
        assert_eq!(rate_list["sources"][0]["rateAllowed"], true);
        assert_eq!(rate_list["sources"][0]["token"], new_token);
        send(&mut rate_client,json!({"type":"video-control-v1","playerId":1,"generation":"1","token":new_token,"action":"rate","rate":1.04})).await;
        let wire: Value =
            serde_json::from_str(&read(&mut publisher).await.into_text().unwrap()).unwrap();
        assert_eq!(wire["action"], "rate");
        assert_eq!(wire["rate"], 1.04);
        assert!(wire["time"].is_null());
        send(
            &mut publisher,
            json!({"type":"video-control-result-v1","playerId":1,"token":new_token,
            "requestId":wire["requestId"],"status":"accepted"}),
        )
        .await;
        let result: Value =
            serde_json::from_str(&read(&mut rate_client).await.into_text().unwrap()).unwrap();
        assert_eq!(result["status"], "accepted");
        send(&mut publisher,json!({"type":"video-control-state-v1","playerId":1,"token":new_token,
            "currentTime":12.0,"duration":90.0,"playbackRate":1.04,"paused":true,"seeking":false,"ended":false})).await;
        ack(&mut publisher).await;
        let (mut observed, _) = connect_async(&control).await.unwrap();
        let rate_list: Value =
            serde_json::from_str(&read(&mut observed).await.into_text().unwrap()).unwrap();
        assert_eq!(rate_list["sources"][0]["playback"]["playbackRate"], 1.04);
        assert_eq!(rate_list["sources"][0]["playback"]["currentTime"], 12.0);
        assert_eq!(rate_list["sources"][0]["playback"]["paused"], true);
        let _ = observed.close(None).await;

        let (mut denied_loop, _) = connect_async(&control).await.unwrap();
        let _ = read(&mut denied_loop).await;
        send(&mut denied_loop,json!({"type":"video-control-v1","playerId":1,"generation":"1","token":new_token,"action":"loop","loop":true})).await;
        let denied: Value =
            serde_json::from_str(&read(&mut denied_loop).await.into_text().unwrap()).unwrap();
        assert_ne!(denied["status"], "accepted");
        let loop_token = "10000000-0000-4000-8000-000000000003";
        send(&mut publisher,json!({"type":"video-control-grant-v1","playerId":1,"token":loop_token,"loopAllowed":true})).await;
        send(&mut publisher,json!({"type":"video-control-state-v1","playerId":1,"token":loop_token,"currentTime":12.,"duration":90.,"playbackRate":1.04,"paused":true,"seeking":false,"ended":false,"loop":false})).await;
        ack(&mut publisher).await;
        let (mut loop_client, _) = connect_async(&control).await.unwrap();
        let loop_list: Value =
            serde_json::from_str(&read(&mut loop_client).await.into_text().unwrap()).unwrap();
        assert_eq!(loop_list["sources"][0]["loopAllowed"], true);
        assert_eq!(loop_list["sources"][0]["playback"]["loop"], false);
        send(&mut loop_client,json!({"type":"video-control-v1","playerId":1,"generation":"1","token":loop_token,"action":"loop","loop":true})).await;
        let wire: Value =
            serde_json::from_str(&read(&mut publisher).await.into_text().unwrap()).unwrap();
        assert_eq!(wire["action"], "loop");
        assert_eq!(wire["loop"], true);
        send(&mut publisher,json!({"type":"video-control-result-v1","playerId":1,"token":loop_token,"requestId":wire["requestId"],"status":"accepted"})).await;
        let result: Value =
            serde_json::from_str(&read(&mut loop_client).await.into_text().unwrap()).unwrap();
        assert_eq!(result["status"], "accepted");

        let (mut receiver, _) = connect_async(&watch).await.unwrap();
        let offered: Value =
            serde_json::from_str(&read(&mut receiver).await.into_text().unwrap()).unwrap();
        assert_eq!(offered["sources"].as_array().unwrap().len(), 2);
        assert_eq!(offered["sources"][0]["youtubePageVideoId"], "Abc123DEF_-");
        assert_eq!(offered["sources"][1]["youtubePageVideoId"], "XYZ012abc_-");
        assert_eq!(offered["instance"], list["instance"]);
        assert_ne!(
            Registry::default().instance,
            offered["instance"].as_str().unwrap()
        );
        let generation = &offered["sources"][0]["generation"];
        send(
            &mut receiver,
            json!({"type":"video-bind-v1","playerId":1,"generation":generation}),
        )
        .await;
        let bound: Value =
            serde_json::from_str(&read(&mut receiver).await.into_text().unwrap()).unwrap();
        assert_eq!(bound["type"], "video-bound-v1");
        assert_eq!(bound["playerId"], 1);
        assert_eq!(&bound["generation"], generation);
        publisher.send(key(2, 20)).await.unwrap();
        let wanted = key(1, 10);
        publisher.send(wanted.clone()).await.unwrap();
        assert_eq!(read(&mut receiver).await, wanted);

        send(
            &mut publisher,
            json!({"type":"video-source-v1","playerId":1,"state":"start","title":"Replacement"}),
        )
        .await;
        ack(&mut publisher).await;
        publisher.send(key(1, 11)).await.unwrap();
        assert!(read(&mut receiver).await.is_close());

        let (mut stale, _) = connect_async(&watch).await.unwrap();
        let replaced: Value =
            serde_json::from_str(&read(&mut stale).await.into_text().unwrap()).unwrap();
        assert!(replaced["sources"][0].get("youtubePageVideoId").is_none());
        assert_eq!(replaced["sources"][1]["youtubePageVideoId"], "XYZ012abc_-");
        send(
            &mut stale,
            json!({"type":"video-bind-v1","playerId":1,"generation":generation}),
        )
        .await;
        let failed: Value =
            serde_json::from_str(&read(&mut stale).await.into_text().unwrap()).unwrap();
        assert_eq!(failed["type"], "video-ended-v1");
        task.abort();
    }
}

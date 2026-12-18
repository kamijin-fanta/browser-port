use crate::{ConnId, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::{
    net::TcpStream,
    sync::{broadcast, RwLock},
    time::{timeout, Duration},
};
use tokio_tungstenite::{
    tungstenite::{Bytes, Message},
    WebSocketStream,
};

pub(crate) const PATH: &str = "/video-watch-v1";
const PLAYER_COUNT: usize = 4;
const CAPACITY: usize = 4;
const MAX_FRAME: usize = 4 * 1024 * 1024 + 20;
const RESPONSE: Duration = Duration::from_secs(30);
const SEND: Duration = Duration::from_millis(250);

#[derive(Default)]
pub(crate) struct Registry {
    players: [Option<Source>; PLAYER_COUNT],
    generation: u64,
}

struct Source {
    owner: ConnId,
    generation: u64,
    title: String,
    stopped: Arc<AtomicBool>,
    frames: broadcast::Sender<Bytes>,
}

impl Drop for Source {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
    }
}

struct Selected {
    stopped: Arc<AtomicBool>,
    frames: broadcast::Receiver<Bytes>,
}

impl Selected {
    async fn next(&mut self) -> Option<Bytes> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        let frame = self.frames.recv().await.ok()?;
        (!self.stopped.load(Ordering::Acquire)).then_some(frame)
    }
}

fn index(player: u32) -> Option<usize> {
    usize::try_from(player.checked_sub(1)?)
        .ok()
        .filter(|i| *i < PLAYER_COUNT)
}

impl Registry {
    pub(crate) fn start(&mut self, player: u32, owner: ConnId, title: &str) {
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
            stopped: Arc::new(AtomicBool::new(false)),
            frames,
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

    pub(crate) fn send(&self, player: u32, owner: ConnId, payload: &[u8]) {
        let Some(source) = index(player).and_then(|i| self.players[i].as_ref()) else {
            return;
        };
        if source.owner == owner
            && source.frames.receiver_count() != 0
            && payload.len() <= MAX_FRAME
        {
            let _ = source.frames.send(Bytes::copy_from_slice(payload));
        }
    }

    fn list(&self) -> Vec<Value> {
        self.players
            .iter()
            .enumerate()
            .filter_map(|(i, source)| {
                let source = source.as_ref()?;
                Some(json!({
                    "playerId": i + 1,
                    "generation": source.generation.to_string(),
                    "title": source.title
                }))
            })
            .collect()
    }

    fn select(&self, player: u32, generation: &str) -> Option<Selected> {
        let source = self.players[index(player)?].as_ref()?;
        if generation != source.generation.to_string() {
            return None;
        }
        Some(Selected {
            stopped: Arc::clone(&source.stopped),
            frames: source.frames.subscribe(),
        })
    }
}

pub(crate) async fn serve(
    mut ws: WebSocketStream<TcpStream>,
    registry: Arc<RwLock<Registry>>,
) -> anyhow::Result<()> {
    let list = registry.read().await.list();
    let hello = json!({"type":"video-sources-v1", "protocolVersion":PROTOCOL_VERSION,
        "sources": list});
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
    loop {
        let frame = tokio::select! {
            biased;
            // This socket is read-only after the explicit selection.
            _ = ws.next() => break,
            frame = selected.next() => frame,
        };
        let Some(frame) = frame else { break };
        if selected.stopped.load(Ordering::Acquire) {
            break;
        }
        timeout(SEND, ws.send(Message::Binary(frame))).await??;
    }
    let _ = timeout(SEND, ws.close(None)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tracks_are_independent_and_replacement_is_terminal() {
        let mut r = Registry::default();
        r.start(1, 10, "A");
        r.start(2, 20, "B");
        let mut a = r.select(1, "1").unwrap();
        let mut b = r.select(2, "2").unwrap();
        r.send(1, 10, b"A1");
        r.send(2, 20, b"B1");
        r.start(1, 10, "same connection, next video");
        assert!(r.select(1, "1").is_none());
        assert!(a.next().await.is_none(), "do not drain retired frames");
        assert_eq!(b.next().await.unwrap().as_ref(), b"B1");
        r.start(1, 11, "new connection");
        let mut new_a = r.select(1, "4").unwrap();
        r.stop(1, 10);
        r.send(1, 10, b"retired");
        r.send(1, 11, b"A2");
        assert_eq!(new_a.next().await.unwrap().as_ref(), b"A2");
        r.disconnect(11);
        assert!(new_a.next().await.is_none());
        r.send(2, 20, b"B2");
        assert_eq!(b.next().await.unwrap().as_ref(), b"B2");
    }

    #[tokio::test]
    async fn a_slow_watch_ends_instead_of_skipping_compressed_frames() {
        let mut r = Registry::default();
        r.start(1, 10, "A");
        let mut a = r.select(1, "1").unwrap();
        for _ in 0..=CAPACITY {
            r.send(1, 10, b"frame");
        }
        assert!(a.next().await.is_none());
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
        for player in [1, 2] {
            send(
                &mut publisher,
                json!({"type":"video-source-v1","playerId":player,"state":"start","title":"Test"}),
            )
            .await;
        }
        ack(&mut publisher).await;

        let (mut receiver, _) = connect_async(&watch).await.unwrap();
        let offered: Value =
            serde_json::from_str(&read(&mut receiver).await.into_text().unwrap()).unwrap();
        assert_eq!(offered["sources"].as_array().unwrap().len(), 2);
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
        let _ = read(&mut stale).await;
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

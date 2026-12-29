//! Browser `web-sys` [`WebRtcTransport`] implementation for JamConnect.
//!
//! Opens two WebRTC DataChannels per peer:
//! * `jam-realtime`: `ordered: false`, `maxRetransmits: 0` (clock pings/pongs, MIDI)
//! * `jam-reliable`: `ordered: true`, reliable (handshake, transport, patterns, permissions, roster)
//!
//! ICE gathering waits for completion up to [`DEFAULT_ICE_GATHER_TIMEOUT_MS`] (1,500 ms) so
//! serverless QR Offers and Answers contain gathered candidates without stalling.

use jamconnector_core::{
    ChannelKind, HOST_PEER_ID, IceServerConfig, MAX_REALTIME_DATAGRAM_BYTES,
    MAX_RELIABLE_MESSAGE_BYTES, PeerId, WebRtcTransport, prefer_musical_opus_sdp,
};
use js_sys::{Array, ArrayBuffer, Function, Object, Promise, Reflect, Uint8Array};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::fmt;
use std::rc::Rc;
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    Event, MediaStream, MediaStreamTrack, MessageEvent, RtcConfiguration, RtcDataChannel,
    RtcDataChannelEvent, RtcDataChannelInit, RtcDataChannelState, RtcDataChannelType,
    RtcIceCandidateInit, RtcIceConnectionState, RtcIceGatheringState, RtcPeerConnection,
    RtcPeerConnectionIceEvent, RtcPeerConnectionState, RtcSdpType, RtcSessionDescriptionInit,
    RtcStatsReport, RtcTrackEvent,
};

/// DataChannel label for unordered, zero-retransmit real-time packets.
pub const REALTIME_CHANNEL_LABEL: &str = "jam-realtime";
/// DataChannel label for ordered, reliable session and transport packets.
pub const RELIABLE_CHANNEL_LABEL: &str = "jam-reliable";
/// Default ICE gathering timeout before returning the local SDP (1,500 ms per Section 3).
pub const DEFAULT_ICE_GATHER_TIMEOUT_MS: u32 = 1_500;
/// Default `RTCRtpReceiver.jitterBufferTarget` (ms) for low-latency musical audio.
pub const DEFAULT_JITTER_BUFFER_TARGET_MS: f64 = 20.0;
/// Maximum allowed `RTCRtpReceiver.jitterBufferTarget` (ms) per W3C spec.
const MAX_JITTER_BUFFER_TARGET_MS: f64 = 4_000.0;
/// Maximum buffered bytes allowed on `jam-reliable` before returning backpressure error.
pub const MAX_BUFFERED_AMOUNT_BYTES: u32 = 256 * 1024;
/// Tighter buffered bytes ceiling on `jam-realtime` to prevent bufferbloat on clock/MIDI.
pub const MAX_REALTIME_BUFFERED_AMOUNT_BYTES: u32 = 16 * 1024;
/// Maximum buffered ICE candidates per peer before dropping excess candidates.
const MAX_PENDING_ICE_CANDIDATES: usize = 64;
/// Maximum distinct peers allowed in the `early_audio_ice` pre-offer map.
const MAX_EARLY_ICE_PEERS: usize = 64;
/// Graceful post-send SCTP flush delay (ms) before closing a DataChannel PeerConnection.
pub const GRACEFUL_SCTP_FLUSH_DELAY_MS: u32 = 50;

/// Configuration for [`WasmWebRtcTransport`].
#[derive(Debug, Clone, PartialEq)]
pub struct WasmTransportConfig {
    /// STUN/TURN server entries passed to `RTCPeerConnection` (supporting optional TURN
    /// `username` and `credential`).
    pub ice_servers: Vec<IceServerConfig>,
    /// Maximum time (milliseconds) to wait for ICE candidate gathering before returning SDP.
    pub ice_gather_timeout_ms: u32,
    /// Optional `RTCRtpReceiver.jitterBufferTarget` hint (ms, clamped to `0..=4000`).
    /// Set to `None` to leave the browser's default jitter buffer target untouched.
    pub jitter_buffer_target_ms: Option<f64>,
}

impl Default for WasmTransportConfig {
    fn default() -> Self {
        Self {
            ice_servers: vec![IceServerConfig::stun("stun:stun.l.google.com:19302")],
            ice_gather_timeout_ms: DEFAULT_ICE_GATHER_TIMEOUT_MS,
            jitter_buffer_target_ms: Some(DEFAULT_JITTER_BUFFER_TARGET_MS),
        }
    }
}

/// Asynchronous browser WebRTC events forwarded to the JamConnect driver loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WasmTransportEvent {
    /// Both `jam-realtime` and `jam-reliable` DataChannels for `peer_id` are now open.
    PeerConnected { peer_id: PeerId, now_us: u64 },
    /// Binary packet received on a peer's DataChannel.
    PacketReceived {
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
        bytes: Vec<u8>,
    },
    /// Peer connection or DataChannel closed.
    PeerDisconnected { peer_id: PeerId, now_us: u64 },
}

/// Asynchronous browser `jam-audio` events forwarded to `WasmJamConnector`.
#[derive(Debug, Clone)]
pub enum WasmAudioEvent {
    /// Local ICE candidate gathered on a `jam-audio` connection.
    IceCandidate {
        peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    },
    /// Remote Opus audio stream arrived from `peer_id` (Mixer side).
    RemoteStream {
        peer_id: PeerId,
        stream: MediaStream,
    },
    /// Remote audio stream from `peer_id` closed cleanly.
    RemoteStreamRemoved { peer_id: PeerId },
}

/// Errors produced by [`WasmWebRtcTransport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WasmTransportError {
    JsError(String),
    UnknownPeer(PeerId),
    ChannelNotOpen {
        peer_id: PeerId,
        channel: ChannelKind,
    },
    MessageTooLarge {
        peer_id: PeerId,
        channel: ChannelKind,
        len: usize,
        max: usize,
    },
    SendQueueFull {
        peer_id: PeerId,
        channel: ChannelKind,
        buffered_bytes: u32,
    },
    MissingLocalDescription,
}

impl fmt::Display for WasmTransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::JsError(msg) => write!(f, "WebRTC JS error: {msg}"),
            Self::UnknownPeer(id) => write!(f, "unknown WebRTC peer {id}"),
            Self::ChannelNotOpen { peer_id, channel } => {
                write!(f, "DataChannel {channel:?} for peer {peer_id} is not open")
            }
            Self::MessageTooLarge {
                peer_id,
                channel,
                len,
                max,
            } => {
                write!(
                    f,
                    "DataChannel {channel:?} message for peer {peer_id} too large ({len} bytes, max {max})"
                )
            }
            Self::SendQueueFull {
                peer_id,
                channel,
                buffered_bytes,
            } => {
                write!(
                    f,
                    "DataChannel {channel:?} send buffer full for peer {peer_id} ({buffered_bytes} bytes buffered)"
                )
            }
            Self::MissingLocalDescription => {
                write!(f, "RTCPeerConnection has no local SDP description")
            }
        }
    }
}

impl std::error::Error for WasmTransportError {}

fn log_warn(msg: &str) {
    web_sys::console::warn_1(&JsValue::from_str(msg));
}

fn js_err(val: JsValue) -> WasmTransportError {
    let msg = val
        .as_string()
        .or_else(|| {
            js_sys::JSON::stringify(&val)
                .ok()
                .and_then(|s| s.as_string())
        })
        .unwrap_or_else(|| format!("{val:?}"));
    WasmTransportError::JsError(msg)
}

/// Read monotonic browser `performance.now()` in microseconds (`0` if unavailable).
pub fn browser_now_us() -> u64 {
    web_sys::window()
        .and_then(|w| w.performance())
        .map(|p| (p.now().max(0.0) * 1_000.0).round() as u64)
        .unwrap_or(0)
}

/// Maximum number of packets buffered on one DataChannel while waiting for the sibling
/// DataChannel to finish opening.
const MAX_PENDING_PRECONNECT_PACKETS: usize = 64;

/// Tracks dual-channel readiness so `PeerConnected` fires once both `jam-realtime` and
/// `jam-reliable` are open, pre-ready packets are buffered and flushed strictly after
/// `PeerConnected`, and `PeerDisconnected` fires at most once.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct DualChannelReadiness {
    realtime_open: bool,
    reliable_open: bool,
    connected_emitted: bool,
    disconnected_emitted: bool,
    pending_packets: Vec<WasmTransportEvent>,
}

impl DualChannelReadiness {
    fn mark_open(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
    ) -> Vec<WasmTransportEvent> {
        match channel {
            ChannelKind::Realtime => self.realtime_open = true,
            ChannelKind::Reliable => self.reliable_open = true,
        }
        if self.realtime_open
            && self.reliable_open
            && !self.connected_emitted
            && !self.disconnected_emitted
        {
            self.connected_emitted = true;
            let mut events = Vec::with_capacity(1 + self.pending_packets.len());
            events.push(WasmTransportEvent::PeerConnected { peer_id, now_us });
            events.append(&mut self.pending_packets);
            events
        } else {
            Vec::new()
        }
    }

    fn on_packet(&mut self, event: WasmTransportEvent) -> Option<WasmTransportEvent> {
        if self.disconnected_emitted {
            return None;
        }
        if self.connected_emitted {
            return Some(event);
        }
        if self.pending_packets.len() < MAX_PENDING_PRECONNECT_PACKETS {
            self.pending_packets.push(event);
        }
        None
    }

    fn mark_closed(&mut self) -> bool {
        if !self.disconnected_emitted {
            self.disconnected_emitted = true;
            self.pending_packets.clear();
            true
        } else {
            false
        }
    }
}

type EventHandler = Rc<dyn Fn(WasmTransportEvent)>;

struct ChannelHandles {
    channel: RtcDataChannel,
    _on_open: Closure<dyn FnMut()>,
    _on_message: Closure<dyn FnMut(MessageEvent)>,
    _on_close: Closure<dyn FnMut()>,
    _on_error: Closure<dyn FnMut(Event)>,
}

impl ChannelHandles {
    fn close_and_detach(self) {
        self.channel.set_onopen(None);
        self.channel.set_onmessage(None);
        self.channel.set_onclose(None);
        self.channel.set_onerror(None);
        self.channel.close();
    }
}

struct StateHandlers {
    on_connection_state_change: Closure<dyn FnMut()>,
    on_ice_connection_state_change: Closure<dyn FnMut()>,
    on_ice_candidate_error: Closure<dyn FnMut(JsValue)>,
}

struct PeerHandle {
    pc: RtcPeerConnection,
    realtime: Option<ChannelHandles>,
    reliable: Option<ChannelHandles>,
    readiness: Rc<RefCell<DualChannelReadiness>>,
    _on_data_channel: Option<Closure<dyn FnMut(RtcDataChannelEvent)>>,
    _on_connection_state_change: Option<Closure<dyn FnMut()>>,
    _on_ice_connection_state_change: Option<Closure<dyn FnMut()>>,
    _on_ice_candidate_error: Option<Closure<dyn FnMut(JsValue)>>,
}

impl PeerHandle {
    fn close_and_detach(&mut self) {
        self.readiness.borrow_mut().mark_closed();
        if let Some(ch) = self.realtime.take() {
            ch.close_and_detach();
        }
        if let Some(ch) = self.reliable.take() {
            ch.close_and_detach();
        }
        self.pc.set_ondatachannel(None);
        self.pc.set_onicecandidate(None);
        self.pc.set_onicegatheringstatechange(None);
        self.pc.set_onconnectionstatechange(None);
        self.pc.set_oniceconnectionstatechange(None);
        clear_ice_candidate_error_handler(&self.pc);
        self.pc.close();
        self._on_data_channel = None;
        self._on_connection_state_change = None;
        self._on_ice_connection_state_change = None;
        self._on_ice_candidate_error = None;
    }
}

struct DeferredClose {
    id: u64,
    timer_id: Option<i32>,
    handle: Rc<RefCell<Option<PeerHandle>>>,
    _closure: Option<Closure<dyn FnMut()>>,
}

type AudioEventHandler = Rc<dyn Fn(WasmAudioEvent)>;

#[derive(Debug, Clone)]
struct PendingAudioIce {
    candidate: String,
    sdp_mid: Option<String>,
    sdp_mline_index: Option<u16>,
}

struct AudioPeerHandle {
    generation: u64,
    pc: RtcPeerConnection,
    remote_desc_set: bool,
    pending_ice: Vec<PendingAudioIce>,
    has_remote_stream: bool,
    _on_ice: Option<Closure<dyn FnMut(RtcPeerConnectionIceEvent)>>,
    _on_track: Option<Closure<dyn FnMut(RtcTrackEvent)>>,
    _on_connection_state_change: Option<Closure<dyn FnMut()>>,
    _on_ice_connection_state_change: Option<Closure<dyn FnMut()>>,
    _on_ice_candidate_error: Option<Closure<dyn FnMut(JsValue)>>,
}

impl AudioPeerHandle {
    fn close_and_detach(&mut self) -> bool {
        self.pc.set_onicecandidate(None);
        self.pc.set_ontrack(None);
        self.pc.set_onconnectionstatechange(None);
        self.pc.set_oniceconnectionstatechange(None);
        clear_ice_candidate_error_handler(&self.pc);
        self.pc.close();
        self._on_ice = None;
        self._on_track = None;
        self._on_connection_state_change = None;
        self._on_ice_connection_state_change = None;
        self._on_ice_candidate_error = None;
        std::mem::take(&mut self.has_remote_stream)
    }
}

fn install_ice_candidate_error_handler(
    pc: &RtcPeerConnection,
    scope: &'static str,
    peer_id: PeerId,
) -> Closure<dyn FnMut(JsValue)> {
    let cb = Closure::<dyn FnMut(JsValue)>::new(move |ev: JsValue| {
        let code = Reflect::get(&ev, &JsValue::from_str("errorCode"))
            .ok()
            .and_then(|v| v.as_f64())
            .map(|n| n as i32);
        let text = Reflect::get(&ev, &JsValue::from_str("errorText"))
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default();
        let url = Reflect::get(&ev, &JsValue::from_str("url"))
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default();
        log_warn(&format!(
            "[jamconnect-wasm] {scope} ICE candidate error for peer {peer_id}: code={code:?} url={url} text={text}"
        ));
    });
    if let Err(err) = Reflect::set(pc, &JsValue::from_str("onicecandidateerror"), cb.as_ref()) {
        log_warn(&format!(
            "[jamconnect-wasm] failed to attach onicecandidateerror for {scope} peer {peer_id}: {:?}",
            js_err(err)
        ));
    }
    cb
}

fn clear_ice_candidate_error_handler(pc: &RtcPeerConnection) {
    let _ = Reflect::set(
        pc,
        &JsValue::from_str("onicecandidateerror"),
        &JsValue::NULL,
    );
}

fn is_pc_state_terminal(state: RtcPeerConnectionState) -> bool {
    matches!(
        state,
        RtcPeerConnectionState::Failed | RtcPeerConnectionState::Closed
    )
}

fn is_ice_state_terminal(state: RtcIceConnectionState) -> bool {
    matches!(
        state,
        RtcIceConnectionState::Failed | RtcIceConnectionState::Closed
    )
}

fn push_bounded_audio_ice(buf: &mut Vec<PendingAudioIce>, ice: PendingAudioIce) -> bool {
    if buf.len() >= MAX_PENDING_ICE_CANDIDATES {
        false
    } else {
        buf.push(ice);
        true
    }
}

fn call_restart_ice(pc: &RtcPeerConnection) -> Result<(), WasmTransportError> {
    let val = Reflect::get(pc, &JsValue::from_str("restartIce")).map_err(js_err)?;
    let func = val.dyn_into::<Function>().map_err(|_| {
        WasmTransportError::JsError("RTCPeerConnection.restartIce not supported".to_string())
    })?;
    func.call0(pc).map_err(js_err)?;
    Ok(())
}

/// Browser `RTCPeerConnection` transport implementing [`WebRtcTransport`].
///
/// Cloning shares the underlying peer table so async handshake operations can run
/// without holding any outer `RefCell` borrow across `.await` points.
#[derive(Clone)]
pub struct WasmWebRtcTransport {
    config: WasmTransportConfig,
    peers: Rc<RefCell<BTreeMap<PeerId, PeerHandle>>>,
    deferred_closes: Rc<RefCell<Vec<DeferredClose>>>,
    next_deferred_id: Rc<Cell<u64>>,
    next_peer_id: Rc<Cell<PeerId>>,
    on_event: EventHandler,
    audio_peers: Rc<RefCell<BTreeMap<PeerId, AudioPeerHandle>>>,
    early_audio_ice: Rc<RefCell<BTreeMap<PeerId, Vec<PendingAudioIce>>>>,
    next_audio_gen: Rc<Cell<u64>>,
    on_audio_event: Rc<RefCell<Option<AudioEventHandler>>>,
}

impl WasmWebRtcTransport {
    /// Construct a new browser WebRTC transport forwarding channel events to `on_event`.
    pub fn new<F>(config: WasmTransportConfig, on_event: F) -> Self
    where
        F: Fn(WasmTransportEvent) + 'static,
    {
        Self {
            config,
            peers: Rc::new(RefCell::new(BTreeMap::new())),
            deferred_closes: Rc::new(RefCell::new(Vec::new())),
            next_deferred_id: Rc::new(Cell::new(1)),
            next_peer_id: Rc::new(Cell::new(1)),
            on_event: Rc::new(on_event),
            audio_peers: Rc::new(RefCell::new(BTreeMap::new())),
            early_audio_ice: Rc::new(RefCell::new(BTreeMap::new())),
            next_audio_gen: Rc::new(Cell::new(1)),
            on_audio_event: Rc::new(RefCell::new(None)),
        }
    }

    /// Close all remaining entries in `self.peers` and clear `self.early_audio_ice`
    /// without cancelling `self.deferred_closes` (so connected peers can finish
    /// flushing `Goodbye` over SCTP).
    pub fn close_active_peers(&mut self) {
        let mut peers = take_active_peers(&self.early_audio_ice, &self.peers);
        for handle in peers.values_mut() {
            handle.close_and_detach();
        }
    }

    /// Close all active peer connections (including any pending graceful drains) and detach JS callbacks.
    pub fn close_all(&mut self) {
        self.close_active_peers();

        let deferred = std::mem::take(&mut *self.deferred_closes.borrow_mut());
        for mut item in deferred {
            if let Some(timer_id) = item.timer_id.take()
                && let Some(window) = web_sys::window()
            {
                window.clear_timeout_with_handle(timer_id);
            }
            if let Some(mut handle) = item.handle.borrow_mut().take() {
                handle.close_and_detach();
            }
            item._closure = None;
        }
    }

    /// Detach `peer_id` immediately from the active map and defer `pc.close()` by `delay_ms`
    /// so queued `Goodbye` / `KickPeer` frames can flush over SCTP without leaking closures.
    pub fn close_graceful(&mut self, peer_id: PeerId, delay_ms: u32) {
        self.early_audio_ice.borrow_mut().remove(&peer_id);
        let Some(mut handle) = self.peers.borrow_mut().remove(&peer_id) else {
            return;
        };
        handle.readiness.borrow_mut().mark_closed();
        let Some(window) = web_sys::window() else {
            handle.close_and_detach();
            return;
        };

        let id = self.next_deferred_id.get();
        self.next_deferred_id.set(id.wrapping_add(1));
        let handle_rc = Rc::new(RefCell::new(Some(handle)));
        let handle_cb = Rc::clone(&handle_rc);
        let deferred_list = Rc::clone(&self.deferred_closes);
        let closure = Closure::<dyn FnMut()>::new(move || {
            if let Some(mut h) = handle_cb.borrow_mut().take() {
                h.close_and_detach();
            }
            let deferred_rm = Rc::clone(&deferred_list);
            wasm_bindgen_futures::spawn_local(async move {
                deferred_rm.borrow_mut().retain(|entry| entry.id != id);
            });
        });

        match window.set_timeout_with_callback_and_timeout_and_arguments_0(
            closure.as_ref().unchecked_ref(),
            delay_ms as i32,
        ) {
            Ok(timer_id) => {
                self.deferred_closes.borrow_mut().push(DeferredClose {
                    id,
                    timer_id: Some(timer_id),
                    handle: handle_rc,
                    _closure: Some(closure),
                });
            }
            Err(_) => {
                if let Some(mut h) = handle_rc.borrow_mut().take() {
                    h.close_and_detach();
                }
            }
        }
    }

    fn allocate_peer_id(&self) -> PeerId {
        let mut peer_id = self.next_peer_id.get();
        if peer_id == HOST_PEER_ID {
            peer_id = peer_id.wrapping_add(1);
        }
        let mut next = peer_id.wrapping_add(1);
        if next == HOST_PEER_ID {
            next = next.wrapping_add(1);
        }
        self.next_peer_id.set(next);
        peer_id
    }

    fn build_peer_connection(&self) -> Result<RtcPeerConnection, WasmTransportError> {
        let rtc_config = RtcConfiguration::new();
        if !self.config.ice_servers.is_empty() {
            let servers = Array::new();
            for ice in &self.config.ice_servers {
                let urls = normalize_ice_urls(&ice.urls);
                if urls.is_empty() {
                    continue;
                }
                let server = Object::new();
                let urls_val = if urls.len() == 1 {
                    JsValue::from_str(&urls[0])
                } else {
                    let arr = Array::new();
                    for url in &urls {
                        arr.push(&JsValue::from_str(url));
                    }
                    arr.into()
                };
                Reflect::set(&server, &JsValue::from_str("urls"), &urls_val).map_err(js_err)?;
                if let Some(username) = ice.username.as_deref().filter(|u| !u.is_empty()) {
                    Reflect::set(
                        &server,
                        &JsValue::from_str("username"),
                        &JsValue::from_str(username),
                    )
                    .map_err(js_err)?;
                }
                if let Some(credential) = ice.credential.as_deref().filter(|c| !c.is_empty()) {
                    Reflect::set(
                        &server,
                        &JsValue::from_str("credential"),
                        &JsValue::from_str(credential),
                    )
                    .map_err(js_err)?;
                }
                servers.push(&server);
            }
            if servers.length() > 0 {
                rtc_config.set_ice_servers(&servers);
            }
        }
        RtcPeerConnection::new_with_configuration(&rtc_config).map_err(js_err)
    }

    fn install_dc_state_handlers(
        &self,
        pc: &RtcPeerConnection,
        peer_id: PeerId,
        readiness: Rc<RefCell<DualChannelReadiness>>,
    ) -> StateHandlers {
        let on_conn_transport = self.clone();
        let on_conn_readiness = Rc::clone(&readiness);
        let pc_conn = pc.clone();
        let on_connection_state_change = Closure::<dyn FnMut()>::new(move || {
            let state = pc_conn.connection_state();
            if is_pc_state_terminal(state) {
                on_conn_transport
                    .schedule_peer_terminal_cleanup(peer_id, Rc::clone(&on_conn_readiness));
            }
        });
        pc.set_onconnectionstatechange(Some(on_connection_state_change.as_ref().unchecked_ref()));

        let on_ice_transport = self.clone();
        let on_ice_readiness = Rc::clone(&readiness);
        let pc_ice = pc.clone();
        let on_ice_connection_state_change = Closure::<dyn FnMut()>::new(move || {
            let state = pc_ice.ice_connection_state();
            if is_ice_state_terminal(state) {
                on_ice_transport
                    .schedule_peer_terminal_cleanup(peer_id, Rc::clone(&on_ice_readiness));
            }
        });
        pc.set_oniceconnectionstatechange(Some(
            on_ice_connection_state_change.as_ref().unchecked_ref(),
        ));

        let on_ice_candidate_error = install_ice_candidate_error_handler(pc, "data", peer_id);

        StateHandlers {
            on_connection_state_change,
            on_ice_connection_state_change,
            on_ice_candidate_error,
        }
    }

    fn schedule_peer_terminal_cleanup(
        &self,
        peer_id: PeerId,
        readiness: Rc<RefCell<DualChannelReadiness>>,
    ) {
        let transport = self.clone();
        // Defer removal & closure drop to a microtask so the executing callback has returned.
        wasm_bindgen_futures::spawn_local(async move {
            let removed = {
                let mut peers = transport.peers.borrow_mut();
                if peers
                    .get(&peer_id)
                    .is_some_and(|entry| Rc::ptr_eq(&entry.readiness, &readiness))
                {
                    peers.remove(&peer_id)
                } else {
                    None
                }
            };
            let first_close = readiness.borrow_mut().mark_closed();
            if let Some(mut handle) = removed {
                transport.early_audio_ice.borrow_mut().remove(&peer_id);
                handle.close_and_detach();
            }
            if first_close {
                (transport.on_event)(WasmTransportEvent::PeerDisconnected {
                    peer_id,
                    now_us: browser_now_us(),
                });
            }
        });
    }

    fn attach_channel(
        dc: RtcDataChannel,
        peer_id: PeerId,
        kind: ChannelKind,
        readiness: Rc<RefCell<DualChannelReadiness>>,
        on_event: EventHandler,
    ) -> (ChannelHandles, bool) {
        dc.set_binary_type(RtcDataChannelType::Arraybuffer);

        let on_open_readiness = Rc::clone(&readiness);
        let on_open_cb = Rc::clone(&on_event);
        let on_open = Closure::<dyn FnMut()>::new(move || {
            let events = on_open_readiness
                .borrow_mut()
                .mark_open(peer_id, kind, browser_now_us());
            for ev in events {
                on_open_cb(ev);
            }
        });
        dc.set_onopen(Some(on_open.as_ref().unchecked_ref()));

        let on_msg_readiness = Rc::clone(&readiness);
        let on_msg_cb = Rc::clone(&on_event);
        let on_message = Closure::<dyn FnMut(MessageEvent)>::new(move |ev: MessageEvent| {
            let data = ev.data();
            let bytes = if let Ok(buf) = data.clone().dyn_into::<ArrayBuffer>() {
                Uint8Array::new(&buf).to_vec()
            } else if let Ok(arr) = data.dyn_into::<Uint8Array>() {
                arr.to_vec()
            } else {
                return;
            };
            let packet_ev = WasmTransportEvent::PacketReceived {
                peer_id,
                channel: kind,
                now_us: browser_now_us(),
                bytes,
            };
            let to_emit = on_msg_readiness.borrow_mut().on_packet(packet_ev);
            if let Some(ev) = to_emit {
                on_msg_cb(ev);
            }
        });
        dc.set_onmessage(Some(on_message.as_ref().unchecked_ref()));

        let on_close_readiness = Rc::clone(&readiness);
        let on_close_cb = Rc::clone(&on_event);
        let on_close = Closure::<dyn FnMut()>::new(move || {
            if on_close_readiness.borrow_mut().mark_closed() {
                on_close_cb(WasmTransportEvent::PeerDisconnected {
                    peer_id,
                    now_us: browser_now_us(),
                });
            }
        });
        dc.set_onclose(Some(on_close.as_ref().unchecked_ref()));

        let on_error = Closure::<dyn FnMut(Event)>::new(move |ev: Event| {
            let detail = Reflect::get(&ev, &JsValue::from_str("error"))
                .ok()
                .and_then(|e| Reflect::get(&e, &JsValue::from_str("message")).ok())
                .and_then(|m| m.as_string())
                .unwrap_or_else(|| ev.type_());
            log_warn(&format!(
                "[jamconnect-wasm] DataChannel {kind:?} error for peer {peer_id}: {detail}"
            ));
        });
        dc.set_onerror(Some(on_error.as_ref().unchecked_ref()));

        // Report whether the channel is already open so the caller can store the handle
        // in `self.peers` *before* emitting `PeerConnected` (otherwise immediate sends
        // such as `PeerHello` would fail with `ChannelNotOpen`).
        let already_open = dc.ready_state() == RtcDataChannelState::Open;

        (
            ChannelHandles {
                channel: dc,
                _on_open: on_open,
                _on_message: on_message,
                _on_close: on_close,
                _on_error: on_error,
            },
            already_open,
        )
    }
}

impl WebRtcTransport for WasmWebRtcTransport {
    type Error = WasmTransportError;

    async fn create_offer(&mut self) -> Result<(PeerId, String), Self::Error> {
        let peer_id = self.allocate_peer_id();
        let pc = self.build_peer_connection()?;
        let readiness = Rc::new(RefCell::new(DualChannelReadiness::default()));
        let state_handlers = self.install_dc_state_handlers(&pc, peer_id, Rc::clone(&readiness));

        // Create `jam-realtime`: ordered = false, maxRetransmits = 0
        let rt_init = RtcDataChannelInit::new();
        rt_init.set_ordered(false);
        rt_init.set_max_retransmits(0);
        let rt_dc = pc.create_data_channel_with_data_channel_dict(REALTIME_CHANNEL_LABEL, &rt_init);
        let (realtime, rt_open) = Self::attach_channel(
            rt_dc,
            peer_id,
            ChannelKind::Realtime,
            Rc::clone(&readiness),
            Rc::clone(&self.on_event),
        );

        // Create `jam-reliable`: ordered = true, reliable
        let rel_init = RtcDataChannelInit::new();
        rel_init.set_ordered(true);
        let rel_dc =
            pc.create_data_channel_with_data_channel_dict(RELIABLE_CHANNEL_LABEL, &rel_init);
        let (reliable, rel_open) = Self::attach_channel(
            rel_dc,
            peer_id,
            ChannelKind::Reliable,
            Rc::clone(&readiness),
            Rc::clone(&self.on_event),
        );

        let readiness_check = Rc::clone(&readiness);
        self.peers.borrow_mut().insert(
            peer_id,
            PeerHandle {
                pc: pc.clone(),
                realtime: Some(realtime),
                reliable: Some(reliable),
                readiness,
                _on_data_channel: None,
                _on_connection_state_change: Some(state_handlers.on_connection_state_change),
                _on_ice_connection_state_change: Some(
                    state_handlers.on_ice_connection_state_change,
                ),
                _on_ice_candidate_error: Some(state_handlers.on_ice_candidate_error),
            },
        );

        let offer_result = async {
            let offer_val = JsFuture::from(pc.create_offer()).await.map_err(js_err)?;
            let offer_sdp = Reflect::get(&offer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            desc.set_sdp(&offer_sdp);
            JsFuture::from(pc.set_local_description(&desc))
                .await
                .map_err(js_err)?;

            wait_for_ice_gathering(&pc, self.config.ice_gather_timeout_ms).await?;

            let gathered_sdp = pc
                .local_description()
                .ok_or(WasmTransportError::MissingLocalDescription)?
                .sdp();
            Ok::<String, WasmTransportError>(gathered_sdp)
        }
        .await;

        let gathered_sdp = match offer_result {
            Ok(sdp) => sdp,
            Err(err) => {
                self.close(peer_id);
                return Err(err);
            }
        };

        let mut ready_events = Vec::new();
        if rt_open {
            ready_events.extend(readiness_check.borrow_mut().mark_open(
                peer_id,
                ChannelKind::Realtime,
                browser_now_us(),
            ));
        }
        if rel_open {
            ready_events.extend(readiness_check.borrow_mut().mark_open(
                peer_id,
                ChannelKind::Reliable,
                browser_now_us(),
            ));
        }
        for ev in ready_events {
            (self.on_event)(ev);
        }

        Ok((peer_id, gathered_sdp))
    }

    async fn accept_offer(&mut self, remote_sdp: &str) -> Result<(PeerId, String), Self::Error> {
        let peer_id = HOST_PEER_ID;
        self.close(peer_id);

        let pc = self.build_peer_connection()?;
        let readiness = Rc::new(RefCell::new(DualChannelReadiness::default()));
        let state_handlers = self.install_dc_state_handlers(&pc, peer_id, Rc::clone(&readiness));

        let peers_ref = Rc::clone(&self.peers);
        let readiness_ref = Rc::clone(&readiness);
        let on_event_ref = Rc::clone(&self.on_event);

        let on_dc =
            Closure::<dyn FnMut(RtcDataChannelEvent)>::new(move |ev: RtcDataChannelEvent| {
                let dc = ev.channel();
                let label = dc.label();
                let kind = if label == REALTIME_CHANNEL_LABEL {
                    ChannelKind::Realtime
                } else if label == RELIABLE_CHANNEL_LABEL {
                    ChannelKind::Reliable
                } else {
                    return;
                };

                let (handles, already_open) = Self::attach_channel(
                    dc,
                    peer_id,
                    kind,
                    Rc::clone(&readiness_ref),
                    Rc::clone(&on_event_ref),
                );
                let stored = if let Some(peer) = peers_ref.borrow_mut().get_mut(&peer_id) {
                    match kind {
                        ChannelKind::Realtime => peer.realtime = Some(handles),
                        ChannelKind::Reliable => peer.reliable = Some(handles),
                    }
                    true
                } else {
                    false
                };

                // Emit `PeerConnected` (plus any buffered pre-ready packets) only after the
                // channel handle has been stored and the `peers_ref` borrow is released.
                if stored && already_open {
                    let events =
                        readiness_ref
                            .borrow_mut()
                            .mark_open(peer_id, kind, browser_now_us());
                    for ev in events {
                        on_event_ref(ev);
                    }
                }
            });
        pc.set_ondatachannel(Some(on_dc.as_ref().unchecked_ref()));

        // Register peer slot before setting remote description so early `ondatachannel` events attach cleanly.
        self.peers.borrow_mut().insert(
            peer_id,
            PeerHandle {
                pc: pc.clone(),
                realtime: None,
                reliable: None,
                readiness,
                _on_data_channel: Some(on_dc),
                _on_connection_state_change: Some(state_handlers.on_connection_state_change),
                _on_ice_connection_state_change: Some(
                    state_handlers.on_ice_connection_state_change,
                ),
                _on_ice_candidate_error: Some(state_handlers.on_ice_candidate_error),
            },
        );

        let answer_result = async {
            let remote_desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            remote_desc.set_sdp(remote_sdp);
            JsFuture::from(pc.set_remote_description(&remote_desc))
                .await
                .map_err(js_err)?;

            let answer_val = JsFuture::from(pc.create_answer()).await.map_err(js_err)?;
            let answer_sdp = Reflect::get(&answer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let local_desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
            local_desc.set_sdp(&answer_sdp);
            JsFuture::from(pc.set_local_description(&local_desc))
                .await
                .map_err(js_err)?;

            wait_for_ice_gathering(&pc, self.config.ice_gather_timeout_ms).await?;

            let gathered_sdp = pc
                .local_description()
                .ok_or(WasmTransportError::MissingLocalDescription)?
                .sdp();

            Ok::<String, WasmTransportError>(gathered_sdp)
        }
        .await;

        match answer_result {
            Ok(gathered_sdp) => Ok((peer_id, gathered_sdp)),
            Err(err) => {
                self.close(peer_id);
                Err(err)
            }
        }
    }

    async fn apply_answer(&mut self, peer_id: PeerId, remote_sdp: &str) -> Result<(), Self::Error> {
        let pc = self
            .peers
            .borrow()
            .get(&peer_id)
            .map(|h| h.pc.clone())
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;

        let desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
        desc.set_sdp(remote_sdp);
        JsFuture::from(pc.set_remote_description(&desc))
            .await
            .map_err(js_err)?;
        Ok(())
    }

    fn send(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: &[u8],
    ) -> Result<(), Self::Error> {
        let (max_len, max_buffered) = match channel {
            ChannelKind::Realtime => (
                MAX_REALTIME_DATAGRAM_BYTES,
                MAX_REALTIME_BUFFERED_AMOUNT_BYTES,
            ),
            ChannelKind::Reliable => (MAX_RELIABLE_MESSAGE_BYTES, MAX_BUFFERED_AMOUNT_BYTES),
        };
        if bytes.len() > max_len {
            return Err(WasmTransportError::MessageTooLarge {
                peer_id,
                channel,
                len: bytes.len(),
                max: max_len,
            });
        }
        let peers = self.peers.borrow();
        let peer = peers
            .get(&peer_id)
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;
        let dc_opt = match channel {
            ChannelKind::Realtime => peer.realtime.as_ref(),
            ChannelKind::Reliable => peer.reliable.as_ref(),
        };
        let dc = dc_opt.ok_or(WasmTransportError::ChannelNotOpen { peer_id, channel })?;
        if dc.channel.ready_state() != RtcDataChannelState::Open {
            return Err(WasmTransportError::ChannelNotOpen { peer_id, channel });
        }
        let buffered = dc.channel.buffered_amount();
        if buffered > max_buffered {
            return Err(WasmTransportError::SendQueueFull {
                peer_id,
                channel,
                buffered_bytes: buffered,
            });
        }
        dc.channel.send_with_u8_array(bytes).map_err(js_err)
    }

    fn close(&mut self, peer_id: PeerId) {
        self.early_audio_ice.borrow_mut().remove(&peer_id);
        if let Some(mut handle) = self.peers.borrow_mut().remove(&peer_id) {
            handle.close_and_detach();
        }
    }
}

impl WasmWebRtcTransport {
    /// Register the callback invoked for browser `jam-audio` ICE candidates and remote streams.
    pub fn set_audio_event_handler<F>(&self, handler: F)
    where
        F: Fn(WasmAudioEvent) + 'static,
    {
        *self.on_audio_event.borrow_mut() = Some(Rc::new(handler));
    }

    /// Clear any registered `jam-audio` callback.
    pub fn clear_audio_event_handler(&self) {
        *self.on_audio_event.borrow_mut() = None;
    }

    /// Return the sorted list of remote peer IDs with an active `jam-audio` connection.
    pub fn active_audio_peer_ids(&self) -> Vec<PeerId> {
        self.audio_peers.borrow().keys().copied().collect()
    }

    fn emit_audio_event(&self, event: WasmAudioEvent) {
        let handler = self.on_audio_event.borrow().clone();
        if let Some(cb) = handler {
            cb(event);
        }
    }

    fn next_audio_generation(&self) -> u64 {
        let generation = self.next_audio_gen.get();
        self.next_audio_gen.set(generation.wrapping_add(1));
        generation
    }

    /// Return `true` if `peer_id`'s active `jam-audio` connection still matches `generation`.
    pub fn is_audio_generation_active(&self, peer_id: PeerId, generation: u64) -> bool {
        self.audio_peers
            .borrow()
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
    }

    fn remove_audio_if_generation(&self, peer_id: PeerId, generation: u64) {
        let removed = {
            let mut peers = self.audio_peers.borrow_mut();
            if peers
                .get(&peer_id)
                .is_some_and(|entry| entry.generation == generation)
            {
                peers.remove(&peer_id)
            } else {
                None
            }
        };
        if let Some(mut handle) = removed
            && handle.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
        }
    }

    /// Trigger an ICE restart on the DataChannel `RTCPeerConnection` for `peer_id`.
    pub fn restart_ice(&self, peer_id: PeerId) -> Result<(), WasmTransportError> {
        let pc = self
            .peers
            .borrow()
            .get(&peer_id)
            .map(|h| h.pc.clone())
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;
        call_restart_ice(&pc)
    }

    /// Trigger an ICE restart on the `jam-audio` `RTCPeerConnection` for `peer_id`.
    pub fn restart_audio_ice(&self, peer_id: PeerId) -> Result<(), WasmTransportError> {
        let pc = self
            .audio_peers
            .borrow()
            .get(&peer_id)
            .map(|h| h.pc.clone())
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;
        call_restart_ice(&pc)
    }

    /// Capture a JSON snapshot of key WebRTC stats (`candidate-pair`, `inbound-rtp`, `outbound-rtp`)
    /// for `peer_id`'s DataChannel connection (and `jam-audio` connection when active).
    pub async fn get_peer_stats_json(&self, peer_id: PeerId) -> Result<String, WasmTransportError> {
        let data_pc = self.peers.borrow().get(&peer_id).map(|h| h.pc.clone());
        let audio_pc = self
            .audio_peers
            .borrow()
            .get(&peer_id)
            .map(|h| h.pc.clone());
        if data_pc.is_none() && audio_pc.is_none() {
            return Err(WasmTransportError::UnknownPeer(peer_id));
        }

        let snapshot = Object::new();
        Reflect::set(
            &snapshot,
            &JsValue::from_str("peerId"),
            &JsValue::from(peer_id),
        )
        .map_err(js_err)?;

        if let Some(pc) = data_pc {
            let stats = collect_pc_stats_object(&pc).await?;
            Reflect::set(&snapshot, &JsValue::from_str("data"), &stats).map_err(js_err)?;
        }
        if let Some(pc) = audio_pc {
            let stats = collect_pc_stats_object(&pc).await?;
            Reflect::set(&snapshot, &JsValue::from_str("audio"), &stats).map_err(js_err)?;
        }

        js_sys::JSON::stringify(&snapshot)
            .map_err(js_err)?
            .as_string()
            .ok_or_else(|| {
                WasmTransportError::JsError("failed to stringify stats JSON".to_string())
            })
    }

    fn install_audio_state_handlers(
        &self,
        pc: &RtcPeerConnection,
        remote_peer_id: PeerId,
        generation: u64,
    ) -> StateHandlers {
        let conn_transport = self.clone();
        let pc_conn = pc.clone();
        let on_connection_state_change = Closure::<dyn FnMut()>::new(move || {
            if is_pc_state_terminal(pc_conn.connection_state()) {
                let t = conn_transport.clone();
                wasm_bindgen_futures::spawn_local(async move {
                    t.remove_audio_if_generation(remote_peer_id, generation);
                });
            }
        });
        pc.set_onconnectionstatechange(Some(on_connection_state_change.as_ref().unchecked_ref()));

        let ice_transport = self.clone();
        let pc_ice = pc.clone();
        let on_ice_connection_state_change = Closure::<dyn FnMut()>::new(move || {
            if is_ice_state_terminal(pc_ice.ice_connection_state()) {
                let t = ice_transport.clone();
                wasm_bindgen_futures::spawn_local(async move {
                    t.remove_audio_if_generation(remote_peer_id, generation);
                });
            }
        });
        pc.set_oniceconnectionstatechange(Some(
            on_ice_connection_state_change.as_ref().unchecked_ref(),
        ));

        let on_ice_candidate_error =
            install_ice_candidate_error_handler(pc, "audio", remote_peer_id);

        StateHandlers {
            on_connection_state_change,
            on_ice_connection_state_change,
            on_ice_candidate_error,
        }
    }

    fn install_audio_ice_callback(
        &self,
        pc: &RtcPeerConnection,
        remote_peer_id: PeerId,
        generation: u64,
    ) -> Closure<dyn FnMut(RtcPeerConnectionIceEvent)> {
        let transport = self.clone();
        let on_ice = Closure::<dyn FnMut(RtcPeerConnectionIceEvent)>::new(
            move |ev: RtcPeerConnectionIceEvent| {
                let Some(candidate) = ev.candidate() else {
                    return;
                };
                if !transport.is_audio_generation_active(remote_peer_id, generation) {
                    return;
                }
                transport.emit_audio_event(WasmAudioEvent::IceCandidate {
                    peer_id: remote_peer_id,
                    candidate: candidate.candidate(),
                    sdp_mid: candidate.sdp_mid(),
                    sdp_mline_index: candidate.sdp_m_line_index(),
                });
            },
        );
        pc.set_onicecandidate(Some(on_ice.as_ref().unchecked_ref()));
        on_ice
    }

    /// Sender side: open an audio-only `RTCPeerConnection` for `stream`, apply musical Opus SDP
    /// tuning **before** `set_local_description`, and return the tuned Offer SDP.
    pub async fn start_audio_offer(
        &self,
        remote_peer_id: PeerId,
        stream: &MediaStream,
    ) -> Result<String, WasmTransportError> {
        self.close_audio_peer(remote_peer_id);

        let tracks = stream.get_audio_tracks();
        let mut added_tracks = 0u32;
        let pc = self.build_peer_connection()?;
        for idx in 0..tracks.length() {
            if let Ok(track) = tracks.get(idx).dyn_into::<MediaStreamTrack>() {
                let _ = pc.add_track_0(&track, stream);
                added_tracks += 1;
            }
        }
        if added_tracks == 0 {
            pc.close();
            return Err(WasmTransportError::JsError(
                "MediaStream has no audio tracks".to_string(),
            ));
        }

        let generation = self.next_audio_generation();
        let on_ice = self.install_audio_ice_callback(&pc, remote_peer_id, generation);
        let state_handlers = self.install_audio_state_handlers(&pc, remote_peer_id, generation);
        let early = self
            .early_audio_ice
            .borrow_mut()
            .remove(&remote_peer_id)
            .unwrap_or_default();

        self.audio_peers.borrow_mut().insert(
            remote_peer_id,
            AudioPeerHandle {
                generation,
                pc: pc.clone(),
                remote_desc_set: false,
                pending_ice: early,
                has_remote_stream: false,
                _on_ice: Some(on_ice),
                _on_track: None,
                _on_connection_state_change: Some(state_handlers.on_connection_state_change),
                _on_ice_connection_state_change: Some(
                    state_handlers.on_ice_connection_state_change,
                ),
                _on_ice_candidate_error: Some(state_handlers.on_ice_candidate_error),
            },
        );

        let offer_result = async {
            let offer_val = JsFuture::from(pc.create_offer()).await.map_err(js_err)?;
            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio offer".to_string(),
                ));
            }
            let raw_sdp = Reflect::get(&offer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let tuned_sdp = prefer_musical_opus_sdp(&raw_sdp);
            let desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            desc.set_sdp(&tuned_sdp);
            JsFuture::from(pc.set_local_description(&desc))
                .await
                .map_err(js_err)?;
            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio offer".to_string(),
                ));
            }
            Ok::<String, WasmTransportError>(tuned_sdp)
        }
        .await;

        if offer_result.is_err() {
            self.remove_audio_if_generation(remote_peer_id, generation);
        }
        offer_result
    }

    /// Mixer side: accept an audio Offer SDP, configure optional `jitterBufferTarget`, emit
    /// [`WasmAudioEvent::RemoteStream`] when the remote track arrives, and return the tuned Answer SDP.
    pub async fn accept_audio_offer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<String, WasmTransportError> {
        self.accept_audio_offer_with_generation(remote_peer_id, remote_sdp)
            .await
            .map(|(sdp, _)| sdp)
    }

    /// Like [`Self::accept_audio_offer`], also returning the assigned peer audio generation so
    /// callers can verify the connection was not closed or superseded during awaiting.
    pub async fn accept_audio_offer_with_generation(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<(String, u64), WasmTransportError> {
        let previous = self.audio_peers.borrow_mut().remove(&remote_peer_id);
        if let Some(mut old) = previous
            && old.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved {
                peer_id: remote_peer_id,
            });
        }

        let pc = self.build_peer_connection()?;
        let generation = self.next_audio_generation();
        let on_ice = self.install_audio_ice_callback(&pc, remote_peer_id, generation);
        let state_handlers = self.install_audio_state_handlers(&pc, remote_peer_id, generation);

        let track_transport = self.clone();
        let jitter_target_ms = self.config.jitter_buffer_target_ms;
        let on_track = Closure::<dyn FnMut(RtcTrackEvent)>::new(move |ev: RtcTrackEvent| {
            if let Some(target_ms) = jitter_target_ms
                && target_ms.is_finite()
            {
                let clamped = target_ms.clamp(0.0, MAX_JITTER_BUFFER_TARGET_MS);
                let receiver = ev.receiver();
                let key = JsValue::from_str("jitterBufferTarget");
                if Reflect::has(&receiver, &key).unwrap_or(false)
                    && let Err(err) = Reflect::set(&receiver, &key, &JsValue::from_f64(clamped))
                {
                    log_warn(&format!(
                        "[jamconnect-wasm] failed to set jitterBufferTarget={clamped} for peer {remote_peer_id}: {:?}",
                        js_err(err)
                    ));
                }
            }

            let stream = if let Some(first) = ev
                .streams()
                .get(0)
                .dyn_into::<MediaStream>()
                .ok()
                .filter(|_| ev.streams().length() > 0)
            {
                first
            } else {
                let tracks = Array::of1(&ev.track());
                let Ok(fallback) = MediaStream::new_with_tracks(&tracks) else {
                    return;
                };
                fallback
            };

            let should_emit = {
                let mut peers = track_transport.audio_peers.borrow_mut();
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.has_remote_stream = true;
                    true
                } else {
                    false
                }
            };

            if should_emit {
                track_transport.emit_audio_event(WasmAudioEvent::RemoteStream {
                    peer_id: remote_peer_id,
                    stream,
                });
            }
        });
        pc.set_ontrack(Some(on_track.as_ref().unchecked_ref()));

        let early = self
            .early_audio_ice
            .borrow_mut()
            .remove(&remote_peer_id)
            .unwrap_or_default();
        self.audio_peers.borrow_mut().insert(
            remote_peer_id,
            AudioPeerHandle {
                generation,
                pc: pc.clone(),
                remote_desc_set: false,
                pending_ice: early,
                has_remote_stream: false,
                _on_ice: Some(on_ice),
                _on_track: Some(on_track),
                _on_connection_state_change: Some(state_handlers.on_connection_state_change),
                _on_ice_connection_state_change: Some(
                    state_handlers.on_ice_connection_state_change,
                ),
                _on_ice_candidate_error: Some(state_handlers.on_ice_candidate_error),
            },
        );

        let answer_result = async {
            let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
            let remote_desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            remote_desc.set_sdp(&tuned_remote);
            JsFuture::from(pc.set_remote_description(&remote_desc))
                .await
                .map_err(js_err)?;

            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio offer".to_string(),
                ));
            }

            let buffered_ice = {
                let mut early_more = self
                    .early_audio_ice
                    .borrow_mut()
                    .remove(&remote_peer_id)
                    .unwrap_or_default();
                let mut peers = self.audio_peers.borrow_mut();
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.remote_desc_set = true;
                    let mut all = std::mem::take(&mut entry.pending_ice);
                    all.append(&mut early_more);
                    all.truncate(MAX_PENDING_ICE_CANDIDATES);
                    all
                } else {
                    Vec::new()
                }
            };

            for ice in buffered_ice {
                if !self.is_audio_generation_active(remote_peer_id, generation) {
                    return Err(WasmTransportError::JsError(
                        "superseded audio offer".to_string(),
                    ));
                }
                if let Err(err) = apply_audio_ice(&pc, ice).await {
                    log_warn(&format!(
                        "[jamconnect-wasm] buffered audio ICE failed for peer {remote_peer_id}: {err}"
                    ));
                }
            }

            let answer_val = JsFuture::from(pc.create_answer()).await.map_err(js_err)?;
            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio offer".to_string(),
                ));
            }
            let raw_sdp = Reflect::get(&answer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let tuned_sdp = prefer_musical_opus_sdp(&raw_sdp);
            let local_desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
            local_desc.set_sdp(&tuned_sdp);
            JsFuture::from(pc.set_local_description(&local_desc))
                .await
                .map_err(js_err)?;
            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio offer".to_string(),
                ));
            }
            Ok::<String, WasmTransportError>(tuned_sdp)
        }
        .await;

        if answer_result.is_err() {
            self.remove_audio_if_generation(remote_peer_id, generation);
        }
        answer_result.map(|sdp| (sdp, generation))
    }

    /// Sender side: apply the Mixer's Answer SDP and flush buffered ICE candidates.
    pub async fn apply_audio_answer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<(), WasmTransportError> {
        let (pc, generation) = {
            let peers = self.audio_peers.borrow();
            let entry = peers
                .get(&remote_peer_id)
                .ok_or(WasmTransportError::UnknownPeer(remote_peer_id))?;
            (entry.pc.clone(), entry.generation)
        };

        let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
        let desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
        desc.set_sdp(&tuned_remote);
        JsFuture::from(pc.set_remote_description(&desc))
            .await
            .map_err(js_err)?;

        let buffered_ice = {
            let mut early_more = self
                .early_audio_ice
                .borrow_mut()
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.audio_peers.borrow_mut();
            if let Some(entry) = peers
                .get_mut(&remote_peer_id)
                .filter(|e| e.generation == generation)
            {
                entry.remote_desc_set = true;
                let mut all = std::mem::take(&mut entry.pending_ice);
                all.append(&mut early_more);
                all.truncate(MAX_PENDING_ICE_CANDIDATES);
                all
            } else {
                Vec::new()
            }
        };

        for ice in buffered_ice {
            if !self.is_audio_generation_active(remote_peer_id, generation) {
                return Err(WasmTransportError::JsError(
                    "superseded audio connection".to_string(),
                ));
            }
            if let Err(err) = apply_audio_ice(&pc, ice).await {
                log_warn(&format!(
                    "[jamconnect-wasm] buffered audio ICE failed for peer {remote_peer_id}: {err}"
                ));
            }
        }
        Ok(())
    }

    /// Apply or buffer a trickled ICE candidate on a `jam-audio` connection.
    pub async fn add_audio_ice_candidate(
        &self,
        remote_peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    ) -> Result<(), WasmTransportError> {
        let ice = PendingAudioIce {
            candidate,
            sdp_mid,
            sdp_mline_index,
        };
        let ready_pc = {
            let mut peers = self.audio_peers.borrow_mut();
            if let Some(entry) = peers.get_mut(&remote_peer_id) {
                if entry.remote_desc_set {
                    Some(entry.pc.clone())
                } else {
                    if !push_bounded_audio_ice(&mut entry.pending_ice, ice) {
                        log_warn(&format!(
                            "[jamconnect-wasm] dropping pending audio ICE for peer {remote_peer_id}: cap reached ({MAX_PENDING_ICE_CANDIDATES})"
                        ));
                    }
                    return Ok(());
                }
            } else {
                None
            }
        };

        if let Some(pc) = ready_pc {
            apply_audio_ice(&pc, ice).await?;
        } else {
            let mut early = self.early_audio_ice.borrow_mut();
            if !early.contains_key(&remote_peer_id) && early.len() >= MAX_EARLY_ICE_PEERS {
                log_warn(&format!(
                    "[jamconnect-wasm] dropping early audio ICE for peer {remote_peer_id}: peer cap reached ({MAX_EARLY_ICE_PEERS})"
                ));
                return Ok(());
            }
            let buf = early.entry(remote_peer_id).or_default();
            if !push_bounded_audio_ice(buf, ice) {
                log_warn(&format!(
                    "[jamconnect-wasm] dropping early audio ICE for peer {remote_peer_id}: cap reached ({MAX_PENDING_ICE_CANDIDATES})"
                ));
            }
        }
        Ok(())
    }

    /// Close a specific `jam-audio` peer connection and notify if it held a remote stream.
    pub fn close_audio_peer(&self, peer_id: PeerId) {
        self.early_audio_ice.borrow_mut().remove(&peer_id);
        let removed = self.audio_peers.borrow_mut().remove(&peer_id);
        if let Some(mut handle) = removed
            && handle.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
        }
    }

    /// Close all active `jam-audio` peer connections and emit `RemoteStreamRemoved` where needed.
    pub fn close_all_audio(&self) {
        self.early_audio_ice.borrow_mut().clear();
        let removed: Vec<(PeerId, AudioPeerHandle)> = {
            let mut peers = self.audio_peers.borrow_mut();
            let keys: Vec<PeerId> = peers.keys().copied().collect();
            let mut out = Vec::with_capacity(keys.len());
            for id in keys {
                if let Some(handle) = peers.remove(&id) {
                    out.push((id, handle));
                }
            }
            out
        };
        for (peer_id, mut handle) in removed {
            if handle.close_and_detach() {
                self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
            }
        }
    }
}

async fn collect_pc_stats_object(pc: &RtcPeerConnection) -> Result<Object, WasmTransportError> {
    let report_val = JsFuture::from(pc.get_stats()).await.map_err(js_err)?;
    let report: RtcStatsReport = report_val.dyn_into().map_err(js_err)?;
    let out = Object::new();
    let inbound = Array::new();
    let outbound = Array::new();
    let mut selected_pair: Option<JsValue> = None;

    if let Ok(Some(iter)) = js_sys::try_iter(&report) {
        for entry in iter {
            let Ok(pair) = entry else {
                continue;
            };
            if pair.is_null() || pair.is_undefined() {
                continue;
            }
            if !matches!(js_sys::try_iter(&pair), Ok(Some(_))) {
                continue;
            }
            let arr = Array::from(&pair);
            let stat = arr.get(1);
            if stat.is_null() || stat.is_undefined() {
                continue;
            }
            let stat_type = Reflect::get(&stat, &JsValue::from_str("type"))
                .ok()
                .and_then(|v| v.as_string())
                .unwrap_or_default();
            match stat_type.as_str() {
                "candidate-pair" => {
                    let is_selected = Reflect::get(&stat, &JsValue::from_str("selected"))
                        .ok()
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let state = Reflect::get(&stat, &JsValue::from_str("state"))
                        .ok()
                        .and_then(|v| v.as_string())
                        .unwrap_or_default();
                    if is_selected || (selected_pair.is_none() && state == "succeeded") {
                        selected_pair = Some(stat);
                    }
                }
                "inbound-rtp" => {
                    inbound.push(&stat);
                }
                "outbound-rtp" => {
                    outbound.push(&stat);
                }
                _ => {}
            }
        }
    }

    if let Some(pair) = selected_pair {
        Reflect::set(&out, &JsValue::from_str("selectedCandidatePair"), &pair).map_err(js_err)?;
    }
    Reflect::set(&out, &JsValue::from_str("inboundRtp"), &inbound).map_err(js_err)?;
    Reflect::set(&out, &JsValue::from_str("outboundRtp"), &outbound).map_err(js_err)?;
    Ok(out)
}

async fn apply_audio_ice(
    pc: &RtcPeerConnection,
    ice: PendingAudioIce,
) -> Result<(), WasmTransportError> {
    let init = RtcIceCandidateInit::new(&ice.candidate);
    init.set_sdp_mid(ice.sdp_mid.as_deref());
    init.set_sdp_m_line_index(ice.sdp_mline_index);
    JsFuture::from(pc.add_ice_candidate_with_opt_rtc_ice_candidate_init(Some(&init)))
        .await
        .map_err(js_err)?;
    Ok(())
}

/// Wait until ICE gathering reaches `Complete`, receives a `null` end-of-candidates event,
/// or hits `timeout_ms` (default 1,500 ms). Keeps all `Closure`s owned locally and cancels
/// the timeout handle on early settlement — zero `.forget()` leaks.
async fn wait_for_ice_gathering(
    pc: &RtcPeerConnection,
    timeout_ms: u32,
) -> Result<(), WasmTransportError> {
    if pc.ice_gathering_state() == RtcIceGatheringState::Complete {
        return Ok(());
    }

    let resolve_slot: Rc<RefCell<Option<Function>>> = Rc::new(RefCell::new(None));
    let resolve_init = Rc::clone(&resolve_slot);
    let promise = Promise::new(&mut |resolve, _reject| {
        *resolve_init.borrow_mut() = Some(resolve);
    });

    let settled = Rc::new(Cell::new(false));
    let settle = |flag: &Cell<bool>, slot: &RefCell<Option<Function>>| {
        if !flag.replace(true)
            && let Some(resolve) = slot.borrow_mut().take()
        {
            let _ = resolve.call0(&JsValue::NULL);
        }
    };

    let pc_state = pc.clone();
    let settled_state = Rc::clone(&settled);
    let resolve_state = Rc::clone(&resolve_slot);
    let on_state = Closure::<dyn FnMut()>::new(move || {
        if pc_state.ice_gathering_state() == RtcIceGatheringState::Complete {
            settle(&settled_state, &resolve_state);
        }
    });
    pc.set_onicegatheringstatechange(Some(on_state.as_ref().unchecked_ref()));

    let settled_cand = Rc::clone(&settled);
    let resolve_cand = Rc::clone(&resolve_slot);
    let on_cand = Closure::<dyn FnMut(RtcPeerConnectionIceEvent)>::new(
        move |ev: RtcPeerConnectionIceEvent| {
            if ev.candidate().is_none() {
                settle(&settled_cand, &resolve_cand);
            }
        },
    );
    pc.set_onicecandidate(Some(on_cand.as_ref().unchecked_ref()));

    let mut on_timeout: Option<Closure<dyn FnMut()>> = None;
    let mut timeout_id: Option<i32> = None;
    if let Some(window) = web_sys::window() {
        let settled_timer = Rc::clone(&settled);
        let resolve_timer = Rc::clone(&resolve_slot);
        let timer_cb = Closure::<dyn FnMut()>::new(move || {
            settle(&settled_timer, &resolve_timer);
        });
        if let Ok(id) = window.set_timeout_with_callback_and_timeout_and_arguments_0(
            timer_cb.as_ref().unchecked_ref(),
            timeout_ms as i32,
        ) {
            timeout_id = Some(id);
            on_timeout = Some(timer_cb);
        }
    } else {
        log_warn(
            "[jamconnect-wasm] wait_for_ice_gathering: window unavailable; cannot schedule timeout, returning current ICE candidates",
        );
    }

    if timeout_id.is_none() {
        if web_sys::window().is_some() {
            log_warn(
                "[jamconnect-wasm] wait_for_ice_gathering: setTimeout failed; returning current ICE candidates",
            );
        }
        pc.set_onicegatheringstatechange(None);
        pc.set_onicecandidate(None);
        drop(on_cand);
        drop(on_state);
        return Ok(());
    }

    // Re-check in case gathering finished synchronously while handlers were attached.
    if pc.ice_gathering_state() == RtcIceGatheringState::Complete {
        settle(&settled, &resolve_slot);
    }

    if let Err(err) = JsFuture::from(promise).await {
        log_warn(&format!(
            "[jamconnect-wasm] wait_for_ice_gathering failed: {:?}",
            js_err(err)
        ));
    }

    pc.set_onicegatheringstatechange(None);
    pc.set_onicecandidate(None);
    if let Some(id) = timeout_id
        && let Some(window) = web_sys::window()
    {
        window.clear_timeout_with_handle(id);
    }
    drop(on_timeout);
    drop(on_cand);
    drop(on_state);
    Ok(())
}

fn take_active_peers<T>(
    early_audio_ice: &RefCell<BTreeMap<PeerId, Vec<PendingAudioIce>>>,
    peers: &RefCell<BTreeMap<PeerId, T>>,
) -> BTreeMap<PeerId, T> {
    early_audio_ice.borrow_mut().clear();
    std::mem::take(&mut *peers.borrow_mut())
}

fn normalize_ice_urls(raw_urls: &[String]) -> Vec<String> {
    raw_urls
        .iter()
        .map(|url| url.trim())
        .filter(|url| !url.is_empty())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_uses_spec_1500ms_ice_timeout() {
        let cfg = WasmTransportConfig::default();
        assert_eq!(cfg.ice_gather_timeout_ms, 1_500);
        assert!(!cfg.ice_servers.is_empty());
        assert_eq!(
            cfg.jitter_buffer_target_ms,
            Some(DEFAULT_JITTER_BUFFER_TARGET_MS)
        );
    }

    #[test]
    fn normalize_ice_urls_trims_and_drops_blank_entries() {
        let input = vec![
            "".to_string(),
            "   \t ".to_string(),
            "  stun:stun.example:3478  ".to_string(),
        ];
        assert_eq!(
            normalize_ice_urls(&input),
            vec!["stun:stun.example:3478".to_string()]
        );
        let all_blank = vec!["".to_string(), "   ".to_string()];
        assert!(normalize_ice_urls(&all_blank).is_empty());
    }

    #[test]
    fn close_active_peers_clears_early_ice_and_drains_peers_without_touching_deferred_closes() {
        let mut transport = WasmWebRtcTransport::new(WasmTransportConfig::default(), |_| {});
        transport.early_audio_ice.borrow_mut().insert(
            7,
            vec![PendingAudioIce {
                candidate: "cand-1".to_string(),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            }],
        );
        transport.deferred_closes.borrow_mut().push(DeferredClose {
            id: 42,
            timer_id: None,
            handle: Rc::new(RefCell::new(None)),
            _closure: None,
        });

        // Verify the shared drain helper removes non-empty pending peers and early ICE.
        let synthetic_peers: RefCell<BTreeMap<PeerId, u32>> =
            RefCell::new(BTreeMap::from([(1, 100), (2, 200)]));
        let drained = take_active_peers(&transport.early_audio_ice, &synthetic_peers);
        assert_eq!(drained.len(), 2);
        assert!(synthetic_peers.borrow().is_empty());
        assert!(transport.early_audio_ice.borrow().is_empty());

        // Re-populate early_audio_ice and call close_active_peers directly on transport:
        // early_audio_ice is cleared, deferred_closes stays intact.
        transport.early_audio_ice.borrow_mut().insert(
            9,
            vec![PendingAudioIce {
                candidate: "cand-2".to_string(),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            }],
        );
        transport.close_active_peers();
        assert!(transport.early_audio_ice.borrow().is_empty());
        assert_eq!(transport.deferred_closes.borrow().len(), 1);
        assert_eq!(transport.deferred_closes.borrow()[0].id, 42);
    }

    #[test]
    fn push_bounded_audio_ice_enforces_cap() {
        let mut buf = Vec::new();
        for i in 0..(MAX_PENDING_ICE_CANDIDATES + 5) {
            let ice = PendingAudioIce {
                candidate: format!("cand-{i}"),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            };
            let accepted = push_bounded_audio_ice(&mut buf, ice);
            assert_eq!(accepted, i < MAX_PENDING_ICE_CANDIDATES);
        }
        assert_eq!(buf.len(), MAX_PENDING_ICE_CANDIDATES);
    }

    #[test]
    fn dual_channel_readiness_emits_connected_once_when_both_channels_open() {
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(1, ChannelKind::Reliable, 100).is_empty());
        assert!(r.mark_open(1, ChannelKind::Reliable, 110).is_empty());
        assert_eq!(
            r.mark_open(1, ChannelKind::Realtime, 200),
            vec![WasmTransportEvent::PeerConnected {
                peer_id: 1,
                now_us: 200,
            }]
        );
        assert!(r.mark_open(1, ChannelKind::Realtime, 210).is_empty());
        assert!(r.mark_closed());
        assert!(!r.mark_closed());
    }

    #[test]
    fn dual_channel_readiness_buffers_early_packets_until_both_channels_open() {
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(2, ChannelKind::Reliable, 1_000).is_empty());

        // PeerHello arrives on jam-reliable before jam-realtime finishes opening.
        let hello_pkt = WasmTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Reliable,
            now_us: 1_500,
            bytes: vec![0xAA, 0xBB],
        };
        assert!(r.on_packet(hello_pkt.clone()).is_none());

        // Once jam-realtime opens, PeerConnected is emitted first, followed immediately
        // by the buffered PeerHello packet in arrival order.
        let flushed = r.mark_open(2, ChannelKind::Realtime, 2_000);
        assert_eq!(
            flushed,
            vec![
                WasmTransportEvent::PeerConnected {
                    peer_id: 2,
                    now_us: 2_000,
                },
                hello_pkt,
            ]
        );

        // Subsequent packets deliver immediately.
        let ping_pkt = WasmTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Realtime,
            now_us: 3_000,
            bytes: vec![0x01],
        };
        assert_eq!(r.on_packet(ping_pkt.clone()), Some(ping_pkt));

        // After close, packets are ignored.
        assert!(r.mark_closed());
        let late_pkt = WasmTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Reliable,
            now_us: 4_000,
            bytes: vec![0x02],
        };
        assert!(r.on_packet(late_pkt).is_none());
    }

    #[test]
    fn dual_channel_readiness_caps_pre_connect_buffer_and_clears_on_close() {
        let mut r = DualChannelReadiness::default();
        for i in 0..(MAX_PENDING_PRECONNECT_PACKETS + 10) {
            let pkt = WasmTransportEvent::PacketReceived {
                peer_id: 3,
                channel: ChannelKind::Reliable,
                now_us: i as u64,
                bytes: vec![i as u8],
            };
            assert!(r.on_packet(pkt).is_none());
        }
        assert_eq!(r.pending_packets.len(), MAX_PENDING_PRECONNECT_PACKETS);

        assert!(r.mark_closed());
        assert!(r.pending_packets.is_empty());
        assert!(r.mark_open(3, ChannelKind::Reliable, 999).is_empty());
        assert!(r.mark_open(3, ChannelKind::Realtime, 1_000).is_empty());
    }
}

//! On-demand native `webrtc-rs` Opus audio transport (`jam-audio`, ADR-003).
//!
//! Creates dedicated audio-only `RTCPeerConnection`s between an authorized
//! sender and the designated Mixer without inflating the initial DataChannel
//! QR invite/answer payload (`JC1:` / `JA1:`).

use crate::transport::{NativeTransportConfig, NativeTransportError, to_webrtc_ice_servers};
use bytes::Bytes;
use jamconnector_core::{PeerId, prefer_musical_opus_sdp};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;
use webrtc::api::APIBuilder;
use webrtc::api::media_engine::{MIME_TYPE_OPUS, MediaEngine};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::media::Sample;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::rtp_receiver::RTCRtpReceiver;
use webrtc::rtp_transceiver::{RTCPFeedback, RTCRtpTransceiver};
use webrtc::track::track_local::TrackLocal;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_remote::TrackRemote;

const MUSICAL_OPUS_FMTP: &str =
    "minptime=10;useinbandfec=1;usedtx=0;stereo=1;sprop-stereo=1;maxaveragebitrate=128000";
const OPUS_PAYLOAD_TYPE: u8 = 111;
const AUDIO_TRACK_ID: &str = "jam-audio";
const AUDIO_STREAM_ID: &str = "jamconnect-audio";
const MAX_PENDING_ICE_CANDIDATES: usize = 64;
const MAX_EARLY_ICE_PEERS: usize = 64;

fn musical_opus_rtcp_feedback() -> Vec<RTCPFeedback> {
    vec![
        RTCPFeedback {
            typ: "nack".to_owned(),
            parameter: String::new(),
        },
        RTCPFeedback {
            typ: "transport-cc".to_owned(),
            parameter: String::new(),
        },
    ]
}

fn build_audio_media_engine() -> Result<MediaEngine, NativeTransportError> {
    let mut media_engine = MediaEngine::default();
    // Register Opus exclusively with musical low-latency fmtp + NACK/transport-cc feedback
    // to avoid webrtc-rs 0.17 codec-lock mismatches (#737) from unrelated default codecs.
    media_engine.register_codec(
        RTCRtpCodecParameters {
            capability: RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                clock_rate: 48_000,
                channels: 2,
                sdp_fmtp_line: MUSICAL_OPUS_FMTP.to_owned(),
                rtcp_feedback: musical_opus_rtcp_feedback(),
            },
            payload_type: OPUS_PAYLOAD_TYPE,
            ..Default::default()
        },
        RTPCodecType::Audio,
    )?;
    Ok(media_engine)
}

fn push_bounded_ice(buf: &mut Vec<RTCIceCandidateInit>, init: RTCIceCandidateInit) -> bool {
    if buf.len() >= MAX_PENDING_ICE_CANDIDATES {
        false
    } else {
        buf.push(init);
        true
    }
}

/// Incoming Opus RTP payload delivered by a remote `jam-audio` track on the Mixer peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceivedAudioPacket {
    pub sender: PeerId,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub payload: Vec<u8>,
}

/// Outbound Opus audio track handle obtained from `NativeJamConnector::start_audio_stream`.
#[derive(Clone)]
pub struct NativeAudioTrackHandle {
    track: Arc<TrackLocalStaticSample>,
}

impl NativeAudioTrackHandle {
    /// Enqueue a raw encoded Opus frame onto the WebRTC `jam-audio` RTP track.
    pub async fn write_opus_frame(
        &self,
        opus_payload: Bytes,
        duration: Duration,
    ) -> Result<(), NativeTransportError> {
        let sample = Sample {
            data: opus_payload,
            duration,
            ..Default::default()
        };
        self.track
            .write_sample(&sample)
            .await
            .map_err(|e| NativeTransportError::WebRtc(e.to_string()))
    }
}

/// Asynchronous events emitted by [`NativeAudioManager`] to the driver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeAudioEvent {
    IceCandidate {
        peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    },
    PacketReceived(ReceivedAudioPacket),
    StreamClosed {
        peer_id: PeerId,
    },
}

struct AudioPeerEntry {
    generation: u64,
    pc: Arc<RTCPeerConnection>,
    remote_desc_set: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
}

type AudioEventHandler = Arc<dyn Fn(NativeAudioEvent) + Send + Sync>;

/// Manages on-demand `jam-audio` WebRTC peer connections on native targets.
#[derive(Clone)]
pub(crate) struct NativeAudioManager {
    config: NativeTransportConfig,
    handle: Handle,
    peers: Arc<Mutex<HashMap<PeerId, AudioPeerEntry>>>,
    early_ice: Arc<Mutex<HashMap<PeerId, Vec<RTCIceCandidateInit>>>>,
    next_generation: Arc<AtomicU64>,
    on_event: AudioEventHandler,
}

impl NativeAudioManager {
    pub(crate) fn new<F>(config: NativeTransportConfig, handle: Handle, on_event: F) -> Self
    where
        F: Fn(NativeAudioEvent) + Send + Sync + 'static,
    {
        Self {
            config,
            handle,
            peers: Arc::new(Mutex::new(HashMap::new())),
            early_ice: Arc::new(Mutex::new(HashMap::new())),
            next_generation: Arc::new(AtomicU64::new(1)),
            on_event: Arc::new(on_event),
        }
    }

    pub(crate) fn active_peer_ids(&self) -> Vec<PeerId> {
        self.peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect()
    }

    async fn build_audio_peer_connection(
        &self,
    ) -> Result<Arc<RTCPeerConnection>, NativeTransportError> {
        let media_engine = build_audio_media_engine()?;

        let ice_servers = to_webrtc_ice_servers(&self.config.ice_servers);
        let mut setting_engine = SettingEngine::default();
        if ice_servers.is_empty() {
            setting_engine.set_include_loopback_candidate(true);
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_setting_engine(setting_engine)
            .build();

        let rtc_config = RTCConfiguration {
            ice_servers,
            ..Default::default()
        };

        let pc = api.new_peer_connection(rtc_config).await?;
        Ok(Arc::new(pc))
    }

    fn is_generation_active(&self, peer_id: PeerId, generation: u64) -> bool {
        self.peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
    }

    fn remove_if_generation(
        &self,
        peer_id: PeerId,
        generation: u64,
    ) -> Option<Arc<RTCPeerConnection>> {
        let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if peers
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
        {
            peers.remove(&peer_id).map(|entry| entry.pc)
        } else {
            None
        }
    }

    fn install_common_callbacks(
        &self,
        pc: &Arc<RTCPeerConnection>,
        remote_peer_id: PeerId,
        generation: u64,
    ) {
        let ice_mgr = self.clone();
        pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
            let ice_mgr = ice_mgr.clone();
            Box::pin(async move {
                let Some(candidate) = cand else {
                    return;
                };
                if !ice_mgr.is_generation_active(remote_peer_id, generation) {
                    return;
                }
                if let Ok(init) = candidate.to_json() {
                    (ice_mgr.on_event)(NativeAudioEvent::IceCandidate {
                        peer_id: remote_peer_id,
                        candidate: init.candidate,
                        sdp_mid: init.sdp_mid,
                        sdp_mline_index: init.sdp_mline_index,
                    });
                }
            })
        }));

        let state_mgr = self.clone();
        pc.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
            let state_mgr = state_mgr.clone();
            Box::pin(async move {
                if matches!(
                    state,
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                ) && let Some(pc) = state_mgr.remove_if_generation(remote_peer_id, generation)
                {
                    let _ = pc.close().await;
                    (state_mgr.on_event)(NativeAudioEvent::StreamClosed {
                        peer_id: remote_peer_id,
                    });
                }
            })
        }));
    }

    /// Sender side: create a dedicated audio-only `RTCPeerConnection`, attach an Opus track,
    /// and return `(offer_sdp, NativeAudioTrackHandle)`.
    pub(crate) async fn start_offer(
        &self,
        remote_peer_id: PeerId,
    ) -> Result<(String, NativeAudioTrackHandle), NativeTransportError> {
        let pc = self.build_audio_peer_connection().await?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);

        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_owned(),
                clock_rate: 48_000,
                channels: 2,
                sdp_fmtp_line: MUSICAL_OPUS_FMTP.to_owned(),
                rtcp_feedback: musical_opus_rtcp_feedback(),
            },
            AUDIO_TRACK_ID.to_owned(),
            AUDIO_STREAM_ID.to_owned(),
        ));

        let sender_track = Arc::clone(&track) as Arc<dyn TrackLocal + Send + Sync>;
        pc.add_track(sender_track).await?;

        let previous_pc = {
            let early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers
                .insert(
                    remote_peer_id,
                    AudioPeerEntry {
                        generation,
                        pc: Arc::clone(&pc),
                        remote_desc_set: false,
                        pending_ice: early,
                    },
                )
                .map(|old| old.pc)
        };
        if let Some(old_pc) = previous_pc {
            let _ = old_pc.close().await;
        }

        self.install_common_callbacks(&pc, remote_peer_id, generation);

        let offer_result = async {
            let raw_offer = pc.create_offer(None).await?;
            let tuned_sdp = prefer_musical_opus_sdp(&raw_offer.sdp);
            let tuned_offer = RTCSessionDescription::offer(tuned_sdp.clone())?;
            pc.set_local_description(tuned_offer).await?;
            Ok::<String, NativeTransportError>(tuned_sdp)
        }
        .await;

        match offer_result {
            Ok(sdp) => Ok((sdp, NativeAudioTrackHandle { track })),
            Err(err) => {
                if let Some(failed_pc) = self.remove_if_generation(remote_peer_id, generation) {
                    let _ = failed_pc.close().await;
                }
                Err(err)
            }
        }
    }

    /// Mixer side: accept a sender's audio Offer, subscribe to incoming Opus RTP frames,
    /// and return the Answer SDP.
    pub(crate) async fn accept_offer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<String, NativeTransportError> {
        let pc = self.build_audio_peer_connection().await?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);

        let previous_pc = {
            let early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers
                .insert(
                    remote_peer_id,
                    AudioPeerEntry {
                        generation,
                        pc: Arc::clone(&pc),
                        remote_desc_set: false,
                        pending_ice: early,
                    },
                )
                .map(|old| old.pc)
        };
        if let Some(old_pc) = previous_pc {
            let _ = old_pc.close().await;
        }

        self.install_common_callbacks(&pc, remote_peer_id, generation);

        let track_mgr = self.clone();
        pc.on_track(Box::new(
            move |track: Arc<TrackRemote>,
                  _receiver: Arc<RTCRtpReceiver>,
                  _transceiver: Arc<RTCRtpTransceiver>| {
                let track_mgr = track_mgr.clone();
                Box::pin(async move {
                    let reader_mgr = track_mgr.clone();
                    track_mgr.handle.spawn(async move {
                        while reader_mgr.is_generation_active(remote_peer_id, generation) {
                            match track.read_rtp().await {
                                Ok((rtp_pkt, _attrs)) => {
                                    if !reader_mgr.is_generation_active(remote_peer_id, generation)
                                    {
                                        break;
                                    }
                                    (reader_mgr.on_event)(NativeAudioEvent::PacketReceived(
                                        ReceivedAudioPacket {
                                            sender: remote_peer_id,
                                            sequence_number: rtp_pkt.header.sequence_number,
                                            timestamp: rtp_pkt.header.timestamp,
                                            payload: rtp_pkt.payload.to_vec(),
                                        },
                                    ));
                                }
                                Err(_) => break,
                            }
                        }
                    });
                })
            },
        ));

        let answer_result = async {
            let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
            let remote_desc = RTCSessionDescription::offer(tuned_remote)?;
            pc.set_remote_description(remote_desc).await?;

            if !self.is_generation_active(remote_peer_id, generation) {
                return Err(NativeTransportError::WebRtc(
                    "superseded audio offer".to_owned(),
                ));
            }

            let buffered_ice = {
                let mut early = self
                    .early_ice
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&remote_peer_id)
                    .unwrap_or_default();
                let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.remote_desc_set = true;
                    let mut all = std::mem::take(&mut entry.pending_ice);
                    all.append(&mut early);
                    all.truncate(MAX_PENDING_ICE_CANDIDATES);
                    all
                } else {
                    Vec::new()
                }
            };

            for ice in buffered_ice {
                if !self.is_generation_active(remote_peer_id, generation) {
                    return Err(NativeTransportError::WebRtc(
                        "superseded audio offer".to_owned(),
                    ));
                }
                if let Err(err) = pc.add_ice_candidate(ice).await {
                    eprintln!(
                        "[jamconnect-native] buffered audio ICE error for peer {remote_peer_id}: {err}"
                    );
                }
            }

            let raw_answer = pc.create_answer(None).await?;
            if !self.is_generation_active(remote_peer_id, generation) {
                return Err(NativeTransportError::WebRtc(
                    "superseded audio offer".to_owned(),
                ));
            }
            let tuned_sdp = prefer_musical_opus_sdp(&raw_answer.sdp);
            let tuned_answer = RTCSessionDescription::answer(tuned_sdp.clone())?;
            pc.set_local_description(tuned_answer).await?;
            if !self.is_generation_active(remote_peer_id, generation) {
                return Err(NativeTransportError::WebRtc(
                    "superseded audio offer".to_owned(),
                ));
            }
            Ok::<String, NativeTransportError>(tuned_sdp)
        }
        .await;

        match answer_result {
            Ok(sdp) => Ok(sdp),
            Err(err) => {
                if let Some(failed_pc) = self.remove_if_generation(remote_peer_id, generation) {
                    let _ = failed_pc.close().await;
                }
                Err(err)
            }
        }
    }

    /// Sender side: apply the Mixer's Answer SDP and flush buffered ICE candidates.
    pub(crate) async fn apply_answer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<(), NativeTransportError> {
        let (pc, generation) = {
            let peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            let entry = peers
                .get(&remote_peer_id)
                .ok_or(NativeTransportError::UnknownPeer(remote_peer_id))?;
            (Arc::clone(&entry.pc), entry.generation)
        };

        let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
        let remote_desc = RTCSessionDescription::answer(tuned_remote)?;
        pc.set_remote_description(remote_desc).await?;

        let buffered_ice = {
            let mut early = self
                .early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = peers
                .get_mut(&remote_peer_id)
                .filter(|e| e.generation == generation)
            {
                entry.remote_desc_set = true;
                let mut all = std::mem::take(&mut entry.pending_ice);
                all.append(&mut early);
                all.truncate(MAX_PENDING_ICE_CANDIDATES);
                all
            } else {
                Vec::new()
            }
        };

        for ice in buffered_ice {
            if !self.is_generation_active(remote_peer_id, generation) {
                return Err(NativeTransportError::UnknownPeer(remote_peer_id));
            }
            if let Err(err) = pc.add_ice_candidate(ice).await {
                eprintln!(
                    "[jamconnect-native] buffered audio ICE error for peer {remote_peer_id}: {err}"
                );
            }
        }
        Ok(())
    }

    /// Apply or buffer a trickled ICE candidate for `remote_peer_id`.
    pub(crate) async fn add_ice_candidate(
        &self,
        remote_peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    ) -> Result<(), NativeTransportError> {
        let init = RTCIceCandidateInit {
            candidate,
            sdp_mid,
            sdp_mline_index,
            username_fragment: None,
        };

        let ready_pc = {
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = peers.get_mut(&remote_peer_id) {
                if entry.remote_desc_set {
                    Some(Arc::clone(&entry.pc))
                } else {
                    if !push_bounded_ice(&mut entry.pending_ice, init) {
                        eprintln!(
                            "[jamconnect-native] dropping pending audio ICE for peer {remote_peer_id}: cap reached ({MAX_PENDING_ICE_CANDIDATES})"
                        );
                    }
                    return Ok(());
                }
            } else {
                None
            }
        };

        if let Some(pc) = ready_pc {
            pc.add_ice_candidate(init).await?;
        } else {
            let mut early = self.early_ice.lock().unwrap_or_else(|e| e.into_inner());
            if !early.contains_key(&remote_peer_id) && early.len() >= MAX_EARLY_ICE_PEERS {
                eprintln!(
                    "[jamconnect-native] dropping early audio ICE for peer {remote_peer_id}: peer cap reached ({MAX_EARLY_ICE_PEERS})"
                );
                return Ok(());
            }
            let buf = early.entry(remote_peer_id).or_default();
            if !push_bounded_ice(buf, init) {
                eprintln!(
                    "[jamconnect-native] dropping early audio ICE for peer {remote_peer_id}: cap reached ({MAX_PENDING_ICE_CANDIDATES})"
                );
            }
        }
        Ok(())
    }

    /// Close a specific audio peer connection (and discard buffered early ICE).
    pub(crate) fn close_peer(&self, remote_peer_id: PeerId) {
        self.early_ice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&remote_peer_id);
        let removed = self
            .peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&remote_peer_id)
            .map(|entry| entry.pc);
        if let Some(pc) = removed {
            self.handle.spawn(async move {
                let _ = pc.close().await;
            });
        }
    }

    /// Close all active audio peer connections.
    pub(crate) fn close_all(&self) {
        self.early_ice
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let pcs: Vec<Arc<RTCPeerConnection>> = {
            let mut peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            peers.drain().map(|(_, entry)| entry.pc).collect()
        };
        if !pcs.is_empty() {
            self.handle.spawn(async move {
                for pc in pcs {
                    let _ = pc.close().await;
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn musical_opus_fmtp_and_rtcp_feedback_include_usedtx_nack_and_transport_cc() {
        assert!(MUSICAL_OPUS_FMTP.contains("usedtx=0"));
        assert!(MUSICAL_OPUS_FMTP.contains("stereo=1"));
        assert!(MUSICAL_OPUS_FMTP.contains("sprop-stereo=1"));
        assert!(MUSICAL_OPUS_FMTP.contains("useinbandfec=1"));
        assert!(MUSICAL_OPUS_FMTP.contains("minptime=10"));
        assert!(MUSICAL_OPUS_FMTP.contains("maxaveragebitrate=128000"));

        let fb = musical_opus_rtcp_feedback();
        assert!(fb.iter().any(|f| f.typ == "nack"));
        assert!(fb.iter().any(|f| f.typ == "transport-cc"));
    }

    #[tokio::test]
    async fn start_offer_applies_musical_opus_sdp_to_local_description() {
        let mgr = NativeAudioManager::new(
            NativeTransportConfig {
                ice_servers: Vec::new(),
                ice_gather_timeout_ms: 500,
            },
            Handle::current(),
            |_| {},
        );

        let (sdp, _track) = mgr.start_offer(1).await.expect("start audio offer");
        assert!(
            sdp.contains("usedtx=0"),
            "offer SDP missing usedtx=0: {sdp}"
        );
        assert!(
            sdp.contains("stereo=1"),
            "offer SDP missing stereo=1: {sdp}"
        );
        assert!(
            sdp.contains("a=rtcp-fb:") && sdp.contains("nack"),
            "offer SDP missing nack feedback: {sdp}"
        );
        assert!(
            sdp.contains("transport-cc"),
            "offer SDP missing transport-cc feedback: {sdp}"
        );

        let pc = {
            let peers = mgr.peers.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(&peers.get(&1).expect("audio peer entry").pc)
        };
        let local_desc = pc
            .local_description()
            .await
            .expect("local description must be set");
        assert!(
            local_desc.sdp.contains("usedtx=0"),
            "localDescription SDP must already be tuned before signaling: {}",
            local_desc.sdp
        );
        let normalize = |raw: &str| -> Vec<String> {
            raw.lines().map(|line| line.trim_end().to_owned()).collect()
        };
        assert_eq!(normalize(&local_desc.sdp), normalize(&sdp));
        mgr.close_all();
    }

    #[tokio::test]
    async fn early_audio_ice_is_capped_per_peer_and_cleared_on_close() {
        let mgr = NativeAudioManager::new(
            NativeTransportConfig {
                ice_servers: Vec::new(),
                ice_gather_timeout_ms: 500,
            },
            Handle::current(),
            |_| {},
        );

        for i in 0..(MAX_PENDING_ICE_CANDIDATES + 20) {
            mgr.add_ice_candidate(
                7,
                format!(
                    "candidate:{i} 1 udp 2122260223 127.0.0.1 {} typ host",
                    5000 + i
                ),
                Some("0".to_owned()),
                Some(0),
            )
            .await
            .expect("buffer early ice");
        }
        assert_eq!(
            mgr.early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&7)
                .map(Vec::len),
            Some(MAX_PENDING_ICE_CANDIDATES)
        );

        for peer_id in 100..(100 + MAX_EARLY_ICE_PEERS + 10) {
            mgr.add_ice_candidate(
                peer_id as PeerId,
                "candidate:1 1 udp 2122260223 127.0.0.1 6000 typ host".to_owned(),
                Some("0".to_owned()),
                Some(0),
            )
            .await
            .expect("buffer early ice peer cap");
        }
        assert_eq!(
            mgr.early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .len(),
            MAX_EARLY_ICE_PEERS
        );

        mgr.close_peer(7);
        assert!(
            !mgr.early_ice
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(&7)
        );
        mgr.close_all();
    }
}

/* eslint-disable react-hooks/refs, react-hooks/set-state-in-effect, react-hooks/immutability --
   This hook is a port of the web app's: it deliberately mirrors state into refs while rendering (so long-lived socket/peer
   callbacks always see the latest value) and some callbacks call themselves for retries. React Compiler is not used. */
// The client "brain": identity, pairing, chat, media and calls. A line-for-line port of the web app's
// src/hooks/usePermanentP2P.ts. Browser pieces are replaced as follows:
//   localStorage -> kv (sync SQLite)        Blob / object URLs -> files (file:// URIs)      IndexedDB -> chatStore (SQLite)
//   PeerJS -> src/rtc (same signalling)     document.visibilityState -> AppState           navigator.vibrate -> Vibration
//   <audio> setSinkId -> callAudio          wakeLock -> expo-keep-awake                    + a foreground service while in a call
import { useState, useEffect, useRef, useCallback } from 'react';
import { AppState, Dimensions, PermissionsAndroid, Platform, Vibration } from 'react-native';
import { mediaDevices, MediaStream, type MediaStreamTrack } from 'react-native-webrtc';
import * as Crypto from 'expo-crypto';
import NetInfo from '@react-native-community/netinfo';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as MediaLibrary from 'expo-media-library/legacy';
import { getSocket } from '../lib/socket';
import { backendUrl } from '../lib/backend';
import { chatStore } from '../lib/chatStore';
import { kv } from '../lib/kv';
import { callAudio } from '../lib/audio';
import { callService } from '../lib/callService';
import { withSystemDialog } from '../lib/systemDialog';
import { startupPermissionsAsked } from '../lib/permissions';
import { clearAlerts, getAlertToken, onAlertTokenChange } from '../lib/push';
import { deviceIdentity } from '../lib/deviceIdentity';
import { ChunkWriter, dataUrlToFile, deleteMedia, downloadToMedia, importToMedia, isDataUrl, isFileUri, parseDataUrl, readChunks, uploadFile, fileSize, base64Size } from '../lib/files';
import { Peer, DataConnection, MediaConnection, type IceServer } from '../rtc/peer';
import type { ChatMessage, PeerMediaStatus, CallLogEntry, ReplyRef, CallState, LocalFile } from '../types';

// Camera request. Phone sensors are 4:3. Asking for 9:16 makes the capturer CROP the sensor, which is why faces looked
// zoomed in on the web. Ask for the sensor's own 4:3 shape instead = full field of view (frames are rotated for portrait).
function cameraConstraints(front: boolean) {
  const { width, height } = Dimensions.get('window');
  const portrait = height >= width;
  return { facingMode: front ? 'user' : 'environment', width: portrait ? 960 : 960, height: portrait ? 720 : 720, frameRate: 30 } as const;
}

const VIDEO_MAX_BYTES = 500 * 1024 * 1024;
const MAX_UNSEEN_VIDEOS = 6;
const P2P_MAX_BYTES = 150 * 1024 * 1024; // bigger files always go through cloud storage (P2P is fragile at that size)
const VIDEO_CHUNK = 64 * 1024; // each data-channel frame must stay far below WebRTC's 256 KiB message limit
const P2P_PHOTO_MAX_CHARS = 150_000; // a bigger photo goes through cloud storage instead of the data channel

const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Used until /api/config answers (or if it cannot be reached). The relay entry is what lets two phones on DIFFERENT mobile
// networks (carrier NAT) still connect; with STUN alone those calls ring but never carry video.
const DEFAULT_ICE: IceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];

const CONNECT_TIMEOUT_MS = 40_000; // after both sides agreed to the call, how long the media link may take to come up
const MAX_RECOVERIES = 4; // how often a live call tries to re-establish a dropped media link before giving up
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isActive = () => AppState.currentState === 'active';

function cameraErrorMessage(e: any): string {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return "Camera permission is blocked. Allow the camera for E-Browser in your phone's Settings, then try again.";
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is being used by another app. Close it there and try again.';
    default:
      return 'Could not turn the camera on. Please try again.';
  }
}

function buildReply(m: ChatMessage): ReplyRef {
  return {
    id: m.id,
    text: m.text ? m.text.slice(0, 120) : undefined,
    kind: m.videoUrl || m.mediaKind === 'video' ? 'video' : m.imageUrl || m.mediaKind === 'image' ? 'photo' : 'text',
    mine: m.sender === 'me',
  };
}

// A reply arrives from the sender's point of view; for the receiver "mine" is the opposite.
const flipReply = (r: any): ReplyRef | undefined => (r && r.id ? { id: r.id, text: r.text, kind: r.kind, mine: !r.mine } : undefined);

function randomString(len: number, alphabet: string) {
  const bytes = new Uint8Array(len);
  Crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// "Clear chat" is announced to the partner twice (directly and through the server). The ids of clears already carried out are
// remembered so the second copy can never wipe messages that were written after the first one.
const CLEARS_KEY = 'p2p_handled_clears';
function clearWasHandled(id: string): boolean {
  return kv.getJSON<string[]>(CLEARS_KEY, []).includes(id);
}
function rememberClear(id: string) {
  const list = kv.getJSON<string[]>(CLEARS_KEY, []).filter((x) => x !== id);
  list.push(id);
  kv.setJSON(CLEARS_KEY, list.slice(-40));
}

// What identifies the saved version of a message (so only changed ones are written again).
function messageSignature(m: ChatMessage): string {
  return [
    m.text || '',
    m.imageUrl ? m.imageUrl.length + m.imageUrl.slice(-24) : '',
    m.videoUrl || '',
    m.status || '',
    JSON.stringify(m.reactions || {}),
    m.deleted ? 1 : 0,
    m.mediaKind || '',
    m.timestamp,
  ].join('|');
}

function saveIdentity(id: string, secret: string) {
  kv.set('p2p_my_permanent_id', id);
  kv.set('p2p_my_secret', secret);
  kv.remove('p2p_my_partner_id');
  return { id, secret };
}
// Random identity: only for a phone without a usable Android ID, and when the server says an ID is already taken.
function createIdentity() {
  return saveIdentity(`P2P-${randomString(6, ID_ALPHABET)}`, randomString(40, 'abcdefghijklmnopqrstuvwxyz0123456789'));
}

/** Local files that belong to a message (only files this app created are ever deleted). */
function releaseMedia(m: ChatMessage | undefined) {
  if (!m) return;
  if (isFileUri(m.videoUrl)) deleteMedia(m.videoUrl);
  if (isFileUri(m.imageUrl)) deleteMedia(m.imageUrl);
}

export type P2P = ReturnType<typeof usePermanentP2P>;

export function usePermanentP2P() {
  const [myId, setMyId] = useState<string>('');
  const [partnerId, setPartnerId] = useState<string | null>(null);
  const [isPartnerOnline, setIsPartnerOnline] = useState<boolean>(false);
  const [partnerLastSeen, setPartnerLastSeen] = useState<number | null>(null); // ms; only meaningful while the partner is offline
  const [isReady, setIsReady] = useState<boolean>(false);
  const [socketConnected, setSocketConnected] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [callHistory, setCallHistory] = useState<CallLogEntry[]>([]);

  const [callState, setCallState] = useState<CallState>('idle');
  const [callDuration, setCallDuration] = useState<number>(0);
  const [isVideoCall, setIsVideoCall] = useState<boolean>(true);

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [isVideoMuted, setIsVideoMuted] = useState(false);
  const [isFrontCamera, setIsFrontCamera] = useState(true);
  const [partnerMediaStatus, setPartnerMediaStatus] = useState<PeerMediaStatus>({ audio: true, video: true });

  // The chat. Kept on this device (chatStore) until "Clear chat"; only undelivered messages wait on the server.
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const replyTargetRef = useRef<ChatMessage | null>(null);
  replyTargetRef.current = replyTarget;
  const secretRef = useRef<string>('');
  const peerRef = useRef<Peer | null>(null);
  const peerOpenRef = useRef(false);
  const iceRef = useRef<IceServer[]>(DEFAULT_ICE);
  const dataConnRef = useRef<DataConnection | null>(null);
  const activeMediaCallRef = useRef<MediaConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const partnerRef = useRef<string | null>(null);
  const partnerOnlineRef = useRef(false);
  const callStateRef = useRef<CallState>('idle');
  const callAcceptedRef = useRef(false);
  const iAmCallerRef = useRef(false); // only the caller (re)dials the media link; the callee just answers
  const recoverCountRef = useRef(0);
  const redialTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const redialRef = useRef<(delay?: number) => void>(() => {});
  const callVideoRef = useRef(true);
  const hasRealVideoRef = useRef(false); // true when the local video track is a real camera (not just an empty video line)
  const incomingVideosRef = useRef<Record<string, { writer: ChunkWriter; got: number; total: number; mime: string }>>({});
  const downloadingRef = useRef<Set<string>>(new Set());
  const knownIdsRef = useRef<Set<string>>(new Set()); // message ids already on screen (avoids duplicates P2P + cloud)
  const unseenRef = useRef<Set<string>>(new Set()); // partner messages on screen but not yet confirmed as seen
  const seenIdsRef = useRef<Set<string>>(new Set()); // my messages the partner has seen
  const gotIdsRef = useRef<Set<string>>(new Set()); // my messages the partner's phone confirmed it RECEIVED over the direct channel
  const chatActiveRef = useRef(false); // the chat is unlocked and the app is in front
  // Messages typed while the connection is down (phone network switch, server restart, app waking up). They are kept here and
  // sent right after the server has accepted our registration.
  const registeredRef = useRef(false);
  const alertTokenRef = useRef<string | null>(null); // Firebase token the server has acknowledged (phone alerts, see lib/push.ts)
  const outboxRef = useRef<[string, unknown][]>([]);
  const emitReliable = useCallback((event: string, payload: unknown) => {
    const socket = getSocket();
    if (registeredRef.current && socket.connected) {
      socket.emit(event, payload);
    } else {
      outboxRef.current.push([event, payload]);
      if (outboxRef.current.length > 300) outboxRef.current.shift();
    }
  }, []);
  // On-device chat history (see lib/chatStore): the pairing it belongs to, what is already saved, and whether loading is done.
  const storeOwnerRef = useRef<string | null>(null);
  const storeLoadedRef = useRef<string | null>(null);
  const clearGenRef = useRef(0); // bumped by every clear, so a history that was still loading cannot bring cleared messages back
  const storedSigRef = useRef<Map<string, string>>(new Map());
  const lastOrderRef = useRef('');
  const [storeTick, setStoreTick] = useState(0);
  const flushStoreRef = useRef<() => void>(() => {});
  const remoteClearRef = useRef<(id?: string) => void>(() => {});
  const handledClearsRef = useRef<Set<string>>(new Set());
  const chatOnScreenRef = useRef(false); // messages are literally on screen (chat list, or the chat sheet during a call) - only then SEEN
  const [unseenCount, setUnseenCount] = useState(0); // partner messages that have arrived but are not on screen yet (call badge)
  const isFrontRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peerReconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const updateCallState = useCallback((s: CallState) => {
    callStateRef.current = s;
    setCallState(s);
  }, []);

  const updatePartner = useCallback((id: string | null) => {
    partnerRef.current = id;
    setPartnerId(id);
    if (id) kv.set('p2p_my_partner_id', id);
    else kv.remove('p2p_my_partner_id');
  }, []);

  const updatePartnerOnline = useCallback((online: boolean) => {
    partnerOnlineRef.current = online;
    setIsPartnerOnline(online);
  }, []);

  // 1. Permanent identity (ID + secret) lives in this device's storage
  // A fresh install derives it from the phone's Android ID (see lib/deviceIdentity.ts), so reinstalling the app on the same phone
  // gives the same account back; an install that already has one keeps it.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let id = kv.get('p2p_my_permanent_id');
      let secret = kv.get('p2p_my_secret');
      if (!id || !secret) {
        const bound = await deviceIdentity(ID_ALPHABET);
        ({ id, secret } = bound ? saveIdentity(bound.id, bound.secret) : createIdentity());
      }
      if (cancelled) return;
      secretRef.current = secret;
      setMyId(id);
      const storedPartner = kv.get('p2p_my_partner_id');
      partnerRef.current = storedPartner;
      setPartnerId(storedPartner);
      setIsReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const appendMessage = useCallback((msg: ChatMessage) => {
    knownIdsRef.current.add(msg.id);
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      if (msg.sender !== 'peer') return [...prev, msg];
      // Right after the direct channel opens, some of the partner's messages still arrive through the server while newer ones
      // already arrive directly. Keep the partner's own messages in the order THEY sent them (their own clock, so phone clock
      // differences do not matter). My own messages in between do not count: a late message goes before the newer ones.
      let pos = -1;
      for (let i = prev.length - 1; i >= 0; i--) {
        if (prev[i].sender !== 'peer') continue;
        if ((prev[i].timestamp || 0) > (msg.timestamp || 0)) pos = i;
        else break;
      }
      return pos < 0 ? [...prev, msg] : [...prev.slice(0, pos), msg, ...prev.slice(pos)];
    });
  }, []);

  // Wipes every message/photo/video from this phone (memory AND the saved copy). The pairing & connection stay untouched.
  // Nothing calls this on its own any more except removing the pairing: the chat stays until someone presses "Clear chat".
  const clearChat = useCallback(() => {
    setReplyTarget(null);
    clearGenRef.current++;
    const owner = storeOwnerRef.current;
    if (owner) {
      storedSigRef.current.clear();
      lastOrderRef.current = '';
      chatStore.clear(owner);
    }
    // Half-received videos are dropped with everything else.
    Object.values(incomingVideosRef.current).forEach((v) => v.writer.abort());
    incomingVideosRef.current = {};
    setMessages((prev) => {
      prev.forEach(releaseMedia);
      knownIdsRef.current.clear();
      return [];
    });
    unseenRef.current.clear();
    setUnseenCount(0);
  }, []);

  const updateMsg = useCallback((id: string, patch: Partial<ChatMessage>) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  }, []);

  const removeMsg = useCallback((id: string) => {
    setMessages((prev) => {
      releaseMedia(prev.find((m) => m.id === id));
      return prev.filter((m) => m.id !== id);
    });
  }, []);

  const addSystemMessage = useCallback((text: string) => {
    setMessages((prev) => [
      ...prev,
      { id: 'sys-' + Date.now() + Math.random().toString(36).slice(2, 6), sender: 'system', text, timestamp: Date.now() },
    ]);
  }, []);

  const stopLocalStream = useCallback(() => {
    const s = localStreamRef.current;
    if (s) {
      s.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      });
      try {
        s.release();
      } catch {
        /* ignore */
      }
    }
    localStreamRef.current = null;
    setLocalStream(null);
  }, []);

  const sendToPartner = useCallback((dataMsg: any, socketEvent: string, socketPayload: any) => {
    const conn = dataConnRef.current;
    if (conn && conn.open) {
      try {
        conn.send(dataMsg);
        return;
      } catch (e) {
        console.warn('P2P send failed, using relay:', e);
      }
    }
    getSocket().emit(socketEvent, socketPayload);
  }, []);

  const markSeen = useCallback((ids: string[]) => {
    ids.forEach((id) => seenIdsRef.current.add(id));
    setMessages((prev) => prev.map((m) => (ids.includes(m.id) ? { ...m, status: 'seen' } : m)));
  }, []);

  // Tell the server (→ deletes from DB) and the sender that these messages were actually seen. Only while the app is visible.
  const flushSeen = useCallback(() => {
    if (!isActive()) return;
    if (!chatOnScreenRef.current) return; // a message only counts as seen while it is really on screen
    if (unseenRef.current.size === 0) return;
    const ids = Array.from(unseenRef.current);
    unseenRef.current.clear();
    setUnseenCount(0);
    emitReliable('messages-seen', { ids });
    const conn = dataConnRef.current;
    if (conn && conn.open) {
      try {
        conn.send({ type: 'ack', ids });
      } catch {
        /* server relay already told the sender */
      }
    }
  }, [emitReliable]);

  const noteUnseen = useCallback(
    (id: string) => {
      unseenRef.current.add(id);
      // Call records and "seen" receipts are not messages: they never count for the unread badge.
      setUnseenCount(Array.from(unseenRef.current).filter((x) => !x.startsWith('call-') && !x.startsWith('seen-')).length);
      flushSeen();
    },
    [flushSeen]
  );

  // A deleted message stays as a small "This message was deleted" line; its content and any local files are dropped.
  const tombstone = useCallback((id: string) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        releaseMedia(m);
        return { id: m.id, sender: m.sender, timestamp: m.timestamp, deleted: true };
      })
    );
  }, []);

  // The reply being composed is attached to the next message that is sent, then cleared.
  const takeReply = useCallback((): ReplyRef | undefined => {
    const target = replyTargetRef.current;
    if (!target) return undefined;
    setReplyTarget(null);
    return buildReply(target);
  }, []);

  const reactToMessage = useCallback(
    (msgId: string, emoji: string) => {
      const current = messagesRef.current.find((m) => m.id === msgId)?.reactions?.me;
      const next = current === emoji ? null : emoji; // tapping the same emoji again removes it
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, reactions: { ...m.reactions, me: next || undefined } } : m)));
      emitReliable('reaction', { msgId, emoji: next });
    },
    [emitReliable]
  );

  const deleteForMe = useCallback((id: string) => {
    setMessages((prev) => {
      releaseMedia(prev.find((x) => x.id === id));
      return prev.filter((x) => x.id !== id);
    });
    setReplyTarget((t) => (t && t.id === id ? null : t));
  }, []);

  const deleteForEveryone = useCallback(
    (id: string) => {
      const m = messagesRef.current.find((x) => x.id === id);
      if (!m || m.sender !== 'me') return;
      tombstone(id);
      setReplyTarget((t) => (t && t.id === id ? null : t));
      emitReliable('delete-message', { id });
    },
    [tombstone, emitReliable]
  );

  // Text/photo: fast P2P path. Two safety nets make sure the partner always gets it:
  //  - no "received" confirmation within 1.5 s => the direct channel is dead (it can look "open" while it is not): send it
  //    through the server right away;
  //  - no "seen" within 4 s => the server also keeps it until the partner has really seen it (they may have closed the chat).
  const sendChat = useCallback(
    (dataMsg: any, message: ChatMessage) => {
      const conn = dataConnRef.current;
      let viaP2P = false;
      if (conn && conn.open) {
        try {
          conn.send(dataMsg);
          viaP2P = true;
        } catch (e) {
          console.warn('P2P send failed, using relay:', e);
        }
      }
      let relayed = false;
      const epoch = clearGenRef.current;
      const relay = () => {
        if (relayed) return;
        relayed = true;
        emitReliable('chat-message', { message });
      };
      // A safety copy must never be sent after the chat was cleared (the message would come back to the partner).
      const stillWanted = () => clearGenRef.current === epoch;
      if (!viaP2P) relay();
      else {
        setTimeout(() => stillWanted() && !gotIdsRef.current.has(message.id) && !seenIdsRef.current.has(message.id) && relay(), 1500);
        setTimeout(() => stillWanted() && !seenIdsRef.current.has(message.id) && relay(), 4000);
      }
    },
    [emitReliable]
  );

  // Partner was offline: the file waits in cloud storage. Download it, keep it locally, then confirm "seen" (which deletes it from the cloud).
  const downloadCloudMedia = useCallback(
    async (msg: any, attempt = 0) => {
      if (attempt === 0) {
        if (downloadingRef.current.has(msg.id)) return;
        if (knownIdsRef.current.has(msg.id)) {
          // Already arrived peer-to-peer; just confirm so the cloud copy is deleted.
          noteUnseen(msg.id);
          return;
        }
        downloadingRef.current.add(msg.id);
        appendMessage({ id: msg.id, sender: 'peer', timestamp: msg.timestamp || Date.now(), transfer: 'receiving', mediaKind: msg.media.kind, progress: 0, replyTo: flipReply(msg.replyTo) });
      }
      try {
        const mime = msg.media.mime || (msg.media.kind === 'image' ? 'image/jpeg' : 'video/mp4');
        let lastUpdate = 0;
        const uri = await downloadToMedia(
          msg.id,
          msg.media.url,
          mime,
          msg.media.kind === 'image' ? 'jpg' : 'mp4',
          (p) => {
            if (Date.now() - lastUpdate > 150) {
              lastUpdate = Date.now();
              updateMsg(msg.id, { progress: p });
            }
          },
          msg.media.size
        );
        if (clearGenRef.current !== 0 && !knownIdsRef.current.has(msg.id)) {
          // The chat was cleared while this was downloading: the file must not come back.
          deleteMedia(uri);
          downloadingRef.current.delete(msg.id);
          return;
        }
        updateMsg(
          msg.id,
          msg.media.kind === 'image'
            ? { imageUrl: uri, transfer: undefined, progress: undefined, mediaKind: undefined }
            : { videoUrl: uri, transfer: undefined, progress: undefined, mediaKind: undefined }
        );
        downloadingRef.current.delete(msg.id);
        noteUnseen(msg.id);
      } catch (e) {
        console.warn('media download failed', e);
        if (attempt < 2) {
          setTimeout(() => downloadCloudMedia(msg, attempt + 1), 4000);
        } else {
          downloadingRef.current.delete(msg.id);
          removeMsg(msg.id); // it will be offered again on the next reconnect
          setNotice('A file could not be downloaded. It will retry when you reconnect.');
        }
      }
    },
    [appendMessage, updateMsg, removeMsg, noteUnseen]
  );

  const initLocalStream = useCallback(async (facing: boolean = true, wantVideo: boolean = true) => {
    const old = localStreamRef.current;
    if (old) {
      old.getTracks().forEach((t) => t.stop());
      try {
        old.release();
      } catch {
        /* ignore */
      }
      localStreamRef.current = null;
    }
    if (!wantVideo) {
      try {
        const a = await mediaDevices.getUserMedia({ audio: true });
        // A video line is still negotiated (see rtc/peer.ts) so the camera can be switched on mid-call.
        hasRealVideoRef.current = false;
        localStreamRef.current = a;
        setLocalStream(a);
        setIsVideoMuted(true);
        setIsAudioMuted(false);
        return a;
      } catch {
        setNotice("Microphone access was denied. Allow it for E-Browser in your phone's Settings.");
        return null;
      }
    }
    try {
      const stream = await mediaDevices.getUserMedia({ audio: true, video: cameraConstraints(facing) });
      // getUserMedia drops a kind whose permission was refused instead of failing: check what really arrived.
      if (!stream.getAudioTracks().length) {
        stream.release();
        throw Object.assign(new Error('mic'), { name: 'MicError' });
      }
      if (!stream.getVideoTracks().length) throw Object.assign(new Error('camera'), { name: 'NotAllowedError', audioStream: stream });
      hasRealVideoRef.current = true;
      localStreamRef.current = stream;
      setLocalStream(stream);
      setIsVideoMuted(false);
      setIsAudioMuted(false);
      return stream;
    } catch (err: any) {
      console.warn('Camera unavailable, trying audio only:', err);
      const camReason = cameraErrorMessage(err);
      try {
        const audioStream: MediaStream = err?.audioStream || (await mediaDevices.getUserMedia({ audio: true }));
        if (!audioStream.getAudioTracks().length) throw new Error('no mic');
        hasRealVideoRef.current = false;
        localStreamRef.current = audioStream;
        setLocalStream(audioStream);
        setIsVideoMuted(true);
        setIsAudioMuted(false);
        setNotice(camReason + ' Continuing with audio only.');
        return audioStream;
      } catch (audioErr) {
        console.error('Mic also failed:', audioErr);
        setNotice("Camera and microphone access was denied. Allow them for E-Browser in your phone's Settings.");
        return null;
      }
    }
  }, []);

  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetCall = useCallback(() => {
    if (connectTimerRef.current) {
      clearTimeout(connectTimerRef.current);
      connectTimerRef.current = null;
    }
    if (redialTimerRef.current) {
      clearTimeout(redialTimerRef.current);
      redialTimerRef.current = null;
    }
    iAmCallerRef.current = false;
    recoverCountRef.current = 0;
    callAcceptedRef.current = false;
    hasRealVideoRef.current = false;
    if (activeMediaCallRef.current) {
      const c = activeMediaCallRef.current;
      activeMediaCallRef.current = null;
      c.close();
    }
    stopLocalStream();
    setRemoteStream(null);
    setPartnerMediaStatus({ audio: true, video: true });
    callAudio.stopRingtone();
    callAudio.stop();
    callService.stop();
    Vibration.cancel();
    updateCallState('idle');
  }, [stopLocalStream, updateCallState]);

  // Both phones agreed to the call but the direct (peer-to-peer) link never came up. This is typical when the two phones are on
  // different mobile networks and no TURN relay is configured. Without this the screen would say "calling" forever.
  const armConnectTimeout = useCallback(() => {
    if (connectTimerRef.current) clearTimeout(connectTimerRef.current);
    connectTimerRef.current = setTimeout(() => {
      connectTimerRef.current = null;
      if (callStateRef.current === 'idle') return;
      const ice = activeMediaCallRef.current?.peerConnection?.iceConnectionState || 'not started';
      console.warn(`[call] media did not connect within ${CONNECT_TIMEOUT_MS / 1000} s. ICE state:`, ice);
      getSocket().emit('end-call');
      resetCall();
      setNotice(`The call could not connect (${ice}). Check both phones' internet and try again.`);
    }, CONNECT_TIMEOUT_MS);
  }, [resetCall]);

  const attachMediaCall = useCallback(
    (call: MediaConnection) => {
      activeMediaCallRef.current = call;
      let watching = false;
      call.on('stream', (s: MediaStream) => {
        if (connectTimerRef.current) {
          clearTimeout(connectTimerRef.current);
          connectTimerRef.current = null;
        }
        recoverCountRef.current = 0; // the link is up: a later drop gets a fresh set of recovery attempts
        setRemoteStream(s);
        updateCallState('connected');
        // Voice call: the partner's video is just a placeholder until they switch their camera on.
        if (!callVideoRef.current) setPartnerMediaStatus((p) => ({ ...p, video: false }));

        // Watchdog. A phone that changes network (Wi-Fi <-> mobile data) or goes through a tunnel drops the media link for a
        // few seconds. The CALLER re-dials it in the background (the callee simply answers again) instead of hanging up.
        // The call only ends when the link cannot be brought back.
        const pc = call.peerConnection;
        if (pc && !watching) {
          watching = true;
          let dropTimer: ReturnType<typeof setTimeout> | null = null;
          const endBecauseDead = () => {
            if (activeMediaCallRef.current === call && callStateRef.current !== 'idle') {
              getSocket().emit('end-call');
              resetCall();
              setNotice('The call was lost because the connection dropped.');
            }
          };
          const recover = () => {
            if (activeMediaCallRef.current !== call || callStateRef.current === 'idle') return;
            if (iAmCallerRef.current) {
              if (recoverCountRef.current >= MAX_RECOVERIES) return endBecauseDead();
              recoverCountRef.current++;
              redialRef.current(0);
              // If the fresh link does not come up either, check again.
              dropTimer = setTimeout(() => {
                if (activeMediaCallRef.current === call) recover();
              }, 12000);
            } else {
              // The callee waits for the caller's new link; if nothing arrives the call is really gone.
              dropTimer = setTimeout(() => {
                if (activeMediaCallRef.current === call) endBecauseDead();
              }, 40000);
            }
          };
          call.on('iceStateChanged', (st: string) => {
            if (activeMediaCallRef.current !== call) return;
            if (dropTimer) clearTimeout(dropTimer);
            dropTimer = null;
            if (st === 'failed' || st === 'closed') recover();
            else if (st === 'disconnected') {
              // Often heals by itself within a few seconds; only act if it does not.
              dropTimer = setTimeout(() => {
                const now = call.peerConnection?.iceConnectionState;
                if (activeMediaCallRef.current === call && now !== 'connected' && now !== 'completed') recover();
              }, 7000);
            }
          });
        }
      });
      call.on('close', () => {
        if (activeMediaCallRef.current !== call) return; // replaced by a newer link, or the call already ended
        activeMediaCallRef.current = null;
        if (callStateRef.current === 'connected') {
          if (iAmCallerRef.current && recoverCountRef.current < MAX_RECOVERIES) {
            recoverCountRef.current++;
            redialRef.current(500);
          } else if (!iAmCallerRef.current) {
            // Callee: give the caller a moment to bring the link back before hanging up.
            setTimeout(() => {
              if (activeMediaCallRef.current === null && callStateRef.current === 'connected') {
                getSocket().emit('end-call');
                resetCall();
              }
            }, 15000);
          } else {
            resetCall();
          }
        } else if (callStateRef.current === 'calling' && iAmCallerRef.current && callAcceptedRef.current) {
          // The partner's phone was not ready for the link yet (or closed it): try again until the connect timeout.
          redialRef.current(1500);
        }
      });
      call.on('error', (e: any) => console.warn('Media call error:', e));
    },
    [resetCall, updateCallState]
  );

  // (Re)dial the media link to the partner. Used right after the partner accepted, when the partner's signalling was not
  // reachable yet (peer-unavailable), and to bring a dropped link back during a call.
  const redial = useCallback(
    (delay = 0) => {
      if (redialTimerRef.current) clearTimeout(redialTimerRef.current);
      redialTimerRef.current = setTimeout(() => {
        redialTimerRef.current = null;
        const peer = peerRef.current;
        const target = partnerRef.current;
        if (!iAmCallerRef.current || callStateRef.current === 'idle' || !target || !peer || peer.destroyed) return;
        if (!peerOpenRef.current) {
          // Signalling is down: bring it back, then try again.
          try {
            if (peer.disconnected) peer.reconnect();
          } catch {
            /* retried below */
          }
          redialRef.current(1000);
          return;
        }
        const old = activeMediaCallRef.current;
        let next: MediaConnection;
        try {
          next = peer.call(target, localStreamRef.current || new MediaStream());
        } catch (e) {
          console.warn('[call] dial failed, retrying', e);
          redialRef.current(1500);
          return;
        }
        attachMediaCall(next);
        if (old) old.close(); // already replaced as the active link, so its close handler does nothing
      }, delay);
    },
    [attachMediaCall]
  );
  redialRef.current = redial;

  const connectToPartnerRef = useRef<() => void>(() => {});

  const setupDataConnection = useCallback(
    (conn: DataConnection) => {
      if (partnerRef.current && conn.peer !== partnerRef.current) {
        conn.close();
        return;
      }
      // Only a channel that is really OPEN may become the one messages are sent on (an incoming connection announces itself
      // before it can carry anything, and used to replace a working channel with a dead one).
      if (conn.open) dataConnRef.current = conn;
      else {
        conn.on('open', () => {
          if (!dataConnRef.current || !dataConnRef.current.open) dataConnRef.current = conn;
        });
        // A channel that never opens never reports "closed" either: give up on it and dial again.
        setTimeout(() => {
          if (!conn.open) {
            try {
              conn.close();
            } catch {
              /* already gone */
            }
            if (dataConnRef.current === conn) dataConnRef.current = null;
            if (partnerOnlineRef.current && !dataConnRef.current?.open) connectToPartnerRef.current();
          }
        }, 15000);
      }

      conn.on('data', (data: any) => {
        if (!data) return;
        if (data.type === 'got') {
          if (typeof data.id === 'string') gotIdsRef.current.add(data.id);
        } else if (data.type === 'clear-chat') {
          remoteClearRef.current(typeof data.id === 'string' ? data.id : undefined);
        } else if (data.type === 'chat') {
          const id = data.id || String(Date.now());
          try {
            conn.send({ type: 'got', id }); // tells the sender this phone has it (so it does not need the server's help)
          } catch {
            /* the sender relays it itself */
          }
          appendMessage({
            id,
            sender: 'peer',
            text: data.text,
            imageUrl: data.imageUrl,
            replyTo: flipReply(data.replyTo),
            timestamp: data.timestamp || Date.now(),
          });
          noteUnseen(id);
        } else if (data.type === 'vid-start') {
          const writer = new ChunkWriter(data.id, data.mime || 'video/mp4');
          writer.start();
          incomingVideosRef.current[data.id] = { writer, got: 0, total: data.total, mime: data.mime || 'video/mp4' };
          appendMessage({ id: data.id, sender: 'peer', timestamp: data.timestamp || Date.now(), transfer: 'receiving', progress: 0, replyTo: flipReply(data.replyTo) });
        } else if (data.type === 'vid-chunk') {
          const v = incomingVideosRef.current[data.id];
          if (!v) return;
          v.writer.write(data.data).catch((e) => console.warn('[video] chunk write failed', e)); // straight to disk, never in memory
          v.got++;
          if (v.got % 8 === 0) updateMsg(data.id, { progress: v.got / v.total });
        } else if (data.type === 'vid-end') {
          const v = incomingVideosRef.current[data.id];
          if (!v) return;
          delete incomingVideosRef.current[data.id];
          if (v.got !== v.total) {
            v.writer.abort();
            removeMsg(data.id);
            setNotice('A video transfer was interrupted.');
            return;
          }
          v.writer.finish().then((uri) => {
            if (!uri) {
              // A chunk could not be written to disk: the file is incomplete, so it must not count as received (and must not be
              // confirmed as seen, which would delete the sender's cloud copy).
              removeMsg(data.id);
              setNotice('A video transfer was interrupted.');
              return;
            }
            updateMsg(data.id, { videoUrl: uri, transfer: undefined, progress: undefined });
            noteUnseen(data.id);
          });
        } else if (data.type === 'hangup') {
          // Instant, server-independent hang-up from the partner
          if (callStateRef.current !== 'idle') {
            getSocket().emit('end-call');
            resetCall();
          }
        } else if (data.type === 'ack') {
          if (Array.isArray(data.ids)) markSeen(data.ids);
        } else if (data.type === 'media-saved') {
          addSystemMessage(`📥 Your partner saved your ${data.kind === 'video' ? 'video' : 'photo'}`);
        } else if (data.type === 'screenshot-attempt') {
          addSystemMessage('📸 Your partner attempted a screenshot');
        } else if (data.type === 'media-toggle') {
          setPartnerMediaStatus(data.mediaStatus);
        }
      });

      conn.on('close', () => {
        if (dataConnRef.current === conn) dataConnRef.current = null;
        // A half-received video can never complete: drop it so the sender's cloud fallback can deliver it
        Object.entries(incomingVideosRef.current).forEach(([id, v]) => {
          v.writer.abort();
          removeMsg(id);
        });
        incomingVideosRef.current = {};
        // Partner still online → quietly re-establish the direct channel
        if (partnerOnlineRef.current) {
          if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = setTimeout(() => connectToPartnerRef.current(), 2000);
        }
      });
      conn.on('error', (e: any) => console.warn('Data connection error:', e));
    },
    [appendMessage, addSystemMessage, noteUnseen, markSeen, updateMsg, removeMsg, resetCall]
  );

  // Open the direct P2P data channel. Smaller ID dials first; the other side dials after a short grace period.
  const connectToPartner = useCallback(() => {
    const peer = peerRef.current;
    const target = partnerRef.current;
    if (!peer || !peerOpenRef.current || !target || !partnerOnlineRef.current) return;
    if (dataConnRef.current?.open) return;

    const dial = () => {
      if (dataConnRef.current?.open || !partnerOnlineRef.current || partnerRef.current !== target) return;
      try {
        setupDataConnection(peer.connect(target, { reliable: true }));
      } catch (e) {
        console.warn('connect failed', e);
      }
    };
    const iAmInitiator = peer.id < target;
    if (iAmInitiator) dial();
    else setTimeout(dial, 2500);
  }, [setupDataConnection]);
  connectToPartnerRef.current = connectToPartner;

  const initPeer = useCallback(
    (currentMyId: string): Peer | null => {
      if (peerRef.current) return peerRef.current;
      try {
        // Signalling goes through the free public PeerJS Cloud (same as the web app); the media and the data channel are
        // still direct peer-to-peer.
        const peer = new Peer(currentMyId, { config: { iceServers: iceRef.current, iceCandidatePoolSize: 4 } });
        peerRef.current = peer;

        peer.on('open', () => {
          peerOpenRef.current = true;
          connectToPartner();
        });
        peer.on('connection', (conn: DataConnection) => setupDataConnection(conn));

        // Caller dials only AFTER the callee accepted, so the callee always has its camera ready.
        peer.on('call', async (incoming: MediaConnection) => {
          if (incoming.peer !== partnerRef.current || !callAcceptedRef.current || callStateRef.current === 'idle') {
            incoming.close();
            return;
          }
          const stream = localStreamRef.current || (await initLocalStream(isFrontRef.current, callVideoRef.current));
          if ((callStateRef.current as CallState) === 'idle') {
            stopLocalStream();
            incoming.close();
            return;
          }
          const previous = activeMediaCallRef.current; // a re-dial after a network change replaces the old, dead link
          incoming.answer(stream || undefined);
          attachMediaCall(incoming);
          if (previous && previous !== incoming) previous.close();
        });

        peer.on('disconnected', () => {
          peerOpenRef.current = false;
          // Not instantly: with no network the socket fails at once and an immediate retry would spin. keepPeerAlive also retries.
          if (peerReconnectRef.current) clearTimeout(peerReconnectRef.current);
          peerReconnectRef.current = setTimeout(() => {
            peerReconnectRef.current = null;
            if (!peer.destroyed && peer.disconnected) {
              try {
                peer.reconnect();
              } catch {
                /* keepPeerAlive retries */
              }
            }
          }, 2000);
        });
        peer.on('error', (err: any) => {
          if (err?.type === 'unavailable-id') {
            // Old session still holds this peer ID on the server — retry shortly.
            peerRef.current = null;
            peerOpenRef.current = false;
            peer.destroy();
            setTimeout(() => initPeer(currentMyId), 3000);
          } else if (err?.type === 'peer-unavailable') {
            // The partner's signalling connection is not up at this very moment (phone just woke up, network switch). Dial again shortly.
            if (iAmCallerRef.current && callAcceptedRef.current && callStateRef.current !== 'idle') redialRef.current(1500);
          } else {
            console.warn('Peer notice:', err);
          }
        });
        return peer;
      } catch (e) {
        console.error('Peer init failed:', e);
        return null;
      }
    },
    [attachMediaCall, connectToPartner, initLocalStream, setupDataConnection, stopLocalStream]
  );

  // Called by the UI whenever the chat is opened (true) or closed/hidden (false).
  //  on       = chat unlocked
  //  onScreen = the messages are actually visible right now (not while only the call video is showing)
  const setChatActive = useCallback(
    (on: boolean, onScreen: boolean = on) => {
      const wasActive = chatActiveRef.current;
      chatActiveRef.current = on;
      chatOnScreenRef.current = onScreen;
      const socket = getSocket();
      // bring back anything that was wiped or arrived while the chat was closed
      if (socket.connected && on && !wasActive) socket.emit('sync-pending');
      if (onScreen) flushSeen();
    },
    [flushSeen]
  );

  // Ask for camera AND microphone together, once, instead of one prompt per call. If the person tapped "Don't allow" with
  // "never ask again", asking again would do nothing, so it is not repeated.
  const primeMediaPermissions = useCallback(async () => {
    if (Platform.OS !== 'android') return;
    if (startupPermissionsAsked()) return; // already asked when the app was first opened (see lib/permissions.ts): do not nag
    try {
      const cam = PermissionsAndroid.PERMISSIONS.CAMERA;
      const mic = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
      const [hasCam, hasMic] = await Promise.all([PermissionsAndroid.check(cam), PermissionsAndroid.check(mic)]);
      if (hasCam && hasMic) return;
      await withSystemDialog(() => PermissionsAndroid.requestMultiple([cam, mic]));
    } catch {
      /* asked again when a call starts */
    }
  }, []);

  // 2. Socket + peer lifecycle
  useEffect(() => {
    if (!isReady || !myId) return;
    let cancelled = false;
    const socket = getSocket();

    const onConnect = () => {
      setSocketConnected(true);
      socket.emit('register-user', { userId: myId, secret: secretRef.current });
    };
    const onDisconnect = () => {
      registeredRef.current = false;
      setSocketConnected(false);
      updatePartnerOnline(false);
    };

    // Phone alerts: tell the server which Firebase token reaches this phone while the app is closed. Until the server acknowledges
    // it we try again after every (re)registration; a failure here must never touch the chat.
    const sendAlertToken = (token: string | null) => {
      if (!token || token === alertTokenRef.current) return;
      socket.emit('register-push', { token }, (res: any) => {
        if (!res?.ok) return;
        alertTokenRef.current = token;
        sendAway(!isActive()); // a fresh token row does not know yet whether the app is in front
      });
    };
    // An app that is out of sight can keep polling for minutes, so the server must be told: away = send a phone alert.
    const sendAway = (away: boolean) => {
      if (alertTokenRef.current) socket.emit('push-away', { away });
    };

    const onRegistered = ({ partnerId: serverPartner, isPartnerOnline: online, partnerLastSeen: seenAt, inCall }: any) => {
      // Registered: now it is safe to send everything that was typed while we were offline.
      registeredRef.current = true;
      const pending = outboxRef.current.splice(0);
      pending.forEach(([event, payload]) => socket.emit(event, payload));
      void getAlertToken().then((token) => {
        if (!cancelled && registeredRef.current) sendAlertToken(token);
      });
      if (isActive()) clearAlerts(); // opened from a notification (or just opened): the ones in the shade are stale
      setPartnerLastSeen(typeof seenAt === 'number' ? seenAt : null);
      // The call may have ended while we were disconnected (we missed the 'call-ended' signal): drop the stale call screen.
      if (!inCall && callStateRef.current !== 'idle') resetCall();
      // Server (Postgres) is the source of truth: if partner unpaired while we were away, this clears it.
      updatePartner(serverPartner || null);
      updatePartnerOnline(Boolean(online));
      if (online) connectToPartner();
    };

    const onRegisterError = ({ code }: any) => {
      if (code === 'id-taken') {
        // Extremely rare ID collision → mint a fresh identity.
        const { id, secret } = createIdentity();
        secretRef.current = secret;
        partnerRef.current = null;
        setPartnerId(null);
        setMyId(id);
      } else {
        setNotice('Could not reach the server. Please try again shortly.');
      }
    };

    const onPartnerStatus = ({ online, lastSeen }: any) => {
      if (!online) setPartnerLastSeen(typeof lastSeen === 'number' ? lastSeen : Date.now());
      updatePartnerOnline(Boolean(online));
      if (online) connectToPartner();
      // Partner offline during a call: the server also ends the call.
    };

    const onPairSuccess = ({ partnerId: p, isPartnerOnline: online, partnerLastSeen: seenAt }: any) => {
      setPartnerLastSeen(typeof seenAt === 'number' ? seenAt : null);
      updatePartner(p);
      updatePartnerOnline(Boolean(online));
      setNotice(null);
      if (online) connectToPartner();
    };

    const onUnpaired = (info?: { message?: string }) => {
      // Our own "Unpaired." confirmation needs no extra toast; any other reason does.
      if (info?.message && info.message !== 'Unpaired.') setNotice(info.message);
      resetCall();
      updatePartner(null);
      updatePartnerOnline(false);
      dataConnRef.current?.close();
      dataConnRef.current = null;
      clearChat();
      setCallHistory([]);
    };

    const onIncomingCall = ({ video }: any = {}) => {
      if (callStateRef.current !== 'idle') return;
      callVideoRef.current = video !== false;
      setIsVideoCall(video !== false);
      updateCallState('incoming');
      // Vibration only: a ringtone would tell everybody around that this is a call app (stopRingtone below stays harmless).
      Vibration.vibrate([0, 400, 200, 400, 200, 400]);
    };

    const onCallAccepted = async () => {
      // Caller side: now start the media connection to the partner.
      const target = partnerRef.current;
      if (!target || !peerRef.current || callStateRef.current !== 'calling') return;
      callAcceptedRef.current = true;
      iAmCallerRef.current = true;
      recoverCountRef.current = 0;
      redialRef.current(0); // dials now, and keeps retrying if the partner's signalling is not reachable yet
      armConnectTimeout();
    };

    const onCallDeclined = () => {
      resetCall();
      setNotice('Your partner declined the call.');
    };
    const onCallMissed = () => {
      resetCall();
      setNotice('Your partner did not answer.');
    };
    const onCallEnded = () => resetCall();
    const onCallError = ({ message }: any) => {
      resetCall();
      setNotice(message || 'The call could not be started.');
    };

    const onChat = (msg: any) => {
      // Receipt: a message I sent while I was away has been seen. Show it as mine, with the green dot.
      if (msg.receipt) {
        // The original bubble is still on screen: just turn it to "seen" instead of adding a second one.
        const orig = String(msg.id).replace(/^seen-/, '');
        if (messagesRef.current.some((m) => m.id === orig)) {
          markSeen([orig]);
          noteUnseen(msg.id);
          return;
        }
        const k = msg.receipt.kind;
        appendMessage({
          id: msg.id,
          sender: 'me',
          text: k === 'photo' ? '📷 Photo' : k === 'video' ? '🎥 Video' : msg.receipt.text || 'Message',
          timestamp: msg.timestamp || Date.now(),
          status: 'seen',
        });
        noteUnseen(msg.id);
        return;
      }
      if (msg.call) {
        appendMessage({ id: msg.id, sender: 'system', timestamp: msg.timestamp || Date.now(), call: msg.call });
        noteUnseen(msg.id);
        return;
      }
      if (msg.media && msg.media.url) {
        downloadCloudMedia(msg);
        return;
      }
      appendMessage({ ...msg, sender: 'peer', replyTo: flipReply(msg.replyTo) });
      noteUnseen(msg.id);
    };
    const onChatError = ({ id, message }: any) => {
      if (id) updateMsg(id, { transfer: undefined, progress: undefined });
      setNotice(message || 'Message could not be sent.');
    };
    const onReaction = ({ msgId, emoji }: any) =>
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, reactions: { ...m.reactions, peer: emoji || undefined } } : m)));
    const onMessageDeleted = ({ id }: any) => tombstone(id);
    const onChatCleared = ({ id }: any = {}) => remoteClearRef.current(typeof id === 'string' ? id : undefined);
    const onMessagesSeen = ({ ids }: any) => {
      if (Array.isArray(ids)) markSeen(ids);
    };
    const onMediaSaved = ({ kind }: any) => addSystemMessage(`📥 Your partner saved your ${kind === 'video' ? 'video' : 'photo'}`);
    const onScreenshot = () => addSystemMessage('📸 Your partner attempted a screenshot');
    const onMediaToggle = ({ mediaStatus }: any) => setPartnerMediaStatus(mediaStatus);
    const onHistory = (rows: CallLogEntry[]) => setCallHistory(rows);
    const onReplaced = () => {
      setSocketConnected(false);
      setNotice('This account was opened on another tab or device.');
      socket.disconnect();
    };
    const onPairError = ({ message }: any) => setNotice(message || 'Pairing failed.');

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('registered', onRegistered);
    const offAlertToken = onAlertTokenChange((token) => {
      if (registeredRef.current) sendAlertToken(token); // otherwise the next registration fetches the new one
    });
    socket.on('register-error', onRegisterError);
    socket.on('partner-status', onPartnerStatus);
    socket.on('pair-success', onPairSuccess);
    socket.on('pair-error', onPairError);
    socket.on('unpaired', onUnpaired);
    socket.on('incoming-call', onIncomingCall);
    socket.on('call-accepted', onCallAccepted);
    socket.on('call-declined', onCallDeclined);
    socket.on('call-missed', onCallMissed);
    socket.on('call-ended', onCallEnded);
    socket.on('call-error', onCallError);
    socket.on('chat-message', onChat);
    socket.on('chat-error', onChatError);
    socket.on('messages-seen', onMessagesSeen);
    socket.on('reaction', onReaction);
    socket.on('message-deleted', onMessageDeleted);
    socket.on('chat-cleared', onChatCleared);
    socket.on('media-saved', onMediaSaved);
    socket.on('screenshot-attempt', onScreenshot);
    socket.on('media-toggle', onMediaToggle);
    socket.on('call-history', onHistory);
    socket.on('replaced', onReplaced);

    // The signalling link (needed to start a call or open the direct chat channel) drops whenever a phone sleeps or
    // switches network. Bring it back right away when the app returns, and keep checking while it is open.
    const keepPeerAlive = () => {
      const p = peerRef.current;
      if (!p) return;
      if (p.destroyed) {
        peerRef.current = null;
        peerOpenRef.current = false;
        if (!cancelled) initPeer(myId);
      } else if (p.disconnected) {
        try {
          p.reconnect();
        } catch {
          /* tried again on the next tick */
        }
      }
    };
    const peerWatch = setInterval(keepPeerAlive, 5000);

    // After a long time in the background or a network change the signalling WebSocket can be silently dead (nothing reports it,
    // and an offer sent on it is lost). Open a fresh one; the server re-attaches the same id and token.
    const refreshPeerLink = () => {
      const p = peerRef.current;
      if (!p || p.destroyed || cancelled) return;
      try {
        p.disconnect();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        if (!cancelled && !p.destroyed && p.disconnected) {
          try {
            p.reconnect();
          } catch {
            /* keepPeerAlive retries */
          }
        }
      }, 300);
    };
    let leftAt = 0;
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') {
        if (!leftAt) leftAt = Date.now();
        sendAway(true);
        return;
      }
      const away = leftAt ? Date.now() - leftAt : 0;
      leftAt = 0;
      clearAlerts();
      sendAway(false);
      if (!socket.connected) socket.connect();
      if (away > 3000) refreshPeerLink();
      else keepPeerAlive();
      flushSeen();
    });
    let wasOnline: boolean | null = null;
    const unsubNet = NetInfo.addEventListener((st) => {
      const on = st.isConnected !== false;
      if (on && wasOnline === false && AppState.currentState === 'active') refreshPeerLink();
      wasOnline = on;
    });

    // Messages and pairing must not wait for anything else: sign in to the server straight away. The relay (TURN) list only
    // matters for calls and the direct channel, so it is loaded alongside and the peer-to-peer part starts when it is there.
    if (!socket.connected) socket.connect();
    else onConnect();
    (async () => {
      try {
        const cfg = await Promise.race([
          fetch(backendUrl('/api/config')).then((r) => r.json()),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('config timeout')), 5000)),
        ]);
        if (Array.isArray(cfg.iceServers) && cfg.iceServers.length) iceRef.current = cfg.iceServers;
      } catch {
        /* defaults are fine */
      }
      if (cancelled) return;
      initPeer(myId);
    })();

    return () => {
      cancelled = true;
      clearInterval(peerWatch);
      sub.remove();
      unsubNet();
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('registered', onRegistered);
      offAlertToken();
      socket.off('register-error', onRegisterError);
      socket.off('partner-status', onPartnerStatus);
      socket.off('pair-success', onPairSuccess);
      socket.off('pair-error', onPairError);
      socket.off('unpaired', onUnpaired);
      socket.off('incoming-call', onIncomingCall);
      socket.off('call-accepted', onCallAccepted);
      socket.off('call-declined', onCallDeclined);
      socket.off('call-missed', onCallMissed);
      socket.off('call-ended', onCallEnded);
      socket.off('call-error', onCallError);
      socket.off('chat-message', onChat);
      socket.off('chat-error', onChatError);
      socket.off('messages-seen', onMessagesSeen);
      socket.off('reaction', onReaction);
      socket.off('message-deleted', onMessageDeleted);
      socket.off('chat-cleared', onChatCleared);
      socket.off('media-saved', onMediaSaved);
      socket.off('screenshot-attempt', onScreenshot);
      socket.off('media-toggle', onMediaToggle);
      socket.off('call-history', onHistory);
      socket.off('replaced', onReplaced);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (peerReconnectRef.current) clearTimeout(peerReconnectRef.current);
      if (peerRef.current) {
        peerRef.current.destroy();
        peerRef.current = null;
        peerOpenRef.current = false;
      }
      dataConnRef.current = null;
    };
  }, [
    isReady,
    myId,
    initPeer,
    connectToPartner,
    appendMessage,
    addSystemMessage,
    noteUnseen,
    markSeen,
    flushSeen,
    downloadCloudMedia,
    updateMsg,
    attachMediaCall,
    resetCall,
    updateCallState,
    updatePartner,
    updatePartnerOnline,
    clearChat,
    tombstone,
    armConnectTimeout,
  ]);

  // ---- on-device chat history ----
  // Load what was saved for this pairing (once the pairing is known), then keep it saved as the chat changes.
  useEffect(() => {
    if (!isReady || !myId || !partnerId) {
      storeOwnerRef.current = null;
      storeLoadedRef.current = null;
      return;
    }
    const owner = `${myId}|${partnerId}`;
    storeOwnerRef.current = owner;
    if (storeLoadedRef.current === owner) return;
    let cancelled = false;
    const gen = clearGenRef.current;
    chatStore.load(owner).then((rows) => {
      if (cancelled || storeOwnerRef.current !== owner) return;
      if (clearGenRef.current !== gen) {
        // The chat was cleared while the saved history was still loading: it must stay cleared.
        storeLoadedRef.current = owner;
        setStoreTick((t) => t + 1);
        return;
      }
      rows.forEach((m) => {
        knownIdsRef.current.add(m.id);
        storedSigRef.current.set(m.id, messageSignature(m));
      });
      // Messages that arrived while this was loading stay; the saved ones come before them.
      setMessages((prev) => {
        const have = new Set(prev.map((m) => m.id));
        const saved = new Set(rows.map((m) => m.id));
        // A "seen" receipt can beat the saved history (the server hands it over right after sign-in): it then sits there as a bubble of
        // its own although the original is among the saved messages. Same result as when the history was already there: the original
        // turns "seen" and the extra bubble goes away.
        const early = prev.filter((m) => m.id.startsWith('seen-') && saved.has(m.id.slice(5)));
        early.forEach((m) => seenIdsRef.current.add(m.id.slice(5)));
        const drop = new Set(early.map((m) => m.id));
        const loaded = rows
          .filter((m) => !have.has(m.id))
          .map((m) => (m.sender === 'me' && m.status !== 'seen' && seenIdsRef.current.has(m.id) ? { ...m, status: 'seen' as const } : m));
        return [...loaded, ...prev.filter((m) => !drop.has(m.id))];
      });
      storeLoadedRef.current = owner;
      setStoreTick((t) => t + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [isReady, myId, partnerId]);

  const flushStore = useCallback(() => {
    const owner = storeOwnerRef.current;
    if (!owner || storeLoadedRef.current !== owner) return;
    const cur = messagesRef.current;
    const sigs = storedSigRef.current;
    const present = new Set<string>();
    const changed: ChatMessage[] = [];
    for (const m of cur) {
      present.add(m.id);
      if (m.transfer) continue;
      if (sigs.get(m.id) !== messageSignature(m)) changed.push(m);
    }
    const removed = Array.from(sigs.keys()).filter((id) => !present.has(id));
    const order = cur.filter((m) => !m.transfer).map((m) => m.id);
    const orderSig = order.join(',');
    if (!changed.length && !removed.length && orderSig === lastOrderRef.current) return;
    changed.forEach((m) => sigs.set(m.id, messageSignature(m)));
    removed.forEach((id) => sigs.delete(id));
    lastOrderRef.current = orderSig;
    chatStore.sync(owner, changed, removed, order);
  }, []);
  flushStoreRef.current = flushStore;

  // Almost immediately: a message that was seen is deleted from the server, so the saved copy must exist before the app can close.
  useEffect(() => {
    const t = setTimeout(flushStore, 30);
    return () => clearTimeout(t);
  }, [messages, storeTick, flushStore]);

  // The app can be closed right after a message: save at once whenever it goes to the background.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') flushStoreRef.current();
    });
    return () => sub.remove();
  }, []);

  // Call duration counter
  useEffect(() => {
    if (callState === 'connected') {
      timerRef.current = setInterval(() => setCallDuration((p) => p + 1), 1000);
    } else {
      setCallDuration(0);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [callState]);

  // Auto-dismiss notices
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  const pairWithPartner = useCallback(
    (targetCode: string) => {
      const formatted = targetCode.trim().toUpperCase();
      if (!formatted) return;
      if (formatted === myId) {
        setNotice("You cannot pair with your own code. Enter your partner's code.");
        return;
      }
      const socket = getSocket();
      if (!socket.connected) {
        setNotice('Connecting to the server. Please try again in a moment.');
        return;
      }
      // UI switches only when the server confirms (pair-success) — no fake "paired" state.
      socket.emit('pair-with-partner', { targetPartnerId: formatted });
    },
    [myId]
  );

  // The partner pressed "Clear chat" (or this phone got the news late, through the server).
  const onRemoteClear = useCallback(
    (id?: string) => {
      if (id) {
        if (handledClearsRef.current.has(id) || clearWasHandled(id)) return;
        handledClearsRef.current.add(id);
        rememberClear(id);
      }
      clearChat();
      setNotice('Your partner cleared the chat.');
    },
    [clearChat]
  );
  remoteClearRef.current = onRemoteClear;

  // "Clear chat" removes the messages from BOTH phones. If the partner is offline they are cleared when it comes back.
  const clearChatForBoth = useCallback(() => {
    const id = 'clr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    handledClearsRef.current.add(id);
    rememberClear(id);
    clearChat();
    emitReliable('clear-chat', { id });
    const conn = dataConnRef.current;
    if (conn && conn.open) {
      try {
        conn.send({ type: 'clear-chat', id });
      } catch {
        /* the server copy still reaches the partner */
      }
    }
  }, [clearChat, emitReliable]);

  const unpair = useCallback(() => {
    getSocket().emit('unpair');
  }, []);

  const startCall = useCallback(
    async (video: boolean = true) => {
      if (!partnerRef.current || callStateRef.current !== 'idle') return;
      callVideoRef.current = video;
      setIsVideoCall(video);
      updateCallState('calling');
      callAcceptedRef.current = false;
      const stream = await initLocalStream(isFrontRef.current, video);
      if (!stream) {
        updateCallState('idle');
        return;
      }
      if ((callStateRef.current as CallState) !== 'calling') {
        stopLocalStream(); // cancelled while the camera was starting: release it
        return;
      }
      callAudio.start(video);
      callService.start(video); // keeps the microphone alive when the app goes to the background (app is in front right now)
      getSocket().emit('start-call', { video });
    },
    [initLocalStream, updateCallState, stopLocalStream]
  );

  const acceptCall = useCallback(async () => {
    callAudio.stopRingtone();
    Vibration.cancel();
    const stream = await initLocalStream(isFrontRef.current, callVideoRef.current);
    if (!stream) {
      getSocket().emit('decline-call');
      resetCall();
      return;
    }
    // The caller dials the moment we accept. Make sure our signalling link is up first, otherwise that dial finds nobody.
    if (!peerOpenRef.current) {
      try {
        if (peerRef.current?.disconnected) peerRef.current.reconnect();
      } catch {
        /* waited for below */
      }
      for (let i = 0; i < 15 && !peerOpenRef.current && callStateRef.current !== 'idle'; i++) await sleepMs(200);
    }
    if (callStateRef.current === 'idle') {
      stopLocalStream(); // the caller gave up while the camera / link was being prepared
      return;
    }
    callAcceptedRef.current = true;
    iAmCallerRef.current = false;
    callAudio.start(callVideoRef.current);
    callService.start(callVideoRef.current);
    updateCallState('connected'); // shows "Connecting…" until the caller's media arrives
    getSocket().emit('accept-call');
    armConnectTimeout();
  }, [initLocalStream, resetCall, updateCallState, armConnectTimeout, stopLocalStream]);

  const declineCall = useCallback(() => {
    getSocket().emit('decline-call');
    resetCall();
  }, [resetCall]);

  const endCall = useCallback(() => {
    const conn = dataConnRef.current;
    if (conn && conn.open) {
      try {
        conn.send({ type: 'hangup' });
      } catch {
        /* the server signal below still goes out */
      }
    }
    getSocket().emit('end-call');
    resetCall();
  }, [resetCall]);

  /** Put a camera track into the live call (replaceTrack on the video sender; a fresh call if there is no sender). */
  const pushVideoTrack = useCallback(
    async (track: MediaStreamTrack, local: MediaStream) => {
      const oldCall = activeMediaCallRef.current;
      const pc = oldCall?.peerConnection;
      if (!pc) return true;
      const sender =
        pc.getSenders().find((s) => s.track?.kind === 'video') || pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'video' || (t as any).kind === 'video')?.sender;
      if (sender) {
        try {
          await sender.replaceTrack(track);
          if (sender.track === track) return true;
        } catch (err) {
          console.warn('replaceTrack failed', err);
        }
      }
      // No video sender to swap into (rare): start a fresh media call that already carries the camera.
      // The old call is closed only after the new one is streaming, so the other side never sees a drop.
      if (oldCall && peerRef.current && partnerRef.current) {
        const fresh = peerRef.current.call(partnerRef.current, local);
        attachMediaCall(fresh);
        fresh.on('stream', () => oldCall.close());
        return true;
      }
      return false;
    },
    [attachMediaCall]
  );

  const switchCamera = useCallback(async () => {
    const nextFacing = !isFrontRef.current;
    try {
      const local = localStreamRef.current;
      const current = local?.getVideoTracks()[0];
      if (current && hasRealVideoRef.current) {
        // The same track keeps streaming; only the camera behind it changes.
        await current.applyConstraints({ facingMode: nextFacing ? 'user' : 'environment' });
      } else {
        const newStream = await mediaDevices.getUserMedia({ video: cameraConstraints(nextFacing) });
        const newTrack = newStream.getVideoTracks()[0];
        if (!newTrack) throw new Error('no camera');
        let old: MediaStreamTrack | undefined;
        if (local) {
          old = local.getVideoTracks()[0];
          if (old) {
            old.stop();
            local.removeTrack(old);
          }
          local.addTrack(newTrack);
          setLocalStream(new MediaStream(local.getTracks()));
          await pushVideoTrack(newTrack, local);
          try {
            old?.release(); // frees the native capturer (stop() alone does not)
          } catch {
            /* ignore */
          }
        }
        hasRealVideoRef.current = true;
        setIsVideoMuted(false);
      }
      isFrontRef.current = nextFacing;
      setIsFrontCamera(nextFacing);
    } catch (err) {
      console.error('Camera switch error:', err);
      setNotice('Could not switch the camera.');
    }
  }, [pushVideoTrack]);

  const toggleAudio = useCallback(() => {
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    const muted = !track.enabled;
    setIsAudioMuted(muted);
    const status = { audio: !muted, video: !isVideoMuted };
    sendToPartner({ type: 'media-toggle', mediaStatus: status }, 'media-toggle', { mediaStatus: status });
  }, [isVideoMuted, sendToPartner]);

  const toggleVideo = useCallback(async () => {
    const local = localStreamRef.current;
    if (!local) return;

    // No real camera yet (voice call, or the camera was busy): switch it on now, mid-call.
    if (!hasRealVideoRef.current) {
      try {
        const cam = await mediaDevices.getUserMedia({ video: cameraConstraints(isFrontRef.current) });
        const track = cam.getVideoTracks()[0];
        if (!track) throw Object.assign(new Error('camera'), { name: 'NotAllowedError' });
        const old = local.getVideoTracks()[0];
        if (old) {
          old.stop();
          local.removeTrack(old);
        }
        local.addTrack(track);
        setLocalStream(new MediaStream(local.getTracks()));
        await pushVideoTrack(track, local);
        try {
          old?.release();
        } catch {
          /* ignore */
        }
        hasRealVideoRef.current = true;
        setIsVideoMuted(false);
        const status = { audio: !isAudioMuted, video: true };
        sendToPartner({ type: 'media-toggle', mediaStatus: status }, 'media-toggle', { mediaStatus: status });
      } catch (e) {
        console.warn('camera on failed', e);
        setNotice(cameraErrorMessage(e));
      }
      return;
    }

    const track = local.getVideoTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    const muted = !track.enabled;
    setIsVideoMuted(muted);
    const status = { audio: !isAudioMuted, video: !muted };
    sendToPartner({ type: 'media-toggle', mediaStatus: status }, 'media-toggle', { mediaStatus: status });
  }, [isAudioMuted, sendToPartner, pushVideoTrack]);

  const sendMessage = useCallback(
    (text: string) => {
      if (!text.trim() || !partnerRef.current) return;
      const msg: ChatMessage = {
        id: 'msg-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
        sender: 'me',
        text: text.trim(),
        replyTo: takeReply(),
        timestamp: Date.now(),
      };
      appendMessage(msg);
      sendChat({ type: 'chat', id: msg.id, text: msg.text, replyTo: msg.replyTo, timestamp: msg.timestamp }, msg);
    },
    [appendMessage, sendChat, takeReply]
  );

  // Photo to cloud storage (partner offline, or not seen in time). Without cloud configured it falls back to the database relay.
  const uploadPhotoToCloud = useCallback(
    async (msg: ChatMessage) => {
      const socket = getSocket();
      let uri: string | null = null;
      const url = msg.imageUrl as string;
      try {
        let mime = 'image/jpeg';
        let size = 0;
        if (isDataUrl(url)) {
          const parsed = parseDataUrl(url);
          if (!parsed) throw new Error('bad photo');
          mime = parsed.mime;
          size = base64Size(parsed.base64);
          uri = await dataUrlToFile(`${msg.id}-up`, url);
        } else if (isFileUri(url)) {
          uri = url;
          size = fileSize(url);
        }
        if (!uri || !size) throw new Error('no file');
        const info: any = await new Promise((resolve) =>
          socket.timeout(10000).emit('media-upload-url', { kind: 'image', mime, size }, (err: any, res: any) => resolve(err ? { error: 'timeout' } : res))
        );
        if (info.error === 'disabled') {
          emitReliable('chat-message', { message: msg });
          return;
        }
        if (info.error) throw new Error(info.error);
        await uploadFile(info.url, uri, mime, () => {});
        emitReliable('chat-message', { message: { id: msg.id, timestamp: msg.timestamp, replyTo: msg.replyTo, media: { key: info.key, kind: 'image', mime, size } } });
      } catch (e) {
        // Cloud storage unreachable. Photos are already small, so send this one through the database relay instead: it is
        // stored there until the partner has seen it, exactly like a text message.
        console.warn('photo upload to cloud failed, using the database relay', e);
        emitReliable('chat-message', { message: msg });
      } finally {
        if (uri && uri !== url) deleteMedia(uri); // the temporary copy made for the upload
      }
    },
    [emitReliable]
  );

  // Photo: peer-to-peer when the partner is online, otherwise through cloud storage.
  const sendPhoto = useCallback(
    (base64Image: string) => {
      if (!base64Image || !partnerRef.current) return;
      const msg: ChatMessage = {
        id: 'photo-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7),
        sender: 'me',
        imageUrl: base64Image,
        replyTo: takeReply(),
        timestamp: Date.now(),
      };
      appendMessage(msg);
      const conn = dataConnRef.current;
      if (conn && conn.open && partnerOnlineRef.current && base64Image.length <= P2P_PHOTO_MAX_CHARS) {
        try {
          conn.send({ type: 'chat', id: msg.id, imageUrl: msg.imageUrl, replyTo: msg.replyTo, timestamp: msg.timestamp });
          // If it is not SEEN within 4 s (partner's app in background, etc.) also leave a copy in cloud storage.
          const epoch = clearGenRef.current;
          setTimeout(() => {
            if (clearGenRef.current === epoch && !seenIdsRef.current.has(msg.id)) uploadPhotoToCloud(msg);
          }, 4000);
          return;
        } catch (e) {
          console.warn('P2P photo send failed, using cloud:', e);
        }
      }
      uploadPhotoToCloud(msg);
    },
    [appendMessage, uploadPhotoToCloud, takeReply]
  );

  // Video: straight peer-to-peer in chunks when the partner is online; otherwise (or if P2P drops) via private cloud storage.
  const sendVideo = useCallback(
    async (file: LocalFile) => {
      if (!partnerRef.current) return false;
      if (file.size > VIDEO_MAX_BYTES) {
        setNotice('Videos must be 500 MB or smaller.');
        return false;
      }
      const unseenVideos = messagesRef.current.filter((m) => m.sender === 'me' && m.videoUrl && m.status !== 'seen').length;
      if (unseenVideos >= MAX_UNSEEN_VIDEOS) {
        setNotice(`You can have at most ${MAX_UNSEEN_VIDEOS} unseen videos. Wait until your partner watches some.`);
        return false;
      }
      const id = 'video-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
      const timestamp = Date.now();
      const replyTo = takeReply();
      const mime = file.type || 'video/mp4';
      // Keep my own copy in the app's media folder: the camera / picker file may live in a cache the system can empty.
      const uri = (await importToMedia(id, file.uri, mime, 'mp4')) ?? file.uri;
      appendMessage({ id, sender: 'me', videoUrl: uri, timestamp, transfer: 'sending', progress: 0, replyTo });

      const finish = () => updateMsg(id, { transfer: undefined, progress: undefined });
      const fail = (msg: string) => {
        setMessages((prev) => prev.filter((m) => m.id !== id));
        if (uri !== file.uri) deleteMedia(uri); // only the copy made for the chat; the person's own file stays
        setNotice(msg);
        return false;
      };

      // 1) Peer-to-peer
      const conn = dataConnRef.current;
      if (conn && conn.open && partnerOnlineRef.current && file.size <= P2P_MAX_BYTES) {
        try {
          const total = Math.ceil(file.size / VIDEO_CHUNK);
          conn.send({ type: 'vid-start', id, mime, total, timestamp, replyTo });
          let i = 0;
          for await (const chunk of readChunks(uri, VIDEO_CHUNK)) {
            if (!conn.open) throw new Error('closed');
            // back-pressure so we never queue the whole file in memory
            while (conn.open && conn.bufferedAmount > 4 * 1024 * 1024) {
              await new Promise((r) => setTimeout(r, 40));
            }
            const buf = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer;
            conn.send({ type: 'vid-chunk', id, i, data: buf });
            if (i % 4 === 0) updateMsg(id, { progress: (i + 1) / total });
            i++;
          }
          if (i !== total) throw new Error('short read');
          conn.send({ type: 'vid-end', id });
          finish();
          return true;
        } catch (e) {
          console.warn('P2P video failed, using cloud:', e);
          updateMsg(id, { progress: 0 });
        }
      }

      // 2) Cloud (partner offline or P2P failed)
      const socket = getSocket();
      const info: any = await new Promise((resolve) =>
        socket.timeout(10000).emit('media-upload-url', { kind: 'video', mime, size: file.size }, (err: any, res: any) => resolve(err ? { error: 'timeout' } : res))
      );
      if (info.error === 'disabled') return fail('Your partner is offline and cloud storage is not configured yet.');
      if (info.error === 'limit') return fail(`You can have at most ${MAX_UNSEEN_VIDEOS} unseen videos. Wait until your partner watches some.`);
      if (info.error) return fail('Could not start the upload. Please try again.');
      try {
        await uploadFile(info.url, uri, mime, (p) => updateMsg(id, { progress: p }));
      } catch {
        return fail('Video upload failed. Check your connection and try again.');
      }
      emitReliable('chat-message', { message: { id, timestamp, replyTo, media: { key: info.key, kind: 'video', mime, size: file.size } } });
      finish();
      setNotice('Video uploaded. Your partner will get it as soon as they open the app.');
      return true;
    },
    [appendMessage, updateMsg, takeReply, emitReliable]
  );

  // Save a photo/video to the phone's gallery. If it is the partner's media, they get told (like Snapchat).
  const saveMedia = useCallback(
    async (msg: ChatMessage) => {
      const url = msg.imageUrl || msg.videoUrl;
      if (!url) return;
      const kind = msg.videoUrl ? 'video' : 'photo';
      try {
        const perm = await withSystemDialog(() => MediaLibrary.requestPermissionsAsync(true));
        if (!perm.granted) {
          setNotice('Allow E-Browser to save to your photos in Settings.');
          return;
        }
        let uri = url;
        if (isDataUrl(url)) {
          const tmp = await dataUrlToFile(`${msg.id}-save`, url);
          if (!tmp) throw new Error('write');
          uri = tmp;
        }
        try {
          await MediaLibrary.saveToLibraryAsync(uri);
        } finally {
          if (uri !== url) deleteMedia(uri);
        }
      } catch (e) {
        console.warn('save failed', e);
        setNotice('Could not save the file.');
        return;
      }
      if (msg.sender === 'peer') {
        sendToPartner({ type: 'media-saved', msgId: msg.id, kind }, 'media-saved', { msgId: msg.id, kind });
        addSystemMessage(`📥 You saved a ${kind === 'video' ? 'video' : 'photo'} — your partner was notified`);
      }
    },
    [sendToPartner, addSystemMessage]
  );

  // While any call screen is open: ask the server every few seconds whether the call still exists, and stop an
  // unanswered incoming-call screen after 45 s. Fixes "one side hung up, the other still shows a live call".
  useEffect(() => {
    if (callState === 'idle') return;
    const beat = setInterval(() => {
      getSocket()
        .timeout(4000)
        .emit('call-ping', {}, (err: any, res: any) => {
          if (!err && res && res.active === false && callStateRef.current !== 'idle') resetCall();
        });
    }, 6000);
    const ring = callState === 'incoming' ? setTimeout(() => resetCall(), 45000) : null;
    return () => {
      clearInterval(beat);
      if (ring) clearTimeout(ring);
    };
  }, [callState, resetCall]);

  // While a call is on: keep the screen awake and bring the camera back if the system stopped it while the app was in the
  // background. (The foreground service that keeps the microphone alive is started/stopped with the call itself.)
  const toggleVideoRef = useRef<() => void>(() => {});
  toggleVideoRef.current = toggleVideo;
  useEffect(() => {
    if (callState !== 'connected' && callState !== 'calling') return;
    activateKeepAwakeAsync('call').catch(() => {});

    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      const track = localStreamRef.current?.getVideoTracks()[0];
      if (hasRealVideoRef.current && track && track.readyState === 'ended') {
        hasRealVideoRef.current = false;
        toggleVideoRef.current(); // re-acquires the camera and swaps it into the live call
      }
    });

    return () => {
      sub.remove();
      deactivateKeepAwake('call').catch(() => {});
    };
  }, [callState]);

  const reportScreenshot = useCallback(() => {
    if (!partnerRef.current) return;
    sendToPartner({ type: 'screenshot-attempt' }, 'screenshot-attempt', {});
    addSystemMessage('📸 Screenshot attempt — your partner was notified');
  }, [sendToPartner, addSystemMessage]);

  /** Loudspeaker (true) or earpiece (false) for the current call. */
  const setSpeaker = useCallback((on: boolean) => callAudio.setSpeaker(on), []);

  return {
    isReady,
    isVideoCall,
    myId,
    partnerId,
    isPartnerOnline,
    partnerLastSeen,
    socketConnected,
    notice,
    callHistory,
    callState,
    callDuration,
    localStream,
    remoteStream,
    isAudioMuted,
    isVideoMuted,
    isFrontCamera,
    partnerMediaStatus,
    messages,
    pairWithPartner,
    unpair,
    startCall,
    acceptCall,
    declineCall,
    endCall,
    switchCamera,
    toggleAudio,
    toggleVideo,
    setSpeaker,
    sendMessage,
    sendPhoto,
    sendVideo,
    saveMedia,
    reportScreenshot,
    clearChat,
    clearChatForBoth,
    primeMediaPermissions,
    setChatActive,
    unseenCount,
    dismissNotice: () => setNotice(null),
    showNotice: (m: string) => setNotice(m),
    replyTarget,
    startReply: (m: ChatMessage) => setReplyTarget(m),
    cancelReply: () => setReplyTarget(null),
    reactToMessage,
    deleteForMe,
    deleteForEveryone,
  };
}

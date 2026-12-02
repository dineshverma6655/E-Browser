'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import type { DataConnection, MediaConnection } from 'peerjs';
import { getSocket } from '@/lib/socket';
import { backendUrl } from '@/lib/backend';
import { chatStore } from '@/lib/chatStore';
import { ChatMessage, PeerMediaStatus, CallLogEntry, ReplyRef } from '@/types';

// Camera request. Phone sensors are 4:3. Asking for 9:16 (720x1280) makes the browser CROP the sensor, which is why faces
// looked zoomed in. Ask for the sensor's own 3:4 (portrait) / 4:3 (landscape) shape instead = full field of view.
function cameraConstraints(front: boolean): MediaTrackConstraints {
  const portrait = typeof window === 'undefined' ? true : window.innerHeight >= window.innerWidth;
  return {
    facingMode: front ? 'user' : 'environment',
    width: { ideal: portrait ? 720 : 960 },
    height: { ideal: portrait ? 960 : 720 },
  };
}

type CallState = 'idle' | 'calling' | 'incoming' | 'connected';

const VIDEO_MAX_BYTES = 500 * 1024 * 1024;
const MAX_UNSEEN_VIDEOS = 6;
const P2P_MAX_BYTES = 150 * 1024 * 1024; // bigger files always go through cloud storage (P2P is fragile at that size)
const VIDEO_CHUNK = 256 * 1024;

function uploadWithProgress(url: string, file: Blob, onProgress: (p: number) => void, mime?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', mime || file.type || 'video/mp4');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('upload ' + xhr.status)));
    xhr.onerror = () => reject(new Error('network'));
    xhr.send(file);
  });
}

const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Used until /api/config answers (or if it cannot be reached). The relay entry is what lets two phones on DIFFERENT mobile
// networks (carrier NAT) still connect; with STUN alone those calls ring but never carry video.
const DEFAULT_ICE: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];

const CONNECT_TIMEOUT_MS = 40_000; // after both sides agreed to the call, how long the media link may take to come up
const MAX_RECOVERIES = 4; // how often a live call tries to re-establish a dropped media link before giving up
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A black placeholder video track. Voice calls (and calls where the camera is unavailable) still negotiate a video
// sender with it, so the camera can be switched on mid-call by replacing this track.
function createBlankVideoTrack(): MediaStreamTrack | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const stream = (canvas as any).captureStream?.(1) as MediaStream | undefined;
    return stream?.getVideoTracks()[0] || null;
  } catch {
    return null;
  }
}

function cameraErrorMessage(e: any): string {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera permission is blocked. Allow the camera for this site (lock icon in the address bar), then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is being used by another app or browser tab. Close it there and try again.';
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
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// "Clear chat" is announced to the partner twice (directly and through the server). The ids of clears already carried out are
// remembered so the second copy can never wipe messages that were written after the first one.
const CLEARS_KEY = 'p2p_handled_clears';
function clearWasHandled(id: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(CLEARS_KEY) || '[]') as string[]).includes(id);
  } catch {
    return false;
  }
}
function rememberClear(id: string) {
  try {
    const list = (JSON.parse(localStorage.getItem(CLEARS_KEY) || '[]') as string[]).filter((x) => x !== id);
    list.push(id);
    localStorage.setItem(CLEARS_KEY, JSON.stringify(list.slice(-40)));
  } catch {
    /* storage unavailable: the in-memory guard below still applies */
  }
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

function createIdentity() {
  const id = `P2P-${randomString(6, ID_ALPHABET)}`;
  const secret = randomString(40, 'abcdefghijklmnopqrstuvwxyz0123456789');
  localStorage.setItem('p2p_my_permanent_id', id);
  localStorage.setItem('p2p_my_secret', secret);
  localStorage.removeItem('p2p_my_partner_id');
  return { id, secret };
}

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

  // Ephemeral in-memory chat (never written to disk). Only undelivered messages wait in DB (max 24h) until delivered.
  const [messages, setMessages] = useState<ChatMessage[]>([]);

  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const replyTargetRef = useRef<ChatMessage | null>(null);
  replyTargetRef.current = replyTarget;
  const secretRef = useRef<string>('');
  const peerRef = useRef<any>(null);
  const peerOpenRef = useRef(false);
  const iceRef = useRef<RTCIceServer[]>(DEFAULT_ICE);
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
  const hasRealVideoRef = useRef(false); // true when the local video track is a real camera (not the black placeholder)
  const incomingVideosRef = useRef<Record<string, { parts: Blob[]; buf: ArrayBuffer[]; got: number; total: number; mime: string }>>({});
  const downloadingRef = useRef<Set<string>>(new Set());
  const knownIdsRef = useRef<Set<string>>(new Set()); // message ids already on screen (avoids duplicates P2P + cloud)
  const unseenRef = useRef<Set<string>>(new Set()); // partner messages on screen but not yet confirmed as seen
  const seenIdsRef = useRef<Set<string>>(new Set()); // my messages the partner has seen
  const gotIdsRef = useRef<Set<string>>(new Set()); // my messages the partner's phone confirmed it RECEIVED over the direct channel
  const chatActiveRef = useRef(false); // the chat is unlocked and the app is in front
  // Messages typed while the connection is down (phone network switch, server restart, app waking up). socket.io would
  // flush its own buffer BEFORE we re-register, and the server drops anything from an unregistered socket - so such messages
  // were lost. We keep them here and send them right after the server has accepted our registration.
  const registeredRef = useRef(false);
  const outboxRef = useRef<Array<[string, unknown]>>([]);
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

  const updateCallState = useCallback((s: CallState) => {
    callStateRef.current = s;
    setCallState(s);
  }, []);

  const updatePartner = useCallback((id: string | null) => {
    partnerRef.current = id;
    setPartnerId(id);
    if (id) localStorage.setItem('p2p_my_partner_id', id);
    else localStorage.removeItem('p2p_my_partner_id');
  }, []);

  const updatePartnerOnline = useCallback((online: boolean) => {
    partnerOnlineRef.current = online;
    setIsPartnerOnline(online);
  }, []);

  // 1. Permanent identity (ID + secret) lives in this device's storage
  useEffect(() => {
    let id = localStorage.getItem('p2p_my_permanent_id');
    let secret = localStorage.getItem('p2p_my_secret');
    if (!id || !secret) {
      ({ id, secret } = createIdentity());
    }
    secretRef.current = secret;
    setMyId(id);
    const storedPartner = localStorage.getItem('p2p_my_partner_id');
    partnerRef.current = storedPartner;
    setPartnerId(storedPartner);
    setIsReady(true);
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
    setMessages((prev) => {
      prev.forEach((m) => {
        if (m.videoUrl && m.videoUrl.startsWith('blob:')) URL.revokeObjectURL(m.videoUrl);
        if (m.imageUrl && m.imageUrl.startsWith('blob:')) URL.revokeObjectURL(m.imageUrl);
      });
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
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const addSystemMessage = useCallback((text: string) => {
    setMessages((prev) => [
      ...prev,
      { id: 'sys-' + Date.now() + Math.random().toString(36).slice(2, 6), sender: 'system', text, timestamp: Date.now() },
    ]);
  }, []);

  const stopLocalStream = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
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
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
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
  }, []);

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
        if (m.videoUrl && m.videoUrl.startsWith('blob:')) URL.revokeObjectURL(m.videoUrl);
        if (m.imageUrl && m.imageUrl.startsWith('blob:')) URL.revokeObjectURL(m.imageUrl);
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

  const reactToMessage = useCallback((msgId: string, emoji: string) => {
    const current = messagesRef.current.find((m) => m.id === msgId)?.reactions?.me;
    const next = current === emoji ? null : emoji; // tapping the same emoji again removes it
    setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, reactions: { ...m.reactions, me: next || undefined } } : m)));
    emitReliable('reaction', { msgId, emoji: next });
  }, []);

  const deleteForMe = useCallback((id: string) => {
    setMessages((prev) => {
      const m = prev.find((x) => x.id === id);
      if (m?.videoUrl && m.videoUrl.startsWith('blob:')) URL.revokeObjectURL(m.videoUrl);
      if (m?.imageUrl && m.imageUrl.startsWith('blob:')) URL.revokeObjectURL(m.imageUrl);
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
    [tombstone]
  );

  // Text/photo: fast P2P path. Two safety nets make sure the partner always gets it:
  //  - no "received" confirmation within 1.5 s => the direct channel is dead (it can look "open" while it is not): send it
  //    through the server right away;
  //  - no "seen" within 4 s => the server also keeps it until the partner has really seen it (they may have closed the chat).
  const sendChat = useCallback((dataMsg: any, message: ChatMessage) => {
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
  }, []);

  // Partner was offline: the video waits in cloud storage. Download it, keep it locally, then confirm "seen" (which deletes it from the cloud).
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
        const res = await fetch(msg.media.url);
        if (!res.ok || !res.body) throw new Error('http ' + res.status);
        const total = Number(res.headers.get('content-length')) || msg.media.size || 1;
        const reader = res.body.getReader();
        const parts: Blob[] = [];
        let received = 0;
        let lastUpdate = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(new Blob([value]));
          received += value.length;
          if (Date.now() - lastUpdate > 150) {
            lastUpdate = Date.now();
            updateMsg(msg.id, { progress: received / total });
          }
        }
        const url = URL.createObjectURL(new Blob(parts, { type: msg.media.mime || (msg.media.kind === 'image' ? 'image/jpeg' : 'video/mp4') }));
        updateMsg(
          msg.id,
          msg.media.kind === 'image'
            ? { imageUrl: url, transfer: undefined, progress: undefined, mediaKind: undefined }
            : { videoUrl: url, transfer: undefined, progress: undefined, mediaKind: undefined }
        );
        downloadingRef.current.delete(msg.id);
        noteUnseen(msg.id);
      } catch (e) {
        console.warn('video download failed', e);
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
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    if (!wantVideo) {
      try {
        const a = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        const blank = createBlankVideoTrack();
        if (blank) a.addTrack(blank);
        hasRealVideoRef.current = false;
        localStreamRef.current = a;
        setLocalStream(a);
        setIsVideoMuted(true);
        setIsAudioMuted(false);
        return a;
      } catch {
        setNotice('Microphone access was denied. Allow it in your browser settings.');
        return null;
      }
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: cameraConstraints(facing),
      });
      hasRealVideoRef.current = true;
      localStreamRef.current = stream;
      setLocalStream(stream);
      setIsVideoMuted(false);
      setIsAudioMuted(false);
      return stream;
    } catch (err) {
      console.warn('Camera unavailable, trying audio only:', err);
      const camReason = cameraErrorMessage(err);
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const blank = createBlankVideoTrack();
        if (blank) audioStream.addTrack(blank);
        hasRealVideoRef.current = false;
        localStreamRef.current = audioStream;
        setLocalStream(audioStream);
        setIsVideoMuted(true);
        setIsAudioMuted(false);
        setNotice(camReason + ' Continuing with audio only.');
        return audioStream;
      } catch (audioErr) {
        console.error('Mic also failed:', audioErr);
        setNotice('Camera and microphone access was denied. Allow them in your browser settings.');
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
        if (pc) {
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
          pc.addEventListener('iceconnectionstatechange', () => {
            const st = pc.iceConnectionState;
            if (activeMediaCallRef.current !== call) return;
            if (dropTimer) clearTimeout(dropTimer);
            dropTimer = null;
            if (st === 'failed' || st === 'closed') recover();
            else if (st === 'disconnected') {
              // Often heals by itself within a few seconds; only act if it does not.
              dropTimer = setTimeout(() => {
                if (activeMediaCallRef.current === call && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') recover();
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
      call.on('error', (e) => console.warn('Media call error:', e));
    },
    [resetCall, updateCallState]
  );

  // (Re)dial the media link to the partner. Used right after the partner accepted, when the partner's PeerJS signalling
  // was not reachable yet (peer-unavailable), and to bring a dropped link back during a call.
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
            if (partnerOnlineRef.current && !dataConnRef.current?.open) connectToPartner();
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
          incomingVideosRef.current[data.id] = { parts: [], buf: [], got: 0, total: data.total, mime: data.mime || 'video/mp4' };
          appendMessage({ id: data.id, sender: 'peer', timestamp: data.timestamp || Date.now(), transfer: 'receiving', progress: 0, replyTo: flipReply(data.replyTo) });
        } else if (data.type === 'vid-chunk') {
          const v = incomingVideosRef.current[data.id];
          if (!v) return;
          v.buf.push(data.data);
          v.got++;
          if (v.buf.length >= 16) {
            v.parts.push(new Blob(v.buf)); // move chunks out of JS memory into Blob storage
            v.buf = [];
          }
          if (v.got % 8 === 0) updateMsg(data.id, { progress: v.got / v.total });
        } else if (data.type === 'vid-end') {
          const v = incomingVideosRef.current[data.id];
          if (!v) return;
          delete incomingVideosRef.current[data.id];
          if (v.got !== v.total) {
            removeMsg(data.id);
            setNotice('A video transfer was interrupted.');
            return;
          }
          if (v.buf.length) v.parts.push(new Blob(v.buf));
          updateMsg(data.id, { videoUrl: URL.createObjectURL(new Blob(v.parts, { type: v.mime })), transfer: undefined, progress: undefined });
          noteUnseen(data.id);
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
        Object.keys(incomingVideosRef.current).forEach((id) => removeMsg(id));
        incomingVideosRef.current = {};
        // Partner still online → quietly re-establish the direct channel
        if (partnerOnlineRef.current) {
          if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = setTimeout(() => connectToPartner(), 2000);
        }
      });
      conn.on('error', (e) => console.warn('Data connection error:', e));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    const iAmInitiator = (peer.id as string) < target;
    if (iAmInitiator) dial();
    else setTimeout(dial, 2500);
  }, [setupDataConnection]);

  const initPeerJS = useCallback(
    async (currentMyId: string) => {
      if (peerRef.current) return peerRef.current;
      try {
        const { default: Peer } = await import('peerjs');
        // Signaling goes through the free public PeerJS Cloud (there is no server of our own any more); the media and the
        // data channel are still direct peer-to-peer.
        const peer = new Peer(currentMyId, { config: { iceServers: iceRef.current, iceCandidatePoolSize: 4 } });
        peerRef.current = peer;

        peer.on('open', () => {
          peerOpenRef.current = true;
          connectToPartner();
        });
        peer.on('connection', (conn) => setupDataConnection(conn));

        // Caller dials only AFTER the callee accepted, so the callee always has its camera ready.
        peer.on('call', async (incoming) => {
          if (incoming.peer !== partnerRef.current || !callAcceptedRef.current || callStateRef.current === 'idle') {
            incoming.close();
            return;
          }
          const stream = localStreamRef.current || (await initLocalStream(isFrontRef.current, callVideoRef.current));
          if ((callStateRef.current as CallState) === 'idle') {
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
          if (!peer.destroyed) peer.reconnect();
        });
        peer.on('error', (err: any) => {
          if (err?.type === 'unavailable-id') {
            // Old tab/session still holds this peer ID on the server — retry shortly.
            peerRef.current = null;
            peer.destroy();
            setTimeout(() => initPeerJS(currentMyId), 3000);
          } else if (err?.type === 'peer-unavailable') {
            // The partner's signalling connection is not up at this very moment (phone just woke up, network switch). This used
            // to be swallowed silently, so the call rang, was accepted, and then nothing happened. Dial again shortly.
            if (iAmCallerRef.current && callAcceptedRef.current && callStateRef.current !== 'idle') redialRef.current(1500);
          } else {
            console.warn('PeerJS notice:', err);
          }
        });
        return peer;
      } catch (e) {
        console.error('PeerJS init failed:', e);
        return null;
      }
    },
    [attachMediaCall, connectToPartner, initLocalStream, setupDataConnection]
  );

  // Notifications were removed. A device that subscribed to push earlier is unsubscribed so it does not keep a dead registration.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker
      .getRegistration()
      .then((reg) => reg?.pushManager?.getSubscription())
      .then((sub) => sub?.unsubscribe())
      .catch(() => {});
  }, []);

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

  // Ask for camera AND microphone together, once, with a single browser prompt, instead of one prompt per call.
  // Nothing is kept: the stream is stopped at once; the browser just remembers the answer for later calls.
  const primeMediaPermissions = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;
    const stateOf = async (name: string) => {
      try {
        return (await navigator.permissions.query({ name: name as PermissionName })).state;
      } catch {
        return 'unknown'; // e.g. Safari: just ask
      }
    };
    const [cam, mic] = await Promise.all([stateOf('camera'), stateOf('microphone')]);
    if (cam === 'granted' && mic === 'granted') return; // nothing left to ask
    if (cam === 'denied' && mic === 'denied') return; // blocked in the browser: asking again would do nothing
    const stop = (s: MediaStream) => s.getTracks().forEach((t) => t.stop());
    try {
      stop(await navigator.mediaDevices.getUserMedia({ audio: true, video: true }));
    } catch (e) {
      // Only when the device has no camera at all, ask for the microphone alone. If the person tapped "Block", never ask again.
      if ((e as DOMException)?.name === 'NotFoundError' || (e as DOMException)?.name === 'OverconstrainedError') {
        try {
          stop(await navigator.mediaDevices.getUserMedia({ audio: true }));
        } catch {
          /* no microphone either, or refused */
        }
      }
    }
  }, []);

  // 2. Socket + PeerJS lifecycle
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

    const onRegistered = ({ partnerId: serverPartner, isPartnerOnline: online, partnerLastSeen: seenAt, inCall }: any) => {
      // Registered: now it is safe to send everything that was typed while we were offline.
      registeredRef.current = true;
      const pending = outboxRef.current.splice(0);
      pending.forEach(([event, payload]) => socket.emit(event, payload));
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
      else if (callStateRef.current !== 'idle' && callStateRef.current !== 'incoming') {
        // Server also ends the call; this keeps the UI snappy.
      }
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
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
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
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, reactions: { ...m.reactions, peer: emoji || undefined } } : m))
      );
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

    // The PeerJS signalling link (needed to start a call or open the direct chat channel) drops whenever a phone sleeps or
    // switches network. Bring it back right away when the app returns, and keep checking while it is open.
    const keepPeerAlive = () => {
      const p = peerRef.current;
      if (!p) return;
      if (p.destroyed) {
        peerRef.current = null;
        peerOpenRef.current = false;
        if (!cancelled) initPeerJS(myId);
      } else if (p.disconnected) {
        try {
          p.reconnect();
        } catch {
          /* tried again on the next tick */
        }
      }
    };
    const peerWatch = setInterval(keepPeerAlive, 5000);

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        if (!socket.connected) socket.connect();
        keepPeerAlive();
        flushSeen();
      }
    };
    document.addEventListener('visibilitychange', onVisible);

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
      initPeerJS(myId);
    })();

    return () => {
      cancelled = true;
      clearInterval(peerWatch);
      document.removeEventListener('visibilitychange', onVisible);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('registered', onRegistered);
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
    initPeerJS,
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
      const dropRows = () => rows.forEach((m) => {
        if (m.videoUrl?.startsWith('blob:')) URL.revokeObjectURL(m.videoUrl);
        if (m.imageUrl?.startsWith('blob:')) URL.revokeObjectURL(m.imageUrl);
      });
      if (cancelled || storeOwnerRef.current !== owner) {
        dropRows();
        return;
      }
      if (clearGenRef.current !== gen) {
        // The chat was cleared while the saved history was still loading: it must stay cleared.
        dropRows();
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
        return [...rows.filter((m) => !have.has(m.id)), ...prev];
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
    const save = () => flushStoreRef.current();
    const onHide = () => document.visibilityState === 'hidden' && save();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', save);
    };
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
        setNotice('You cannot pair with your own code. Enter your partner\'s code.');
        return;
      }
      const socket = getSocket();
      if (!socket.connected) {
        setNotice('Connecting to the server. Please try again in a moment.');
        return;
      }
      // UI switches only when the server confirms (pair-success) — no more fake "paired" state.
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

  const startCall = useCallback(async (video: boolean = true) => {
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
    getSocket().emit('start-call', { video });
  }, [initLocalStream, updateCallState]);

  const acceptCall = useCallback(async () => {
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
    if (callStateRef.current === 'idle') return; // the caller gave up while the camera / link was being prepared
    callAcceptedRef.current = true;
    iAmCallerRef.current = false;
    updateCallState('connected'); // shows "Connecting…" until the caller's media arrives
    getSocket().emit('accept-call');
    armConnectTimeout();
  }, [initLocalStream, resetCall, updateCallState, armConnectTimeout]);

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

  const switchCamera = useCallback(async () => {
    const nextFacing = !isFrontRef.current;
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: cameraConstraints(nextFacing),
      });
      const newTrack = newStream.getVideoTracks()[0];
      const local = localStreamRef.current;
      if (local) {
        const old = local.getVideoTracks()[0];
        if (old) {
          old.stop();
          local.removeTrack(old);
        }
        local.addTrack(newTrack);
        setLocalStream(new MediaStream(local.getTracks()));
      }
      const pc = activeMediaCallRef.current?.peerConnection;
      const sender = pc?.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) await sender.replaceTrack(newTrack);
      hasRealVideoRef.current = true;
      setIsVideoMuted(false);
      isFrontRef.current = nextFacing;
      setIsFrontCamera(nextFacing);
    } catch (err) {
      console.error('Camera switch error:', err);
      setNotice('Could not switch the camera.');
    }
  }, []);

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
        const cam = await navigator.mediaDevices.getUserMedia({
          video: cameraConstraints(isFrontRef.current),
        });
        const track = cam.getVideoTracks()[0];
        const old = local.getVideoTracks()[0];
        if (old) {
          old.stop();
          local.removeTrack(old);
        }
        local.addTrack(track);
        setLocalStream(new MediaStream(local.getTracks()));
        const oldCall = activeMediaCallRef.current;
        const pc = oldCall?.peerConnection;
        const sender =
          pc?.getSenders().find((s) => s.track?.kind === 'video') ||
          pc?.getTransceivers().find((t) => t.receiver.track?.kind === 'video')?.sender;
        let sent = false;
        if (sender) {
          try {
            await sender.replaceTrack(track);
            sent = true;
          } catch (err) {
            console.warn('replaceTrack failed', err);
          }
        }
        // No video sender to swap into (rare): start a fresh media call that already carries the camera.
        // The old call is closed only after the new one is streaming, so the other side never sees a drop.
        if (!sent && oldCall && peerRef.current && partnerRef.current) {
          const fresh = peerRef.current.call(partnerRef.current, local);
          attachMediaCall(fresh);
          fresh.on('stream', () => oldCall.close());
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
  }, [isAudioMuted, sendToPartner, attachMediaCall]);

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
  const uploadPhotoToCloud = useCallback(async (msg: ChatMessage) => {
    const socket = getSocket();
    try {
      const blob = await (await fetch(msg.imageUrl as string)).blob();
      const mime = blob.type || 'image/jpeg';
      const info: any = await new Promise((resolve) =>
        socket.timeout(10000).emit('media-upload-url', { kind: 'image', mime, size: blob.size }, (err: any, res: any) => resolve(err ? { error: 'timeout' } : res))
      );
      if (info.error === 'disabled') {
        emitReliable('chat-message', { message: msg });
        return;
      }
      if (info.error) throw new Error(info.error);
      await uploadWithProgress(info.url, blob, () => {}, mime);
      emitReliable('chat-message', { message: { id: msg.id, timestamp: msg.timestamp, replyTo: msg.replyTo, media: { key: info.key, kind: 'image', mime, size: blob.size } } });
    } catch (e) {
      // Cloud storage unreachable (e.g. CORS not set on the bucket). Photos are already small, so send this one through the
      // database relay instead: it is stored there until the partner has seen it, exactly like a text message.
      console.warn('photo upload to cloud failed, using the database relay', e);
      emitReliable('chat-message', { message: msg });
    }
  }, []);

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
      if (conn && conn.open && partnerOnlineRef.current) {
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
    async (file: File) => {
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
      appendMessage({ id, sender: 'me', videoUrl: URL.createObjectURL(file), timestamp, transfer: 'sending', progress: 0, replyTo });

      const finish = () => updateMsg(id, { transfer: undefined, progress: undefined });
      const fail = (msg: string) => {
        removeMsg(id);
        setNotice(msg);
        return false;
      };

      // 1) Peer-to-peer
      const conn = dataConnRef.current;
      if (conn && conn.open && partnerOnlineRef.current && file.size <= P2P_MAX_BYTES) {
        try {
          const total = Math.ceil(file.size / VIDEO_CHUNK);
          conn.send({ type: 'vid-start', id, mime: file.type || 'video/mp4', total, timestamp, replyTo });
          for (let i = 0; i < total; i++) {
            if (!conn.open) throw new Error('closed');
            const buf = await file.slice(i * VIDEO_CHUNK, (i + 1) * VIDEO_CHUNK).arrayBuffer();
            // back-pressure so we never queue the whole file in memory
            const dc = (conn as any).dataChannel as RTCDataChannel | undefined;
            while (conn.open && (((conn as any).bufferSize || 0) > 160 || (dc && dc.bufferedAmount > 4 * 1024 * 1024))) {
              await new Promise((r) => setTimeout(r, 40));
            }
            conn.send({ type: 'vid-chunk', id, i, data: buf });
            if (i % 4 === 0) updateMsg(id, { progress: (i + 1) / total });
          }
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
        socket.timeout(10000).emit('media-upload-url', { kind: 'video', mime: file.type || 'video/mp4', size: file.size }, (err: any, res: any) =>
          resolve(err ? { error: 'timeout' } : res)
        )
      );
      if (info.error === 'disabled') return fail('Your partner is offline and cloud storage is not configured yet.');
      if (info.error === 'limit') return fail(`You can have at most ${MAX_UNSEEN_VIDEOS} unseen videos. Wait until your partner watches some.`);
      if (info.error) return fail('Could not start the upload. Please try again.');
      try {
        await uploadWithProgress(info.url, file, (p) => updateMsg(id, { progress: p }));
      } catch {
        return fail('Video upload failed. Check your connection and try again.');
      }
      emitReliable('chat-message', { message: { id, timestamp, replyTo, media: { key: info.key, kind: 'video', mime: file.type || 'video/mp4', size: file.size } } });
      finish();
      setNotice('Video uploaded. Your partner will get it as soon as they open the app.');
      return true;
    },
    [appendMessage, updateMsg, removeMsg, takeReply]
  );

  // Save a photo/video to the device. If it is the partner's media, they get told (like Snapchat).
  const saveMedia = useCallback(
    (msg: ChatMessage) => {
      const url = msg.imageUrl || msg.videoUrl;
      if (!url) return;
      const kind = msg.videoUrl ? 'video' : 'photo';
      const a = document.createElement('a');
      a.href = url;
      a.download = `p2p-duo-${Date.now()}.${kind === 'video' ? 'mp4' : 'jpg'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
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

  // While a call is on: keep the screen awake, show it in the OS media controls (hang up from the lock screen),
  // and bring the camera back if the browser stopped it while the app was in the background.
  useEffect(() => {
    if (callState !== 'connected' && callState !== 'calling') return;
    let lock: any = null;
    const acquire = async () => {
      try {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') lock = await (navigator as any).wakeLock.request('screen');
      } catch {
        /* not supported or denied: the call still works */
      }
    };
    acquire();

    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      acquire();
      const track = localStreamRef.current?.getVideoTracks()[0];
      if (hasRealVideoRef.current && track && track.readyState === 'ended') {
        hasRealVideoRef.current = false;
        toggleVideo(); // re-acquires the camera and swaps it into the live call
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    try {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: 'Ongoing call' });
        navigator.mediaSession.setActionHandler('hangup' as any, () => endCall());
      }
    } catch {
      /* optional */
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      try {
        lock?.release();
      } catch {
        /* ignore */
      }
      try {
        if ('mediaSession' in navigator) {
          navigator.mediaSession.setActionHandler('hangup' as any, null);
          navigator.mediaSession.metadata = null;
        }
      } catch {
        /* ignore */
      }
    };
  }, [callState, toggleVideo, endCall]);

  const reportScreenshot = useCallback(() => {
    if (!partnerRef.current) return;
    sendToPartner({ type: 'screenshot-attempt' }, 'screenshot-attempt', {});
    addSystemMessage('📸 Screenshot attempt — your partner was notified');
  }, [sendToPartner, addSystemMessage]);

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

// A small PeerJS-compatible peer on top of react-native-webrtc: the same ids, the same public PeerServer signalling and the
// same Peer / DataConnection / MediaConnection surface the web app's hook uses, so the call and chat logic ports 1:1.
//
// Differences from the browser PeerJS client (both phones run this app, so they only need to agree with each other):
//  - data channel messages are JSON strings; binary chunks travel as one binary frame (see frame.ts)
//  - a call always negotiates an audio AND a video m-line (a transceiver without a track when there is no camera), so the
//    camera can be switched on mid-call with replaceTrack (the web app used a black canvas track for that)
import { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, MediaStream, type MediaStreamTrack } from 'react-native-webrtc';
import { Emitter, SignalSocket, type SignalMessage } from './signal';
import { encodeFrame, decodeFrame, type Frame } from './frame';

/** libwebrtc announces max-message-size = 256 KiB; anything bigger closes the data channel. */
const MAX_MESSAGE_BYTES = 256 * 1024;

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export type IceServer = { urls: string | string[]; username?: string; credential?: string };

export interface PeerOptions {
  config?: { iceServers?: IceServer[]; iceCandidatePoolSize?: number };
}

export interface PeerError extends Error {
  type: string;
}

const randomToken = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

function peerError(type: string, message: string): PeerError {
  const e = new Error(message) as PeerError;
  e.type = type;
  return e;
}

abstract class BaseConnection extends Emitter {
  abstract readonly type: 'data' | 'media';
  open = false;
  readonly peer: string;
  readonly connectionId: string;
  peerConnection: RTCPeerConnection | null = null;
  protected initiator: boolean;
  protected pending: any[] = []; // remote ICE candidates that arrived before the remote description was set
  protected remoteSet = false;
  protected closed = false;

  constructor(
    protected owner: Peer,
    peerId: string,
    connectionId: string,
    initiator: boolean
  ) {
    super();
    this.peer = peerId;
    this.connectionId = connectionId;
    this.initiator = initiator;
  }

  protected makePc(): RTCPeerConnection {
    const pc = new RTCPeerConnection(this.owner.rtcConfig as any);
    this.peerConnection = pc;
    (pc as any).onicecandidate = (ev: any) => {
      const c = ev && ev.candidate;
      if (!c) return;
      this.owner._send({
        type: 'CANDIDATE',
        dst: this.peer,
        payload: { candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex }, type: this.type, connectionId: this.connectionId },
      });
    };
    (pc as any).oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      // Like PeerJS: a definitive failure closes the connection (the hook's watchdog gives "disconnected" 7 s to heal first).
      if (st === 'failed' || st === 'closed') this.close();
      this.emit('iceStateChanged', st);
    };
    return pc;
  }

  /** Signalling from the remote side (ANSWER / CANDIDATE). */
  async handleMessage(m: SignalMessage) {
    const pc = this.peerConnection;
    if (this.closed) return;
    if (!pc) {
      // An incoming call that has not been answered yet: keep its ICE candidates until answer() has set the offer.
      if (m.type === 'CANDIDATE' && m.payload?.candidate) this.pending.push(m.payload.candidate);
      return;
    }
    try {
      if (m.type === 'ANSWER' && m.payload?.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(m.payload.sdp));
        this.remoteSet = true;
        await this.flushCandidates();
      } else if (m.type === 'CANDIDATE' && m.payload?.candidate) {
        if (!this.remoteSet) this.pending.push(m.payload.candidate);
        else await pc.addIceCandidate(new RTCIceCandidate(m.payload.candidate));
      }
    } catch (e) {
      if (this.closed) return;
      console.warn(`[rtc] ${m.type} failed`, e);
      this.emit('error', e);
    }
  }

  protected async flushCandidates() {
    const pc = this.peerConnection;
    if (!pc) return;
    const list = this.pending.splice(0);
    for (const c of list) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(c));
      } catch (e) {
        console.warn('[rtc] addIceCandidate failed', e);
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.owner._removeConnection(this);
    const pc = this.peerConnection;
    this.peerConnection = null;
    if (pc) {
      try {
        (pc as any).onicecandidate = null;
        (pc as any).oniceconnectionstatechange = null;
        (pc as any).ontrack = null;
        (pc as any).ondatachannel = null;
        pc.close();
      } catch {
        /* ignore */
      }
    }
    this.emit('close');
  }
}

export class DataConnection extends BaseConnection {
  readonly type = 'data' as const;
  readonly label: string;
  readonly reliable: boolean;
  private channel: any = null;

  constructor(owner: Peer, peerId: string, connectionId: string, initiator: boolean, label: string, reliable: boolean) {
    super(owner, peerId, connectionId, initiator);
    this.label = label;
    this.reliable = reliable;
  }

  /** Bytes queued in the data channel, for back-pressure. */
  get bufferedAmount(): number {
    return (this.channel && this.channel.bufferedAmount) || 0;
  }

  get bufferSize(): number {
    return this.bufferedAmount;
  }

  /** Send a JSON-able object, optionally with one binary payload (`data` is sent as raw bytes, not JSON). */
  send(obj: Frame & { data?: ArrayBuffer | ArrayBufferView }) {
    const ch = this.channel;
    if (!ch || !this.open) throw new Error('Connection is not open');
    const { data, ...rest } = obj as any;
    let payload: string | ArrayBuffer;
    if (data instanceof ArrayBuffer) payload = encodeFrame(rest, data);
    else if (ArrayBuffer.isView(data)) payload = encodeFrame(rest, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
    else if (data === undefined) payload = JSON.stringify(rest);
    else throw new TypeError('data must be an ArrayBuffer');
    // WebRTC closes the whole channel when one message is bigger than the SCTP limit (256 KiB). Fail loudly instead, so the
    // caller can fall back to the server.
    const size = typeof payload === 'string' ? (payload.length * 3 <= MAX_MESSAGE_BYTES ? payload.length * 3 : utf8Length(payload)) : payload.byteLength;
    if (size > MAX_MESSAGE_BYTES) throw new RangeError('Message is too large for the data channel');
    ch.send(payload as any);
  }

  _initiate() {
    const pc = this.makePc();
    const ch = (pc as any).createDataChannel(this.label, { ordered: this.reliable });
    this.attachChannel(ch);
    (async () => {
      try {
        const offer = await pc.createOffer({});
        await pc.setLocalDescription(offer);
        this.owner._send({
          type: 'OFFER',
          dst: this.peer,
          payload: {
            sdp: { type: offer.type, sdp: offer.sdp },
            type: 'data',
            connectionId: this.connectionId,
            label: this.label,
            reliable: this.reliable,
            serialization: 'json',
            browser: 'ReactNative',
          },
        });
      } catch (e) {
        if (this.closed) return;
        console.warn('[rtc] data offer failed', e);
        this.emit('error', e);
        this.close();
      }
    })();
  }

  async _answer(offerSdp: any) {
    const pc = this.makePc();
    (pc as any).ondatachannel = (ev: any) => this.attachChannel(ev.channel);
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offerSdp));
      this.remoteSet = true;
      await this.flushCandidates();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.owner._send({
        type: 'ANSWER',
        dst: this.peer,
        payload: { sdp: { type: answer.type, sdp: answer.sdp }, type: 'data', connectionId: this.connectionId, browser: 'ReactNative' },
      });
    } catch (e) {
      if (this.closed) return;
      console.warn('[rtc] data answer failed', e);
      this.emit('error', e);
      this.close();
    }
  }

  private attachChannel(ch: any) {
    this.channel = ch;
    try {
      ch.binaryType = 'arraybuffer';
    } catch {
      /* default */
    }
    ch.onopen = () => {
      if (this.closed || this.open) return; // react-native-webrtc also fires a synthetic open on a channel the other side created
      this.open = true;
      this.emit('open');
    };
    ch.onmessage = (ev: any) => {
      if (this.closed) return;
      const data = ev && ev.data;
      try {
        if (typeof data === 'string') this.emit('data', JSON.parse(data));
        else if (data) this.emit('data', decodeFrame(data));
      } catch (e) {
        console.warn('[rtc] bad data frame', e);
      }
    };
    ch.onclose = () => this.close();
    ch.onerror = (e: any) => this.emit('error', e);
    if (ch.readyState === 'open') {
      this.open = true;
      this.emit('open');
    }
  }

  close() {
    const ch = this.channel;
    this.channel = null;
    if (ch) {
      try {
        ch.onopen = null;
        ch.onmessage = null;
        ch.onclose = null;
        ch.onerror = null;
        ch.close();
      } catch {
        /* ignore */
      }
    }
    super.close();
  }
}

export class MediaConnection extends BaseConnection {
  readonly type = 'media' as const;
  localStream: MediaStream | null = null;
  remoteStream: MediaStream | null = null;
  private offerSdp: any = null;
  private answered = false;

  _initiate(stream: MediaStream) {
    this.localStream = stream;
    const pc = this.makePc();
    this.listenTracks(pc);
    this.addLocal(pc, stream);
    (async () => {
      try {
        const offer = await pc.createOffer({});
        await pc.setLocalDescription(offer);
        this.owner._send({
          type: 'OFFER',
          dst: this.peer,
          payload: { sdp: { type: offer.type, sdp: offer.sdp }, type: 'media', connectionId: this.connectionId, browser: 'ReactNative' },
        });
      } catch (e) {
        if (this.closed) return;
        console.warn('[rtc] media offer failed', e);
        this.emit('error', e);
        this.close();
      }
    })();
  }

  _setOffer(offerSdp: any) {
    this.offerSdp = offerSdp;
  }

  /** Callee: accept the call with this local stream (may have no video track; a video line is still negotiated). */
  answer(stream?: MediaStream) {
    if (this.answered || this.closed) return;
    this.answered = true;
    const local = stream || new MediaStream();
    this.localStream = local;
    const pc = this.makePc();
    this.listenTracks(pc);
    (async () => {
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(this.offerSdp));
        this.remoteSet = true;
        // The offer created one transceiver per m-line. Attach our tracks to those (addTrack reuses them); a line we have no
        // track for is answered sendrecv so a camera switched on later (replaceTrack) streams without renegotiation.
        for (const kind of ['audio', 'video'] as const) {
          const track = local.getTracks().find((t: MediaStreamTrack) => t.kind === kind);
          if (track) pc.addTrack(track, local);
          else {
            const t = pc.getTransceivers().find((x) => x.receiver?.track?.kind === kind && !x.sender.track);
            if (t) t.direction = 'sendrecv';
          }
        }
        await this.flushCandidates();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.owner._send({
          type: 'ANSWER',
          dst: this.peer,
          payload: { sdp: { type: answer.type, sdp: answer.sdp }, type: 'media', connectionId: this.connectionId, browser: 'ReactNative' },
        });
      } catch (e) {
        if (this.closed) return;
        console.warn('[rtc] media answer failed', e);
        this.emit('error', e);
        this.close();
      }
    })();
  }

  private addLocal(pc: RTCPeerConnection, stream: MediaStream) {
    for (const kind of ['audio', 'video'] as const) {
      const track = stream.getTracks().find((t: MediaStreamTrack) => t.kind === kind);
      if (track) pc.addTrack(track, stream);
      else (pc as any).addTransceiver(kind, { direction: 'sendrecv', streams: [stream] });
    }
  }

  private listenTracks(pc: RTCPeerConnection) {
    (pc as any).ontrack = (ev: any) => {
      if (this.closed) return;
      const s: MediaStream | undefined = ev && ev.streams && ev.streams[0];
      const track: MediaStreamTrack | undefined = ev && ev.track;
      if (s) {
        if (this.remoteStream && this.remoteStream.id === s.id) return; // second track of the same stream
        this.remoteStream = s;
        this.open = true;
        this.emit('stream', s);
      } else if (track) {
        // No stream id from the other side: collect the tracks into one stream of our own.
        const tracks = this.remoteStream ? [...this.remoteStream.getTracks(), track] : [track];
        this.remoteStream = new MediaStream(tracks as any);
        this.open = true;
        this.emit('stream', this.remoteStream);
      }
    };
  }

  close() {
    this.remoteStream = null;
    super.close();
  }
}

export class Peer extends Emitter {
  readonly id: string;
  open = false;
  disconnected = false;
  destroyed = false;
  rtcConfig: { iceServers: IceServer[]; iceCandidatePoolSize?: number };
  private socket = new SignalSocket();
  private token = randomToken();
  private connections = new Map<string, BaseConnection>();
  private lost = new Map<string, SignalMessage[]>(); // ANSWER/CANDIDATE that arrived before their connection exists
  private closedIds = new Set<string>(); // connections that were closed here (their late messages are dropped)

  constructor(id: string, options: PeerOptions = {}) {
    super();
    this.id = id;
    this.rtcConfig = { iceServers: options.config?.iceServers || [], iceCandidatePoolSize: options.config?.iceCandidatePoolSize };
    this.socket.alive = (id: string) => this.connections.has(id);
    this.socket.on('message', (m: SignalMessage) => this.handleMessage(m));
    this.socket.on('disconnected', () => {
      if (this.destroyed) return;
      this.open = false;
      this.disconnected = true;
      this.emit('disconnected', this.id);
    });
    this.socket.on('error', (e: any) => this.emit('error', peerError('socket-error', String(e?.message || e))));
    this.socket.start(id, this.token);
  }

  /** Open a direct data channel to another peer (initiator side). */
  connect(peerId: string, options: { reliable?: boolean; label?: string } = {}): DataConnection {
    if (this.disconnected || this.destroyed) throw new Error('Peer is not connected to the signalling server');
    const connectionId = `dc_${randomToken()}`;
    const dc = new DataConnection(this, peerId, connectionId, true, options.label || connectionId, options.reliable !== false);
    this.connections.set(connectionId, dc);
    dc._initiate();
    return dc;
  }

  /** Call another peer with this local stream (initiator side). */
  call(peerId: string, stream: MediaStream): MediaConnection {
    if (this.disconnected || this.destroyed) throw new Error('Peer is not connected to the signalling server');
    const connectionId = `mc_${randomToken()}`;
    const mc = new MediaConnection(this, peerId, connectionId, true);
    this.connections.set(connectionId, mc);
    mc._initiate(stream);
    return mc;
  }

  reconnect() {
    if (this.destroyed) throw new Error('This peer cannot reconnect because it was destroyed');
    if (!this.disconnected) return;
    this.disconnected = false;
    this.socket.start(this.id, this.token);
  }

  /** Close the signalling link but keep existing connections (PeerJS semantics). */
  disconnect() {
    if (this.disconnected) return;
    this.disconnected = true;
    this.open = false;
    this.socket.close();
    this.emit('disconnected', this.id);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const c of Array.from(this.connections.values())) c.close();
    this.connections.clear();
    this.disconnect();
    this.emit('close');
    this.removeAllListeners();
  }

  _send(m: SignalMessage) {
    this.socket.send(m);
  }

  _removeConnection(c: BaseConnection) {
    if (this.connections.get(c.connectionId) === c) this.connections.delete(c.connectionId);
    this.lost.delete(c.connectionId);
    this.closedIds.add(c.connectionId);
    if (this.closedIds.size > 200) this.closedIds.delete(this.closedIds.values().next().value as string);
  }

  private handleMessage(m: SignalMessage) {
    const { type, src, payload } = m;
    switch (type) {
      case 'OPEN':
        this.open = true;
        this.disconnected = false;
        this.emit('open', this.id);
        return;
      case 'ERROR':
        this.emit('error', peerError('server-error', payload?.msg || 'server error'));
        return;
      case 'ID-TAKEN':
        this.emit('error', peerError('unavailable-id', `ID "${this.id}" is taken`));
        return;
      case 'INVALID-KEY':
        this.emit('error', peerError('invalid-key', 'invalid key'));
        return;
      case 'LEAVE':
        if (src) this.cleanupPeer(src);
        return;
      case 'EXPIRE':
        this.emit('error', peerError('peer-unavailable', `Could not connect to peer ${src}`));
        return;
      case 'OFFER': {
        const connectionId = payload?.connectionId;
        if (!src || !connectionId || !payload?.sdp) return;
        if (this.connections.has(connectionId)) return; // duplicate offer
        if (payload.type === 'media') {
          const mc = new MediaConnection(this, src, connectionId, false);
          mc._setOffer(payload.sdp);
          this.connections.set(connectionId, mc);
          this.emit('call', mc);
        } else if (payload.type === 'data') {
          const dc = new DataConnection(this, src, connectionId, false, payload.label || connectionId, payload.reliable !== false);
          this.connections.set(connectionId, dc);
          this.emit('connection', dc);
          dc._answer(payload.sdp);
        } else return;
        const queued = this.lost.get(connectionId);
        if (queued) {
          this.lost.delete(connectionId);
          const c = this.connections.get(connectionId);
          queued.forEach((q) => c?.handleMessage(q));
        }
        return;
      }
      case 'ANSWER':
      case 'CANDIDATE': {
        const connectionId = payload?.connectionId;
        if (!connectionId) return;
        const c = this.connections.get(connectionId);
        if (c) c.handleMessage(m);
        else if (!this.closedIds.has(connectionId)) {
          const list = this.lost.get(connectionId) || [];
          list.push(m);
          this.lost.set(connectionId, list);
        }
        return;
      }
      default:
        return;
    }
  }

  private cleanupPeer(peerId: string) {
    for (const c of Array.from(this.connections.values())) if (c.peer === peerId) c.close();
  }
}

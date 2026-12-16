// Shared prop contracts between the UI pieces (so they can be built independently and still fit together).
import type { ChatMessage, LocalFile } from '../types';

export interface ChatSheetProps {
  isOpen: boolean;
  onClose: () => void;
  messages: ChatMessage[];
  onSendMessage: (text: string) => void;
  /** base64 data URL: `data:image/jpeg;base64,...` (longest side ≤ 1280 px, JPEG quality 0.75) */
  onSendPhoto?: (base64DataUrl: string) => void;
  /** false = stop sending the remaining files (limit reached or failed) */
  onSendVideo?: (file: LocalFile) => Promise<boolean> | boolean | void;
  onSaveMedia?: (msg: ChatMessage) => void;
  onClearChat?: () => void;
  /** closing only hides the sheet (state is kept) */
  keepOnClose?: boolean;
  onNotice?: (msg: string) => void;
  replyTarget?: ChatMessage | null;
  onReply?: (msg: ChatMessage) => void;
  onCancelReply?: () => void;
  onReact?: (msgId: string, emoji: string) => void;
  onDeleteForMe?: (id: string) => void;
  onDeleteForEveryone?: (id: string) => void;
  partnerOnline?: boolean;
  connected?: boolean;
  partnerName?: string;
  /** 'sheet' = bottom sheet over the call screen (68% height, always dark); 'inline' = fills the chat screen */
  variant?: 'sheet' | 'inline';
}

export interface CameraCaptureProps {
  /** Called with the captured photo (JPEG) or video (MP4) file when the person presses Send. The parent closes the camera. */
  onCapture: (file: LocalFile) => void;
  onClose: () => void;
}

export interface VideoPlayerProps {
  stream: import('react-native-webrtc').MediaStream | null;
  isMuted?: boolean;
  isVideoDisabled?: boolean;
  isMirrored?: boolean;
  userName?: string;
  isSelf?: boolean;
  compact?: boolean;
  fit?: 'cover' | 'contain';
  style?: import('react-native').StyleProp<import('react-native').ViewStyle>;
}

export interface CallControlsProps {
  isAudioMuted: boolean;
  isVideoMuted: boolean;
  onToggleAudio: () => void;
  onToggleVideo: () => void;
  onSwitchCamera: () => void;
  onEndCall: () => void;
  onToggleChat: () => void;
  isChatOpen: boolean;
  unreadCount?: number;
}

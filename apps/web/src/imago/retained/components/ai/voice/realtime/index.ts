/**
 * The audio-native voice UI — now the only voice UI. The legacy `../`
 * components that drove the STT -> text -> TTS loop are gone; this directory
 * kept its name because the distinction it marked is settled, not because a
 * second era still exists.
 */
export { VoiceNavTrigger, type VoiceNavTriggerProps } from './VoiceNavTrigger';
export { VoiceCallBar, type VoiceCallBarProps } from '@/components/ai/voice/realtime/VoiceCallBar';
export {
  VoiceCallBarForConversation,
  type VoiceCallBarForConversationProps,
} from '@/components/ai/voice/realtime/VoiceCallBarForConversation';
export { VoiceSessionBridge } from './VoiceSessionBridge';

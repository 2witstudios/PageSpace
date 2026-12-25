/**
 * The audio-native voice UI — now the only voice UI. The legacy `../`
 * components that drove the STT -> text -> TTS loop are gone; this directory
 * kept its name because the distinction it marked is settled, not because a
 * second era still exists.
 */
export { VoiceCallBar, type VoiceCallBarProps } from '@/components/ai/voice/realtime/VoiceCallBar';
export { VoiceSessionBridge } from './VoiceSessionBridge';

// Audio module re-exports.
// Separated from the main barrel so that importing `@dtx/common` for DTXFile /
// SimFile / notation utilities does not evaluate browser-only audio modules.
// Import from `@dtx/common/audio` only on routes that actually need audio.
export { PreviewAudioEngine, type AudioEngineLoadParams } from './audio/previewAudioEngine';

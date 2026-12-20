/**
 * Persisted domain model shared by the editor, rendering engines, library and backups.
 *
 * Times are seconds unless a field says otherwise. Geometry is expressed in
 * canvas-relative units where possible so project state stays independent of the
 * current preview, device pixel ratio and export resolution. The `version` field
 * makes the persisted schema explicit without embedding migrations into media or
 * track item references.
 */
import type { Makeup } from './lib/magicMirror/magicMirror';

export type Aspect = '9:16' | '16:9' | '1:1' | '4:5' | '3:4' | '4:3' | '21:9';

export const ASPECTS: { id: Aspect; hint: string; w: number; h: number }[] = [
  { id: '9:16', hint: 'TikTok · Reels · Shorts', w: 9, h: 16 },
  { id: '16:9', hint: 'YouTube', w: 16, h: 9 },
  { id: '1:1', hint: 'Square', w: 1, h: 1 },
  { id: '4:5', hint: 'Instagram feed', w: 4, h: 5 },
  { id: '3:4', hint: 'Portrait', w: 3, h: 4 },
  { id: '4:3', hint: 'Classic', w: 4, h: 3 },
  { id: '21:9', hint: 'Cinematic', w: 21, h: 9 },
];

export type MediaKind = 'video' | 'image' | 'audio';

export interface MediaAsset {
  id: string;
  name: string;
  kind: MediaKind;
  mime: string;
  size: number;
  /** seconds; 0 for images */
  duration: number;
  /** display dimensions (rotation metadata applied) */
  width: number;
  height: number;
  hasAudio: boolean;
  /** whether WebCodecs (through Mediabunny) can decode the tracks */
  canDecodeVideo: boolean;
  canDecodeAudio: boolean;
  createdAt: number;
}

export interface Transform {
  /** offset of the item center from the canvas center, as a fraction of canvas width */
  x: number;
  /** offset of the item center from the canvas center, as a fraction of canvas height */
  y: number;
  scale: number;
  /** degrees, clockwise */
  rotation: number;
}

export interface Adjust {
  brightness: number;
  contrast: number;
  saturation: number;
  exposure: number;
  temperature: number;
  tint: number;
  highlights: number;
  shadows: number;
  fade: number;
  vignette: number;
  grain: number;
  sharpen: number;
}

export interface Keyframe {
  /** seconds relative to the item start */
  t: number;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
}

export type AnimType =
  | 'none'
  | 'fade'
  | 'zoomIn'
  | 'zoomOut'
  | 'slideUp'
  | 'slideDown'
  | 'slideLeft'
  | 'slideRight'
  | 'pop'
  | 'spin'
  | 'typewriter';

export interface Anim {
  type: AnimType;
  duration: number;
}

export type Motion = 'none' | 'zoomIn' | 'zoomOut' | 'panLeft' | 'panRight' | 'panUp' | 'panDown';
export type BlendMode = 'normal' | 'screen' | 'multiply' | 'add';
export type MaskShape = 'none' | 'circle' | 'rounded';
export type BackgroundRemovalMode = 'off' | 'color' | 'subject';

export const WATERMARK_POSITIONS = [
  'top-left',
  'top-center',
  'top-right',
  'center-left',
  'center',
  'center-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
] as const;

export type WatermarkPosition = (typeof WATERMARK_POSITIONS)[number];

export interface Watermark {
  /** Persisted image asset, supplied by the creator rather than by Reelly?. */
  mediaId: string;
  enabled: boolean;
  position: WatermarkPosition;
  /** Maximum fraction of each output dimension occupied by the image. */
  size: number;
  opacity: number;
}

export const WATERMARK_DEFAULTS = {
  enabled: true,
  position: 'bottom-right',
  size: 0.18,
  opacity: 0.85,
} satisfies Omit<Watermark, 'mediaId'>;

export const WATERMARK_SIZE_MIN = 0.06;
export const WATERMARK_SIZE_MAX = 0.4;
export const WATERMARK_OPACITY_MIN = 0.1;

export interface BackgroundRemoval {
  mode: BackgroundRemovalMode;
  color: string;
  similarity: number;
  smoothness: number;
  /** Softness around the automatic subject matte, 0..0.49. */
  feather: number;
}

export interface Crop {
  /** fractions of the source cut away from each side */
  l: number;
  t: number;
  r: number;
  b: number;
}

export interface Visual {
  transform: Transform;
  opacity: number;
  flipH: boolean;
  flipV: boolean;
  fit: 'fit' | 'fill';
  crop: Crop;
  filter: string;
  filterAmount: number;
  adjust: Adjust;
  animIn: Anim;
  animOut: Anim;
  motion: Motion;
  keyframes: Keyframe[];
  blend: BlendMode;
  mask: { shape: MaskShape; radius: number; feather: number };
  /** Optional for projects saved before background removal gained automatic cutouts. */
  backgroundRemoval?: BackgroundRemoval;
  /** Legacy color-key field retained for older projects and backups. */
  chroma: { enabled: boolean; color: string; similarity: number; smoothness: number };
}

export interface AudioProps {
  /** 0..2, 1 = 100% */
  volume: number;
  muted: boolean;
  fadeIn: number;
  fadeOut: number;
}

export type TransitionType =
  | 'none'
  | 'fade'
  | 'black'
  | 'white'
  | 'slideLeft'
  | 'slideRight'
  | 'slideUp'
  | 'slideDown'
  | 'wipeLeft'
  | 'wipeRight'
  | 'wipeUp'
  | 'wipeDown'
  | 'zoomIn'
  | 'zoomOut'
  | 'spin'
  | 'circle'
  | 'blur';

export interface Transition {
  type: TransitionType;
  duration: number;
}

interface ItemCommon {
  id: string;
  /** timeline start in seconds (main-track items are laid out automatically) */
  start: number;
  /** timeline duration in seconds */
  duration: number;
  lane: number;
}

export interface VideoItem extends ItemCommon, Visual, AudioProps {
  type: 'video';
  mediaId: string;
  makeup?: Makeup;
  /** source in-point in seconds */
  in: number;
  speed: number;
  /** transition from the previous main-track item into this one */
  transition?: Transition;
}

export interface ImageItem extends ItemCommon, Visual {
  type: 'image';
  mediaId: string;
  makeup?: Makeup;
  transition?: Transition;
}

export interface ColorItem extends ItemCommon, Visual {
  type: 'color';
  color: string;
  transition?: Transition;
}

export interface Word {
  text: string;
  /** seconds relative to the item start */
  start: number;
  end: number;
}

export interface TextStyle {
  font: string;
  weight: number;
  italic: boolean;
  /** font size as a fraction of min(canvasW, canvasH) */
  size: number;
  color: string;
  align: 'left' | 'center' | 'right';
  stroke: string;
  /** fraction of the font size; 0 disables the outline */
  strokeWidth: number;
  bg: string;
  /** 0 disables the background box */
  bgOpacity: number;
  /** fraction of the font size */
  bgRadius: number;
  shadow: string;
  /** 0 disables the shadow; fraction of the font size */
  shadowBlur: number;
  uppercase: boolean;
  /** fraction of the font size */
  letterSpacing: number;
  lineHeight: number;
  /** wrap width as a fraction of canvas width */
  maxWidth: number;
  highlight: string;
  highlightOn: boolean;
}

export interface TextItem extends ItemCommon, Visual {
  type: 'text';
  text: string;
  style: TextStyle;
  caption?: boolean;
  words?: Word[];
}

export interface AudioItem extends ItemCommon, AudioProps {
  type: 'audio';
  mediaId: string;
  in: number;
  speed: number;
  role: 'music' | 'voice' | 'sfx' | 'extracted';
  name: string;
}

export type MainItem = VideoItem | ImageItem | ColorItem;
export type OverlayItem = VideoItem | ImageItem | ColorItem;
export type VisualItem = VideoItem | ImageItem | ColorItem | TextItem;
export type Item = VideoItem | ImageItem | ColorItem | TextItem | AudioItem;
export type TrackKind = 'main' | 'overlays' | 'texts' | 'audios';

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Missing on projects saved before library folders supported projects. */
  folderId?: string | null;
  version: 1;
  aspect: Aspect;
  fps: number;
  background: { mode: 'blur' | 'color'; color: string; blur: number };
  /** Optional creator-owned branding composited above the project tracks. */
  watermark?: Watermark;
  main: MainItem[];
  overlays: OverlayItem[];
  texts: TextItem[];
  audios: AudioItem[];
}

/** Narrows any timeline item to the union that participates in visual compositing. */
export function isVisual(item: Item): item is VisualItem {
  return item.type !== 'audio';
}

/**
 * Narrows a timeline item to the kinds whose `in` point is measured on a time-based
 * source; this is used when media time must be separated from timeline time.
 */
export function isTimedMedia(item: Item): item is VideoItem | AudioItem {
  return item.type === 'video' || item.type === 'audio';
}

export type LibraryAssetKind = 'video' | 'audio' | 'gif' | 'image';
/** The one library view in which a folder can appear. */
export type FolderScope = 'project' | LibraryAssetKind;

/** A reusable asset saved to the local library (the file itself is stored next to it). */
export interface ClipMeta {
  id: string;
  name: string;
  kind: LibraryAssetKind;
  mime: string;
  /** file name with extension, used when sharing or saving */
  fileName: string;
  size: number;
  /** seconds */
  duration: number;
  /** pixels; 0 for audio */
  width: number;
  height: number;
  folderId: string | null;
  /** where it came from: a YouTube title, a file name or a link */
  source?: string;
  /** YouTube video ID when it came from YouTube */
  youtubeId?: string;
  /** TikTok or Instagram post link when it came from one */
  sourceUrl?: string;
  /** Reapplies a background-removal choice when the saved clip enters an editor project. */
  backgroundRemoval?: BackgroundRemoval;
  /** seconds into the source */
  start: number;
  end: number;
  createdAt: number;
}

export interface ClipFolder {
  id: string;
  name: string;
  createdAt: number;
  /** Missing only on folders written before folders were scoped by asset type. */
  scope?: FolderScope;
}

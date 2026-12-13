/**
 * ANIME STUDIO — Effects registry
 *
 * The catalog of real, adjustable effects. Every effect maps to actual
 * processing in the WebGL compositor (visual) or the WebAudio engine (audio).
 * Params are clamped, keyframable and exposed to the AI tool system.
 */
import type { EffectDef } from './types'
import { FX_PACK_DEFS } from './fxpack'
import './sapphireRuntime' // Sapphire & BCC FX pack: registra defs + enseña a FxChain a ejecutarlos
import { setEffectParamDefaults } from './keyframes'

export const EFFECT_DEFS: EffectDef[] = [
  // ------------------------------------------------ New (CapCut-style) — mirror / tile / key / tilt-shift / beat zoom
  {
    type: 'mirror', name: 'Mirror', category: 'perspective',
    description: 'Mirrors one half of the layer onto the other. Horizontal reflects top↔bottom, Vertical reflects left↔right, Both creates a four-way kaleidoscope.',
    params: [
      { key: 'mode', label: 'Mirror Direction', min: 1, max: 3, step: 1, default: 1, uniform: 'mode', choices: ['Horizontal', 'Vertical', 'Both'] },
      { key: 'position', label: 'Reflection Center', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'position' },
    ],
  },
  {
    type: 'tile', name: 'Split Screen / Tile', category: 'perspective',
    description: 'Tiles the layer in an N×N grid, repeating the image. Like AE CC Tile with a single grid count parameter.',
    params: [
      { key: 'count', label: 'Grid Count (N×N)', min: 1, max: 10, step: 1, default: 2, uniform: 'count' },
    ],
  },
  {
    type: 'twixtor', name: 'Twixtor Pro', category: 'time',
    description: 'Twixtor-style retiming: Speed % or Frame Num (keyframable), frame interpolation and motion-vector quality. Best/Ultra build optical-flow in-between frames for smooth slow motion.',
    params: [
      { key: 'inputFps', label: 'Input: Frame Rate (0 = auto)', min: 0, max: 240, step: 0.001, default: 0, uniform: 'tw' },
      { key: 'mode', label: 'Time Remap Mode', min: 0, max: 1, step: 1, default: 0, uniform: 'tw', choices: ['Speed', 'Frame Num'] },
      { key: 'speed', label: 'Speed %', min: -400, max: 1000, step: 0.1, default: 100, uniform: 'tw' },
      { key: 'frameNum', label: 'Frame Num', min: 0, max: 100000, step: 0.01, default: 0, uniform: 'tw' },
      { key: 'interp', label: 'Frame Interp', min: 0, max: 2, step: 1, default: 2, uniform: 'tw', choices: ['Nearest', 'Blend', 'Motion Weighted Blend'] },
      { key: 'vectors', label: 'Motion Vectors', min: 0, max: 3, step: 1, default: 2, uniform: 'tw', choices: ['No Motion Vectors', 'Sloppy', 'Best', 'Ultra'] },
      { key: 'imagePrep', label: 'Image Prep', min: 0, max: 1, step: 1, default: 0, uniform: 'tw', choices: ['None', 'Contrast/Edge Enhance'] },
      { key: 'vectorDetail', label: 'Vector Detail', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'tw' },
      { key: 'smartBlend', label: 'Smart Blend', min: 0, max: 1, step: 1, default: 0, uniform: 'tw', kind: 'toggle' },
      { key: 'warping', label: 'Warping', min: 0, max: 1, step: 1, default: 0, uniform: 'tw', choices: ['Inverse', 'Forward'] },
    ],
  },
  {
    type: 'motion_tile', name: 'Motion Tile', category: 'perspective',
    description: 'Extends the layer past its edges with mirrored/repeated copies, so shakes, zoom-outs and rotations never show black borders (matches AE Motion Tile).',
    params: [
      { key: 'output', label: 'Output Width/Height (%)', min: 100, max: 1000, step: 1, default: 300, uniform: 'output' },
      { key: 'tileW', label: 'Tile Width/Height (%)', min: 1, max: 1000, step: 1, default: 100, uniform: 'tileW' },
      { key: 'mirror', label: 'Mirror Edges', min: 0, max: 1, step: 1, default: 1, uniform: 'mirror', kind: 'toggle' },
    ],
  },
  {
    type: 'offset', name: 'Offset (Wrap)', category: 'perspective',
    description: 'Shifts the picture and wraps it around the edges (AE Offset / S_BlurMoCurves shift). Keyframe the shift for slide transitions with a bounce; on an adjustment layer it slides everything below.',
    params: [
      { key: 'shiftX', label: 'Shift X (% width)', min: -200, max: 200, step: 0.1, default: 0, uniform: 'shiftX' },
      { key: 'shiftY', label: 'Shift Y (% height, up +)', min: -200, max: 200, step: 0.1, default: 0, uniform: 'shiftY' },
      { key: 'wrap', label: 'Edges', min: 0, max: 2, step: 1, default: 1, uniform: 'wrap', choices: ['Transparent', 'Wrap', 'Mirror'] },
    ],
  },
  {
    type: 'beat_zoom', name: 'Beat Zoom', category: 'motion',
    description: 'Punch-in scale pulse repeating at a steady rate.',
    params: [
      { key: 'amount', label: 'Zoom Amount', min: 0, max: 1, step: 0.01, default: 0.2, uniform: 'amount' },
      { key: 'rate', label: 'Frequency (Hz)', min: 0.1, max: 10, step: 0.1, default: 2, uniform: 'rate' },
    ],
  },
  {
    type: 'chroma_key', name: 'Chroma Key', category: 'stylize',
    description: 'Keys out a hue range (default green screen). Adjust Screen Gain (tolerance) and Screen Softness (edge feather) for clean matte.',
    params: [
      { key: 'tolerance', label: 'Screen Gain', min: 0, max: 1, step: 0.005, default: 0.3, uniform: 'tolerance' },
      { key: 'softness', label: 'Screen Softness', min: 0, max: 1, step: 0.005, default: 0.1, uniform: 'softness' },
      { key: 'hue', label: 'Key Hue (deg)', min: 0, max: 360, step: 1, default: 120, uniform: 'hue' },
    ],
  },
  {
    type: 'tilt_shift', name: 'Tilt-Shift', category: 'perspective', heavy: true,
    description: 'Miniature look: sharp focus band, blur toward top and bottom.',
    params: [
      { key: 'amount', label: 'Blur', min: 0, max: 24, step: 0.5, default: 10, uniform: 'amount' },
      { key: 'position', label: 'Focus Position', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'position' },
      { key: 'width', label: 'Focus Width', min: 0, max: 0.4, step: 0.01, default: 0.12, uniform: 'width' },
    ],
  },

  // ------------------------------------------------ Motion
  {
    type: 'directional_blur', name: 'Directional Blur', category: 'motion', heavy: true,
    description: 'Multi-tap blur along an angle — motion streaks.',
    params: [
      { key: 'amount', label: 'Amount (px)', min: 0, max: 60, step: 1, default: 12, uniform: 'amount' },
      { key: 'angle', label: 'Angle (deg)', min: 0, max: 360, step: 1, default: 0, uniform: 'angle' },
    ],
  },
  {
    type: 'zoom_blur', name: 'Zoom Blur', category: 'motion', heavy: true,
    description: 'Radial zoom blur from center — matches AE Radial Blur (Zoom).',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 100, step: 1, default: 15, uniform: 'amount' },
      { key: 'centerX', label: 'Center X', min: -1, max: 1, step: 0.01, default: 0, uniform: 'centerX' },
      { key: 'centerY', label: 'Center Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'centerY' },
    ],
  },
  {
    type: 'radial_blur', name: 'Radial Blur', category: 'motion', heavy: true,
    description: 'Rotational blur around center — spin emphasis.',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.3, uniform: 'amount' },
    ],
  },
  {
    type: 'gaussian_blur', name: 'Gaussian Blur', category: 'motion',
    description: 'Soft uniform blur matching After Effects Gaussian Blur (Blurriness).',
    params: [
      { key: 'amount', label: 'Blurriness', min: 0, max: 200, step: 0.5, default: 6, uniform: 'amount' },
    ],
  },
  {
    type: 'motion_trails', name: 'Motion Trails', category: 'motion', heavy: true,
    description: 'Creates motion trails by echoing previous frames with decay, matching After Effects Echo behavior.',
    params: [
      { key: 'decay', label: 'Decay', min: 0, max: 0.99, step: 0.01, default: 0.5, uniform: 'decay' },
      { key: 'intensity', label: 'Starting Intensity', min: 0, max: 2, step: 0.01, default: 1, uniform: 'fbInt' },
      { key: 'blend', label: 'Echo Operator', min: 0, max: 2, step: 1, default: 0, uniform: 'fbMode', choices: ['Maximum', 'Add', 'Screen'] },
      { key: 'tintHue', label: 'Echo Hue', min: 0, max: 360, step: 1, default: 0, uniform: 'fbHue' },
      { key: 'tintSat', label: 'Echo Saturation', min: 0, max: 1, step: 0.01, default: 0, uniform: 'fbSat' },
    ],
  },

  // ------------------------------------------------ Lighting
  {
    type: 'glow', name: 'Glow', category: 'lighting', heavy: true,
    description: 'Bright-pass glow around highlights — the classic anime bloom.',
    params: [
      { key: 'threshold', label: 'Glow Threshold', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'threshold' },
      { key: 'intensity', label: 'Glow Intensity', min: 0, max: 3, step: 0.01, default: 1.0, uniform: 'intensity' },
      { key: 'radius', label: 'Glow Radius (px)', min: 0, max: 200, step: 0.5, default: 20, uniform: 'radius' },
    ],
  },
  {
    type: 'aura', name: 'Anime Aura', category: 'lighting', heavy: true,
    description: 'Colored energy aura traced around bright subject edges.',
    params: [
      { key: 'threshold', label: 'Edge Threshold', min: 0, max: 1, step: 0.01, default: 0.4, uniform: 'threshold' },
      { key: 'intensity', label: 'Intensity', min: 0, max: 3, step: 0.01, default: 1.0, uniform: 'intensity' },
      { key: 'hue', label: 'Aura Hue (deg)', min: 0, max: 360, step: 1, default: 210, uniform: 'hue' },
      { key: 'pulse', label: 'Pulse Speed', min: 0, max: 8, step: 0.1, default: 2, uniform: 'pulse' },
    ],
  },
  {
    type: 'lens_flare', name: 'Lens Flare', category: 'lighting',
    description: 'Procedural anamorphic streak + ghosting.',
    params: [
      { key: 'x', label: 'Source X', min: -1, max: 1, step: 0.01, default: 0, uniform: 'x' },
      { key: 'y', label: 'Source Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'y' },
      { key: 'intensity', label: 'Intensity', min: 0, max: 2, step: 0.01, default: 0.7, uniform: 'intensity' },
      { key: 'streak', label: 'Streak Length', min: 0, max: 1, step: 0.01, default: 0.6, uniform: 'streak' },
    ],
  },
  {
    type: 'light_leak', name: 'Light Leak', category: 'lighting',
    description: 'Warm analog light bleed from an edge.',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 2, step: 0.01, default: 0.6, uniform: 'intensity' },
      { key: 'hue', label: 'Hue (deg)', min: 0, max: 360, step: 1, default: 30, uniform: 'hue' },
      { key: 'angle', label: 'Direction (deg)', min: 0, max: 360, step: 1, default: 45, uniform: 'angle' },
    ],
  },
  {
    type: 'vignette', name: 'Vignette', category: 'lighting',
    description: 'Darkens or lightens the edges of the clip.',
    params: [
      { key: 'amount', label: 'Amount (stops)', min: -5, max: 5, step: 0.1, default: 0, uniform: 'amount' },
      { key: 'softness', label: 'Feather', min: 0, max: 100, step: 1, default: 50, uniform: 'softness' },
    ],
  },

  // ------------------------------------------------ Distortion
  {
    type: 'rgb_split', name: 'RGB Split', category: 'distortion',
    description: 'Splits RGB channels by distance and angle for glitch/3D anaglyph looks.',
    params: [
      { key: 'amount', label: 'Distance (px)', min: 0, max: 200, step: 0.5, default: 15, uniform: 'amount' },
      { key: 'angle', label: 'Angle (°)', min: 0, max: 360, step: 1, default: 0, uniform: 'angle' },
    ],
  },
  {
    type: 'chromatic_aberration', name: 'Chromatic Aberration', category: 'distortion',
    description: 'Lens-style radial color fringing.',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.15, uniform: 'amount' },
    ],
  },
  {
    type: 'glitch', name: 'Glitch', category: 'distortion',
    description: 'Digital glitch with block displacement, scanline tears, RGB shifts and noise.',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.2, uniform: 'amount' },
      { key: 'speed', label: 'Speed (Hz)', min: 0, max: 30, step: 0.1, default: 10, uniform: 'speed' },
      { key: 'blockSize', label: 'Block Size (px)', min: 2, max: 64, step: 1, default: 16, uniform: 'blockSize' },
    ],
  },
  {
    type: 'wave_distortion', name: 'Wave Distortion', category: 'distortion',
    description: 'Sine warp of the image.',
    params: [
      { key: 'amount', label: 'Amount (px)', min: 0, max: 60, step: 0.5, default: 12, uniform: 'amount' },
      { key: 'frequency', label: 'Frequency', min: 0.5, max: 40, step: 0.5, default: 8, uniform: 'frequency' },
      { key: 'speed', label: 'Speed', min: 0, max: 10, step: 0.1, default: 2, uniform: 'speed' },
    ],
  },
  {
    type: 'screen_distortion', name: 'CRT Screen Distortion', category: 'distortion',
    description: 'Barrel/pincushion lens distortion with animated scanlines and phosphor glow for authentic CRT monitor emulation.',
    params: [
      { key: 'curve', label: 'Barrel Distortion', min: -1, max: 1, step: 0.01, default: 0.15, uniform: 'curve' },
      { key: 'scanlines', label: 'Scanline Intensity', min: 0, max: 1, step: 0.01, default: 0.25, uniform: 'scanlines' },
    ],
  },

  // ------------------------------------------------ Color
  {
    type: 'exposure', name: 'Exposure', category: 'color',
    description: 'Photographic exposure in stops with offset and gamma correction (matches After Effects Exposure effect).',
    params: [
      { key: 'stops', label: 'Exposure', min: -10, max: 10, step: 0.01, default: 0, uniform: 'stops' },
      { key: 'offset', label: 'Offset', min: -10, max: 10, step: 0.01, default: 0, uniform: 'offset' },
      { key: 'gamma', label: 'Gamma Correction', min: 0.01, max: 10, step: 0.01, default: 1, uniform: 'gamma' },
    ],
  },
  {
    type: 'contrast', name: 'Contrast', category: 'color',
    description: 'Adjusts the contrast of the layer. Positive values increase contrast; negative values decrease contrast. The contrast is adjusted around the midpoint of the tonal range.',
    params: [{ key: 'amount', label: 'Contrast', min: -100, max: 100, step: 1, default: 0, uniform: 'amount' }],
  },
  {
    type: 'saturation', name: 'Saturation', category: 'color',
    description: 'Color intensity; negative = desaturate.',
    params: [{ key: 'amount', label: 'Amount', min: -1, max: 1, step: 0.01, default: 0, uniform: 'amount' }],
  },
  {
    type: 'temperature', name: 'Temperature', category: 'color',
    description: 'Warm ↔ cool white balance shift.',
    params: [{ key: 'value', label: 'Temp (warm +)', min: -1, max: 1, step: 0.01, default: 0, uniform: 'value' }],
  },
  {
    type: 'tint', name: 'Tint', category: 'color',
    description: 'Adjusts the green–magenta balance. Negative values shift toward green, positive toward magenta.',
    params: [{ key: 'value', label: 'Tint', min: -1, max: 1, step: 0.01, default: 0, uniform: 'value' }],
  },
  {
    type: 'lift_gamma_gain', name: 'Lift / Gamma / Gain', category: 'color',
    description: 'Professional three-way color balance.',
    params: [
      { key: 'lift', label: 'Lift (shadows)', min: -0.5, max: 0.5, step: 0.01, default: 0, uniform: 'lift' },
      { key: 'gamma', label: 'Gamma', min: 0.5, max: 2, step: 0.01, default: 1, uniform: 'gamma' },
      { key: 'gain', label: 'Gain (highlights)', min: 0.5, max: 2, step: 0.01, default: 1, uniform: 'gain' },
    ],
  },
  {
    type: 'vibrance', name: 'Vibrance', category: 'color',
    description: 'Adjusts saturation with vibrance (protects skin tones) and saturation controls.',
    params: [
      { key: 'amount', label: 'Vibrance', min: -100, max: 100, step: 1, default: 0, uniform: 'amount' },
      { key: 'saturation', label: 'Saturation', min: -100, max: 100, step: 1, default: 0, uniform: 'saturation' },
    ],
  },

  // ------------------------------------------------ Anime
  {
    type: 'speed_lines', name: 'Speed Lines', category: 'anime',
    description: 'Procedural manga speed lines converging to focus point.',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'intensity' },
      { key: 'count', label: 'Density', min: 10, max: 240, step: 1, default: 80, uniform: 'count' },
      { key: 'speed', label: 'Flow Speed', min: 0, max: 10, step: 0.1, default: 3, uniform: 'speed' },
      { key: 'centerX', label: 'Focus X', min: -1, max: 1, step: 0.01, default: 0, uniform: 'centerX' },
      { key: 'centerY', label: 'Focus Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'centerY' },
    ],
  },
  {
    type: 'impact_flash', name: 'Impact Flash', category: 'anime',
    description: 'Invert/white flash — impact frames. Keyframe amount for punch.',
    params: [
      { key: 'amount', label: 'Flash Amount', min: 0, max: 1, step: 0.01, default: 0.8, uniform: 'amount' },
      { key: 'mode', label: '0=white 1=invert', min: 0, max: 1, step: 1, default: 1, uniform: 'mode' },
    ],
  },
  {
    type: 'energy_burst', name: 'Energy Burst', category: 'anime',
    description: 'Radiating energy shockwave rings with center control, ring count, width, softness, and glow.',
    params: [
      { key: 'progress', label: 'Progress', min: 0, max: 1, step: 0.01, default: 0, uniform: 'progress' },
      { key: 'intensity', label: 'Strength', min: 0, max: 10, step: 0.01, default: 1, uniform: 'intensity' },
      { key: 'hue', label: 'Hue', min: 0, max: 360, step: 1, default: 200, uniform: 'hue' },
      { key: 'centerX', label: 'Center X', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'centerX' },
      { key: 'centerY', label: 'Center Y', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'centerY' },
      { key: 'rings', label: 'Ring Count', min: 1, max: 20, step: 1, default: 5, uniform: 'rings' },
      { key: 'ringWidth', label: 'Ring Width', min: 0, max: 1, step: 0.01, default: 0.1, uniform: 'ringWidth' },
      { key: 'softness', label: 'Softness', min: 0, max: 1, step: 0.01, default: 0.3, uniform: 'softness' },
      { key: 'glow', label: 'Glow', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'glow' },
    ],
  },
  {
    type: 'lightning', name: 'Lightning Arcs', category: 'anime',
    description: 'Procedural lightning bolts with branching, intensity, and animation speed.',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 1, step: 0.01, default: 1, uniform: 'intensity' },
      { key: 'boltCount', label: 'Branches', min: 1, max: 20, step: 1, default: 3, uniform: 'boltCount' },
      { key: 'speed', label: 'Speed', min: 0, max: 10, step: 0.1, default: 2, uniform: 'speed' },
    ],
  },
  {
    type: 'particles', name: 'Particles', category: 'anime',
    description: 'Floating ember/dust particles (procedural, GPU).',
    params: [
      { key: 'density', label: 'Birth Rate', min: 0, max: 100, step: 1, default: 30, uniform: 'density' },
      { key: 'size', label: 'Particle Size', min: 0.1, max: 50, step: 0.1, default: 5, uniform: 'size' },
      { key: 'speed', label: 'Velocity', min: 0, max: 50, step: 0.1, default: 10, uniform: 'speed' },
      { key: 'hue', label: 'Color Hue', min: 0, max: 360, step: 1, default: 35, uniform: 'hue' },
    ],
  },
  {
    type: 'halftone', name: 'Manga Halftone', category: 'anime',
    description: 'Comic print dots + ink lines overlay.',
    params: [
      { key: 'amount', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.3, uniform: 'amount' },
      { key: 'scale', label: 'Dot Scale', min: 2, max: 30, step: 0.5, default: 8, uniform: 'scale' },
      { key: 'angle', label: 'Screen Angle (deg)', min: 0, max: 90, step: 1, default: 45, uniform: 'angle' },
    ],
  },

  // ------------------------------------------------ Audio (WebAudio chain)
  {
    type: 'bass_boost', name: 'Bass Boost', category: 'audio',
    description: 'Low-shelf boost for punchy music.',
    params: [{ key: 'gainDB', label: 'Gain (dB)', min: 0, max: 18, step: 0.5, default: 6, uniform: 'gain' }],
  },
  {
    type: 'treble_boost', name: 'Treble Boost', category: 'audio',
    description: 'High-shelf filter for treble boost or cut. Gain in dB, corner frequency fixed at 4 kHz.',
    params: [{ key: 'gainDB', label: 'Gain (dB)', min: -18, max: 18, step: 0.5, default: 0, uniform: 'gain' }],
  },
  {
    type: 'reverb', name: 'Reverb', category: 'audio',
    description: 'Algorithmic room reverb simulating acoustic spaces.',
    params: [
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'mix' },
      { key: 'decay', label: 'Reverb Time (s)', min: 0.1, max: 10, step: 0.1, default: 1.0, uniform: 'decay' },
    ],
  },
  {
    type: 'compressor', name: 'Compressor', category: 'audio',
    description: 'Dynamics compressor for loud, controlled mixes.',
    params: [
      { key: 'threshold', label: 'Threshold (dB)', min: -60, max: 0, step: 1, default: -18, uniform: 'threshold' },
      { key: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.5, default: 6, uniform: 'ratio' },
    ],
  },
  // ------------------------------------------------ Perspective
  {
    type: 'bulge', name: 'Bulge / Pinch', category: 'perspective', heavy: true,
    description: 'Lens-style bulge (positive) or pinch (negative) warp. Matches After Effects Bulge effect.',
    params: [
      { key: 'amount', label: 'Bulge Height', min: -100, max: 100, step: 0.1, default: 0, uniform: 'bulgeAmount' },
      { key: 'radius', label: 'Radius', min: 0, max: 1, step: 0.001, default: 0.5, uniform: 'bulgeRadius' },
      { key: 'centerX', label: 'Center X', min: 0, max: 1, step: 0.001, default: 0.5, uniform: 'bulgeCX' },
      { key: 'centerY', label: 'Center Y', min: 0, max: 1, step: 0.001, default: 0.5, uniform: 'bulgeCY' },
      { key: 'taper', label: 'Taper Radius', min: 0, max: 1, step: 0.001, default: 0, uniform: 'bulgeTaper' },
      { key: 'antialias', label: 'Antialiasing', min: 0, max: 1, step: 1, default: 1, uniform: 'bulgeAA' },
    ],
  },
  {
    type: 'twirl', name: 'Twirl', category: 'perspective', heavy: true,
    description: 'Spiral rotation warp around a center point.',
    params: [
      { key: 'angle', label: 'Angle (deg)', min: -720, max: 720, step: 5, default: 120, uniform: 'twirlAngle' },
      { key: 'radius', label: 'Radius', min: 0.1, max: 1.5, step: 0.01, default: 0.6, uniform: 'twirlRadius' },
      { key: 'centerX', label: 'Center X', min: -1, max: 1, step: 0.01, default: 0, uniform: 'twirlCX' },
      { key: 'centerY', label: 'Center Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'twirlCY' },
    ],
  },
  {
    type: 'ripple', name: 'Ripple', category: 'perspective', heavy: true,
    description: 'Creates concentric waves radiating from a center point.',
    params: [
      { key: 'amount', label: 'Wave Height', min: 0, max: 1000, step: 1, default: 50, uniform: 'ripAmount' },
      { key: 'wavelength', label: 'Wave Width (px)', min: 1, max: 1000, step: 1, default: 100, uniform: 'ripWave' },
      { key: 'speed', label: 'Wave Speed', min: -10, max: 10, step: 0.1, default: 0, uniform: 'ripSpeed' },
    ],
  },
  {
    type: 'fisheye', name: 'Fisheye', category: 'perspective', heavy: true,
    description: 'Full-frame spherical lens distortion.',
    params: [
      { key: 'amount', label: 'Amount', min: -1, max: 1, step: 0.01, default: 0.4, uniform: 'fisheyeAmount' },
    ],
  },
  {
    type: 'kaleido', name: 'Kaleidoscope', category: 'perspective', heavy: true,
    description: 'Mirrored segments — psychedelic symmetry.',
    params: [
      { key: 'segments', label: 'Segments', min: 2, max: 16, step: 1, default: 6, uniform: 'kaleidoSeg' },
      { key: 'rotation', label: 'Phase (deg)', min: 0, max: 360, step: 1, default: 0, uniform: 'kaleidoRot' },
    ],
  },
  {
    type: 'tilt_2d', name: '2D Tilt (Fake 3D)', category: 'perspective',
    description: 'Simulates 3D layer tilt via horizontal/vertical shear — parallax perspective without 3D renderer.',
    params: [
      { key: 'shearX', label: 'Tilt X', min: -1, max: 1, step: 0.01, default: 0.2, uniform: 'tiltX' },
      { key: 'shearY', label: 'Tilt Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'tiltY' },
    ],
  },
  {
    type: 'drop_shadow', name: 'Drop Shadow', category: 'perspective',
    description: 'Offset darkened copy behind the layer.',
    params: [
      { key: 'offsetX', label: 'Offset X (px)', min: -80, max: 80, step: 1, default: 10, uniform: 'dsX' },
      { key: 'offsetY', label: 'Offset Y (px)', min: -80, max: 80, step: 1, default: 10, uniform: 'dsY' },
      { key: 'opacity', label: 'Shadow Opacity', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'dsOpacity' },
      { key: 'softness', label: 'Softness (px)', min: 0, max: 40, step: 1, default: 8, uniform: 'dsSoft' },
    ],
  },

  // ------------------------------------------------ Stylize
  {
    type: 'posterize', name: 'Posterize', category: 'stylize',
    description: 'Quantize colors to N levels — flat cel look.',
    params: [{ key: 'levels', label: 'Levels', min: 2, max: 16, step: 1, default: 5, uniform: 'posterLevels' }],
  },
  {
    type: 'pixelate', name: 'Pixelate / Mosaic', category: 'stylize',
    description: 'Pixelate layer into square blocks — retro or censorship.',
    params: [
      { key: 'size', label: 'Block Size', min: 1, max: 500, step: 1, default: 20, uniform: 'pixSize' },
    ],
  },
  {
    type: 'sketch', name: 'Pencil Sketch', category: 'stylize', heavy: true,
    description: 'Edge-outline drawing over paper white.',
    params: [
      { key: 'amount', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.8, uniform: 'sketchAmount' },
      { key: 'threshold', label: 'Line Threshold', min: 0.05, max: 0.9, step: 0.01, default: 0.35, uniform: 'sketchThresh' },
    ],
  },
  {
    type: 'neon_edges', name: 'Neon Edges', category: 'stylize', heavy: true,
    description: 'Glowing neon outlines on edges — cyberpunk look.',
    params: [
      { key: 'intensity', label: 'Glow Intensity', min: 0, max: 5, step: 0.01, default: 1.0, uniform: 'neonIntensity' },
      { key: 'hue', label: 'Glow Hue (deg)', min: 0, max: 360, step: 1, default: 200, uniform: 'neonHue' },
      { key: 'threshold', label: 'Edge Threshold', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'neonThresh' },
    ],
  },
  {
    type: 'oil_paint', name: 'Oil Paint', category: 'stylize', heavy: true,
    description: 'Kuwahara-style painterly smoothing.',
    params: [
      { key: 'radius', label: 'Brush Radius', min: 1, max: 6, step: 1, default: 3, uniform: 'oilRadius' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.7, uniform: 'oilMix' },
    ],
  },
  {
    type: 'duotone', name: 'Duotone', category: 'stylize',
    description: 'Map luminance between two hues — poster grade.',
    params: [
      { key: 'hueA', label: 'Shadow Hue (deg)', min: 0, max: 360, step: 1, default: 230, uniform: 'duoHueA' },
      { key: 'hueB', label: 'Highlight Hue (deg)', min: 0, max: 360, step: 1, default: 45, uniform: 'duoHueB' },
      { key: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.8, uniform: 'duoMix' },
    ],
  },

  // ------------------------------------------------ Generate
  {
    type: 'film_grain', name: 'Film Grain', category: 'generate',
    description: 'Animated photographic grain.',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.25, uniform: 'grainAmount' },
      { key: 'size', label: 'Grain Size', min: 0.5, max: 4, step: 0.1, default: 1.2, uniform: 'grainSize' },
      { key: 'speed', label: 'Flicker', min: 0, max: 10, step: 0.1, default: 2, uniform: 'grainSpeed' },
    ],
  },
  {
    type: 'starfield', name: 'Starfield', category: 'generate',
    description: 'Procedural starfield with drifting and twinkling stars.',
    params: [
      { key: 'density', label: 'Density', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'starDensity' },
      { key: 'speed', label: 'Speed', min: 0, max: 5, step: 0.1, default: 0.5, uniform: 'starSpeed' },
      { key: 'twinkle', label: 'Twinkle', min: 0, max: 5, step: 0.1, default: 0.5, uniform: 'starTwinkle' },
    ],
  },
  {
    type: 'rain_overlay', name: 'Rain', category: 'generate',
    description: 'Simulates rain falling from the sky. Matches After Effects CC Rainfall.',
    params: [
      { key: 'intensity', label: 'Amount', min: 0, max: 100, step: 1, default: 50, uniform: 'rainIntensity' },
      { key: 'angle', label: 'Angle', min: -180, max: 180, step: 1, default: 0, uniform: 'rainAngle' },
      { key: 'speed', label: 'Speed', min: 0, max: 1000, step: 1, default: 500, uniform: 'rainSpeed' },
    ],
  },
  {
    type: 'sakura_petals', name: 'Sakura Petals', category: 'generate',
    description: 'Procedural falling cherry blossom petals with wind, gravity, and rotation.',
    params: [
      { key: 'density', label: 'Birth Rate', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'sakuraDensity' },
      { key: 'speed', label: 'Fall Speed', min: 0, max: 10, step: 0.1, default: 1.0, uniform: 'sakuraSpeed' },
      { key: 'sway', label: 'Wind', min: 0, max: 10, step: 0.1, default: 2.0, uniform: 'sakuraSway' },
      { key: 'size', label: 'Particle Size', min: 0.1, max: 5, step: 0.1, default: 1.0, uniform: 'sakuraSize' },
    ],
  },
  {
    type: 'aurora_waves', name: 'Aurora', category: 'generate',
    description: 'Flowing aurora curtains of light with adjustable color, intensity, and animation speed.',
    params: [
      { key: 'intensity', label: 'Intensity', min: 0, max: 2, step: 0.01, default: 1.0, uniform: 'auroraIntensity' },
      { key: 'hue', label: 'Hue', min: 0, max: 360, step: 1, default: 120, uniform: 'auroraHue' },
      { key: 'speed', label: 'Speed', min: 0.1, max: 4, step: 0.05, default: 1.0, uniform: 'auroraSpeed' },
    ],
  },
  {
    type: 'grid_overlay', name: 'Grid / HUD', category: 'generate',
    description: 'Procedural tech grid with animated scanline glow. Matches After Effects Grid effect parameters where applicable.',
    params: [
      { key: 'spacing', label: 'Size', min: 1, max: 500, step: 1, default: 50, uniform: 'gridSpacing' },
      { key: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, default: 1.0, uniform: 'gridOpacity' },
      { key: 'glow', label: 'Scan Glow', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'gridGlow' },
    ],
  },
  // ------------------------------------------------ Time
  {
    type: 'motion_echo', name: 'Motion Echo', category: 'time', heavy: true,
    description: 'Directional frame echo — streaking after-images.',
    params: [
      { key: 'decay', label: 'Echo Persistence', min: 0.1, max: 0.95, step: 0.01, default: 0.65, uniform: 'echoDecay' },
      { key: 'offsetX', label: 'Echo Offset X (px)', min: -60, max: 60, step: 1, default: -14, uniform: 'echoX' },
      { key: 'offsetY', label: 'Echo Offset Y (px)', min: -60, max: 60, step: 1, default: 0, uniform: 'echoY' },
      { key: 'intensity', label: 'Echo Intensity', min: 0, max: 2, step: 0.01, default: 1, uniform: 'fbInt' },
      { key: 'blend', label: 'Echo Operator', min: 0, max: 2, step: 1, default: 0, uniform: 'fbMode', choices: ['Maximum', 'Add', 'Screen'] },
      { key: 'tintHue', label: 'Echo Tint Hue', min: 0, max: 360, step: 1, default: 0, uniform: 'fbHue' },
      { key: 'tintSat', label: 'Echo Tint Amount', min: 0, max: 1, step: 0.01, default: 0, uniform: 'fbSat' },
    ],
  },
  {
    type: 'camera_shake', name: 'Camera Shake', category: 'time',
    description: 'Procedural handheld/impact camera jitter — matches After Effects Wiggle expression behavior.',
    params: [
      { key: 'intensity', label: 'Position Amount (px)', min: 0, max: 100, step: 0.5, default: 15, uniform: 'shakeIntensity' },
      { key: 'frequency', label: 'Frequency (wiggles/sec)', min: 0.1, max: 20, step: 0.1, default: 2, uniform: 'shakeFreq' },
      { key: 'rotation', label: 'Rotation Amount (deg)', min: 0, max: 30, step: 0.1, default: 2, uniform: 'shakeRot' },
    ],
  },

  // ------------------------------------------------ extra lighting / color
  {
    type: 'soft_bloom', name: 'Soft Bloom', category: 'lighting', heavy: true,
    description: 'Gentle bloom/glow — matches After Effects Glow effect (threshold & intensity).',
    params: [
      { key: 'threshold', label: 'Glow Threshold', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'bloomThresh' },
      { key: 'intensity', label: 'Glow Intensity', min: 0, max: 10, step: 0.01, default: 1.0, uniform: 'bloomIntensity' },
    ],
  },
  {
    type: 'godrays', name: 'God Rays', category: 'lighting', heavy: true,
    description: 'Generates radial light rays from a center point, similar to After Effects CC Light Rays.',
    params: [
      { key: 'x', label: 'Center X', min: -1, max: 1, step: 0.01, default: 0, uniform: 'godX' },
      { key: 'y', label: 'Center Y', min: -1, max: 1, step: 0.01, default: 0, uniform: 'godY' },
      { key: 'intensity', label: 'Intensity', min: 0, max: 2, step: 0.01, default: 0.5, uniform: 'godIntensity' },
      { key: 'rays', label: 'Ray Count', min: 4, max: 24, step: 1, default: 10, uniform: 'godRays' },
    ],
  },
  {
    type: 'rim_light', name: 'Rim Light', category: 'lighting', heavy: true,
    description: 'Adds a colored rim highlight along edges to separate subject from background — similar to After Effects CC Light Rays rim lighting.',
    params: [
      { key: 'intensity', label: 'Rim Intensity', min: 0, max: 10, step: 0.01, default: 1.0, uniform: 'rimIntensity' },
      { key: 'hue', label: 'Rim Color Hue (deg)', min: 0, max: 360, step: 1, default: 40, uniform: 'rimHue' },
    ],
  },
  {
    type: 'hue_shift', name: 'Hue Rotate', category: 'color',
    description: 'Rotates the hue of all colors by the specified angle, matching After Effects Hue/Saturation Master Hue parameter.',
    params: [{ key: 'degrees', label: 'Master Hue', min: -180, max: 180, step: 0.1, default: 0, uniform: 'hueDegrees' }],
  },
  {
    type: 'color_balance', name: 'Color Balance', category: 'color',
    description: 'Adjusts the color balance of midtones by adding red, green, or blue. Matches After Effects Color Balance Midtone Balance parameters (−100 to 100).',
    params: [
      { key: 'red', label: 'Red Balance', min: -1.0, max: 1.0, step: 0.01, default: 0, uniform: 'cbR' },
      { key: 'green', label: 'Green Balance', min: -1.0, max: 1.0, step: 0.01, default: 0, uniform: 'cbG' },
      { key: 'blue', label: 'Blue Balance', min: -1.0, max: 1.0, step: 0.01, default: 0, uniform: 'cbB' },
    ],
  },
  {
    type: 's_curve', name: 'S-Curve Contrast', category: 'color',
    description: 'Filmic S-curve with pivot control. Matches typical filmic curve plugins (amount 0–1, pivot 0–1).',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'scAmount' },
      { key: 'pivot', label: 'Pivot', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'scPivot' },
    ],
  },
  {
    type: 'sharpen', name: 'Quick Sharpen', category: 'stylize',
    description: 'Unsharp-mask style edge crispening.',
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 2, step: 0.01, default: 0.5, uniform: 'sharpenAmount' },
      { key: 'radius', label: 'Radius (px)', min: 0.5, max: 4, step: 0.5, default: 1, uniform: 'sharpenRadius' },
    ],
  },
  {
    type: 'cartoon', name: 'Cartoon / Cel Shade', category: 'stylize',
    description: 'Posterized colors + dark ink edges — anime cel look. Matches AE Cartoon effect: Amount (overall intensity), Shading Steps (color quantization), Edge Width (ink line thickness).',
    params: [
      { key: 'mix', label: 'Amount', min: 0, max: 1, step: 0.01, default: 0.5, uniform: 'cartoonMix' },
      { key: 'levels', label: 'Shading Steps', min: 1, max: 20, step: 1, default: 5, uniform: 'cartoonLevels' },
      { key: 'edge', label: 'Edge Width', min: 0, max: 10, step: 0.1, default: 1, uniform: 'cartoonEdge' },
    ],
  },
  {
    type: 'turbulent_displace', name: 'Turbulent Displace', category: 'distortion',
    description: 'Fractal-noise warp like AE Turbulent Displace — heat haze, water, energy, liquid text. Displacement types (turbulent, smoother, horizontal, vertical, bulge, twist, cross), complexity, evolution, offset and edge pinning.',
    params: [
      { key: 'amount', label: 'Amount (px)', min: 0, max: 200, step: 0.5, default: 12, uniform: 'turbAmount' },
      { key: 'scale', label: 'Scale (detail)', min: 0.5, max: 40, step: 0.1, default: 6, uniform: 'turbScale' },
      { key: 'complexity', label: 'Complexity', min: 1, max: 10, step: 0.1, default: 4, uniform: 'turbCx' },
      { key: 'evolution', label: 'Evolution (deg)', min: -3600, max: 3600, step: 1, default: 0, uniform: 'turbEvo' },
      { key: 'speed', label: 'Evolution Speed', min: 0, max: 3, step: 0.01, default: 0.6, uniform: 'turbSpeed' },
      { key: 'offsetX', label: 'Offset X (px)', min: -4000, max: 4000, step: 1, default: 0, uniform: 'turbOffX' },
      { key: 'offsetY', label: 'Offset Y (px)', min: -4000, max: 4000, step: 1, default: 0, uniform: 'turbOffY' },
      { key: 'type', label: 'Type (0 Turb · 1 Smooth · 2 Horiz · 3 Vert · 4 Bulge · 5 Twist · 6 Cross)', min: 0, max: 6, step: 1, default: 0, uniform: 'turbType' },
      { key: 'pinning', label: 'Pin Edges (0 off · 1 on)', min: 0, max: 1, step: 1, default: 0, uniform: 'turbPin' },
    ],
  },
  {
    type: 'posterize_time', name: 'Posterize Time', category: 'time',
    description: 'Lock layer motion to a lower frame rate — steppy anime feel.',
    params: [
      { key: 'fps', label: 'Frame Rate', min: 1, max: 60, step: 1, default: 12, uniform: 'posterizeFps' },
    ],
  },
  // ---- Expression Controls (AE): pure data holders scripts/expressions read
  { type: 'slider_control', name: 'Slider Control', category: 'time', pack: 'Expression Controls', description: 'Number other properties can read with expressions / scripts.', params: [{ key: 'Slider', label: 'Slider', min: -1000000, max: 1000000, step: 0.01, default: 0, uniform: '' }] },
  { type: 'checkbox_control', name: 'Checkbox Control', category: 'time', pack: 'Expression Controls', description: 'On/off value for expressions / scripts.', params: [{ key: 'Checkbox', label: 'Checkbox', min: 0, max: 1, step: 1, default: 0, uniform: '' }] },
  { type: 'angle_control', name: 'Angle Control', category: 'time', pack: 'Expression Controls', description: 'Angle value for expressions / scripts.', params: [{ key: 'Angle', label: 'Angle', min: -36000, max: 36000, step: 0.1, default: 0, uniform: '' }] },
  ...FX_PACK_DEFS,
]

export const EFFECT_MAP: Record<string, EffectDef> = Object.fromEntries(EFFECT_DEFS.map(e => [e.type, e]))
setEffectParamDefaults((type, param) => EFFECT_MAP[type]?.params.find(p => p.key === param)?.default)

export const EFFECT_CATEGORIES = ['motion', 'lighting', 'distortion', 'color', 'anime', 'stylize', 'generate', 'perspective', 'time', 'audio'] as const

export const COLOR_PRESETS: Record<string, { label: string; grade: Record<string, number> }> = {
  cinematic_teal_orange: { label: 'Cinematic Teal & Orange', grade: { contrast: 0.15, saturation: 0.1, temperature: 0.15, tint: -0.05, lift: -0.03, gamma: 0.96, gain: 1.06 } },
  anime_punch: { label: 'Anime Punch', grade: { contrast: 0.25, saturation: 0.28, vibrance: 0.2, gamma: 0.95 } },
  soft_pastel: { label: 'Soft Pastel', grade: { contrast: -0.05, saturation: -0.1, temperature: 0.06, lift: 0.04, gamma: 1.06 } },
  dramatic_dark: { label: 'Dramatic Dark', grade: { contrast: 0.3, exposure: -0.25, saturation: -0.12, lift: -0.06, vignette: 0.5 } },
  retro_vhs: { label: 'Retro VHS', grade: { contrast: 0.12, saturation: 0.15, temperature: -0.08, tint: 0.08, gamma: 1.05 } },
  mono_noir: { label: 'Mono Noir', grade: { saturation: -1, contrast: 0.25, lift: -0.02, gain: 1.1 } },
  sunset_glow: { label: 'Sunset Glow', grade: { temperature: 0.3, saturation: 0.15, exposure: 0.08, lift: 0.02 } },
  cold_horror: { label: 'Cold Horror', grade: { temperature: -0.25, saturation: -0.25, contrast: 0.2, gamma: 0.92 } },
  // ---- TikTok-style looks: lifted blacks, soft contrast, vibrance not saturation ----
  soft_dream: { label: 'Soft Dream', grade: { lift: 0.05, contrast: -0.08, vibrance: 0.12, temperature: 0.05, tint: 0.04, bloom: 0.35, grain: 0.08 } },
  night_drive: { label: 'Night Drive', grade: { lift: 0.03, contrast: 0.06, temperature: -0.18, tint: 0.08, vibrance: 0.1, gain: 1.04, bloom: 0.3, grain: 0.1 } },
  sakura_fade: { label: 'Sakura Fade', grade: { lift: 0.06, contrast: -0.1, saturation: -0.08, tint: 0.1, temperature: 0.04, gamma: 1.04, grain: 0.06 } },
  film_muted: { label: 'Film Muted', grade: { lift: 0.07, contrast: -0.04, saturation: -0.22, temperature: 0.06, gain: 0.97, grain: 0.16 } },
  golden_soft: { label: 'Golden Hour Soft', grade: { lift: 0.04, temperature: 0.2, vibrance: 0.1, exposure: 0.05, contrast: -0.05, bloom: 0.4 } },
  cyber_night: { label: 'Cyber Night', grade: { lift: 0.02, temperature: -0.22, tint: 0.14, vibrance: 0.18, contrast: 0.1, bloom: 0.45, grain: 0.06 } },
  clean_pastel: { label: 'Clean Pastel', grade: { lift: 0.08, contrast: -0.12, saturation: -0.12, vibrance: 0.08, gamma: 1.06 } },
  moody_teal: { label: 'Moody Teal', grade: { lift: 0.04, temperature: -0.1, tint: -0.04, saturation: -0.15, contrast: 0.08, gamma: 0.97, grain: 0.1, vignette: 0.25 } },
}

/**
 * A color look → effect instances, scaled by intensity (0..1). Additive
 * values scale toward 0, multiplicative ones (gamma, gain) toward 1, so 50%
 * really means "half the look".
 */
export function colorPresetEffects(key: string, intensity = 1): { type: string; params: Record<string, number> }[] {
  const g = COLOR_PRESETS[key]?.grade
  if (!g) return []
  const k = Math.max(0, Math.min(2, intensity))
  const add = (v?: number) => (v ?? 0) * k
  const mul = (v?: number) => 1 + ((v ?? 1) - 1) * k
  const out: { type: string; params: Record<string, number> }[] = []
  const done = () => out.map(e => ({ type: e.type, params: { ...defaultParams(e.type), ...e.params } })) // every param present
  if (g.exposure) out.push({ type: 'exposure', params: { stops: add(g.exposure) } })
  if (g.contrast) out.push({ type: 'contrast', params: { amount: add(g.contrast) } })
  if (g.saturation) out.push({ type: 'saturation', params: { amount: add(g.saturation) } })
  if (g.temperature) out.push({ type: 'temperature', params: { value: add(g.temperature) } })
  if (g.tint) out.push({ type: 'tint', params: { value: add(g.tint) } })
  if (g.vibrance) out.push({ type: 'vibrance', params: { amount: add(g.vibrance) } })
  if (g.lift || (g.gamma ?? 1) !== 1 || (g.gain ?? 1) !== 1) out.push({ type: 'lift_gamma_gain', params: { lift: add(g.lift), gamma: mul(g.gamma), gain: mul(g.gain) } })
  if (g.vignette) out.push({ type: 'vignette', params: { amount: Math.min(1, add(g.vignette)), softness: 0.5 } })
  if (g.bloom) out.push({ type: 'soft_bloom', params: { threshold: 0.62, intensity: add(g.bloom) } })
  if (g.grain) out.push({ type: 'film_grain', params: { amount: add(g.grain), size: 1.2 } })
  return done()
}

/** Effect types a color look writes (so re-applying a look replaces the previous one). */
export const COLOR_LOOK_TYPES = ['exposure', 'contrast', 'saturation', 'temperature', 'tint', 'vibrance', 'lift_gamma_gain', 'vignette', 'soft_bloom', 'film_grain']

/** Fixed effect defaults → params record. */
export function defaultParams(type: string): Record<string, number> {
  const def = EFFECT_MAP[type]
  if (!def) return {}
  return Object.fromEntries(def.params.map(p => [p.key, p.default]))
}

export function clampParam(type: string, key: string, value: number): number {
  const def = EFFECT_MAP[type]
  const p = def?.params.find(pp => pp.key === key)
  if (!p) return value
  return Math.min(p.max, Math.max(p.min, value))
}

export const BLEND_MODES = ['normal', 'add', 'screen', 'multiply', 'overlay', 'lighten', 'difference'] as const

/**
 * Media tier switcher: selects image quality (high | med | low) and
 * video tier (high | low | poster) from current operating mode.
 */

import { MODES } from '../events.js';

export class MediaSwitcher {
  constructor(bus) {
    this.bus = bus;
    this.imageTier = 'high';
    this.videoTier = 'high';
    this.adaptationEnabled = true;
  }

  setAdaptationEnabled(enabled) {
    this.adaptationEnabled = enabled;
    if (!enabled) {
      this.imageTier = 'high';
      this.videoTier = 'high';
    }
  }

  applyMode(mode) {
    if (!this.adaptationEnabled) {
      this.imageTier = 'high';
      this.videoTier = 'high';
      return null;
    }

    const prevImg = this.imageTier;
    const prevVid = this.videoTier;

    if (mode === MODES.NORMAL) {
      this.imageTier = 'high';
      this.videoTier = 'high';
    } else if (mode === MODES.CAUTIOUS) {
      this.imageTier = 'med';
      this.videoTier = 'low';
    } else if (mode === MODES.DEFENSIVE) {
      this.imageTier = 'low';
      this.videoTier = 'low';
    } else {
      this.imageTier = 'low';
      this.videoTier = 'poster'; // pause video streaming, show cached poster
    }

    if (prevImg !== this.imageTier || prevVid !== this.videoTier) {
      const msg = `Media tier: img=${this.imageTier}, video=${this.videoTier}`;
      this.bus.emit('action:log', {
        t: Date.now(),
        category: 'media',
        message: msg,
      });
      return msg;
    }
    return null;
  }

  getImageUrl(imageId) {
    return `/api/media/${imageId}?q=${this.imageTier}`;
  }

  getVideoUrl(videoId) {
    if (this.videoTier === 'poster') return null;
    return `/api/media/${videoId}?q=${this.videoTier}`;
  }
}

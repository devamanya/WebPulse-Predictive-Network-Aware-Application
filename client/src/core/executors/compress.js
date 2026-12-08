/**
 * Compression executor: uses browser-native CompressionStream('gzip') for JSON bodies
 * over ~1 KB in Defensive or higher mode, plus ?fields= query trimming helper.
 */

import { MODES } from '../events.js';

export class Compressor {
  constructor(bus) {
    this.bus = bus;
    this.enabled = false;
    this.trimFields = false;
    this.totalRawBytes = 0;
    this.totalSentBytes = 0;
    this.compressCount = 0;
  }

  resetStats() {
    this.totalRawBytes = 0;
    this.totalSentBytes = 0;
    this.compressCount = 0;
  }

  applyMode(mode, adaptationEnabled) {
    if (!adaptationEnabled) {
      this.enabled = false;
      this.trimFields = false;
      return null;
    }
    const prev = this.enabled;
    this.trimFields = mode !== MODES.NORMAL;
    this.enabled = mode === MODES.DEFENSIVE || mode === MODES.OFFLINE_FIRST;
    if (!prev && this.enabled) {
      const msg = 'Enabled gzip request compression (>1 KB) & trimmed API fields';
      this.bus.emit('action:log', { t: Date.now(), category: 'compress', message: msg });
      return msg;
    }
    return null;
  }

  async maybeCompressJson(jsonString) {
    const rawBytes = new TextEncoder().encode(jsonString);
    const rawLen = rawBytes.byteLength;

    if (!this.enabled || rawLen < 900 || typeof CompressionStream === 'undefined') {
      this.totalRawBytes += rawLen;
      this.totalSentBytes += rawLen;
      return {
        body: jsonString,
        compressed: false,
        rawBytes: rawLen,
        sentBytes: rawLen,
      };
    }

    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(rawBytes);
    writer.close();
    const compressedBuf = await new Response(cs.readable).arrayBuffer();
    const sentLen = compressedBuf.byteLength;

    this.totalRawBytes += rawLen;
    this.totalSentBytes += sentLen;
    this.compressCount += 1;

    this.bus.emit('action:log', {
      t: Date.now(),
      category: 'compress',
      message: `Compressed ${(rawLen / 1024).toFixed(1)} KB -> ${(sentLen / 1024).toFixed(1)} KB`,
    });

    return {
      body: compressedBuf,
      compressed: true,
      rawBytes: rawLen,
      sentBytes: sentLen,
    };
  }
}

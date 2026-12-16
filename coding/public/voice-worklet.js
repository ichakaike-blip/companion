class VoicePCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(6400);
    this.offset = 0;
    this.port.onmessage = () => {
      if (this.offset) this.port.postMessage(this.buffer.slice(0, this.offset));
      this.port.postMessage(null);
      this.stopped = true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    for (const sample of inputs[0][0] || []) {
      this.buffer[this.offset++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.offset === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('voice-pcm', VoicePCM);

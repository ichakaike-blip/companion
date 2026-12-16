import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { TranscribeStreamingClient, StartStreamTranscriptionCommand } from '@aws-sdk/client-transcribe-streaming';
import { HttpError } from './projects.js';

const region = process.env.VOICE_REGION || 'us-east-1';
const speech = new TranscribeStreamingClient({ region, maxAttempts: 1 });

async function* frames(input: PassThrough) {
  for await (const chunk of input) {
    for (let i = 0; i < chunk.length; i += 3200)
      yield {AudioEvent:{AudioChunk:chunk.subarray(i, i + 3200)}};
  }
}

class Dictation {
  id = randomUUID();
  input = new PassThrough();
  abort = new AbortController();
  bytes = 0;
  sequence = 0;
  final = '';
  partial = '';
  failed = false;
  done: Promise<void>;
  constructor(readonly session: string) {
    this.done = this.listen().catch(() => { this.failed = true; });
  }
  async listen() {
    const response = await speech.send(new StartStreamTranscriptionCommand({
      LanguageCode:'en-US', MediaEncoding:'pcm', MediaSampleRateHertz:16000, AudioStream:frames(this.input),
    }), {abortSignal:this.abort.signal});
    for await (const event of response.TranscriptResultStream!) {
      for (const result of event.TranscriptEvent?.Transcript?.Results ?? []) {
        this.partial = result.Alternatives?.[0]?.Transcript ?? '';
        if (!result.IsPartial) {
          this.final += this.partial + ' ';
          this.partial = '';
        }
      }
    }
    if (!this.input.writableEnded) this.failed = true;
  }
}

// The service is single-owner. Limit to one open microphone and 30 minutes of PCM.
export function voiceHandler() {
  let current: Dictation | undefined;
  let idle: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;
  function close(d: Dictation) {
    d.abort.abort();
    d.input.destroy();
    if (current === d) { clearTimeout(idle); clearTimeout(expiry); current = undefined; }
  }
  return async (session: string, b: Record<string,unknown>) => {
    if (process.env.VOICE_ENABLED !== 'true') throw new HttpError(503, 'Voice dictation is disabled.');
    if (b.action === 'start') {
      if (current?.failed) close(current);
      if (current) throw new HttpError(409, 'Another dictation is active.');
      const d = current = new Dictation(session);
      idle = setTimeout(() => close(d), 15000).unref();
      expiry = setTimeout(() => close(d), 1815000).unref();
      return {id:d.id};
    }
    const d = current;
    if (!d || d.session !== session || d.id !== b.id) throw new HttpError(409, 'Dictation expired.');
    if (b.action === 'cancel') { close(d); return {}; }
    function check() {
      if (d!.failed || d!.abort.signal.aborted) {
        close(d!);
        throw new HttpError(502, 'Amazon Transcribe disconnected. Check voice permissions and region.');
      }
    }
    check();
    if (d.input.writableEnded) throw new HttpError(409,'Already finishing.');
    if (b.action === 'audio' && typeof b.audio === 'string') {
      const pcm = Buffer.from(b.audio,'base64');
      if (b.sequence !== d.sequence || !pcm.length || pcm.length % 2 || pcm.length > 64000 || d.bytes + pcm.length > 30 * 60 * 32000)
        throw new HttpError(400,'Invalid or out-of-order audio.');
      idle?.refresh();
      d.sequence++;
      d.bytes += pcm.length;
      d.input.write(pcm);
      return {text:(d.final + d.partial).trim()};
    }
    if (b.action !== 'finish') throw new HttpError(400,'Unknown voice action.');
    clearTimeout(idle);
    d.input.end();
    const timeout = setTimeout(() => close(d), 12000);
    try { await d.done; check(); }
    finally { clearTimeout(timeout); close(d); }
    const transcript = d.final.trim();
    if (!transcript) throw new HttpError(422,'No speech detected. Try again.');
    // Older clients also expect a prompt field.
    return {transcript, prompt: transcript};
  };
}

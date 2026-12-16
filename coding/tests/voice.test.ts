import {afterEach, expect, it, vi} from 'vitest';
import {TranscribeStreamingClient} from '@aws-sdk/client-transcribe-streaming';
import {voiceHandler} from '../src/voice.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('requires explicit configuration', async () => {
  vi.stubEnv('VOICE_ENABLED', '');
  await expect(voiceHandler()('a',{action:'start'})).rejects.toMatchObject({status:503});
});

it('returns the original final transcript without rewriting it', async () => {
  vi.stubEnv('VOICE_ENABLED','true');
  const event = (Transcript:string, IsPartial:boolean) => ({
    TranscriptEvent:{Transcript:{Results:[{IsPartial, Alternatives:[{Transcript}]}]}}
  });
  vi.spyOn(TranscribeStreamingClient.prototype,'send').mockImplementation(async (cmd:any) => ({
    TranscriptResultStream:(async function*(){
      for await (const _ of cmd.input.AudioStream) yield event('Fix',true);
      yield event('Fix user service.',false);
    })()
  }) as any);
  const handler = voiceHandler();
  const call = (action:string,body={}) => handler('a',{action,...body});
  const {id} = await call('start');
  await expect(handler('b',{action:'cancel',id})).rejects.toMatchObject({status:409});
  await expect(call('audio',{id,sequence:1,audio:'AAA='})).rejects.toMatchObject({status:400});
  await call('audio',{id,sequence:0,audio:'AAA='});
  expect(await call('finish',{id})).toMatchObject({transcript:'Fix user service.',prompt:'Fix user service.'});
  await expect(call('finish',{id})).rejects.toMatchObject({status:409});
});

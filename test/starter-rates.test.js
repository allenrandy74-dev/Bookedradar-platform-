import test from 'node:test';
import assert from 'node:assert/strict';
import { createObservation } from '../src/starter/observations.js';
import { usageCostMicros } from '../src/starter/rates.js';

function measure(model='gpt-realtime-2.1', asrModel, usage) {
  const meter = createObservation({model,transcription:asrModel && {model:asrModel}});
  meter.observe({type:'session.created',session:{model}});
  meter.observe({type:'response.created',response:{id:'r'}});
  meter.observe({type:'response.done',response:{id:'r',status:'completed',usage:{
    input_tokens:600,output_tokens:200,total_tokens:800,
    input_token_details:{text_tokens:200,audio_tokens:200,image_tokens:200,cached_tokens:300,
      cached_tokens_details:{text_tokens:100,audio_tokens:100,image_tokens:100}},
    output_token_details:{text_tokens:100,audio_tokens:100},
  }}});
  if (asrModel) {
    meter.observe({type:'input_audio_buffer.committed',item_id:'a'});
    meter.observe({type:'conversation.item.input_audio_transcription.completed',
      item_id:'a',content_index:0,usage});
  }
  return meter.close(1000);
}
const duration={type:'duration',seconds:60};
const tokens={type:'tokens',input_tokens:200,output_tokens:100,total_tokens:300,
  input_token_details:{audio_tokens:100,text_tokens:100}};

test('verified model-specific list prices count every cached and uncached modality once',()=>{
  assert.equal(usageCostMicros(measure()),13030);
  assert.equal(usageCostMicros(measure('gpt-realtime-2.1-mini')),3424);
  const row=measure();
  for (const k in row.tokens) row.tokens[k]=0;
  row.tokens.cached_audio=1; row.tokens.cached_text=1;
  assert.equal(usageCostMicros(row),1);
});
test('ASR by measured duration or token usage is added once',()=>{
  assert.equal(usageCostMicros(measure(undefined,'gpt-transcribe',duration)),13030+4500);
  assert.equal(usageCostMicros(measure(undefined,'whisper-1',duration)),13030+6000);
  assert.equal(usageCostMicros(measure(undefined,'gpt-4o-transcribe',tokens)),13030+1850);
  assert.equal(usageCostMicros(measure(undefined,'gpt-4o-mini-transcribe',tokens)),13030+925);
  assert.equal(usageCostMicros(measure(undefined,'gpt-transcribe',{...duration,seconds:1.25})),13030+94);
});
test('unknown model, wrong ASR units or unreconciled usage never imply a zero cost',()=>{
  for(const row of [undefined, null, {}, measure('gpt-realtime'), measure('other'),
    measure(undefined,'gpt-transcribe',tokens),measure(undefined,'gpt-4o-transcribe',duration),
    measure(undefined,'whisper-1'),measure(undefined,'unsupported',tokens)]) {
    assert.equal(usageCostMicros(row),null);
  }
  for(const edit of [r=>r.needs_review=true,r=>r.session_model='other',r=>r.pending_asr=1,
    r=>r.duplicates=1,r=>r.overflow=true,r=>r.clean_close=false,r=>r.responses=0,
    r=>r.tokens.input_audio=-1,r=>r.tokens.input_image='100',r=>r.tokens.future=1,
    r=>r.tokens.output_image=1,r=>delete r.tokens.cached_text,r=>r.tokens.output_text=Infinity,
    r=>r.tokens.output_audio=Number.MAX_SAFE_INTEGER,r=>r.asr.seconds=5,r=>r.asr.input_text=1]) {
    const row=measure();edit(row);assert.equal(usageCostMicros(row),null);
  }
});

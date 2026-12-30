import test from 'node:test';
import assert from 'node:assert/strict';
import { createGreetingWatchdog } from '../src/greeting-watchdog.js';
import { buildOperatorInstructions } from '../src/operator.js';
import { SALES_GREETING } from '../src/sales-receptionist.js';

// Simulate the actual first response and a silent opening. Never call a voice provider.
function opening(options) {
  const prompts = [];
  let expire;
  const guard = createGreetingWatchdog({
    businessName: 'Example HVAC', ...options,
    send(event) {
      if (event.type !== 'response.create') return;
      assert.equal(event.response.tool_choice, 'none');
      prompts.push(event.response.instructions);
    },
    schedule(fn) { expire = fn; return fn; }, cancel() {}, log() {},
    fallback() { assert.fail('one retry must precede fallback'); }
  });
  guard.open();
  expire();
  guard.stop();
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], prompts[1]);
  return prompts[0];
}

test('a shop that opted into disclosure gets the same greeting in the exact opening and prompt', () => {
  const spoken = "Thank you for calling Example HVAC. I'm their virtual assistant. How can I help you today?";
  const prompt = buildOperatorInstructions({
    companyName: 'Example HVAC', companyTrade: 'HVAC', serviceArea: 'Example', assistantDisclosure: true
  });
  assert.ok(prompt.includes(spoken));
  assert.equal(opening({ assistantDisclosure: true }), 'Say exactly: "' + spoken + '" Then stop and listen.');
});

test('default and non-boolean disclosure options keep the original greeting', () => {
  for (const assistantDisclosure of [undefined, false, 'false', 'true', 1]) {
    assert.equal(opening({ assistantDisclosure }),
      'Say exactly: "Thank you for calling Example HVAC. How can I help you today?" Then stop and listen.');
  }
});

test('the dedicated sales line keeps its exact AI greeting without a second introduction', () => {
  assert.equal(opening({ assistantDisclosure: true, openingGreeting: SALES_GREETING }),
    'Say exactly: "' + SALES_GREETING + '" Then stop and listen.');
});

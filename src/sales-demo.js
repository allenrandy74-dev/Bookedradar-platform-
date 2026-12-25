import { demoChoices, demoTrades } from '../public/demo-calls.js';

// The model chooses a useful follow-up and its position. It cannot author
// claims or touch customer data. Playback works without this optional step.
const selectionSchema = {
  type: 'object',
  properties: {
    question: { type: 'integer', enum: [0, 1] },
    first: { type: 'string', enum: ['address', 'details'] },
  },
  required: ['question', 'first'],
  additionalProperties: false,
};

async function selectQuestion(client, model, trade, scenario) {
  const result = await client.responses.create({
    model,
    store: false,
    reasoning: { effort: 'none' },
    instructions: [
      'You are planning a fictional intake call for a local service business.',
      'Choose the zero-based index of the one follow-up question most useful to the dispatcher.',
      'Prioritize current damage, then access, then estimate scope. Avoid asking for a known fact.',
      'Should the receptionist clarify these details first or ask for the service address first?',
      'If the caller mentions possible damage, clarify details first.',
    ].join(' '),
    input: JSON.stringify({ trade, ...demoChoices(trade, scenario) }),
    text: {
      format: {
        type: 'json_schema',
        name: 'bookedradar_demo_selection',
        strict: true,
        schema: selectionSchema,
      },
    },
    max_output_tokens: 80,
  }, { timeout: 3000, maxRetries: 0 });

  if (result.status !== 'completed') return null;
  const selected = JSON.parse(result.output_text);
  if (![0, 1].includes(selected?.question) || !['address', 'details'].includes(selected?.first)) return null;
  return { question: selected.question, first: selected.first };
}

export function createSalesDemoHandler({
  client,
  model,
  enabled = process.env.BOOKEDRADAR_SALES_DEMO_AI === 'true',
} = {}) {
  // At most ten provider calls per process. Share pending work, then cache
  // either the selection or a local fallback, even if the provider fails.
  const selections = new Map();
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ ok: false, error: 'demo_origin_not_allowed' });
    }
    const { trade, scenario } = req.body || {};
    if (!req.is('application/json') || !demoTrades.includes(trade) || ![0, 1].includes(scenario) ||
        Object.keys(req.body).length !== 2 || Object.keys(req.query).length) {
      return res.status(400).json({ ok: false, error: 'invalid_demo_selection' });
    }
    if (enabled !== true || !client?.responses?.create || !model) {
      return res.json({ ok: true, variant: null });
    }
    const key = trade + '/' + scenario;
    if (!selections.has(key)) {
      selections.set(key, selectQuestion(client, model, trade, scenario).catch(() => null));
    }
    return res.json({ ok: true, variant: await selections.get(key) });
  };
}

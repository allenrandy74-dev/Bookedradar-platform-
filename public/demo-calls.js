// Synthetic conversations only. Names, timing and the 555-01xx numbers below
// never create leads, send messages or enter the live voice-intake workflow.
const cases = {
  HVAC: [
    {
      title: 'AC won’t cool',
      prompt: 'My AC is running, but the air feels warm. Could I get a service call?',
      name: 'Maya Ellis', phone: '409-555-0146',
      location: '18 Pine Kite Lane, lot 7, Silsbee',
      request: 'My AC is running, but the air feels warm. I’m in a mobile home. Could someone call today?',
      addressQuestion: 'What’s the address, including your lot number?',
      service: 'AC repair', urgency: 'Today requested', window: 'Before 3 today',
      questions: [
        ['Is the whole home warm or just one room?', 'The whole place. It started this morning.', 'Whole home warm since this morning'],
        ['Where is the unit located?', 'It’s outside, behind the carport.', 'Outdoor unit behind carport'],
      ],
    },
    {
      title: 'Two systems, one tune-up',
      prompt: 'I have two AC units. Can I get a tune-up for just the upstairs one?',
      name: 'Eli Patel', phone: '409-555-0152',
      location: '52 Copper Wren Drive, Beaumont',
      request: 'We’ve got two units. I’m calling about maintenance for just one. No rush.',
      service: 'HVAC maintenance', urgency: 'Routine', window: 'Tomorrow morning',
      questions: [
        ['Which unit needs the tune-up?', 'Just the upstairs one. We did the other one in May.', 'Upstairs unit only, downstairs serviced in May'],
        ['Is this routine or has something changed?', 'Just routine. It’s for the unit over the garage.', 'Routine service, unit over garage only'],
      ],
    },
  ],
  Plumbing: [
    {
      title: 'Slow kitchen drain',
      prompt: 'My kitchen sink drains slowly. Could someone take a look this week?',
      name: 'Noah Brooks', phone: '409-555-0113',
      location: '47 Blue Acorn Way, Nederland',
      request: 'My kitchen sink takes forever to drain. Nothing’s overflowing. A routine visit is fine.',
      service: 'Kitchen drain service', urgency: 'Routine', window: 'After 4 today',
      questions: [
        ['Are any other drains slow?', 'Just the kitchen. The bathrooms are fine.', 'Kitchen only, bathrooms draining normally'],
        ['Has this happened before?', 'Yes, it was cleared about two months ago.', 'Recurring problem, last cleared two months ago'],
      ],
    },
    {
      title: 'No hot water',
      prompt: 'The hot water is out on one side of our duplex. Can you check the heater?',
      name: 'Leah Flores', phone: '409-555-0182',
      location: '23 Fern Post Court, unit B, Port Arthur',
      request: 'There’s no hot water in our duplex. Could I get a call today?',
      addressQuestion: 'What’s the address and unit?',
      service: 'Water heater service', urgency: 'Today requested', window: 'Today after 2',
      questions: [
        ['Is it just your side of the duplex?', 'Yes, the other side has hot water.', 'Only unit B affected'],
        ['Is the water heater in your unit or a shared space?', 'It’s in a shared utility room. The manager has the key.', 'Shared utility room, manager has key'],
      ],
    },
  ],
  Electrical: [
    {
      title: 'Standby generator quote',
      prompt: 'Could I get an estimate for a generator to run my fridge and AC?',
      name: 'Ava Martin', phone: '409-555-0167',
      location: '92 Cypress Finch Road, Lumberton',
      request: 'We’re planning ahead for storm season. I’d like an estimate for a standby generator.',
      service: 'Generator estimate', urgency: 'Planning ahead', window: 'Friday after 1',
      questions: [
        ['What would you like to keep running?', 'The fridge and the AC matter most. We don’t need the whole house.', 'Priorities are refrigeration and AC, partial coverage'],
        ['What would you like the estimate to cover?', 'Please include the transfer switch and installation.', 'Include transfer switch and installation in estimate'],
      ],
    },
    {
      title: 'Garage charging estimate',
      prompt: 'How much would it cost to install an EV charger in my detached garage?',
      name: 'Theo Grant', phone: '409-555-0123',
      location: '61 Prairie Pearl Lane, Orange',
      request: 'We’re buying an electric car next month. I’d like a quote for a home charger.',
      service: 'EV charger estimate', urgency: 'Next month', window: 'Tomorrow after 5',
      questions: [
        ['Where do you plan to park the car?', 'In our detached garage, across the driveway.', 'Detached garage across driveway'],
        ['Do you already have a charger?', 'Yes, it comes with the car. I only need an installation quote.', 'Customer supplies charger, installation quote only'],
      ],
    },
  ],
  Roofing: [
    {
      title: 'Shingles after a storm',
      prompt: 'I found a few shingles in the yard after a storm. Can I get a roof inspection?',
      name: 'Nina Clark', phone: '409-555-0191',
      location: '25 Meadow Lantern Street, Vidor',
      request: 'I found shingles in the yard after the storm. I’d like to talk with someone today.',
      service: 'Storm inspection', urgency: 'Today requested', window: 'Today after noon',
      questions: [
        ['Is any water getting inside?', 'No, it’s dry inside. The missing shingles are over the porch.', 'Dry inside, missing shingles above porch'],
        ['Which part of the roof looks affected?', 'The back slope over the den. We haven’t seen any leaks.', 'Back slope above den, no leak reported'],
      ],
    },
    {
      title: 'Commercial roof inspection',
      prompt: 'Can I get a quote to inspect the roof of a small shopping center?',
      name: 'Ben Rowe', phone: '409-555-0164',
      location: '210 Copper Jay Avenue, building C, Beaumont',
      request: 'I manage a small retail center. We’re budgeting for a roof inspection next month.',
      addressQuestion: 'Which address and building is this for?',
      service: 'Commercial roof inspection', urgency: 'Next month', window: 'On a weekday before noon',
      questions: [
        ['Who can arrange roof access?', 'The maintenance office has the keys. They open at eight.', 'Access through maintenance office from 8 a.m.'],
        ['Does the inspection cover the entire center?', 'Just the two storefronts in building C.', 'Two storefronts in building C only'],
      ],
    },
  ],
  Other: [
    {
      title: 'Rental property repair',
      prompt: 'The gate sticks at my rental property. Do you handle that kind of repair?',
      name: 'Sam Reyes', phone: '409-555-0174',
      location: '30 Indigo Rail Street, unit 4, Beaumont',
      request: 'I rent out a place across town. The front gate sticks. It’s a routine repair.',
      addressQuestion: 'What’s the rental address, including the unit?',
      service: 'Gate repair', urgency: 'Routine', window: 'Today between 2 and 4',
      questions: [
        ['Who can let the crew in?', 'My tenant can meet them on Fridays. Call me first.', 'Contact owner first, tenant available Fridays'],
        ['Is this a shared gate or a private entrance?', 'A private entrance for unit four. I’ll arrange access.', 'Private gate, owner will coordinate access'],
      ],
    },
    {
      title: 'Two jobs at one address',
      prompt: 'Can I get separate estimates for a fence repair and a small deck?',
      name: 'Jules Vega', phone: '409-555-0109',
      location: '63 Autumn Kite Boulevard, Port Neches',
      request: 'Could I get an estimate for fence repairs and a small deck? We’re just planning.',
      service: 'Fence and deck estimate', urgency: 'Planning ahead', window: 'Monday morning',
      questions: [
        ['Which project would you like to tackle first?', 'The fence comes first. The deck can wait until spring.', 'Prioritize fence, deck planned for spring'],
        ['Would you like the estimates together or separate?', 'Separate, please. My neighbor is splitting the fence cost.', 'Separate estimates, shared fence cost'],
      ],
    },
  ],
};

export const demoTrades = Object.freeze(Object.keys(cases));

// Public names match the five phone demos. Keep the tenant configurations private.
const demoBusinesses = {
  HVAC: 'Demo HVAC',
  Plumbing: 'Demo Plumbing & Drain',
  Electrical: 'Demo Electric & Generator',
  Roofing: 'Demo Roofing & Storm',
  Other: 'Demo Home Services',
};

// Public demo lines are separate from the fictional callers' callback numbers.
const demoNumbers = {
  HVAC: '+14092574186',
  Plumbing: '+14095477916',
  Electrical: '+14092139980',
  Roofing: '+14092321112',
  Other: '+14092304297',
};

export function demoLine(trade, scenario = 0) {
  if (!demoTrades.includes(trade)) return null;
  const number = demoNumbers[trade];
  const display = number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
  return { number, display, prompt: example(trade, scenario).prompt };
}

function example(trade, scenario) {
  return cases[demoTrades.includes(trade) ? trade : 'Other'][scenario === 1 ? 1 : 0];
}

// Only these authored words can be used in a remote prompt. The business name
// and the contact form never cross this boundary.
export function demoChoices(trade, scenario) {
  const { request, questions } = example(trade, scenario);
  return { request, questions: questions.map(([question]) => question) };
}

// All responses, including any optional model choices, resolve to prewritten
// questions, consistent fictional answers and matching dispatch notes.
export function demoCall(trade, business, scenario = 0, variant = null) {
  const call = example(trade, scenario);
  const company = typeof business === 'string'
    ? business.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 100)
    : '';
  const shop = company || demoBusinesses[demoTrades.includes(trade) ? trade : 'Other'];
  const greeting = 'Thanks for calling ' + shop + (/[.!?]$/.test(shop) ? '' : '.');
  const [ask, answer, notes] = call.questions[variant?.question === 1 ? 1 : 0];
  const { name, phone, location, service, urgency, window } = call;
  const address = [call.addressQuestion || 'What’s the service address?', location + '.'];
  const details = [ask, answer];
  const firstName = name.split(' ')[0];
  const turns = [
    greeting + ' How can I help?',
    'Hi, it’s ' + name + '. ' + call.request,
    ...(variant?.first === 'details' ? [...details, ...address] : [...address, ...details]),
    'What’s the best callback number?',
    phone + '. ' + window + ', please.',
    'Thanks, ' + firstName + '. I have ' + location + ', number ending in ' + phone.slice(-4) +
      '. You’d like a call ' + window.toLowerCase() + '. The office will confirm any visit.',
  ].map((text, i) => ({ role: i % 2 ? 'caller' : 'agent', text }));
  return { title: call.title, turns, ticket: { name, phone, location, service, urgency, window, notes } };
}
